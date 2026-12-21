import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { isSafeHttpUrl } from '../../shared/security';
import type {
  ActivityLogRecord,
  AgentRunState,
  AgentRuntimeStatus,
  ApplicationRecord,
  InterventionReason,
  PlatformId,
  PurgeResult,
} from '../../shared/types';
import type { AppRepositories } from '../db/repositories';
import type { GroqManager } from '../groq/manager';
import { createDefaultAdapterRegistry } from '../jobs/adapters/registry';
import { computeJobFingerprint, deduplicateDiscoveredJobs, normalizeJobUrl } from '../jobs/deduplicator';
import { detectPlatformFromUrl } from '../jobs/platformFromUrl';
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
import { AgentChatService } from '../agent/chatService';
import { EmailMonitorService, type EmailSyncResult } from '../email/emailMonitor';

export interface NotificationEvent {
  title: string;
  body: string;
  navigateTo?: string;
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
  readonly chat: AgentChatService;
  readonly emailMonitor: EmailMonitorService;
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
    this.chat = new AgentChatService(repos, groq, this);
    this.emailMonitor = new EmailMonitorService(repos, undefined, ({ application, event }) => {
      this.emitNotification(
        `Busca Vagas — Atualização de ${application.company}`,
        `${application.jobTitle}: ${event.summary}`,
        'applications'
      );
      this.emitDataUpdated();
    });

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
    let effectiveAction = this.currentAction;
    if ((effectiveState === 'idle' || effectiveState === 'paused') && q.pendingCount > 0) {
      const stateWord = effectiveState === 'paused' ? 'pausado' : 'parado';
      effectiveAction = `${q.pendingCount} tarefa(s) na fila aguardando o agente sair do estado ${stateWord}`;
    }
    const today = this.repos.getTodayApplicationBreakdown();
    return {
      state: effectiveState,
      currentPlatform: this.currentPlatform,
      currentAction: effectiveAction,
      pendingTasks: q.pendingCount,
      runningTasks: q.runningCount,
      pausedQuotaTasks: q.pausedQuotaCount,
      deferredDailyLimitTasks: q.deferredDailyLimitCount,
      nextQuotaResumeAt: q.nextQuotaResumeAt,
      todayApplications: today.slots,
      todayConfirmedApplications: today.confirmed,
      todayPendingVerification: today.pendingVerification,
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

  private emitNotification(title: string, body: string, navigateTo?: string): void {
    if (this.repos.getSettings().notificationsEnabled) {
      this.emit('notify', { title, body, navigateTo } satisfies NotificationEvent);
    }
  }

  async syncEmailsNow(): Promise<EmailSyncResult> {
    const res = await this.emailMonitor.syncNow();
    if (res.updated > 0) this.emitDataUpdated();
    return res;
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

    const agentRules = this.repos.listAgentRules(true);
    const ruleExcludedTerms = agentRules
      .filter((r) => r.kind === 'exclude_keyword')
      .map((r) => String(r.payload.keyword ?? ''))
      .filter(Boolean);
    const terms = await expandSearchTerms(profile, this.groq, {
      cache: this.repos,
      excludedTerms: [...profile.excludedKeywords, ...ruleExcludedTerms],
    });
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
      const filter = evaluateDeterministicCriteria(item, profile, agentRules);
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
        }
      }
    }

    // Analysis backlog: every job that passed the local filter and was never analyzed is eligible,
    // including jobs left over from earlier cycles (previously they stayed 'new' forever once the
    // per-cycle cap was hit). Preferred jobs first, then oldest first.
    queuedForAnalysis = this.enqueueAnalysisBacklog(settings.maxJobsAnalyzedPerRun);
    const backlogLeft =
      this.repos.countJobsAwaitingAnalysis() - this.repos.listActiveTaskJobIds(['analyze_job']).size;
    if (backlogLeft > 0) {
      this.log(
        'info',
        'matching',
        `${backlogLeft} vaga(s) aguardam análise e entram nos próximos ciclos (limite de ${settings.maxJobsAnalyzedPerRun} por ciclo).`
      );
    }

    this.currentPlatform = null;
    this.lastCycleAt = new Date().toISOString();
    this.currentAction = `Ciclo concluído (${inserted} novas vagas, ${filteredOut} filtradas)`;
    this.emitStatus();
    this.emitDataUpdated();

    if (inserted > 0) {
      this.emitNotification(
        'Busca Vagas — Novas oportunidades',
        `${inserted} novas vagas encontradas (${queuedForAnalysis} enviadas para análise de compatibilidade).`,
        'applications:jobs'
      );
    }

    // Check authorized e-mail inbox for recruiter responses if enabled
    if (this.repos.getEmailMonitorConfig().enabled) {
      await this.emailMonitor.syncNow().catch(() => {});
    }

    return { discovered: unique.length, inserted, filteredOut };
  }

  /**
   * Enqueues analysis for up to `cap` backlog jobs not already queued. Active analysis tasks count
   * against the cap so the queue never grows without bound. Returns how many were enqueued now.
   */
  enqueueAnalysisBacklog(cap: number): number {
    if (!this.groq.hasAnyConfiguredKey()) return 0;
    const active = this.repos.listActiveTaskJobIds(['analyze_job']);
    const capacity = Math.max(0, cap - active.size);
    if (capacity === 0) return 0;
    const profile = this.repos.getProfile();
    const priority = this.getAnalysisPriority(profile);
    const candidates = this.repos
      .listJobsAwaitingAnalysis(capacity + active.size, priority)
      .filter((j) => !active.has(j.id))
      .slice(0, capacity);
    for (const job of candidates) {
      this.taskQueue.enqueue('analyze_job', { jobId: job.id });
    }
    return candidates.length;
  }

  /** Ordering hints for the analysis backlog (preferred work modes / prioritized keywords). */
  protected getAnalysisPriority(profile: ReturnType<AppRepositories['getProfile']>): {
    workModes: string[];
    keywords: string[];
  } {
    const rules = this.repos.listAgentRules(true);
    const workModes = rules
      .filter((r) => r.kind === 'prioritize_work_mode' && typeof r.payload.workMode === 'string')
      .map((r) => String(r.payload.workMode));
    const keywords = rules
      .filter((r) => r.kind === 'prioritize_keyword' && typeof r.payload.keyword === 'string')
      .map((r) => String(r.payload.keyword));
    // Without an explicit rule, a single preferred work mode in the profile acts as the priority.
    if (workModes.length === 0 && profile.workModes.length === 1) workModes.push(profile.workModes[0]);
    return { workModes, keywords: keywords.slice(0, 10) };
  }

  /**
   * Resumes an application after the user resolved an intervention, preserving its execution
   * authorization: if the job is eligible for autonomous submission (autonomous mode + platform
   * allowed + active), it resumes as autonomous_apply; otherwise it resumes as preparation.
   * Never resumes confirmed or verification-pending submissions.
   */
  resumeAfterIntervention(
    jobId: string,
    reason: InterventionReason | null = null
  ): 'autonomous_apply' | 'prepare_application' | null {
    if (reason === 'submission_verification') return null;
    const settings = this.repos.getSettings();
    if (settings.operationMode === 'manual') return null;
    const job = this.repos.getJobById(jobId);
    if (!job) return null;
    const existingApp = this.repos.getApplicationByJobId(jobId);
    if (existingApp?.status === 'confirmed' || existingApp?.status === 'submission_pending_verification') {
      return null;
    }
    const stillPending = this.repos
      .listInterventions('pending')
      .some((i) => i.jobId === jobId && i.reason !== 'submission_verification');
    if (stillPending) {
      // Other open questions for the same job: wait until all are answered.
      return null;
    }
    // An explicit "approve before submit" checkpoint always goes back to preparation; the user
    // then approves with a single-use token. Every other checkpoint keeps the original authorization.
    const type =
      reason !== 'approval_before_submit' && this.canSubmitAutonomously(job.platform)
        ? 'autonomous_apply'
        : 'prepare_application';
    this.taskQueue.enqueue(type, { jobId, trigger: 'intervention_resolved' });
    const pausedOrStoppedNote =
      this.runState === 'paused'
        ? ' (aguardando você retomar o agente, que está pausado).'
        : this.runState === 'idle'
          ? ' (aguardando você clicar em Iniciar, pois o agente está parado).'
          : '.';
    this.log(
      'decision',
      'apply',
      type === 'autonomous_apply'
        ? `Pendência resolvida: candidatura autônoma de "${job.title}" recolocada na fila${pausedOrStoppedNote}`
        : `Pendência resolvida: preparação de "${job.title}" recolocada na fila${pausedOrStoppedNote}`,
      job.platform
    );
    this.emitStatus();
    this.emitDataUpdated();
    return type;
  }

  canSubmitAutonomously(platform: PlatformId): boolean {
    const settings = this.repos.getSettings();
    const platformMeta = this.repos.getPlatform(platform);
    return (
      settings.operationMode === 'autonomous' &&
      Boolean(platformMeta?.config.allowAutonomous) &&
      platformMeta?.config.capabilityStatus === 'active'
    );
  }

  /**
   * "Candidate-se nesta oportunidade <URL>" from the agent chat. The user's explicit request is the
   * selection, but the execution authorization is unchanged: autonomous only when mode + platform
   * allow it, otherwise preparation for approval. Manual mode only registers the job.
   */
  requestApplicationFromUrl(rawUrl: string): {
    ok: boolean;
    jobId: string | null;
    action: 'autonomous_apply' | 'prepare_application' | 'registered_only' | 'already_applied' | 'invalid_url';
    message: string;
  } {
    const url = rawUrl.trim().replace(/[)\].,;]+$/, '');
    if (!isSafeHttpUrl(url)) {
      return { ok: false, jobId: null, action: 'invalid_url', message: 'Link inválido: envie um endereço http(s) completo da vaga.' };
    }
    const normalized = normalizeJobUrl(url);
    let job = this.repos.findJobByUrl(normalized, normalizeJobUrl);

    if (!job) {
      const platform = detectPlatformFromUrl(url);
      const host = new URL(url).hostname.replace(/^www\./, '');
      const draft = {
        externalId: `chat:${crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16)}`,
        platform,
        title: 'Vaga indicada pelo chat',
        company: host,
        location: '',
        workMode: 'any' as const,
        contractType: 'any' as const,
        salaryText: null,
        description: '',
        url,
        applyUrl: url,
        postedAt: null,
      };
      const { record } = this.repos.upsertJob({
        ...draft,
        fingerprint: computeJobFingerprint(draft),
        status: 'new',
        discardReason: null,
        score: null,
        analysis: null,
      });
      job = record;
      this.log('info', 'chat', `Vaga adicionada pelo chat (${host}).`, platform);
    }

    const existingApp = this.repos.getApplicationByJobId(job.id);
    if (existingApp && ['confirmed', 'submission_pending_verification', 'submitting'].includes(existingApp.status)) {
      return {
        ok: true,
        jobId: job.id,
        action: 'already_applied',
        message: `Essa vaga já tem candidatura registrada (${existingApp.status === 'confirmed' ? 'confirmada' : 'envio em verificação'}). Não vou enviar de novo.`,
      };
    }

    const settings = this.repos.getSettings();
    if (settings.operationMode === 'manual') {
      this.emitDataUpdated();
      return {
        ok: true,
        jobId: job.id,
        action: 'registered_only',
        message: `Vaga "${job.title}" registrada. O app está no modo Manual: abra Candidaturas → Vagas e clique em Preparar.`,
      };
    }

    // Explicit user request: the job is no longer considered discarded.
    if (['discarded', 'filtered_out', 'new', 'analyzed', 'failed'].includes(job.status)) {
      this.repos.updateJobStatus(job.id, 'queued_apply');
    }
    const type = this.canSubmitAutonomously(job.platform) ? 'autonomous_apply' : 'prepare_application';
    this.taskQueue.enqueue(type, { jobId: job.id, trigger: 'chat_request' });
    this.log('decision', 'chat', `Pedido do chat: ${type === 'autonomous_apply' ? 'candidatura autônoma' : 'preparação'} de "${job.title}".`, job.platform);
    this.emitStatus();
    this.emitDataUpdated();
    const stateNote =
      this.runState === 'paused'
        ? ' Atenção: o agente está pausado no momento, então a tarefa ficará aguardando na fila até você clicar em Iniciar ou dizer "continue".'
        : this.runState === 'idle'
          ? ' Atenção: o agente está parado no momento, então a tarefa ficará aguardando na fila até você clicar em Iniciar ou dizer "inicie".'
          : '';
    return {
      ok: true,
      jobId: job.id,
      action: type,
      message:
        (type === 'autonomous_apply'
          ? `Combinado. Coloquei "${job.title}" na fila para candidatura automática; aviso se aparecer alguma pendência.`
          : `Combinado. Vou preparar a candidatura de "${job.title}" e deixar para sua aprovação antes de enviar.`) +
        stateNote,
    };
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
        `Envio acionado para ${jobTitle} (${company}) sem confirmação conclusiva. Verifique antes de tentar novamente.`,
        'applications:pending'
      );
    } else if (result.needsIntervention) {
      this.emitNotification(
        'Busca Vagas — Intervenção necessária',
        `${result.interventionTitle ?? 'Ação humana necessária'} em ${jobTitle} (${company}).`,
        'applications:pending'
      );
    } else if (result.application.status === 'awaiting_approval') {
      this.emitNotification(
        'Busca Vagas — Pronta para aprovação',
        `Candidatura para ${jobTitle} (${company}) preenchida e aguardando sua confirmação.`,
        'applications:pending'
      );
    } else if (result.application.status === 'confirmed') {
      this.emitNotification(
        'Busca Vagas — Candidatura confirmada',
        `Sua candidatura para ${jobTitle} na ${company} foi confirmada pela plataforma.`,
        'applications'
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
