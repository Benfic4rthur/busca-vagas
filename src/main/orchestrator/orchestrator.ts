import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type {
  ActivityLogRecord,
  AgentRunState,
  AgentRuntimeStatus,
  ApplicationRecord,
  PlatformId,
  PurgeResult,
} from '../../shared/types';
import type { AppRepositories } from '../db/repositories';
import type { GroqManager } from '../groq/manager';
import { createDefaultAdapterRegistry } from '../jobs/adapters/registry';
import { deduplicateDiscoveredJobs } from '../jobs/deduplicator';
import { expandSearchTerms } from '../jobs/queryExpander';
import { CompatibilityAnalyzer } from '../matching/compatibilityAnalyzer';
import { evaluateDeterministicCriteria } from '../matching/deterministicFilter';
import { ProfileService } from '../profile/profileService';
import { computeProfileApprovalHash } from '../apply/approvalGuard';
import { ApplicationContentGenerator } from '../apply/contentGenerator';
import {
  PlaywrightApplicationAgent,
  type ApplyExecutionResult,
} from '../apply/playwrightAgent';
import { DailyApplicationLimitError, PersistentTaskQueue } from './taskQueue';

export interface NotificationEvent {
  title: string;
  body: string;
}

/**
 * Central orchestrator coordinating continuous job search, deterministic pre-filtering,
 * Groq compatibility analysis, Playwright assisted/autonomous application,
 * daily limits, quota-aware scheduling, and live status broadcasts.
 */
export class JobAgentOrchestrator extends EventEmitter {
  readonly profileService: ProfileService;
  readonly compatibilityAnalyzer: CompatibilityAnalyzer;
  readonly contentGenerator: ApplicationContentGenerator;
  readonly playwrightAgent: PlaywrightApplicationAgent;
  readonly taskQueue: PersistentTaskQueue;
  private readonly adapterRegistry = createDefaultAdapterRegistry();

