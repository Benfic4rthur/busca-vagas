import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '../../src/main/db/database';
import { AppRepositories } from '../../src/main/db/repositories';
import { GroqQuotaExhaustedError } from '../../src/main/groq/manager';
import { PersistentTaskQueue } from '../../src/main/orchestrator/taskQueue';
import { SecretStore } from '../../src/main/security/secretStore';

describe('PersistentTaskQueue — resilience, continuous search, quota pause, recovery & loop protection', () => {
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

  it('executes 35 consecutive scheduled search cycles without triggering false unproductive loop detection', async () => {
    const queue = new PersistentTaskQueue(repos);
    let runs = 0;

    queue.registerHandler('search_jobs', async () => {
      runs++;
    });

    for (let i = 0; i < 35; i++) {
      const task = queue.enqueue('search_jobs', { trigger: 'scheduled' });
      const processed = await queue.processNextOnce();
      expect(processed).toBe(true);
      const record = repos.listTasks(400).find((t) => t.id === task.id)!;
      expect(record.status).toBe('completed');
    }

    expect(runs).toBe(35);
  });

  it('detects and stops genuine unproductive loop after 5 consecutive failures of the same signature', async () => {
    const queue = new PersistentTaskQueue(repos);
    queue.registerHandler('analyze_job', async () => {
      throw new Error('Falha repetitiva');
    });

    for (let i = 0; i < 5; i++) {
      const t = queue.enqueue('analyze_job', { jobId: 'loop-job' }, 1);
      await queue.processNextOnce();
      expect(repos.listTasks(200).find((x) => x.id === t.id)?.status).toBe('failed');
    }

    // 6th execution of the exact same failing signature must be blocked immediately as an unproductive loop
    const sixth = queue.enqueue('analyze_job', { jobId: 'loop-job' }, 3);
    await queue.processNextOnce();
    const sixthRec = repos.listTasks(200).find((x) => x.id === sixth.id)!;
    expect(sixthRec.status).toBe('failed');
    expect(sixthRec.lastError).toMatch(/loop improdutivo/i);
  });

  it('pauses task on GroqQuotaExhaustedError without incrementing error attempts and respects autoResumeAfterQuota', async () => {
    const queue = new PersistentTaskQueue(repos);
    let handlerCalls = 0;
    const pastIso = new Date(Date.now() - 1000).toISOString();

    queue.registerHandler('analyze_job', async () => {
      handlerCalls++;
      if (handlerCalls <= 4) {
        throw new GroqQuotaExhaustedError('Cota esgotada', pastIso);
      }
    });

    // With autoResumeAfterQuota = true, 4 quota pauses must NOT burn maxAttempts=2
    repos.saveSettings({ autoResumeAfterQuota: true });
    const task = queue.enqueue('analyze_job', { jobId: 'job-quota-separate' }, 2);

    for (let i = 0; i < 4; i++) {
      await queue.processNextOnce();
      const updated = repos.listTasks().find((t) => t.id === task.id)!;
      expect(updated.status).toBe('paused_quota');
      expect(updated.attempts).toBe(0);
    }

    // Now disable autoResumeAfterQuota: due quota task must NOT auto-claim!
    repos.saveSettings({ autoResumeAfterQuota: false });
    const claimedWhenDisabled = await queue.processNextOnce();
    expect(claimedWhenDisabled).toBe(false);
    expect(repos.listTasks().find((t) => t.id === task.id)?.status).toBe('paused_quota');

    // Manual resume unblocks the quota-paused task and completes it cleanly
    const resumedCount = queue.resumeQuotaPausedTasks();
    expect(resumedCount).toBe(1);
    const processedAfterManualResume = await queue.processNextOnce();
    expect(processedAfterManualResume).toBe(true);
    expect(repos.listTasks().find((t) => t.id === task.id)?.status).toBe('completed');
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
    repos.updateTaskStatus(task.id, 'pending', {
      nextRunAt: new Date(Date.now() - 1000).toISOString(),
    });
    await queue.processNextOnce();

    const afterSecond = repos.listTasks().find((t) => t.id === task.id)!;
    expect(afterSecond.status).toBe('failed');
    expect(afterSecond.attempts).toBe(2);
  });
});
