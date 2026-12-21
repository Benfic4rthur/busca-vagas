import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright-core';
import { getLocalDateKey } from '../../shared/date';
import type {
  ApplicationEvidence,
  ApplicationExecutionIntent,
  ApplicationRecord,
  InterventionReason,
  JobRecord,
  OperationMode,
  PlatformId,
  ProfessionalProfile,
  ResumeLanguage,
} from '../../shared/types';
import {
  containsSensitivePersonalData,
  isCommonNonSensitivePcdValue,
  isProtectedPlaceholder,
  isSafeHttpUrl,
  isSensitivePersonalFieldLabel,
  matchVaultField,
  redactPersonalDocuments,
} from '../../shared/security';
import { detectJobLanguage } from '../jobs/languageDetector';
import type { AppRepositories } from '../db/repositories';
import { isManagedResumePath } from '../security/pathGuard';
import { computeFormApprovalHash, computeProfileApprovalHash } from './approvalGuard';
import { ApplicationContentGenerator } from './contentGenerator';
import {
  detectBlockingIntervention,
  inspectApplicationPage,
  type InspectedField,
  type PageInspection,
} from './domInspector';

export interface ApplyExecutionResult {
  application: ApplicationRecord;
  needsIntervention: boolean;
  interventionTitle?: string;
  submitClicked: boolean;
}

const AFFIRMATIVE_REGEX = /^(sim|s|yes|y|true|1|aceito|concordo|autorizo|confirmo|marcar|ok)$/i;
const NEGATIVE_REGEX = /^(n[ãa]o|n|no|false|0|recuso|discordo|n[ãa]o aceito|cancelar)$/i;

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Playwright-based application agent:
 * - Uses structured DOM + accessibility tree inspection (never blind pixel coordinates)
 * - Runs in background without taking over global mouse/keyboard
 * - Serializes persistent browser profile access per platform (mutex with guaranteed release)
 * - Enforces managed resume path origin before file upload
 * - Respects Manual / Assisted (approval gate before submit) / Autonomous modes
 * - Requires contextual post-submit evidence (never confirms before clicking submit)
 */
export class PlaywrightApplicationAgent {
  private readonly platformLockTails = new Map<PlatformId, Promise<void>>();
  private readonly activeContexts = new Set<BrowserContext>();

  constructor(
    private readonly repos: AppRepositories,
    private readonly contentGenerator: ApplicationContentGenerator,
    private readonly storageDir: string
  ) {}

  /**
   * Serializes access to the persistent Chromium profile directory per platform.
   * Always releases the lock in `finally`, even on errors or cancellations.
   */
  async withPlatformLock<T>(platform: PlatformId, fn: () => Promise<T>): Promise<T> {
    const previous = this.platformLockTails.get(platform) ?? Promise.resolve();
    let releaseCurrent!: () => void;
    const currentGate = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const nextTail = previous.then(() => currentGate);
    this.platformLockTails.set(platform, nextTail);

    await previous;
    try {
      return await fn();
    } finally {
      releaseCurrent();
      if (this.platformLockTails.get(platform) === nextTail) {
        this.platformLockTails.delete(platform);
      }
    }
  }

  /**
   * Immediately closes all active Playwright browser contexts (used on shutdown and data purge).
   */
  async closeAllActiveContexts(): Promise<void> {
    const contexts = Array.from(this.activeContexts);
    this.activeContexts.clear();
    await Promise.allSettled(contexts.map((ctx) => ctx.close().catch(() => {})));
  }

  private async launchPersistentContext(
    platform: PlatformId,
    headless: boolean
  ): Promise<BrowserContext> {
    const profileDir = path.join(this.storageDir, 'browser-profiles', platform);
    fs.mkdirSync(profileDir, { recursive: true });

    const commonOpts = {
      headless,
      viewport: { width: 1280, height: 900 },
      locale: 'pt-BR',
      acceptDownloads: false,
      args: ['--disable-blink-features=AutomationControlled'],
    };

    // Prefer built-in Windows Microsoft Edge, then Chrome, then bundled Chromium
    const channels: Array<'msedge' | 'chrome' | undefined> = ['msedge', 'chrome', undefined];
    let lastError: unknown = null;

    for (const channel of channels) {
      try {
        const ctx = await chromium.launchPersistentContext(profileDir, {
          ...commonOpts,
          ...(channel ? { channel } : {}),
        });
        this.activeContexts.add(ctx);
        return ctx;
      } catch (err) {
        lastError = err;
      }
    }

    throw new Error(
      `Não foi possível iniciar o navegador Playwright (Edge/Chrome/Chromium): ${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`
    );
  }

