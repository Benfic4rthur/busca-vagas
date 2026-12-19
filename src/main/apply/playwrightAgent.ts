import fs from 'node:fs';
import path from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright-core';
import type {
  ApplicationEvidence,
  ApplicationRecord,
  JobRecord,
  OperationMode,
  PlatformId,
  ProfessionalProfile,
} from '../../shared/types';
import { isSafeHttpUrl } from '../../shared/security';
import type { AppRepositories } from '../db/repositories';
import { ApplicationContentGenerator } from './contentGenerator';
import {
  detectBlockingIntervention,
  inspectApplicationPage,
  type InspectedField,
} from './domInspector';

export interface ApplyExecutionResult {
  application: ApplicationRecord;
  needsIntervention: boolean;
  interventionTitle?: string;
}

/**
 * Playwright-based application agent:
 * - Uses structured DOM + accessibility tree inspection (never blind pixel coordinates)
 * - Runs in background without taking over global mouse/keyboard
 * - Reuses persistent authenticated browser profiles per platform
 * - Respects Manual / Assisted (approval gate before submit) / Autonomous modes
 * - Verifies actual submission confirmation & records visual + URL evidence
 */
export class PlaywrightApplicationAgent {
  constructor(
    private readonly repos: AppRepositories,
    private readonly contentGenerator: ApplicationContentGenerator,
    private readonly storageDir: string
  ) {}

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
        return await chromium.launchPersistentContext(profileDir, {
          ...commonOpts,
          ...(channel ? { channel } : {}),
        });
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
   * Executes preparation (and submission if approved or authorized autonomous mode).
   */
  async runApplication(params: {
    job: JobRecord;
    profile: ProfessionalProfile;
    mode: OperationMode;
    submitApproved: boolean;
    headless?: boolean;
  }): Promise<ApplyExecutionResult> {
    const { job, profile, mode, submitApproved } = params;

    // Duplicate application protection
    const existing = this.repos.getApplicationByJobId(job.id);
    if (existing?.status === 'confirmed') {
      this.repos.addLog(
        'info',
        'apply',
        `Candidatura duplicada evitada para "${job.title}" @ ${job.company}.`,
        { platform: job.platform }
      );
      return { application: existing, needsIntervention: false };
    }

    const targetUrl = job.applyUrl || job.url;
    if (!isSafeHttpUrl(targetUrl)) {
      throw new Error(`URL de candidatura inválida ou bloqueada: ${targetUrl}`);
    }

    const settings = this.repos.getSettings();
    const platformMeta = this.repos.getPlatform(job.platform);
    const canAutoSubmit =
      submitApproved ||
      (mode === 'autonomous' &&
        Boolean(platformMeta?.config.allowAutonomous) &&
        platformMeta?.config.capabilityStatus === 'active');

    // Generate cover letter & tailored resume once
    const coverLetter =
      existing?.coverLetter ?? (await this.contentGenerator.generateCoverLetter(job, profile));
    const tailoredResumePath =
      existing?.tailoredResumePath && fs.existsSync(existing.tailoredResumePath)
        ? existing.tailoredResumePath
        : this.contentGenerator.generateTailoredResumeFile(job, profile);

    let appRecord = this.repos.createOrUpdateApplication({
      job,
      mode,
      status: 'preparing',
      coverLetter,
      tailoredResumePath,
    });
    this.repos.updateJobStatus(job.id, 'applying');

    const headless = params.headless ?? settings.headlessBrowser;
    const context = await this.launchPersistentContext(job.platform, headless);
    const page = context.pages()[0] || (await context.newPage());

    try {
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(600);

      const filledFields: Record<string, string> = { ...(existing?.filledFields ?? {}) };
      const visitedSignatures = new Set<string>();
      const maxSteps = 8;

      for (let step = 0; step < maxSteps; step++) {
        const inspection = await inspectApplicationPage(page);

        // Already confirmed?
        if (inspection.confirmationText) {
          const evidence = await this.captureEvidence(page, job.id, inspection.confirmationText, Object.keys(filledFields).length);
          appRecord = this.repos.createOrUpdateApplication({
            job,
            mode,
            status: 'confirmed',
            filledFields,
            evidence,
            errorMessage: null,
            submittedAt: new Date().toISOString(),
          });
          this.repos.updateJobStatus(job.id, 'applied');
          return { application: appRecord, needsIntervention: false };
        }

        // Check CAPTCHA, login wall, technical test, behavioral assessment, legal consent
        const blocker = detectBlockingIntervention(inspection);
        if (blocker) {
          this.repos.createIntervention({
            jobId: job.id,
            applicationId: appRecord.id,
            platform: job.platform,
            reason: blocker.reason,
            title: blocker.title,
            question: blocker.question,
            pageUrl: inspection.url,
          });
          const evidence = await this.captureEvidence(page, job.id, null, Object.keys(filledFields).length);
          appRecord = this.repos.createOrUpdateApplication({
            job,
            mode,
            status: 'awaiting_intervention',
            filledFields,
            evidence,
            errorMessage: blocker.title,
          });
          this.repos.updateJobStatus(job.id, 'awaiting_intervention');
          this.repos.addLog('warn', 'apply', `${blocker.title} em "${job.title}".`, {
            platform: job.platform,
          });
          return { application: appRecord, needsIntervention: true, interventionTitle: blocker.title };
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
          if (field.isSensitiveLegal) {
            if (field.required) unresolvedRequired.push(field);
            continue;
          }

          const fieldKey = field.label || field.name || field.placeholder || field.id;
          if (field.type === 'file') {
            const resumeToAttach =
              profile.resumeFilePath && fs.existsSync(profile.resumeFilePath)
                ? profile.resumeFilePath
                : tailoredResumePath;
            if (resumeToAttach && fs.existsSync(resumeToAttach)) {
              await page.locator(field.selector).first().setInputFiles(resumeToAttach);
              filledFields[fieldKey || 'curriculo'] = path.basename(resumeToAttach);
              stepMappings[field.selector] = 'file:resume';
            }
            continue;
          }

          if (field.type === 'checkbox') {
            continue;
          }

          if (field.value && field.value.trim().length > 0 && field.tag !== 'select') {
            filledFields[fieldKey] = field.value;
            continue;
          }

          const resolved = await this.resolveFieldValue(
            field,
            profile,
            job,
            coverLetter,
            knownMappings[field.selector]
          );

          if (!resolved) {
            if (field.required) unresolvedRequired.push(field);
            continue;
          }

          if (field.tag === 'select') {
            const matchedOption = field.options.find(
              (o) =>
                o.value.toLowerCase() === resolved.toLowerCase() ||
                o.text.toLowerCase().includes(resolved.toLowerCase())
            );
            if (matchedOption) {
              await page.locator(field.selector).first().selectOption(matchedOption.value);
              filledFields[fieldKey] = matchedOption.text || matchedOption.value;
              stepMappings[field.selector] = fieldKey;
            } else if (field.required) {
              unresolvedRequired.push(field);
            }
          } else {
            await page.locator(field.selector).first().fill(resolved);
            filledFields[fieldKey] = resolved;
            stepMappings[field.selector] = fieldKey;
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
          const qText = firstMissing.label || firstMissing.name || 'Campo obrigatório desconhecido';
          this.repos.createIntervention({
            jobId: job.id,
            applicationId: appRecord.id,
            platform: job.platform,
            reason: firstMissing.isSensitiveLegal ? 'legal_consent' : 'unknown_question',
            title: 'Informação necessária para preencher formulário',
            question: qText,
            fieldSelector: firstMissing.selector,
            pageUrl: inspection.url,
          });
          const evidence = await this.captureEvidence(page, job.id, null, Object.keys(filledFields).length);
          appRecord = this.repos.createOrUpdateApplication({
            job,
            mode,
            status: 'awaiting_intervention',
            filledFields,
            evidence,
            errorMessage: `Aguardando resposta para: ${qText}`,
          });
          this.repos.updateJobStatus(job.id, 'awaiting_intervention');
          return {
            application: appRecord,
            needsIntervention: true,
            interventionTitle: `Pergunta pendente: ${qText}`,
          };
        }

        // Next step button vs final submit button
        const nextBtn = inspection.buttons.find((b) => b.role === 'next');
        const submitBtn = inspection.buttons.find((b) => b.role === 'submit');

        if (nextBtn && !submitBtn) {
          await page.locator(nextBtn.selector).first().click({ timeout: 10000 });
          await page.waitForTimeout(500);
          continue;
        }

        // Final submit gate: in Assisted mode (without explicit approval), STOP before submitting!
        if (!canAutoSubmit) {
          const evidence = await this.captureEvidence(page, job.id, null, Object.keys(filledFields).length);
          appRecord = this.repos.createOrUpdateApplication({
            job,
            mode,
            status: 'awaiting_approval',
            filledFields,
            evidence,
            errorMessage: null,
          });
          this.repos.updateJobStatus(job.id, 'awaiting_approval');
          this.repos.addLog(
            'decision',
            'apply',
            `Formulário preenchido para "${job.title}" @ ${job.company} (${Object.keys(filledFields).length} campos). Aguardando aprovação do usuário para envio.`,
            { platform: job.platform }
          );
          return { application: appRecord, needsIntervention: false };
        }

        // Approved or authorized Autonomous submission
        if (!submitBtn) {
          throw new Error('Botão de envio final não identificado com segurança no formulário.');
        }

        this.repos.createOrUpdateApplication({
          job,
          mode,
          status: 'submitting',
          filledFields,
        });

        await page.locator(submitBtn.selector).first().click({ timeout: 15000 });
        await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
        await page.waitForTimeout(800);

        const postInspection = await inspectApplicationPage(page);
        if (postInspection.validationErrors.length > 0 && !postInspection.confirmationText) {
          throw new Error(
            `Erros de validação reportados pela plataforma: ${postInspection.validationErrors.join('; ')}`
          );
        }

        // Never consider confirmed without clear platform confirmation evidence
        if (!postInspection.confirmationText) {
          const evidence = await this.captureEvidence(page, job.id, null, Object.keys(filledFields).length);
          appRecord = this.repos.createOrUpdateApplication({
            job,
            mode,
            status: 'failed',
            filledFields,
            evidence,
            errorMessage:
              'Envio clicado, mas a plataforma não exibiu evidência conclusiva de confirmação da candidatura.',
          });
          this.repos.updateJobStatus(job.id, 'failed');
          return { application: appRecord, needsIntervention: false };
        }

        const evidence = await this.captureEvidence(
          page,
          job.id,
          postInspection.confirmationText,
          Object.keys(filledFields).length
        );
        appRecord = this.repos.createOrUpdateApplication({
          job,
          mode,
          status: 'confirmed',
          filledFields,
          evidence,
          errorMessage: null,
          submittedAt: new Date().toISOString(),
        });
        this.repos.updateJobStatus(job.id, 'applied');
        this.repos.addLog(
          'decision',
          'apply',
          `Candidatura confirmada para "${job.title}" @ ${job.company}. Evidência: "${postInspection.confirmationText}".`,
          { platform: job.platform, details: { finalUrl: evidence.finalUrl } }
        );
        return { application: appRecord, needsIntervention: false };
      }

      throw new Error('Não foi possível localizar um formulário de candidatura interativo na página.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const evidence = await this.captureEvidence(page, job.id, null, 0).catch(() => null);
      appRecord = this.repos.createOrUpdateApplication({
        job,
        mode,
        status: 'failed',
        evidence,
        errorMessage: msg,
      });
      this.repos.updateJobStatus(job.id, 'failed');
      this.repos.addLog('error', 'apply', `Falha na candidatura "${job.title}": ${msg}`, {
        platform: job.platform,
      });
      return { application: appRecord, needsIntervention: false };
    } finally {
      await context.close().catch(() => {});
    }
  }

  private async resolveFieldValue(
    field: InspectedField,
    profile: ProfessionalProfile,
    job: JobRecord,
    coverLetter: string,
    hintedLabel?: string
  ): Promise<string | null> {
    const descriptor = `${hintedLabel ?? ''} ${field.label} ${field.name} ${field.placeholder}`.trim();
    if (/(carta de apresenta[çc][ãa]o|cover letter|sobre voc[êe]|mensagem ao recrutador|por que deseja)/i.test(descriptor)) {
      return coverLetter;
    }
    if (field.type === 'email' && profile.email) return profile.email;
    if (field.type === 'tel' && profile.phone) return profile.phone;

    if (field.label.trim()) {
      const byLabel = await this.contentGenerator.answerCustomQuestion(field.label.trim(), profile, job);
      if (byLabel?.answer) return byLabel.answer;
    }

    const resolved = await this.contentGenerator.answerCustomQuestion(descriptor, profile, job);
    return resolved?.answer ?? null;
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
