import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteDatabase } from '../../src/main/db/database';
import {
  AppRepositories,
  normalizeQuestion,
  qaSimilarity,
  summarizeDiscardReason,
} from '../../src/main/db/repositories';
import { GroqManager } from '../../src/main/groq/manager';
import { expandSearchTerms } from '../../src/main/jobs/queryExpander';
import { JobAgentOrchestrator } from '../../src/main/orchestrator/orchestrator';
import { SecretStore } from '../../src/main/security/secretStore';
import { IPC_CHANNELS } from '../../src/shared/ipc';
import type { JobRecord } from '../../src/shared/types';

const mockIpcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      mockIpcHandlers.set(channel, handler);
    },
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: { openExternal: vi.fn() },
}));

import { registerIpcHandlers } from '../../src/main/ipc/registerHandlers';

let seq = 0;
function seedJob(
  repos: AppRepositories,
  overrides: Partial<Omit<JobRecord, 'id' | 'discoveredAt'>> = {}
): JobRecord {
  seq += 1;
  return repos.upsertJob({
    externalId: `ext-${seq}`,
    platform: 'greenhouse',
    title: `Desenvolvedora Node ${seq}`,
    company: `Empresa Ficticia ${seq}`,
    location: 'Remoto',
    workMode: 'remote',
    contractType: 'clt',
    salaryText: null,
    description: 'TypeScript e Node.js',
    url: `https://example.com/jobs/${seq}`,
    applyUrl: `https://example.com/jobs/${seq}/apply`,
    postedAt: new Date().toISOString(),
    fingerprint: `fp-core-${seq}`,
    status: 'new',
    discardReason: null,
    score: null,
    analysis: null,
    ...overrides,
  }).record;
}

