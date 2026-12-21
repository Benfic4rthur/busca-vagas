import type { TaskRecord, TaskType } from '../../shared/types';
import type { AppRepositories } from '../db/repositories';
import { GroqPaidCallsBlockedError, GroqQuotaExhaustedError } from '../groq/manager';

export class DailyApplicationLimitError extends Error {
  constructor(
    message: string,
    readonly resumeAt: string
  ) {
    super(message);
    this.name = 'DailyApplicationLimitError';
  }
}

export type TaskHandler = (task: TaskRecord) => Promise<void>;

/**
 * Persistent SQLite-backed task queue with:
 * - Concurrency limits
 * - Controlled exponential backoff retries (strictly separate from quota pauses)
 * - Automatic or manual suspension & resumption when Groq quotas deplete (respects autoResumeAfterQuota)
 * - Unproductive loop detection based exclusively on consecutive failures (never penalizes healthy recurring runs)
 * - Crash / restart recovery and graceful draining on stop
 */
export class PersistentTaskQueue {
  private readonly handlers = new Map<TaskType, TaskHandler>();
  private runningCount = 0;
  private isPaused = false;
  private isStopped = true;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private readonly consecutiveFailureCounts = new Map<string, number>();
  private readonly activeExecutions = new Set<Promise<void>>();

  constructor(
    private readonly repos: AppRepositories,
    private readonly onStateChange?: () => void
  ) {}

  registerHandler(type: TaskType, handler: TaskHandler): void {
    this.handlers.set(type, handler);
  }

  recoverOnStartup(): number {
    const recovered = this.repos.recoverInterruptedTasks();
    if (recovered > 0) {
      this.repos.addLog(
        'info',
        'queue',
        `${recovered} tarefa(s) interrompida(s) foram recuperadas automaticamente após reinicialização.`
      );
    }
    return recovered;
  }

  enqueue(
    type: TaskType,
    payload: Record<string, unknown>,
    maxAttempts = 3,
    nextRunAt?: string
  ): TaskRecord {
    // Prevent duplicate identical active/pending/deferred tasks in the queue
    const sig = `${type}:${JSON.stringify(payload)}`;
    const existing = this.repos
      .listTasks(200)
      .find(
        (t) =>
          (t.status === 'pending' ||
            t.status === 'running' ||
            t.status === 'paused_quota' ||
            t.status === 'deferred_daily_limit') &&
          `${t.type}:${JSON.stringify(t.payload)}` === sig
      );
    if (existing) return existing;

    const task = this.repos.enqueueTask(type, payload, maxAttempts, nextRunAt);
    this.onStateChange?.();
    if (!this.isStopped && !this.isPaused) {
      void this.tick();
    }
    return task;
  }

  start(pollIntervalMs = 2500): void {
    this.isStopped = false;
    this.isPaused = false;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = setInterval(() => {
      void this.tick();
    }, pollIntervalMs);
    void this.tick();
    this.onStateChange?.();
  }

  pause(): void {
    this.isPaused = true;
    this.onStateChange?.();
  }

  stop(): void {
    this.isStopped = true;
    this.isPaused = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.onStateChange?.();
  }

