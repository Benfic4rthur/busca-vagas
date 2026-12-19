import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '../../src/main/db/database';
import { AppRepositories } from '../../src/main/db/repositories';
import { GroqQuotaExhaustedError } from '../../src/main/groq/manager';
import { PersistentTaskQueue } from '../../src/main/orchestrator/taskQueue';
import { SecretStore } from '../../src/main/security/secretStore';

describe('PersistentTaskQueue — resilience, quota pause, recovery & loop protection', () => {
  let tmpDir: string;
  let db: SqliteDatabase;
  let repos: AppRepositories;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-queue-'));
    db = new SqliteDatabase(path.join(tmpDir, 'test.sqlite'));
    await db.open();
    repos = new AppRepositories(db, new SecretStore(tmpDir, false));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('pauses task on GroqQuotaExhaustedError and preserves exact resume timestamp', async () => {
    const queue = new PersistentTaskQueue(repos);
    const futureIso = new Date(Date.now() + 120_000).toISOString();

    queue.registerHandler('analyze_job', async () => {
      throw new GroqQuotaExhaustedError('Cota esgotada', futureIso);
    });

    const task = queue.enqueue('analyze_job', { jobId: 'job-quota' });
    await queue.processNextOnce();

    const updated = repos.listTasks().find((t) => t.id === task.id)!;
    expect(updated.status).toBe('paused_quota');
    expect(updated.nextRunAt).toBe(futureIso);
  });

  it('recovers interrupted running tasks on startup', async () => {
    const task = repos.enqueueTask('search_jobs', { trigger: 'before_crash' });
    repos.updateTaskStatus(task.id, 'running');

    const queue = new PersistentTaskQueue(repos);
    const recovered = queue.recoverOnStartup();

    expect(recovered).toBe(1);
    const after = repos.listTasks().find((t) => t.id === task.id)!;
    expect(after.status).toBe('pending');
  });

  it('retries failed tasks with backoff up to maxAttempts then marks failed', async () => {
    const queue = new PersistentTaskQueue(repos);
    queue.registerHandler('search_jobs', async () => {
      throw new Error('Falha temporária de rede');
    });

    const task = queue.enqueue('search_jobs', { trigger: 'retry_test' }, 2);
    await queue.processNextOnce();

    const afterFirst = repos.listTasks().find((t) => t.id === task.id)!;
    expect(afterFirst.status).toBe('pending');
    expect(afterFirst.attempts).toBe(1);

    // Force due immediately to verify final failure on attempt 2
    repos.updateTaskStatus(task.id, 'pending', { nextRunAt: new Date(Date.now() - 1000).toISOString() });
    await queue.processNextOnce();

    const afterSecond = repos.listTasks().find((t) => t.id === task.id)!;
    expect(afterSecond.status).toBe('failed');
    expect(afterSecond.attempts).toBe(2);
  });
});