  /**
   * Executes an application action with explicit intent separation:
   * - 'prepare': fills form and ALWAYS stops at awaiting_approval (NEVER submits, even in autonomous mode)
   * - 'submit_approved': submits a previously approved snapshot after validating profile/form integrity
   * - 'autonomous_apply': submits only when mode === 'autonomous' and platform permits autonomy
   * Automated filling/submission is strictly forbidden in 'manual' mode.
   */
  async runApplication(params: {
    job: JobRecord;
    profile: ProfessionalProfile;
    mode: OperationMode;
    intent: ApplicationExecutionIntent;
    expectedProfileHash?: string | null;
    expectedFormHash?: string | null;
    headless?: boolean;
  }): Promise<ApplyExecutionResult> {
    if (params.mode === 'manual') {
      throw new Error(
        'Preenchimento e envio automatizados estão bloqueados no modo Manual. Altere para Assistido ou Autônomo para usar o agente.'
      );
    }

    return this.withPlatformLock(params.job.platform, () =>
      this.runApplicationSerialized(params)
    );
  }

  private async runApplicationSerialized(params: {
    job: JobRecord;
    profile: ProfessionalProfile;
    mode: OperationMode;
    intent: ApplicationExecutionIntent;
    expectedProfileHash?: string | null;
    expectedFormHash?: string | null;
    headless?: boolean;
  }): Promise<ApplyExecutionResult> {
    const { job, profile, mode, intent } = params;

    if (mode === 'manual') {
      throw new Error(
        'Preenchimento e envio automatizados estão bloqueados no modo Manual.'
      );
    }

    // Duplicate & inconclusive-submission protection
    const existing = this.repos.getApplicationByJobId(job.id);
    if (existing?.status === 'confirmed') {
      this.repos.addLog(
        'info',
        'apply',
        `Candidatura duplicada evitada para "${job.title}" @ ${job.company}.`,
        { platform: job.platform }
      );
      return { application: existing, needsIntervention: false, submitClicked: false };
    }

    if (existing?.status === 'submission_pending_verification') {
      this.repos.createIntervention({
        jobId: job.id,
        applicationId: existing.id,
        platform: job.platform,
        reason: 'submission_verification',
        title: 'Verificação manual de envio pendente',
        question: `O botão de envio já foi acionado anteriormente para "${job.title}" @ ${job.company}, mas a confirmação não foi conclusiva. Verifique na plataforma antes de autorizar nova tentativa.`,
        pageUrl: existing.evidence?.finalUrl ?? (job.applyUrl || job.url),
      });
      this.repos.addLog(
        'warn',
        'apply',
        `Nova tentativa automática bloqueada para "${job.title}" @ ${job.company}: envio anterior aguarda verificação humana.`,
        { platform: job.platform }
      );
      return {
        application: existing,
        needsIntervention: true,
        interventionTitle: 'Verificação manual de envio pendente',
        submitClicked: false,
      };
    }

    if (existing?.status === 'submitting' && intent !== 'submit_approved') {
      this.repos.addLog(
        'warn',
        'apply',
        `Candidatura concorrente bloqueada para "${job.title}": já existe um envio em andamento.`,
        { platform: job.platform }
      );
      return { application: existing, needsIntervention: false, submitClicked: false };
    }

    const targetUrl = job.applyUrl || job.url;
    if (!isSafeHttpUrl(targetUrl)) {
      throw new Error(`URL de candidatura inválida ou bloqueada: ${targetUrl}`);
    }

    const settings = this.repos.getSettings();
    const platformMeta = this.repos.getPlatform(job.platform);

    // Explicit intent separation:
    // 'prepare' NEVER submits, even when mode === 'autonomous' and platform allows autonomous.
    const shouldSubmit =
      intent === 'submit_approved' ||
      (intent === 'autonomous_apply' &&
        mode === 'autonomous' &&
        Boolean(platformMeta?.config.allowAutonomous) &&
        platformMeta?.config.capabilityStatus === 'active');

    const currentProfileHash = computeProfileApprovalHash(profile);
    if (
      intent === 'submit_approved' &&
      params.expectedProfileHash &&
      params.expectedProfileHash !== currentProfileHash
    ) {
      const msg =
        'Aprovação invalidada: o perfil profissional foi alterado após a preparação. Prepare a candidatura novamente.';
      const invalidated =
        (existing
          ? this.repos.invalidateApplicationApproval(existing.id, msg)
          : null) ??
        this.repos.createOrUpdateApplication({
          job,
          mode,
          status: 'cancelled',
          approvalToken: null,
          errorMessage: msg,
        });
      this.repos.addLog('warn', 'apply', `${msg} (${job.title})`, { platform: job.platform });
      return { application: invalidated, needsIntervention: false, submitClicked: false };
    }

    // Generate cover letter & tailored resume once
    const coverLetter =
      existing?.coverLetter ?? (await this.contentGenerator.generateCoverLetter(job, profile));
    const tailoredResumePath =
      existing?.tailoredResumePath && isManagedResumePath(existing.tailoredResumePath, this.storageDir)
        ? existing.tailoredResumePath
        : this.contentGenerator.generateTailoredResumeFile(job, profile);

    let appRecord = this.repos.createOrUpdateApplication({
      job,
      mode,
      status: intent === 'submit_approved' ? 'submitting' : 'preparing',
      coverLetter,
      tailoredResumePath,
    });
    this.repos.updateJobStatus(job.id, 'applying');
    const jobLanguage = detectJobLanguage(job);

    const headless = params.headless ?? settings.headlessBrowser;
    const context = await this.launchPersistentContext(job.platform, headless);
    const page = context.pages()[0] || (await context.newPage());
    let submitClicked = false;
    const filledFields: Record<string, string> = { ...(existing?.filledFields ?? {}) };
    // Protected documents (CPF, RG, CEP, address...) are typed into the form but never stored/logged in clear:
    // we mask by field label, by formatted/unformatted document pattern, AND by exact/unformatted DPAPI vault variants.
    const personalVault = this.repos.getPersonalVault();
    const recordValue = (fieldLabel: string, value: string): string => {
      const trimmed = value.trim();
      if (!trimmed) return value;
      if (matchVaultField(fieldLabel) === 'pcdInfo' && isCommonNonSensitivePcdValue(trimmed)) {
        return redactPersonalDocuments(value, personalVault);
      }
      if (
        isSensitivePersonalFieldLabel(fieldLabel) ||
        containsSensitivePersonalData(trimmed, personalVault)
      ) {
        return `[dado protegido #${crypto.createHash('sha256').update(trimmed).digest('hex').slice(0, 8)}]`;
      }
      return redactPersonalDocuments(value, personalVault);
    };

    try {
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(500);

      const visitedSignatures = new Set<string>();
      const maxSteps = 10;

      for (let step = 0; step < maxSteps; step++) {
        const inspection = await inspectApplicationPage(page);

        // NOTE (Security / Anti-false-positive):
        // We NEVER mark an application as confirmed BEFORE clicking the actual submit button,
        // because job descriptions frequently contain phrases like "obrigado por se candidatar".

        // Check CAPTCHA, login wall, active technical test, active behavioral assessment, legal consent
        const blocker = detectBlockingIntervention(inspection);
        if (blocker) {
          if (blocker.reason === 'legal_consent') {
            // Check if the user already resolved this specific legal consent for THIS job
            const resolvedConsent = this.repos.findResolvedIntervention(job.id, 'legal_consent', {
              fieldSelector: blocker.fieldSelector,
              question: blocker.question,
            });

            const resolvedConsentAnswer = resolvedConsent
              ? this.repos.getResolvedInterventionValue(resolvedConsent)
              : null;

            if (resolvedConsentAnswer) {
              const consentField = inspection.fields.find(
                (f) => f.isSensitiveLegal && f.required
              );
              if (NEGATIVE_REGEX.test(resolvedConsentAnswer.trim())) {
                const evidence = await this.captureEvidence(
                  page,
                  job.id,
                  null,
                  Object.keys(filledFields).length
                );
                appRecord = this.repos.createOrUpdateApplication({
                  job,
                  mode,
                  status: 'cancelled',
                  filledFields,
                  evidence,
                  errorMessage: 'Candidatura cancelada: consentimento legal obrigatório recusado pelo usuário.',
                });
                this.repos.updateJobStatus(job.id, 'discarded', 'Consentimento legal recusado pelo usuário.');
                return { application: appRecord, needsIntervention: false, submitClicked: false };
              }
              if (consentField) {
                const applied = await this.applyFieldInteraction(
                  page,
                  consentField,
                  resolvedConsentAnswer.trim()
                );
                if (applied) {
                  filledFields[consentField.label || consentField.name || 'consentimento'] =
                    recordValue(consentField.label || consentField.name || 'consentimento', resolvedConsentAnswer.trim());
                }
              }
              // Continue filling the remaining fields on this step without recreating the intervention
            } else {
              return await this.escalateIntervention(page, job, appRecord, mode, filledFields, {
                reason: blocker.reason,
                title: blocker.title,
                question: blocker.question,
                fieldSelector: blocker.fieldSelector,
                pageUrl: inspection.url,
              });
            }
          } else {
            // CAPTCHA / login / active technical test / active behavioral assessment remain human-only
            const previouslyResolved = this.repos.findResolvedIntervention(job.id, blocker.reason);
            const questionSuffix = previouslyResolved
              ? ' (Observação: o bloqueio ainda continua visível na página após a tentativa anterior.)'
              : '';
            return await this.escalateIntervention(page, job, appRecord, mode, filledFields, {
              reason: blocker.reason,
              title: blocker.title,
              question: `${blocker.question}${questionSuffix}`,
              fieldSelector: blocker.fieldSelector,
              pageUrl: inspection.url,
            });
          }
        }

        // If this is a job landing page with an "Apply" entry button and no form fields yet, click it
        if (inspection.fields.length === 0) {
          const entryBtn = inspection.buttons.find((b) => b.role === 'apply_entry');
          if (entryBtn && !visitedSignatures.has(`entry:${inspection.stepSignature}`)) {
            visitedSignatures.add(`entry:${inspection.stepSignature}`);
            await page.locator(entryBtn.selector).first().click({ timeout: 10000 });
            await page.waitForLoadState('domcontentloaded').catch(() => {});
            await page.waitForTimeout(500);
            continue;
          }
          break;
        }

        // Loop protection
        if (visitedSignatures.has(inspection.stepSignature)) {
          throw new Error(
            'Loop de navegação detectado: o formulário permaneceu na mesma etapa sem avançar.'
          );
        }
        visitedSignatures.add(inspection.stepSignature);

        // Fill all fields on current step
        const domain = new URL(inspection.url).hostname;
        const knownMappings =
          this.repos.getNavigationPattern(job.platform, domain, inspection.stepSignature) ?? {};
        const stepMappings: Record<string, string> = {};
        const unresolvedRequired: InspectedField[] = [];

        for (const field of inspection.fields) {
          const fieldKey = field.label || field.name || field.placeholder || field.id;

          if (field.isSensitiveLegal) {
            // Handle already-resolved sensitive consent or escalate if required and not yet answered
            const resolvedConsent = this.repos.findResolvedIntervention(job.id, 'legal_consent', {
              fieldSelector: field.logicalKey,
              question: field.label || field.name,
            });
            const resolvedConsentAnswer = resolvedConsent
              ? this.repos.getResolvedInterventionValue(resolvedConsent)
              : null;
            if (resolvedConsentAnswer) {
              if (NEGATIVE_REGEX.test(resolvedConsentAnswer.trim())) {
                if (field.required) {
                  const evidence = await this.captureEvidence(
                    page,
                    job.id,
                    null,
                    Object.keys(filledFields).length
                  );
                  appRecord = this.repos.createOrUpdateApplication({
                    job,
                    mode,
                    status: 'cancelled',
                    filledFields,
                    evidence,
                    errorMessage: 'Consentimento legal obrigatório recusado pelo usuário.',
                  });
                  this.repos.updateJobStatus(job.id, 'discarded', 'Consentimento legal recusado.');
                  return { application: appRecord, needsIntervention: false, submitClicked: false };
                }
                continue;
              }
              const ok = await this.applyFieldInteraction(page, field, resolvedConsentAnswer.trim());
              if (ok) {
                filledFields[fieldKey || 'consentimento'] = recordValue(
                  fieldKey || 'consentimento',
                  resolvedConsentAnswer.trim()
                );
              } else if (field.required) {
                unresolvedRequired.push(field);
              }
            } else if (field.required) {
              unresolvedRequired.push(field);
            }
            continue;
          }

          if (field.type === 'file') {
            const resumeToAttach = this.selectVerifiedResumePath(profile, tailoredResumePath, jobLanguage);
            if (resumeToAttach) {
              await page.locator(field.selector).first().setInputFiles(resumeToAttach);
              this.repos.setApplicationResumeLanguage(
                appRecord.id,
                resumeToAttach === profile.resumeEnFilePath ? 'en' : 'pt'
              );
              filledFields[fieldKey || 'curriculo'] = path.basename(resumeToAttach);
              stepMappings[field.logicalKey] = 'file:resume';
            } else if (field.required) {
              unresolvedRequired.push(field);
            }
            continue;
          }

          if (field.type === 'checkbox') {
            if (field.value === 'true') {
              filledFields[fieldKey] = 'checked';
              continue;
            }
            if (!field.required) continue;

            const resolved = await this.resolveBooleanFieldValue(field, job);
            if (resolved && AFFIRMATIVE_REGEX.test(resolved.trim())) {
              await page.locator(field.selector).first().check({ timeout: 10000 });
              filledFields[fieldKey] = 'Sim';
              stepMappings[field.logicalKey] = fieldKey;
            } else {
              unresolvedRequired.push(field);
            }
            continue;
          }

          if (field.type === 'radio') {
            if (field.value && field.value.trim().length > 0) {
              filledFields[fieldKey] = recordValue(fieldKey, field.value);
              continue;
            }
            const resolved = await this.resolveFieldValue(
              field,
              profile,
              job,
              coverLetter,
              knownMappings[field.logicalKey]
            );
            if (!resolved) {
              if (field.required) unresolvedRequired.push(field);
              continue;
            }
            const applied = await this.applyFieldInteraction(page, field, resolved);
            if (applied) {
              filledFields[fieldKey] = recordValue(fieldKey, resolved);
              stepMappings[field.logicalKey] = fieldKey;
            } else if (field.required) {
              unresolvedRequired.push(field);
            }
            continue;
          }

          if (field.value && field.value.trim().length > 0 && field.tag !== 'select') {
            filledFields[fieldKey] = recordValue(fieldKey, field.value);
            continue;
          }

          const resolved = await this.resolveFieldValue(
            field,
            profile,
            job,
            coverLetter,
            knownMappings[field.logicalKey]
          );

          if (!resolved) {
            if (field.required) unresolvedRequired.push(field);
            continue;
          }

          const applied = await this.applyFieldInteraction(page, field, resolved);
          if (applied) {
            filledFields[fieldKey] = recordValue(fieldKey, resolved);
            stepMappings[field.logicalKey] = fieldKey;
          } else if (field.required) {
            unresolvedRequired.push(field);
          }
        }

        if (Object.keys(stepMappings).length > 0) {
          this.repos.saveNavigationPattern(
            job.platform,
            domain,
            inspection.stepSignature,
            stepMappings
          );
        }

        // If any required question could not be answered with high confidence, ask the user!
        if (unresolvedRequired.length > 0) {
          const firstMissing = unresolvedRequired[0];
          const baseLabel =
            firstMissing.label || firstMissing.name || 'Campo obrigatório desconhecido';
          const optionsHint =
            firstMissing.options.length > 0
              ? ` (Opções: ${firstMissing.options.map((o) => o.text || o.value).filter(Boolean).join(', ')})`
              : '';
          const qText = `${baseLabel}${optionsHint}`;

          return await this.escalateIntervention(page, job, appRecord, mode, filledFields, {
            reason: firstMissing.isSensitiveLegal ? 'legal_consent' : 'unknown_question',
            title: firstMissing.isSensitiveLegal
              ? 'Declaração legal ou consentimento sensível'
              : 'Informação necessária para preencher formulário',
            question: qText,
            fieldSelector: firstMissing.logicalKey,
            pageUrl: inspection.url,
          });
        }

        // Multi-step navigation ("Próximo" / "Avançar" / "Continuar")
        const nextBtn = inspection.buttons.find((b) => b.role === 'next');
        const submitBtn = inspection.buttons.find((b) => b.role === 'submit');

        if (nextBtn && !submitBtn) {
          await page.locator(nextBtn.selector).first().click({ timeout: 10000 });
          await page.waitForLoadState('domcontentloaded').catch(() => {});
          await page.waitForTimeout(500);

          const afterNext = await inspectApplicationPage(page);
          if (
            afterNext.stepSignature === inspection.stepSignature &&
            afterNext.validationErrors.length > 0
          ) {
            throw new Error(
              `Erros de validação ao avançar etapa: ${afterNext.validationErrors.join('; ')}`
            );
          }
          continue;
        }

        const currentFormHash = computeFormApprovalHash({
          url: inspection.url,
          stepSignature: inspection.stepSignature,
          fields: inspection.fields,
          filledFields,
          coverLetter,
          tailoredResumePath,
        });

        // Final submit gate: 'prepare' ALWAYS stops before submitting (even in autonomous mode),
        // issuing a fresh single-use approval token bound to the current profile and form snapshot.
        if (!shouldSubmit) {
          const evidence = await this.captureEvidence(
            page,
            job.id,
            null,
            Object.keys(filledFields).length
          );
          const approvalToken = crypto.randomUUID();
          appRecord = this.repos.createOrUpdateApplication({
            job,
            mode,
            status: 'awaiting_approval',
            filledFields,
            evidence,
            errorMessage: null,
            approvalToken,
            approvalProfileHash: currentProfileHash,
            approvalFormHash: currentFormHash,
            approvalUsedAt: null,
          });
          this.repos.updateJobStatus(job.id, 'awaiting_approval');
          this.repos.addLog(
            'decision',
            'apply',
            `Formulário preenchido para "${job.title}" @ ${job.company} (${Object.keys(filledFields).length} campos). Aguardando aprovação do usuário para envio.`,
            { platform: job.platform }
          );
          return { application: appRecord, needsIntervention: false, submitClicked: false };
        }

        // For approved submissions, verify the live form has NOT changed materially since preparation
        if (
          intent === 'submit_approved' &&
          params.expectedFormHash &&
          params.expectedFormHash !== currentFormHash
        ) {
          const msg =
            'Aprovação invalidada: o formulário da vaga sofreu alterações relevantes desde a preparação. Prepare a candidatura novamente para revisar antes de enviar.';
          const evidence = await this.captureEvidence(
            page,
            job.id,
            null,
            Object.keys(filledFields).length
          );
          appRecord =
            this.repos.invalidateApplicationApproval(appRecord.id, msg) ??
            this.repos.createOrUpdateApplication({
              job,
              mode,
              status: 'cancelled',
              filledFields,
              evidence,
              approvalToken: null,
              errorMessage: msg,
            });
          this.repos.addLog('warn', 'apply', `${msg} (${job.title})`, { platform: job.platform });
          return { application: appRecord, needsIntervention: false, submitClicked: false };
        }

        // Approved or authorized Autonomous submission
        if (!submitBtn) {
          throw new Error('Botão de envio final não identificado com segurança no formulário.');
        }

        // Snapshot pre-submit state to prevent false-positive confirmations
        const preSubmitState = {
          url: inspection.url,
          stepSignature: inspection.stepSignature,
          fieldCount: inspection.fields.length,
          confirmationMatches: new Set(inspection.confirmationMatches),
        };

        this.repos.createOrUpdateApplication({
          job,
          mode,
          status: 'submitting',
          filledFields,
        });

        submitClicked = true;
        await page.locator(submitBtn.selector).first().click({ timeout: 15000 });
        await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
        await page.waitForTimeout(800);

        const postInspection = await inspectApplicationPage(page);
        if (
          postInspection.validationErrors.length > 0 &&
          postInspection.url === preSubmitState.url &&
          postInspection.fields.length > 0
        ) {
          // Explicit client/server validation rejection on the same form (not registered)
          submitClicked = false;
          throw new Error(
            `Erros de validação reportados pela plataforma: ${postInspection.validationErrors.join('; ')}`
          );
        }

        const verifiedConfirmation = this.verifyPostSubmitConfirmation(
          preSubmitState,
          postInspection
        );

        // If submit was clicked but confirmation was NOT conclusive, persist as
        // 'submission_pending_verification' and block automatic re-attempts until human verification!
        if (!verifiedConfirmation) {
          const nowDate = this.repos.now();
          const nowIso = nowDate.toISOString();
          const evidence = await this.captureEvidence(
            page,
            job.id,
            null,
            Object.keys(filledFields).length
          );
          const pendingMsg =
            'Envio acionado, mas a plataforma não exibiu evidência contextual conclusiva de confirmação pós-envio. Novas tentativas automáticas foram bloqueadas até verificação humana.';
          appRecord = this.repos.createOrUpdateApplication({
            job,
            mode,
            status: 'submission_pending_verification',
            filledFields,
            evidence,
            errorMessage: pendingMsg,
            submittedAt: nowIso,
            submittedLocalDate: getLocalDateKey(nowDate),
          });
          this.repos.updateJobStatus(job.id, 'submission_pending_verification');
          this.repos.createIntervention({
            jobId: job.id,
            applicationId: appRecord.id,
            platform: job.platform,
            reason: 'submission_verification',
            title: 'Verificação manual de envio necessária',
            question: `O botão de envio foi clicado para "${job.title}" @ ${job.company}, mas não foi possível confirmar automaticamente o registro. Verifique na plataforma ou no e-mail se a candidatura foi recebida.`,
            pageUrl: evidence.finalUrl,
          });
          this.repos.addLog(
            'warn',
            'apply',
            `Resultado inconclusivo pós-envio para "${job.title}" @ ${job.company}. Estado alterado para verificação manual pendente (reenvio automático bloqueado).`,
            { platform: job.platform, details: { finalUrl: evidence.finalUrl } }
          );
          return {
            application: appRecord,
            needsIntervention: true,
            interventionTitle: 'Verificação manual de envio necessária',
            submitClicked: true,
          };
        }

        const nowDate = this.repos.now();
        const nowIso = nowDate.toISOString();
        const evidence = await this.captureEvidence(
          page,
          job.id,
          verifiedConfirmation,
          Object.keys(filledFields).length
        );
        appRecord = this.repos.createOrUpdateApplication({
          job,
          mode,
          status: 'confirmed',
          filledFields,
          evidence,
          errorMessage: null,
          submittedAt: nowIso,
          submittedLocalDate: getLocalDateKey(nowDate),
        });
        this.repos.updateJobStatus(job.id, 'applied');
        this.repos.addLog(
          'decision',
          'apply',
          `Candidatura confirmada para "${job.title}" @ ${job.company}. Evidência: "${verifiedConfirmation}".`,
          { platform: job.platform, details: { finalUrl: evidence.finalUrl } }
        );
        return { application: appRecord, needsIntervention: false, submitClicked: true };
      }

      throw new Error('Não foi possível localizar um formulário de candidatura interativo na página.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const evidence = await this.captureEvidence(
        page,
        job.id,
        null,
        Object.keys(filledFields).length
      ).catch(() => null);

      // If an error/timeout happened AFTER clicking submit, treat as uncertain rather than failed
      // so we NEVER blindly re-submit a potentially registered application.
      if (submitClicked) {
        const nowDate = this.repos.now();
        const nowIso = nowDate.toISOString();
        const uncertainMsg = `Erro após acionar o botão de envio (${msg}). Novas tentativas automáticas foram bloqueadas até verificação humana.`;
        appRecord = this.repos.createOrUpdateApplication({
          job,
          mode,
          status: 'submission_pending_verification',
          filledFields,
          evidence,
          errorMessage: uncertainMsg,
          submittedAt: nowIso,
          submittedLocalDate: getLocalDateKey(nowDate),
        });
        this.repos.updateJobStatus(job.id, 'submission_pending_verification');
        this.repos.createIntervention({
          jobId: job.id,
          applicationId: appRecord.id,
          platform: job.platform,
          reason: 'submission_verification',
          title: 'Verificação manual de envio necessária',
          question: `Ocorreu uma falha após o clique de envio em "${job.title}" @ ${job.company}: ${msg}. Verifique na plataforma se a candidatura foi registrada antes de tentar novamente.`,
          pageUrl: evidence?.finalUrl ?? targetUrl,
        });
        this.repos.addLog('warn', 'apply', uncertainMsg, { platform: job.platform });
        return {
          application: appRecord,
          needsIntervention: true,
          interventionTitle: 'Verificação manual de envio necessária',
          submitClicked: true,
        };
      }

      appRecord = this.repos.createOrUpdateApplication({
        job,
        mode,
        status: 'failed',
        filledFields,
        evidence,
        errorMessage: msg,
      });
      this.repos.updateJobStatus(job.id, 'failed');
      this.repos.addLog('error', 'apply', `Falha na candidatura "${job.title}": ${msg}`, {
        platform: job.platform,
      });
      return { application: appRecord, needsIntervention: false, submitClicked: false };
    } finally {
      this.activeContexts.delete(context);
      await context.close().catch(() => {});
    }
  }