  private runState: AgentRunState = 'idle';
  private currentPlatform: PlatformId | null = null;
  private currentAction = 'Aguardando início';
  private lastCycleAt: string | null = null;
  private todayAnalyzed = 0;
  private schedulerTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly repos: AppRepositories,
    private readonly groq: GroqManager,
    private readonly storageDir: string,
    private readonly fetchImpl: typeof fetch = fetch
  ) {
    super();
    this.profileService = new ProfileService(repos, groq, storageDir);
    this.compatibilityAnalyzer = new CompatibilityAnalyzer(repos, groq, this.profileService);
    this.contentGenerator = new ApplicationContentGenerator(
      repos,
      groq,
      this.profileService,
      storageDir
    );
    this.playwrightAgent = new PlaywrightApplicationAgent(
      repos,
      this.contentGenerator,
      storageDir
    );
    this.taskQueue = new PersistentTaskQueue(repos, () => this.emitStatus());

    this.registerTaskHandlers();
    this.taskQueue.recoverOnStartup();

    // One-time local reprocess of resumes imported by older versions (fills sections that the
    // old single truncated AI call dropped). Never blocks startup; manual data is preserved.
    try {
      this.profileService.reprocessStoredResumeOnce();
    } catch (err) {
      this.repos.addLog(
        'warn',
        'profile',
        `Não foi possível reprocessar o currículo salvo: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private registerTaskHandlers(): void {
    this.taskQueue.registerHandler('search_jobs', async () => {
      await this.executeSearchCycle();
    });

    this.taskQueue.registerHandler('analyze_job', async (task) => {
      const jobId = String(task.payload.jobId ?? '');
      if (!jobId) return;
      await this.analyzeSingleJob(jobId);
    });

    this.taskQueue.registerHandler('prepare_application', async (task) => {
      const jobId = String(task.payload.jobId ?? '');
      if (!jobId) return;
      if (this.repos.getSettings().operationMode === 'manual') {
        this.log(
          'decision',
          'apply',
          'Preparação automática ignorada: o aplicativo está no modo Manual.'
        );
        return;
      }
      await this.prepareApplication(jobId);
    });

    this.taskQueue.registerHandler('submit_application', async (task) => {
      const jobId = String(task.payload.jobId ?? '');
      const approvalToken = String(task.payload.approvalToken ?? '');
      if (!jobId || !approvalToken) {
        throw new Error('Tarefa de envio aprovado inválida: jobId ou approvalToken ausente.');
      }
      await this.approveAndSubmitApplication(jobId, approvalToken);
    });

    this.taskQueue.registerHandler('autonomous_apply', async (task) => {
      const jobId = String(task.payload.jobId ?? '');
      if (!jobId) return;
      if (this.repos.getSettings().operationMode === 'manual') {
        this.log(
          'decision',
          'apply',
          'Candidatura autônoma ignorada: o aplicativo foi alterado para o modo Manual.'
        );
        return;
      }
      await this.executeAutonomousApplication(jobId);
    });
  }

  getStatus(): AgentRuntimeStatus {
    const q = this.taskQueue.getStats();
    let effectiveState = this.runState;
    if (this.runState === 'running' && q.pausedQuotaCount > 0 && q.runningCount === 0 && q.pendingCount === 0) {
      effectiveState = 'waiting_quota';
    }
    return {
      state: effectiveState,
      currentPlatform: this.currentPlatform,
      currentAction: this.currentAction,
      pendingTasks: q.pendingCount,
      runningTasks: q.runningCount,
      pausedQuotaTasks: q.pausedQuotaCount,
      deferredDailyLimitTasks: q.deferredDailyLimitCount,
      nextQuotaResumeAt: q.nextQuotaResumeAt,
      todayApplications: this.repos.countTodayApplications(),
      todayAnalyzed: this.todayAnalyzed,
      lastCycleAt: this.lastCycleAt,
    };
  }

  private emitStatus(): void {
    this.emit('status', this.getStatus());
  }

  private emitDataUpdated(): void {
    this.emit('data-updated');
  }

  private emitNotification(title: string, body: string): void {
    if (this.repos.getSettings().notificationsEnabled) {
      this.emit('notify', { title, body } satisfies NotificationEvent);
    }
  }

  private log(
    level: ActivityLogRecord['level'],
    module: string,
    message: string,
    platform: PlatformId | null = null
  ): void {
    const record = this.repos.addLog(level, module, message, { platform });
    this.emit('log', record);
  }

  start(): AgentRuntimeStatus {
    if (this.runState === 'running') return this.getStatus();
    this.runState = 'running';
    this.currentAction = 'Agente em execução contínua';
    this.taskQueue.start(2500);

    const settings = this.repos.getSettings();
    const intervalMs = Math.max(5, settings.searchIntervalMinutes) * 60_000;
    if (this.schedulerTimer) clearInterval(this.schedulerTimer);
    this.schedulerTimer = setInterval(() => {
      if (this.runState === 'running') {
        this.taskQueue.enqueue('search_jobs', { trigger: 'scheduled' });
      }
    }, intervalMs);

    // Trigger an immediate search cycle on start
    this.taskQueue.enqueue('search_jobs', { trigger: 'manual_start' });
    this.log('info', 'orchestrator', `Agente iniciado no modo "${settings.operationMode}".`);
    this.emitStatus();
    return this.getStatus();
  }

  pause(): AgentRuntimeStatus {
    this.runState = 'paused';
    this.currentAction = 'Execução pausada pelo usuário';
    this.taskQueue.pause();
    this.log('info', 'orchestrator', 'Agente pausado pelo usuário.');
    this.emitStatus();
    return this.getStatus();
  }

  stop(): AgentRuntimeStatus {
    this.runState = 'idle';
    this.currentPlatform = null;
    this.currentAction = 'Parado';
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    this.taskQueue.stop();
    this.log('info', 'orchestrator', 'Execução interrompida pelo usuário.');
    this.emitStatus();
    return this.getStatus();
  }

  /**
   * Stops scheduling, closes any active Playwright browser contexts, and waits
   * for in-flight tasks to settle cleanly (used during app shutdown and full data purge).
   */
  async stopAndDrain(timeoutMs = 8000): Promise<boolean> {
    this.runState = 'stopping';
    this.currentAction = 'Encerrando tarefas em execução...';
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    this.taskQueue.stop();
    this.emitStatus();

    await this.playwrightAgent.closeAllActiveContexts();
    const drained = await this.taskQueue.waitUntilIdle(timeoutMs);

    this.runState = 'idle';
    this.currentPlatform = null;
    this.currentAction = 'Parado';
    this.emitStatus();
    return drained;
  }

  resumeQuotaPausedTasks(): number {
    const resumed = this.taskQueue.resumeQuotaPausedTasks();
    this.emitStatus();
    this.emitDataUpdated();
    return resumed;
  }

  /**
   * Completely removes local personal data:
   * - Stops active tasks and closes open browser sessions
   * - Clears all SQLite tables including platform auth tokens, Groq keys, profile, jobs, logs
   * - Deletes imported resumes, tailored resumes, screenshots/evidence, browser profiles, and fallback key file
   * Reports any partial deletion failures explicitly to the caller/user.
   */
  async purgeAllLocalData(
    removePathFn: (targetPath: string) => void = (p) =>
      fs.rmSync(p, { recursive: true, force: true })
  ): Promise<PurgeResult> {
    const removedItems: string[] = [];
    const failedItems: Array<{ target: string; error: string }> = [];

    const drained = await this.stopAndDrain(8000);
    if (!drained) {
      failedItems.push({
        target: 'tarefas_ativas',
        error: 'Algumas tarefas não finalizaram dentro do tempo limite de encerramento.',
      });
    } else {
      removedItems.push('tarefas_e_navegadores_encerrados');
    }

    try {
      this.repos.purgeAllUserData();
      removedItems.push('banco_sqlite_e_credenciais');
    } catch (err) {
      failedItems.push({
        target: 'banco_sqlite',
        error: err instanceof Error ? err.message : String(err),
      });
    }

    const diskTargets: Array<{ label: string; fullPath: string }> = [
      { label: 'curriculos_importados', fullPath: path.join(this.storageDir, 'resumes') },
      { label: 'curriculos_adaptados', fullPath: path.join(this.storageDir, 'tailored-resumes') },
      { label: 'evidencias_candidaturas', fullPath: path.join(this.storageDir, 'evidence') },
      { label: 'sessoes_autenticadas_navegador', fullPath: path.join(this.storageDir, 'browser-profiles') },
      { label: 'chave_fallback_local', fullPath: path.join(this.storageDir, '.local-vault.key') },
    ];

    for (const target of diskTargets) {
      if (!fs.existsSync(target.fullPath)) continue;
      try {
        removePathFn(target.fullPath);
        if (fs.existsSync(target.fullPath)) {
          failedItems.push({
            target: target.label,
            error: 'Arquivo ou diretório permaneceu no disco após tentativa de remoção.',
          });
        } else {
          removedItems.push(target.label);
        }
      } catch (err) {
        failedItems.push({
          target: target.label,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    this.todayAnalyzed = 0;
    this.lastCycleAt = null;
    this.emitStatus();
    this.emitDataUpdated();

    const partial = failedItems.length > 0;
    const message = partial
      ? `Exclusão parcial concluída: ${failedItems.length} item(ns) não puderam ser removidos (${failedItems
          .map((f) => `${f.target}: ${f.error}`)
          .join('; ')}). Feche outros processos e tente novamente.`
      : 'Todos os dados pessoais, tokens de plataformas, chaves Groq, currículos, evidências e sessões autenticadas foram excluídos com sucesso.';

    return {
      ok: !partial,
      partial,
      removedItems,
      failedItems,
      message,
    };
  }

  triggerSearchNow(): void {
    this.taskQueue.enqueue('search_jobs', { trigger: 'on_demand' });
    if (this.runState !== 'running') {
      void this.taskQueue.processNextOnce();
    }
  }

  async executeSearchCycle(): Promise<{ discovered: number; inserted: number; filteredOut: number }> {
    const profile = this.repos.getProfile();
    const settings = this.repos.getSettings();
    const platforms = this.repos.listPlatforms().filter((p) => p.enabled);

    this.currentAction = 'Expandindo estratégia de busca';
    this.emitStatus();

    const terms = await expandSearchTerms(profile, this.groq);
    this.log('decision', 'search', `Termos de busca preparados: ${terms.join(', ')}.`);

    const allDiscovered = [];
    for (const platConfig of platforms) {
      if (this.runState === 'paused') break;
      const adapter = this.adapterRegistry.get(platConfig.id);
      if (!adapter) continue;

      this.currentPlatform = platConfig.id;
      this.currentAction = `Buscando vagas em ${platConfig.name}`;
      this.emitStatus();

      const fullCfg = this.repos.getPlatform(platConfig.id);
      const res = await adapter.search(
        {
          terms,
          locations: profile.desiredLocations,
          workModes: profile.workModes,
          maxResults: platConfig.maxResultsPerRun,
        },
        {
          config: platConfig,
          authToken: fullCfg?.authToken ?? null,
          fetchImpl: this.fetchImpl,
        }
      );

      for (const warn of res.warnings) {
        this.log('warn', 'search', warn, platConfig.id);
      }
      this.log(
        'info',
        'search',
        `${platConfig.name}: ${res.jobs.length} vaga(s) retornada(s).`,
        platConfig.id
      );
      allDiscovered.push(...res.jobs);
    }

    const unique = deduplicateDiscoveredJobs(allDiscovered);
    let inserted = 0;
    let filteredOut = 0;
    let queuedForAnalysis = 0;

    for (const item of unique) {
      const filter = evaluateDeterministicCriteria(item, profile);
      const initialStatus = filter.expired
        ? 'expired'
        : filter.passed
          ? 'new'
          : 'filtered_out';

      const upserted = this.repos.upsertJob({
        ...item,
        status: initialStatus,
        discardReason: filter.passed ? null : filter.reason,
        score: null,
        analysis: null,
      });

      if (upserted.inserted) {
        inserted++;
        if (!filter.passed) {
          filteredOut++;
        } else if (
          queuedForAnalysis < settings.maxJobsAnalyzedPerRun &&
          this.groq.hasAnyConfiguredKey()
        ) {
          this.taskQueue.enqueue('analyze_job', { jobId: upserted.record.id });
          queuedForAnalysis++;
        }
      }
    }

    this.currentPlatform = null;
    this.lastCycleAt = new Date().toISOString();
    this.currentAction = `Ciclo concluído (${inserted} novas vagas, ${filteredOut} filtradas)`;
    this.emitStatus();
    this.emitDataUpdated();

    if (inserted > 0) {
      this.emitNotification(
        'Busca Vagas — Novas oportunidades',
        `${inserted} novas vagas encontradas (${queuedForAnalysis} enviadas para análise de compatibilidade).`
      );
    }

    return { discovered: unique.length, inserted, filteredOut };
  }

  async analyzeSingleJob(jobId: string): Promise<void> {
    const job = this.repos.getJobById(jobId);
    if (!job) return;
    const profile = this.repos.getProfile();
    const settings = this.repos.getSettings();

    this.currentPlatform = job.platform;
    this.currentAction = `Analisando compatibilidade: ${job.title}`;
    this.emitStatus();

    const analysis = await this.compatibilityAnalyzer.analyzeJob(job, profile);
    this.todayAnalyzed++;

    const meetsMinScore = analysis.score >= settings.minCompatibilityScore;
    const nextStatus = meetsMinScore ? 'analyzed' : 'discarded';
    this.repos.saveJobAnalysis(job.id, analysis, nextStatus);
    if (!meetsMinScore) {
      this.repos.updateJobStatus(
        job.id,
        'discarded',
        `Compatibilidade ${analysis.score}/100 abaixo do mínimo configurado (${settings.minCompatibilityScore}).`
      );
    }

    this.log(
      'decision',
      'matching',
      `Vaga "${job.title}" @ ${job.company} pontuada em ${analysis.score}/100 (${analysis.modelUsed}).`,
      job.platform
    );

    if (meetsMinScore && settings.operationMode !== 'manual') {
      const platformMeta = this.repos.getPlatform(job.platform);
      const canRunAutonomous =
        settings.operationMode === 'autonomous' &&
        Boolean(platformMeta?.config.allowAutonomous) &&
        platformMeta?.config.capabilityStatus === 'active';

      this.repos.updateJobStatus(job.id, 'queued_apply');
      if (canRunAutonomous) {
        this.taskQueue.enqueue('autonomous_apply', { jobId: job.id });
      } else {
        this.taskQueue.enqueue('prepare_application', { jobId: job.id });
      }
    }

    this.currentPlatform = null;
    this.currentAction = 'Análise concluída';
    this.emitStatus();
    this.emitDataUpdated();
  }

  private notifyApplicationResult(jobTitle: string, company: string, result: ApplyExecutionResult): void {
    if (result.application.status === 'submission_pending_verification') {
      this.emitNotification(
        'Busca Vagas — Verificação manual necessária',
        `Envio acionado para ${jobTitle} (${company}) sem confirmação conclusiva. Verifique antes de tentar novamente.`
      );
    } else if (result.needsIntervention) {
      this.emitNotification(
        'Busca Vagas — Intervenção necessária',
        `${result.interventionTitle ?? 'Ação humana necessária'} em ${jobTitle} (${company}).`
      );
    } else if (result.application.status === 'awaiting_approval') {
      this.emitNotification(
        'Busca Vagas — Pronta para aprovação',
        `Candidatura para ${jobTitle} (${company}) preenchida e aguardando sua confirmação.`
      );
    } else if (result.application.status === 'confirmed') {
      this.emitNotification(
        'Busca Vagas — Candidatura confirmada',
        `Sua candidatura para ${jobTitle} na ${company} foi confirmada pela plataforma.`
      );
    }
  }

  /**
   * Explicitly prepares an application form without EVER submitting it
   * (even when operationMode === 'autonomous'). Forbidden in 'manual' mode.
   */
  async prepareApplication(
    jobId: string,
    options?: { headless?: boolean }
  ): Promise<ApplyExecutionResult> {
    const job = this.repos.getJobById(jobId);
    if (!job) throw new Error('Vaga não encontrada.');
    const profile = this.repos.getProfile();
    const settings = this.repos.getSettings();

    if (settings.operationMode === 'manual') {
      throw new Error(
        'Preenchimento automatizado bloqueado no modo Manual. Altere para Assistido ou Autônomo ou candidate-se manualmente pela URL da vaga.'
      );
    }

    this.currentPlatform = job.platform;
    this.currentAction = `Preparando candidatura: ${job.title}`;
    this.emitStatus();

    try {
      const result = await this.playwrightAgent.runApplication({
        job,
        profile,
        mode: settings.operationMode,
        intent: 'prepare',
        headless: options?.headless,
      });
      this.notifyApplicationResult(job.title, job.company, result);
      return result;
    } finally {
      this.currentPlatform = null;
      this.currentAction = 'Aguardando próxima tarefa';
      this.emitStatus();
      this.emitDataUpdated();
    }
  }

  /**
   * Validates main-process authorization, single-use approval token, profile/form integrity,
   * operational mode, and atomic daily capacity before submitting an approved application.
   */
  async approveAndSubmitApplication(
    jobId: string,
    approvalToken: string,
    options?: { headless?: boolean }
  ): Promise<ApplyExecutionResult> {
    const job = this.repos.getJobById(jobId);
    if (!job) throw new Error('Vaga não encontrada.');
    const profile = this.repos.getProfile();
    const settings = this.repos.getSettings();

    if (settings.operationMode === 'manual') {
      throw new Error(
        'Envio automatizado bloqueado no modo Manual. Altere para o modo Assistido ou Autônomo para autorizar o envio.'
      );
    }

    const existing = this.repos.getApplicationByJobId(jobId);
    if (!existing) {
      throw new Error('Nenhuma candidatura preparada foi encontrada para esta vaga.');
    }
    if (existing.status === 'confirmed') {
      throw new Error('Esta candidatura já foi confirmada anteriormente.');
    }
    if (existing.status === 'submission_pending_verification') {
      throw new Error(
        'Envio anterior está pendente de verificação humana. Confirme o status antes de qualquer nova ação.'
      );
    }
    if (existing.status !== 'awaiting_approval') {
      throw new Error(
        `Aprovação rejeitada: a candidatura não está em estado awaiting_approval (status atual: ${existing.status}).`
      );
    }
    if (!existing.approvalToken || existing.approvalToken !== approvalToken || existing.approvalUsedAt) {
      throw new Error(
        'Autorização de envio inválida, expirada ou já utilizada. Prepare a candidatura novamente.'
      );
    }

    const currentProfileHash = computeProfileApprovalHash(profile);
    if (!existing.approvalProfileHash || existing.approvalProfileHash !== currentProfileHash) {
      const msg =
        'Aprovação invalidada: o perfil profissional foi alterado após a preparação. Prepare a candidatura novamente para revisar.';
      this.repos.invalidateApplicationApproval(existing.id, msg);
      this.emitDataUpdated();
      throw new Error(msg);
    }

    // Reserve daily capacity atomically BEFORE consuming approval token so hitting the daily limit
    // preserves the approval cleanly (or defers cleanly in the queue).
    const reservation = this.repos.tryReserveDailyApplicationSlot(
      job.id,
      settings.maxApplicationsPerDay
    );
    if (!reservation.reserved || !reservation.reservationId) {
      if (reservation.alreadyInFlight) {
        throw new Error('Já existe um envio em andamento para esta vaga.');
      }
      const limitMsg = `Limite diário de candidaturas (${settings.maxApplicationsPerDay}) atingido para hoje. Próxima janela disponível em ${reservation.nextAvailableAt}.`;
      this.log('warn', 'apply', limitMsg, job.platform);
      throw new DailyApplicationLimitError(limitMsg, reservation.nextAvailableAt);
    }

    const consumed = this.repos.consumeApplicationApproval({
      jobId: job.id,
      approvalToken,
      expectedProfileHash: currentProfileHash,
    });
    if (!consumed.ok) {
      this.repos.finalizeDailyApplicationSlot(reservation.reservationId, 'released');
      this.emitDataUpdated();
      throw new Error(consumed.reason);
    }

    this.currentPlatform = job.platform;
    this.currentAction = `Enviando candidatura aprovada: ${job.title}`;
    this.emitStatus();

    let slotFinalized = false;
    try {
      const result = await this.playwrightAgent.runApplication({
        job,
        profile,
        mode: settings.operationMode,
        intent: 'submit_approved',
        expectedProfileHash: consumed.expectedProfileHash,
        expectedFormHash: consumed.expectedFormHash,
        headless: options?.headless,
      });
      this.repos.finalizeDailyApplicationSlot(
        reservation.reservationId,
        result.submitClicked ? 'consumed' : 'released'
      );
      slotFinalized = true;
      this.notifyApplicationResult(job.title, job.company, result);
      return result;
    } finally {
      if (!slotFinalized) {
        this.repos.finalizeDailyApplicationSlot(reservation.reservationId, 'released');
      }
      this.currentPlatform = null;
      this.currentAction = 'Aguardando próxima tarefa';
      this.emitStatus();
      this.emitDataUpdated();
    }
  }

  /**
   * Executes an autonomous application flow.
   * Respects mode changes (blocks manual, downgrades assisted or restricted platforms to prepare),
   * blocks uncertain/duplicate jobs, and atomically reserves daily capacity (deferring cleanly on limit).
   */
  async executeAutonomousApplication(
    jobId: string,
    options?: { headless?: boolean }
  ): Promise<ApplyExecutionResult> {
    const job = this.repos.getJobById(jobId);
    if (!job) throw new Error('Vaga não encontrada.');
    const profile = this.repos.getProfile();
    const settings = this.repos.getSettings();

    if (settings.operationMode === 'manual') {
      throw new Error(
        'Execução autônoma bloqueada no modo Manual.'
      );
    }

    const platformMeta = this.repos.getPlatform(job.platform);
    const canSubmitAutonomously =
      settings.operationMode === 'autonomous' &&
      Boolean(platformMeta?.config.allowAutonomous) &&
      platformMeta?.config.capabilityStatus === 'active';

    if (!canSubmitAutonomously) {
      this.log(
        'decision',
        'apply',
        `Modo ou plataforma não autorizam envio autônomo para "${job.title}". Convertido para preparação assistida (aguardará aprovação).`,
        job.platform
      );
      return this.prepareApplication(jobId, options);
    }

    // Check confirmed / pending verification before reserving daily slot
    const existing = this.repos.getApplicationByJobId(job.id);
    if (
      existing &&
      (existing.status === 'confirmed' || existing.status === 'submission_pending_verification')
    ) {
      return this.playwrightAgent.runApplication({
        job,
        profile,
        mode: settings.operationMode,
        intent: 'autonomous_apply',
        headless: options?.headless,
      });
    }

    const reservation = this.repos.tryReserveDailyApplicationSlot(
      job.id,
      settings.maxApplicationsPerDay
    );
    if (!reservation.reserved || !reservation.reservationId) {
      if (reservation.alreadyInFlight) {
        throw new Error('Já existe um envio em andamento para esta vaga.');
      }
      const limitMsg = `Limite diário de candidaturas (${settings.maxApplicationsPerDay}) atingido para hoje. Execução autônoma adiada para ${reservation.nextAvailableAt}.`;
      this.log('warn', 'apply', limitMsg, job.platform);
      throw new DailyApplicationLimitError(limitMsg, reservation.nextAvailableAt);
    }

    this.currentPlatform = job.platform;
    this.currentAction = `Executando candidatura autônoma: ${job.title}`;
    this.emitStatus();

    let slotFinalized = false;
    try {
      const result = await this.playwrightAgent.runApplication({
        job,
        profile,
        mode: settings.operationMode,
        intent: 'autonomous_apply',
        headless: options?.headless,
      });
      this.repos.finalizeDailyApplicationSlot(
        reservation.reservationId,
        result.submitClicked ? 'consumed' : 'released'
      );
      slotFinalized = true;
      this.notifyApplicationResult(job.title, job.company, result);
      return result;
    } finally {
      if (!slotFinalized) {
        this.repos.finalizeDailyApplicationSlot(reservation.reservationId, 'released');
      }
      this.currentPlatform = null;
      this.currentAction = 'Aguardando próxima tarefa';
      this.emitStatus();
      this.emitDataUpdated();
    }
  }

  /**
   * Explicitly records a human verification verdict for an inconclusive submission.
   */
  verifySubmission(
    applicationId: string,
    verdict: 'confirmed' | 'not_submitted',
    note?: string
  ): ApplicationRecord {
    const updated = this.repos.resolveSubmissionVerification(applicationId, verdict, note);
    if (!updated) {
      throw new Error(
        'Candidatura não encontrada ou não está aguardando verificação manual de envio.'
      );
    }
    this.log(
      'decision',
      'apply',
      verdict === 'confirmed'
        ? `Verificação humana confirmou a candidatura "${updated.jobTitle}" @ ${updated.company}.`
        : `Verificação humana marcou "${updated.jobTitle}" @ ${updated.company} como não registrada (reenvio manual liberado).`,
      updated.platform
    );
    this.emitStatus();
    this.emitDataUpdated();
    return updated;
  }
}
