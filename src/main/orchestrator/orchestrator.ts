import { EventEmitter } from 'node:events';
import type {
  ActivityLogRecord,
  AgentRunState,
  AgentRuntimeStatus,
  PlatformId,
} from '../../shared/types';
import type { AppRepositories } from '../db/repositories';
import type { GroqManager } from '../groq/manager';
import { createDefaultAdapterRegistry } from '../jobs/adapters/registry';
import { deduplicateDiscoveredJobs } from '../jobs/deduplicator';
import { expandSearchTerms } from '../jobs/queryExpander';
import { CompatibilityAnalyzer } from '../matching/compatibilityAnalyzer';
import { evaluateDeterministicCriteria } from '../matching/deterministicFilter';
import { ProfileService } from '../profile/profileService';
import { ApplicationContentGenerator } from '../apply/contentGenerator';
import { PlaywrightApplicationAgent } from '../apply/playwrightAgent';
import { PersistentTaskQueue } from './taskQueue';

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
    storageDir: string,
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
      await this.prepareOrSubmitApplication(jobId, false);
    });

    this.taskQueue.registerHandler('submit_application', async (task) => {
      const jobId = String(task.payload.jobId ?? '');
      if (!jobId) return;
      await this.prepareOrSubmitApplication(jobId, true);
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
      const todayApps = this.repos.countTodayApplications();
      if (todayApps < settings.maxApplicationsPerDay) {
        this.repos.updateJobStatus(job.id, 'queued_apply');
        this.taskQueue.enqueue('prepare_application', { jobId: job.id });
      }
    }

    this.currentPlatform = null;
    this.currentAction = 'Análise concluída';
    this.emitStatus();
    this.emitDataUpdated();
  }

  async prepareOrSubmitApplication(jobId: string, submitApproved: boolean): Promise<void> {
    const job = this.repos.getJobById(jobId);
    if (!job) throw new Error('Vaga não encontrada.');
    const profile = this.repos.getProfile();
    const settings = this.repos.getSettings();

    if (this.repos.countTodayApplications() >= settings.maxApplicationsPerDay) {
      this.log(
        'warn',
        'apply',
        `Limite diário de candidaturas (${settings.maxApplicationsPerDay}) atingido. Execução adiada.`,
        job.platform
      );
      return;
    }

    this.currentPlatform = job.platform;
    this.currentAction = submitApproved
      ? `Enviando candidatura aprovada: ${job.title}`
      : `Preparando candidatura: ${job.title}`;
    this.emitStatus();

    const result = await this.playwrightAgent.runApplication({
      job,
      profile,
      mode: settings.operationMode,
      submitApproved,
    });

    if (result.needsIntervention) {
      this.emitNotification(
        'Busca Vagas — Intervenção necessária',
        `${result.interventionTitle ?? 'Ação humana necessária'} em ${job.title} (${job.company}).`
      );
    } else if (result.application.status === 'awaiting_approval') {
      this.emitNotification(
        'Busca Vagas — Pronta para aprovação',
        `Candidatura para ${job.title} (${job.company}) preenchida e aguardando sua confirmação.`
      );
    } else if (result.application.status === 'confirmed') {
      this.emitNotification(
        'Busca Vagas — Candidatura confirmada',
        `Sua candidatura para ${job.title} na ${job.company} foi confirmada pela plataforma.`
      );
    }

    this.currentPlatform = null;
    this.currentAction = 'Aguardando próxima tarefa';
    this.emitStatus();
    this.emitDataUpdated();
  }
}