  /**
   * Ensures a confirmation text is genuinely linked to the post-submit transition
   * rather than pre-existing copy in the job description.
   */
  private verifyPostSubmitConfirmation(
    pre: {
      url: string;
      stepSignature: string;
      fieldCount: number;
      confirmationMatches: Set<string>;
    },
    post: PageInspection
  ): string | null {
    if (!post.confirmationText) return null;

    const urlChanged = post.url !== pre.url;
    const formDisappeared = pre.fieldCount > 0 && post.fields.length === 0;
    const stepChanged = post.stepSignature !== pre.stepSignature;
    const newConfirmationAppeared = post.confirmationMatches.some(
      (m) => !pre.confirmationMatches.has(m)
    );

    if (newConfirmationAppeared) {
      return post.confirmationText;
    }
    if (urlChanged && (formDisappeared || stepChanged)) {
      return post.confirmationText;
    }
    if (formDisappeared) {
      return post.confirmationText;
    }
    return null;
  }

  /**
   * Validates resume file origin strictly against managed directories before attaching to a web form.
   */
  private selectVerifiedResumePath(
    profile: ProfessionalProfile,
    tailoredResumePath: string,
    language: ResumeLanguage = 'pt'
  ): string | null {
    if (language === 'en' && profile.resumeEnFilePath) {
      if (isManagedResumePath(profile.resumeEnFilePath, this.storageDir) && fs.existsSync(profile.resumeEnFilePath)) {
        return profile.resumeEnFilePath;
      }
      this.repos.addLog(
        'warn',
        'security',
        'Currículo em inglês fora do diretório gerenciado ou ausente; usando o currículo em português.'
      );
    }
    if (profile.resumeFilePath) {
      if (isManagedResumePath(profile.resumeFilePath, this.storageDir)) {
        return profile.resumeFilePath;
      }
      this.repos.addLog(
        'warn',
        'security',
        'Tentativa de anexar currículo fora do diretório gerenciado do aplicativo bloqueada; utilizando currículo adaptado gerado localmente.'
      );
    }

    if (isManagedResumePath(tailoredResumePath, this.storageDir)) {
      return tailoredResumePath;
    }
    return null;
  }