  async waitUntilIdle(timeoutMs = 8000): Promise<boolean> {
    if (this.activeExecutions.size === 0) return true;
    const allDone = Promise.allSettled(Array.from(this.activeExecutions)).then(() => true);
    const timer = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs));
    return Promise.race([allDone, timer]);
  }

  resumeQuotaPausedTasks(): number {
    const count = this.repos.resumeQuotaPausedTasks();
    if (count > 0) {
      this.repos.addLog(
        'info',
        'queue',
        `${count} tarefa(s) pausada(s) por cota Groq foram retomadas manualmente.`
      );
      this.onStateChange?.();
      if (!this.isStopped && !this.isPaused) {
        void this.tick();
      }
    }
    return count;
  }

  getStats(): {
    runningCount: number;
    pendingCount: number;
    pausedQuotaCount: number;
    deferredDailyLimitCount: number;
    nextQuotaResumeAt: string | null;
  } {
    const tasks = this.repos.listTasks(300);
    const pending = tasks.filter((t) => t.status === 'pending').length;
    const pausedQuota = tasks.filter((t) => t.status === 'paused_quota');
    const deferredDailyLimit = tasks.filter((t) => t.status === 'deferred_daily_limit');
    const nextQuotaResumeAt =
      pausedQuota.length > 0
        ? pausedQuota
            .map((t) => t.nextRunAt)
            .sort((a, b) => a.localeCompare(b))[0]
        : null;

    return {
      runningCount: this.runningCount,
      pendingCount: pending,
      pausedQuotaCount: pausedQuota.length,
      deferredDailyLimitCount: deferredDailyLimit.length,
      nextQuotaResumeAt,
    };
  }

  async tick(): Promise<void> {
    if (this.isStopped || this.isPaused) return;
    const settings = this.repos.getSettings();
    const maxConcurrency = Math.max(1, settings.maxConcurrentTasks);

    while (this.runningCount < maxConcurrency && !this.isStopped && !this.isPaused) {
      const task = this.repos.claimNextDueTask(settings.autoResumeAfterQuota);
      if (!task) break;
      this.runningCount++;
      this.onStateChange?.();
      const exec = this.executeTask(task);
      this.activeExecutions.add(exec);
      void exec.finally(() => this.activeExecutions.delete(exec));
    }
  }

  /**
   * Executes a single due task synchronously (useful for deterministic unit tests).
   */
  async processNextOnce(): Promise<boolean> {
    const settings = this.repos.getSettings();
    const task = this.repos.claimNextDueTask(settings.autoResumeAfterQuota);
    if (!task) return false;
    this.runningCount++;
    const exec = this.executeTask(task);
    this.activeExecutions.add(exec);
    try {
      await exec;
    } finally {
      this.activeExecutions.delete(exec);
    }
    return true;
  }

  /**
   * Only flags an unproductive loop when the exact same task signature has failed
   * repeatedly (5+ consecutive non-quota failures without a single success).
   * Successful recurring runs (e.g. scheduled job searches) reset the counter to 0.
   */
  private detectUnproductiveLoop(task: TaskRecord): boolean {
    const sig = `${task.type}:${JSON.stringify(task.payload)}`;
    return (this.consecutiveFailureCounts.get(sig) ?? 0) >= 5;
  }

  private recordSignatureSuccess(task: TaskRecord): void {
    const sig = `${task.type}:${JSON.stringify(task.payload)}`;
    this.consecutiveFailureCounts.delete(sig);
  }

  private recordSignatureFailure(task: TaskRecord): void {
    const sig = `${task.type}:${JSON.stringify(task.payload)}`;
    const prev = this.consecutiveFailureCounts.get(sig) ?? 0;
    this.consecutiveFailureCounts.set(sig, prev + 1);
  }

  private async executeTask(task: TaskRecord): Promise<void> {
    const handler = this.handlers.get(task.type);
    if (!handler) {
      this.repos.updateTaskStatus(task.id, 'failed', {
        lastError: `Nenhum handler registrado para o tipo de tarefa "${task.type}".`,
      });
      this.runningCount = Math.max(0, this.runningCount - 1);
      this.onStateChange?.();
      return;
    }

    if (this.detectUnproductiveLoop(task)) {
      this.repos.updateTaskStatus(task.id, 'failed', {
        lastError: 'Loop improdutivo detectado após falhas consecutivas: tarefa interrompida automaticamente.',
      });
      this.repos.addLog('warn', 'queue', `Loop improdutivo interrompido para tarefa ${task.type}.`);
      this.runningCount = Math.max(0, this.runningCount - 1);
      this.onStateChange?.();
      return;
    }

    try {
      await handler(task);
      this.recordSignatureSuccess(task);
      this.repos.updateTaskStatus(task.id, 'completed', { lastError: null });
    } catch (err) {
      if (err instanceof GroqQuotaExhaustedError) {
        // Quota exhaustion is NOT an error attempt: preserve attempts counter and pause cleanly
        const autoResume = this.repos.getSettings().autoResumeAfterQuota;
        const reasonSummary =
          err.reasons.length > 0
            ? ` Motivo: ${err.reasons.slice(0, 3).join('; ')}${err.reasons.length > 3 ? ` (+${err.reasons.length - 3})` : ''}.`
            : '';
        this.repos.updateTaskStatus(task.id, 'paused_quota', {
          attempts: task.attempts,
          nextRunAt: err.resumeAt,
          lastError: `${err.message}${reasonSummary}`.slice(0, 1000),
        });
        this.repos.addLog(
          'warn',
          'queue',
          autoResume
            ? `Tarefa "${task.type}" pausada por cota Groq. Retomada automática agendada para ${err.resumeAt}.`
            : `Tarefa "${task.type}" pausada por cota Groq (retomada automática desativada; aguardando liberação manual).`,
          { details: { reasons: err.reasons } }
        );
      } else if (err instanceof GroqPaidCallsBlockedError) {
        // Paid calls blocked by policy: NEVER retry automatically; fail immediately
        this.repos.updateTaskStatus(task.id, 'failed', {
          attempts: task.attempts + 1,
          lastError: err.message,
        });
        this.repos.addLog(
          'warn',
          'queue',
          `Tarefa "${task.type}" interrompida imediatamente (sem retentativas): chamadas pagas não autorizadas.`
        );
      } else if (err instanceof DailyApplicationLimitError) {
        // Daily application limit is NOT a failure: preserve attempts and defer until next local day
        this.repos.updateTaskStatus(task.id, 'deferred_daily_limit', {
          attempts: task.attempts,
          nextRunAt: err.resumeAt,
          lastError: err.message,
        });
        this.repos.addLog(
          'warn',
          'queue',
          `Tarefa "${task.type}" adiada por limite diário de candidaturas. Nova tentativa agendada para ${err.resumeAt}.`
        );
      } else {
        this.recordSignatureFailure(task);
        const nextAttempts = task.attempts + 1;
        const message = err instanceof Error ? err.message : String(err);
        if (nextAttempts < task.maxAttempts) {
          const backoffSeconds = Math.min(300, Math.pow(2, nextAttempts) * 10);
          const nextRun = new Date(Date.now() + backoffSeconds * 1000).toISOString();
          this.repos.updateTaskStatus(task.id, 'pending', {
            attempts: nextAttempts,
            nextRunAt: nextRun,
            lastError: `Tentativa ${nextAttempts}/${task.maxAttempts} falhou: ${message}`,
          });
          this.repos.addLog(
            'warn',
            'queue',
            `Tarefa "${task.type}" reagendada em ${backoffSeconds}s (tentativa ${nextAttempts}/${task.maxAttempts}): ${message}`
          );
        } else {
          this.repos.updateTaskStatus(task.id, 'failed', {
            attempts: nextAttempts,
            lastError: message,
          });
          this.repos.addLog('error', 'queue', `Tarefa "${task.type}" falhou definitivamente: ${message}`);
        }
      }
    } finally {
      this.runningCount = Math.max(0, this.runningCount - 1);
      this.onStateChange?.();
    }
  }
}
