import type { TaskRecord, TaskType } from '../../shared/types';
import type { AppRepositories } from '../db/repositories';
import { GroqQuotaExhaustedError } from '../groq/manager';

export type TaskHandler = (task: TaskRecord) => Promise<void>;

/**
 * Persistent SQLite-backed task queue with:
 * - Concurrency limits
 * - Controlled exponential backoff retries
 * - Automatic suspension & resumption when Groq quotas deplete (zero progress loss)
 * - Unproductive loop detection
 * - Crash / restart recovery
 */
export class PersistentTaskQueue {
  private readonly handlers = new Map<TaskType, TaskHandler>();
  private runningCount = 0;
  private isPaused = false;
  private isStopped = true;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private readonly recentTaskSignatures: string[] = [];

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

  enqueue(type: TaskType, payload: Record<string, unknown>, maxAttempts = 3): TaskRecord {
    // Prevent duplicate identical pending tasks in the queue
    const sig = `${type}:${JSON.stringify(payload)}`;
    const existing = this.repos
      .listTasks(200)
      .find(
        (t) =>
          (t.status === 'pending' || t.status === 'running' || t.status === 'paused_quota') &&
          `${t.type}:${JSON.stringify(t.payload)}` === sig
      );
    if (existing) return existing;

    const task = this.repos.enqueueTask(type, payload, maxAttempts);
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

  getStats(): {
    runningCount: number;
    pendingCount: number;
    pausedQuotaCount: number;
    nextQuotaResumeAt: string | null;
  } {
    const tasks = this.repos.listTasks(300);
    const pending = tasks.filter((t) => t.status === 'pending').length;
    const pausedQuota = tasks.filter((t) => t.status === 'paused_quota');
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
      nextQuotaResumeAt,
    };
  }

  async tick(): Promise<void> {
    if (this.isStopped || this.isPaused) return;
    const settings = this.repos.getSettings();
    const maxConcurrency = Math.max(1, settings.maxConcurrentTasks);

    while (this.runningCount < maxConcurrency && !this.isStopped && !this.isPaused) {
      const task = this.repos.claimNextDueTask();
      if (!task) break;
      this.runningCount++;
      this.onStateChange?.();
      void this.executeTask(task);
    }
  }

  /**
   * Executes a single due task synchronously (useful for deterministic unit tests).
   */
  async processNextOnce(): Promise<boolean> {
    const task = this.repos.claimNextDueTask();
    if (!task) return false;
    this.runningCount++;
    await this.executeTask(task);
    return true;
  }

  private detectUnproductiveLoop(task: TaskRecord): boolean {
    const sig = `${task.type}:${JSON.stringify(task.payload)}`;
    this.recentTaskSignatures.push(sig);
    if (this.recentTaskSignatures.length > 20) {
      this.recentTaskSignatures.shift();
    }
    const repeats = this.recentTaskSignatures.filter((s) => s === sig).length;
    return repeats >= 5;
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
        lastError: 'Loop improdutivo detectado: tarefa interrompida automaticamente.',
      });
      this.repos.addLog('warn', 'queue', `Loop improdutivo interrompido para tarefa ${task.type}.`);
      this.runningCount = Math.max(0, this.runningCount - 1);
      this.onStateChange?.();
      return;
    }

    try {
      await handler(task);
      this.repos.updateTaskStatus(task.id, 'completed', { lastError: null });
    } catch (err) {
      if (err instanceof GroqQuotaExhaustedError) {
        // Preserve task & auto-resume once quota window resets
        this.repos.updateTaskStatus(task.id, 'paused_quota', {
          nextRunAt: err.resumeAt,
          lastError: err.message,
        });
        this.repos.addLog(
          'warn',
          'queue',
          `Tarefa "${task.type}" pausada por cota Groq. Retomada automática agendada para ${err.resumeAt}.`
        );
      } else {
        const message = err instanceof Error ? err.message : String(err);
        if (task.attempts < task.maxAttempts) {
          const backoffSeconds = Math.min(300, Math.pow(2, task.attempts) * 10);
          const nextRun = new Date(Date.now() + backoffSeconds * 1000).toISOString();
          this.repos.updateTaskStatus(task.id, 'pending', {
            nextRunAt: nextRun,
            lastError: `Tentativa ${task.attempts}/${task.maxAttempts} falhou: ${message}`,
          });
          this.repos.addLog(
            'warn',
            'queue',
            `Tarefa "${task.type}" reagendada em ${backoffSeconds}s (tentativa ${task.attempts}/${task.maxAttempts}): ${message}`
          );
        } else {
          this.repos.updateTaskStatus(task.id, 'failed', { lastError: message });
          this.repos.addLog('error', 'queue', `Tarefa "${task.type}" falhou definitivamente: ${message}`);
        }
      }
    } finally {
      this.runningCount = Math.max(0, this.runningCount - 1);
      this.onStateChange?.();
    }
  }
}