  private async applyFieldInteraction(
    page: Page,
    field: InspectedField,
    value: string
  ): Promise<boolean> {
    // Hard safety guard: NEVER type redaction/protection markers into external application forms
    if (!value || !value.trim() || isProtectedPlaceholder(value)) {
      return false;
    }

    if (field.type === 'checkbox') {
      if (AFFIRMATIVE_REGEX.test(value.trim())) {
        await page.locator(field.selector).first().check({ timeout: 10000 });
        return true;
      }
      if (NEGATIVE_REGEX.test(value.trim())) {
        await page.locator(field.selector).first().uncheck({ timeout: 10000 });
        return true;
      }
      return false;
    }

    if (field.type === 'radio') {
      const normVal = normalizeText(value);
      const matched = field.options.find(
        (o) =>
          normalizeText(o.value) === normVal ||
          normalizeText(o.text) === normVal ||
          (normVal.length >= 2 && normalizeText(o.text).includes(normVal)) ||
          (normalizeText(o.text).length >= 2 && normVal.includes(normalizeText(o.text)))
      );
      if (!matched || !matched.selector) return false;
      await page.locator(matched.selector).first().check({ timeout: 10000 });
      return true;
    }

    if (field.tag === 'select') {
      const normVal = normalizeText(value);
      const matchedOption = field.options.find(
        (o) =>
          normalizeText(o.value) === normVal ||
          normalizeText(o.text) === normVal ||
          (normVal.length >= 2 && normalizeText(o.text).includes(normVal))
      );
      if (!matchedOption) return false;
      await page.locator(field.selector).first().selectOption(matchedOption.value);
      return true;
    }

    await page.locator(field.selector).first().fill(value);
    return true;
  }