describe('Agent core — backlog, terms cache, intervention resume, dashboard, daily split, strict Q&A', () => {
  let tmpDir: string;
  let dbPath: string;
  let db: SqliteDatabase;
  let repos: AppRepositories;
  let groq: GroqManager;
  let orch: JobAgentOrchestrator;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-core-'));
    dbPath = path.join(tmpDir, 'core.sqlite');
    db = new SqliteDatabase(dbPath);
    await db.open();
    repos = new AppRepositories(db, new SecretStore(tmpDir, false));
    repos.saveProfile({ fullName: 'Pessoa Teste', email: 'pessoa@exemplo.com', skills: ['TypeScript'] });
    groq = new GroqManager(repos);
    orch = new JobAgentOrchestrator(repos, groq, tmpDir);
  });

  afterEach(async () => {
    await orch.stopAndDrain(2000);
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('bug 1: jobs beyond the per-cycle cap stay in the backlog and are queued in later cycles', () => {
    vi.spyOn(groq, 'hasAnyConfiguredKey').mockReturnValue(true);
    const jobs = Array.from({ length: 7 }, () => seedJob(repos));

    // Cycle 1: only 3 enter the queue.
    expect(orch.enqueueAnalysisBacklog(3)).toBe(3);
    expect(repos.listActiveTaskJobIds(['analyze_job']).size).toBe(3);
    // Same cycle repeated while those 3 are still queued: nothing new (cap counts active tasks).
    expect(orch.enqueueAnalysisBacklog(3)).toBe(0);

    // The 3 queued get analyzed; the next cycle picks the next 3 (oldest first), never the same ones.
    const firstBatch = repos.listActiveTaskJobIds(['analyze_job']);
    for (const t of repos.listTasks(50).filter((x) => x.type === 'analyze_job')) {
      repos.updateTaskStatus(t.id, 'completed');
      repos.updateJobStatus(String(t.payload.jobId), 'analyzed');
      db.run('UPDATE jobs SET score = 70 WHERE id = ?', [String(t.payload.jobId)]);
    }
    expect(orch.enqueueAnalysisBacklog(3)).toBe(3);
    const secondBatch = repos.listActiveTaskJobIds(['analyze_job']);
    for (const id of secondBatch) expect(firstBatch.has(id)).toBe(false);
    expect(repos.countJobsAwaitingAnalysis()).toBe(4);
    expect(jobs).toHaveLength(7);
  });

  it('bug 1: preferred work mode from a permanent rule is analyzed first', () => {
    vi.spyOn(groq, 'hasAnyConfiguredKey').mockReturnValue(true);
    seedJob(repos, { workMode: 'onsite' });
    seedJob(repos, { workMode: 'onsite' });
    const remote = seedJob(repos, { workMode: 'remote' });
    repos.saveAgentRule('prioritize_work_mode', { workMode: 'remote' }, 'Priorize vagas remotas');
    orch.enqueueAnalysisBacklog(1);
    expect([...repos.listActiveTaskJobIds(['analyze_job'])]).toEqual([remote.id]);
  });

  it('bug 1: without any AI key nothing is queued (avoids filling the queue with tasks that cannot run)', () => {
    seedJob(repos);
    expect(orch.enqueueAnalysisBacklog(5)).toBe(0);
  });

  it('bug 2: search terms call Groq once and reuse the cache until the profile changes', async () => {
    const complete = vi.fn().mockResolvedValue({ content: '{"terms":["Node.js Developer","Backend Engineer"]}' });
    const fakeGroq = { hasAnyConfiguredKey: () => true, complete } as unknown as GroqManager;
    repos.saveProfile({ desiredRoles: ['Desenvolvedor Backend'] });

    const t1 = await expandSearchTerms(repos.getProfile(), fakeGroq, { cache: repos });
    const t2 = await expandSearchTerms(repos.getProfile(), fakeGroq, { cache: repos });
    expect(complete).toHaveBeenCalledTimes(1);
    expect(t2).toEqual(t1);
    expect(t1).toContain('Node.js Developer');

    // Excluded terms are filtered even from the cache, without a new AI call.
    const t3 = await expandSearchTerms(repos.getProfile(), fakeGroq, { cache: repos, excludedTerms: ['node'] });
    expect(t3.some((t) => t.toLowerCase().includes('node'))).toBe(false);
    expect(complete).toHaveBeenCalledTimes(1);

    // Changing desired roles invalidates the cache.
    repos.saveProfile({ desiredRoles: ['Engenheiro de Dados'] });
    await expandSearchTerms(repos.getProfile(), fakeGroq, { cache: repos });
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it('bug 3: resolving an intervention keeps autonomous authorization when the platform allows it', () => {
    registerIpcHandlers({ repos, groq, orchestrator: orch, getWindow: () => null });
    const job = seedJob(repos, { status: 'awaiting_intervention', score: 90 });
    repos.saveSettings({ operationMode: 'autonomous' });
    repos.savePlatform('greenhouse', { enabled: true, allowAutonomous: true, capabilityStatus: 'active' });
    const iv = repos.createIntervention({
      jobId: job.id,
      applicationId: null,
      platform: 'greenhouse',
      reason: 'unknown_question',
      title: 'Pergunta',
      question: 'Qual sua disponibilidade para início?',
    });
    const resolve = mockIpcHandlers.get(IPC_CHANNELS.INTERVENTIONS_RESOLVE)!;
    resolve({}, { id: iv.id, answer: 'Imediata', saveToMemory: true });
    const tasks = repos.listTasks(20).filter((t) => t.payload.jobId === job.id);
    expect(tasks.map((t) => t.type)).toEqual(['autonomous_apply']);
  });

  it('bug 3: assisted mode, approval checkpoints and manual mode never escalate to autonomous', () => {
    const job = seedJob(repos, { status: 'awaiting_intervention', score: 90 });
    repos.savePlatform('greenhouse', { enabled: true, allowAutonomous: true, capabilityStatus: 'active' });

    repos.saveSettings({ operationMode: 'assisted' });
    expect(orch.resumeAfterIntervention(job.id, 'unknown_question')).toBe('prepare_application');

    repos.saveSettings({ operationMode: 'autonomous' });
    expect(orch.resumeAfterIntervention(job.id, 'approval_before_submit')).toBe('prepare_application');
    expect(orch.resumeAfterIntervention(job.id, 'submission_verification')).toBeNull();

    repos.saveSettings({ operationMode: 'manual' });
    expect(orch.resumeAfterIntervention(job.id, 'unknown_question')).toBeNull();
  });

  it('bug 3: waits while the same job still has other open questions', () => {
    const job = seedJob(repos, { status: 'awaiting_intervention', score: 90 });
    repos.saveSettings({ operationMode: 'autonomous' });
    repos.createIntervention({
      jobId: job.id,
      applicationId: null,
      platform: 'greenhouse',
      reason: 'unknown_question',
      title: 'Outra pergunta',
      question: 'Possui CNH?',
    });
    expect(orch.resumeAfterIntervention(job.id, 'unknown_question')).toBeNull();
  });

  it('bug 4: dashboard aggregates all rows (no 5000 limit) and supports filters', () => {
    const now = new Date().toISOString();
    db.transaction(() => {
    for (let i = 0; i < 5200; i++) {
      db.run(
        `INSERT INTO jobs (id, external_id, platform, title, company, location, work_mode, contract_type,
          salary_text, description, url, apply_url, posted_at, discovered_at, fingerprint, status, discard_reason, score)
         VALUES (?, ?, ?, ?, ?, '', 'remote', 'clt', NULL, '', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          `bulk-${i}`,
          `b-${i}`,
          i % 2 === 0 ? 'greenhouse' : 'lever',
          i % 10 === 0 ? 'Analista de Suporte' : 'Desenvolvedor',
          `Empresa ${i % 7}`,
          `https://example.com/b/${i}`,
          `https://example.com/b/${i}`,
          now,
          now,
          `fp-bulk-${i}`,
          i % 3 === 0 ? 'discarded' : 'analyzed',
          i % 3 === 0 ? 'Compatibilidade 30/100 abaixo do mínimo configurado (70).' : null,
          i % 3 === 0 ? 30 : 80,
        ]
      );
    }
    });

    const all = repos.getDashboardMetrics();
    expect(all.totalJobs).toBe(5200);
    expect(all.byPlatform.find((p) => p.platform === 'greenhouse')?.count).toBe(2600);
    expect(all.discardReasons[0]?.reason).toBe('Compatibilidade abaixo do mínimo');

    const lever = repos.getDashboardMetrics({ platform: 'lever' });
    expect(lever.totalJobs).toBe(2600);
    const support = repos.getDashboardMetrics({ role: 'suporte' });
    expect(support.totalJobs).toBe(520);
  });

  it('bug 5: daily total counts only confirmed sends; unconfirmed are a separate category', () => {
    const a = seedJob(repos, { status: 'applied', score: 90 });
    const b = seedJob(repos, { status: 'submission_pending_verification', score: 90 });
    const today = new Date();
    const localDate = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    repos.createOrUpdateApplication({
      job: a,
      mode: 'autonomous',
      status: 'confirmed',
      submittedAt: today.toISOString(),
      submittedLocalDate: localDate,
    });
    repos.createOrUpdateApplication({
      job: b,
      mode: 'autonomous',
      status: 'submission_pending_verification',
      submittedAt: today.toISOString(),
      submittedLocalDate: localDate,
    });
    const breakdown = repos.getTodayApplicationBreakdown();
    expect(breakdown.confirmed).toBe(1);
    expect(breakdown.pendingVerification).toBe(1);
    // The daily *limit* still reserves both slots so an unverified send can never be repeated.
    expect(breakdown.slots).toBeGreaterThanOrEqual(2);
    const status = orch.getStatus();
    expect(status.todayConfirmedApplications).toBe(1);
    expect(status.todayPendingVerification).toBe(1);
    const m = repos.getDashboardMetrics();
    expect(m.todayConfirmedApplications).toBe(1);
    expect(m.todayPendingVerification).toBe(1);
  });

  it('bug 6: Q&A memory only reuses answers to the same question (no wrong fuzzy reuse)', () => {
    repos.saveQaMemory({ questionOriginal: 'Qual sua pretensão salarial CLT?', answer: 'R$ 9.000' });
    repos.saveQaMemory({ questionOriginal: 'Você possui CNH categoria B?', answer: 'Sim' });

    expect(repos.findMatchingQaAnswer('Qual sua pretensão salarial CLT?')?.answer).toBe('R$ 9.000');
    expect(repos.findMatchingQaAnswer('qual a sua pretensão salarial clt')?.answer).toBe('R$ 9.000');
    // Different contract, different negation or different numbers must NOT reuse.
    expect(repos.findMatchingQaAnswer('Qual sua pretensão salarial PJ?')).toBeNull();
    expect(repos.findMatchingQaAnswer('Você não possui CNH categoria B?')).toBeNull();
    expect(repos.findMatchingQaAnswer('Você possui CNH categoria A?')).toBeNull();
    expect(qaSimilarity(normalizeQuestion('Tem 5 anos de experiência?'), normalizeQuestion('Tem 3 anos de experiência?'))).toBe(0);
  });

  it('migration v6 upgrades an existing v5 database, keeps data, backfills analyzed_at and backs up', async () => {
    const job = seedJob(repos, { status: 'analyzed', score: 77 });
    db.run(`UPDATE jobs SET analysis_json = ?, analyzed_at = NULL WHERE id = ?`, [
      JSON.stringify({ score: 77, analyzedAt: '2026-01-02T03:04:05.000Z' }),
      job.id,
    ]);
    // Rewind to a v5 schema: drop the v6 objects and mark v6 as not applied.
    db.transaction(() => {
      for (const t of ['ai_cache', 'agent_rules', 'agent_chat', 'personal_vault']) db.run(`DROP TABLE ${t}`);
      for (const idx of ['idx_jobs_discovered', 'idx_jobs_analyzed', 'idx_applications_submitted']) {
        db.run(`DROP INDEX IF EXISTS ${idx}`);
      }
      db.run('ALTER TABLE applications DROP COLUMN outcome');
      db.run('ALTER TABLE applications DROP COLUMN outcome_updated_at');
      db.run('ALTER TABLE applications DROP COLUMN resume_language');
      db.run('ALTER TABLE jobs DROP COLUMN analyzed_at');
      db.run('DELETE FROM schema_migrations WHERE version = 6');
    });
    await orch.stopAndDrain(2000);
    db.close();

    db = new SqliteDatabase(dbPath);
    await db.open();
    repos = new AppRepositories(db, new SecretStore(tmpDir, false));
    orch = new JobAgentOrchestrator(repos, groq, tmpDir);

    expect(fs.existsSync(`${dbPath}.bak-v5`)).toBe(true);
    expect(repos.getProfile().fullName).toBe('Pessoa Teste');
    const row = db.get<{ analyzed_at: string | null }>('SELECT analyzed_at FROM jobs WHERE id = ?', [job.id]);
    expect(row?.analyzed_at).toBe('2026-01-02T03:04:05.000Z');
    expect(repos.listAgentRules()).toEqual([]);
    expect(repos.getAiCacheStats().entries).toBe(0);
  });

  it('groups discard reasons into readable categories', () => {
    expect(summarizeDiscardReason('Compatibilidade 40/100 abaixo do mínimo configurado (70).')).toBe(
      'Compatibilidade abaixo do mínimo'
    );
    expect(summarizeDiscardReason('Empresa excluída: ACME')).toBe('Empresa excluída');
  });
});