  private async escalateIntervention(
    page: Page,
    job: JobRecord,
    appRecord: ApplicationRecord,
    mode: OperationMode,
    filledFields: Record<string, string>,
    input: {
      reason: InterventionReason;
      title: string;
      question: string;
      fieldSelector?: string | null;
      pageUrl: string;
    }
  ): Promise<ApplyExecutionResult> {
    this.repos.createIntervention({
      jobId: job.id,
      applicationId: appRecord.id,
      platform: job.platform,
      reason: input.reason,
      title: input.title,
      question: input.question,
      fieldSelector: input.fieldSelector ?? null,
      pageUrl: input.pageUrl,
    });
    const evidence = await this.captureEvidence(page, job.id, null, Object.keys(filledFields).length);
    const updatedApp = this.repos.createOrUpdateApplication({
      job,
      mode,
      status: 'awaiting_intervention',
      filledFields,
      evidence,
      errorMessage: input.title,
    });
    this.repos.updateJobStatus(job.id, 'awaiting_intervention');
    this.repos.addLog('warn', 'apply', `${input.title} em "${job.title}".`, {
      platform: job.platform,
    });
    return {
      application: updatedApp,
      needsIntervention: true,
      interventionTitle: input.title,
      submitClicked: false,
    };
  }

  private async resolveBooleanFieldValue(
    field: InspectedField,
    job: JobRecord
  ): Promise<string | null> {
    const jobResolved = this.repos.findResolvedIntervention(job.id, 'unknown_question', {
      fieldSelector: field.logicalKey,
      question: field.label || field.name,
    });
    const resolvedVal = jobResolved
      ? this.repos.getResolvedInterventionValue(jobResolved, matchVaultField(field.label || field.name))
      : null;
    if (resolvedVal && !isProtectedPlaceholder(resolvedVal)) {
      return resolvedVal;
    }

    if (field.label.trim()) {
      const qaHit = this.repos.findMatchingQaAnswer(field.label.trim());
      if (qaHit?.answer?.trim() && !isProtectedPlaceholder(qaHit.answer)) return qaHit.answer.trim();
    }
    if (field.name.trim()) {
      const qaByName = this.repos.findMatchingQaAnswer(field.name.trim());
      if (qaByName?.answer?.trim() && !isProtectedPlaceholder(qaByName.answer)) {
        return qaByName.answer.trim();
      }
    }

    return null;
  }

  private async resolveFieldValue(
    field: InspectedField,
    profile: ProfessionalProfile,
    job: JobRecord,
    coverLetter: string,
    hintedLabel?: string
  ): Promise<string | null> {
    const descriptor = `${hintedLabel ?? ''} ${field.label} ${field.name} ${field.placeholder}`.trim();
    const fieldVaultKey = matchVaultField(field.label || field.name || descriptor);

    // 0. Check job-specific resolved intervention first (retrieves real value from encrypted
    //    one-time secret or DPAPI personal_vault — NEVER returns `[dado protegido]` placeholders)
    const jobResolved = this.repos.findResolvedIntervention(job.id, 'unknown_question', {
      fieldSelector: field.logicalKey,
      question: field.label || field.name,
    });
    if (jobResolved) {
      const realValue = this.repos.getResolvedInterventionValue(jobResolved, fieldVaultKey);
      if (realValue && !isProtectedPlaceholder(realValue)) {
        return realValue;
      }
    }

    if (
      /(carta de apresenta[çc][ãa]o|cover letter|sobre voc[êe]|mensagem ao recrutador|por que deseja)/i.test(
        descriptor
      )
    ) {
      return coverLetter;
    }
    if (field.type === 'email' && profile.email) return profile.email;
    if (field.type === 'tel' && profile.phone) return profile.phone;

    if (field.label.trim()) {
      const byLabel = await this.contentGenerator.answerCustomQuestion(
        field.label.trim(),
        profile,
        job
      );
      if (byLabel?.answer && !isProtectedPlaceholder(byLabel.answer)) return byLabel.answer;
    }

    const resolved = await this.contentGenerator.answerCustomQuestion(descriptor, profile, job);
    return resolved?.answer && !isProtectedPlaceholder(resolved.answer) ? resolved.answer : null;
  }

  private async captureEvidence(
    page: Page,
    jobId: string,
    confirmationText: string | null,
    filledFieldsCount: number
  ): Promise<ApplicationEvidence> {
    const evidenceDir = path.join(this.storageDir, 'evidence');
    fs.mkdirSync(evidenceDir, { recursive: true });
    const screenshotPath = path.join(evidenceDir, `${jobId}_${Date.now()}.png`);
    await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => {});
    return {
      finalUrl: page.url(),
      confirmationText,
      screenshotPath: fs.existsSync(screenshotPath) ? screenshotPath : null,
      capturedAt: new Date().toISOString(),
      filledFieldsCount,
    };
  }
}
