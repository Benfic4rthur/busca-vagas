import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteDatabase } from '../../src/main/db/database';
import { AppRepositories } from '../../src/main/db/repositories';
import { GroqManager } from '../../src/main/groq/manager';
import { JobAgentOrchestrator } from '../../src/main/orchestrator/orchestrator';
import { SecretStore } from '../../src/main/security/secretStore';
import { parseChatIntent } from '../../src/main/agent/chatService';
import { evaluateDeterministicCriteria } from '../../src/main/matching/deterministicFilter';
import { detectJobLanguage } from '../../src/main/jobs/languageDetector';
import { detectPlatformFromUrl } from '../../src/main/jobs/platformFromUrl';
import { computeProfileApprovalHash } from '../../src/main/apply/approvalGuard';
import { IPC_CHANNELS } from '../../src/shared/ipc';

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

import { dialog } from 'electron';
import { registerIpcHandlers } from '../../src/main/ipc/registerHandlers';

describe('Chat intent parser (local, zero tokens)', () => {
  it('understands the commands from the spec', () => {
    expect(parseChatIntent('Priorize vagas remotas')).toEqual({
      type: 'add_rule',
      kind: 'prioritize_work_mode',
      payload: { workMode: 'remote' },
    });
    expect(parseChatIntent('Não aceite salários inferiores a R$ 7.000 para vagas pleno')).toEqual({
      type: 'add_rule',
      kind: 'min_salary',
      payload: { amount: 7000, seniority: 'mid' },
    });
    expect(parseChatIntent('Não aceite salário abaixo de 5 mil')).toEqual({
      type: 'add_rule',
      kind: 'min_salary',
      payload: { amount: 5000, seniority: null },
    });
    expect(parseChatIntent('Pare de buscar vagas de suporte')).toEqual({
      type: 'add_rule',
      kind: 'exclude_keyword',
      payload: { keyword: 'suporte' },
    });
    expect(parseChatIntent('Não me candidate na empresa Empresa Ficticia')).toEqual({
      type: 'add_rule',
      kind: 'exclude_company',
      payload: { company: 'Empresa Ficticia' },
    });
    expect(parseChatIntent('Priorize vagas com Kubernetes')).toEqual({
      type: 'add_rule',
      kind: 'prioritize_keyword',
      payload: { keyword: 'kubernetes' },
    });
    expect(parseChatIntent('Candidate-se nesta oportunidade: https://jobs.lever.co/ficticia/123.')).toEqual({
      type: 'apply_url',
      url: 'https://jobs.lever.co/ficticia/123.',
    });
    expect(parseChatIntent('Por que descartou essa vaga?')).toEqual({ type: 'why_discarded', query: '' });
    expect(parseChatIntent('Por que você descartou a vaga da Empresa Ficticia?')).toEqual({
      type: 'why_discarded',
      query: 'empresa ficticia',
    });
    expect(parseChatIntent('Me dê um resumo das candidaturas de hoje')).toEqual({ type: 'today_summary' });
    expect(parseChatIntent('status')).toEqual({ type: 'status' });
    expect(parseChatIntent('Pause')).toEqual({ type: 'pause' });
    expect(parseChatIntent('Pare')).toEqual({ type: 'stop' });
    expect(parseChatIntent('Continue')).toEqual({ type: 'start' });
    expect(parseChatIntent('minhas regras')).toEqual({ type: 'list_rules' });
    expect(parseChatIntent('Remova a regra de suporte')).toEqual({ type: 'remove_rule', query: 'suporte' });
    expect(parseChatIntent('Qual a capital da França?')).toEqual({ type: 'unknown' });
  });
});

describe('Helpers: job language, platform from URL, approval hash stability', () => {
  it('detects English postings and defaults to Portuguese', () => {
    expect(
      detectJobLanguage({
        title: 'Senior Backend Engineer',
        description: 'We are looking for an engineer with strong experience in Node.js. You will work with our team on the platform and be responsible for APIs.',
      })
    ).toBe('en');
    expect(
      detectJobLanguage({
        title: 'Desenvolvedor Backend',
        description: 'Buscamos pessoa desenvolvedora com experiência em Node.js para atuar no time de pagamentos da empresa.',
      })
    ).toBe('pt');
    expect(detectJobLanguage({ title: 'Engineer', description: '' })).toBe('pt');
  });

  it('maps hosts to platforms', () => {
    expect(detectPlatformFromUrl('https://boards.greenhouse.io/x/jobs/1')).toBe('greenhouse');
    expect(detectPlatformFromUrl('https://jobs.lever.co/x/1')).toBe('lever');
    expect(detectPlatformFromUrl('https://empresa.gupy.io/jobs/1')).toBe('gupy');
    expect(detectPlatformFromUrl('https://www.linkedin.com/jobs/view/1')).toBe('linkedin');
    expect(detectPlatformFromUrl('https://notgreenhouse.io.evil.com/x')).toBe('corporate');
    expect(detectPlatformFromUrl('https://carreiras.empresa.com/vaga')).toBe('corporate');
  });
});

describe('Agent chat service, rules, URL requests, EN resume & vault (IPC)', () => {
  let tmpDir: string;
  let db: SqliteDatabase;
  let repos: AppRepositories;
  let groq: GroqManager;
  let orch: JobAgentOrchestrator;

  beforeEach(async () => {
    mockIpcHandlers.clear();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-chat-'));
    db = new SqliteDatabase(path.join(tmpDir, 'chat.sqlite'));
    await db.open();
    repos = new AppRepositories(db, new SecretStore(tmpDir, false));
    repos.saveProfile({ fullName: 'Pessoa Teste', skills: ['TypeScript'], seniority: 'mid' });
    groq = new GroqManager(repos);
    orch = new JobAgentOrchestrator(repos, groq, tmpDir);
    registerIpcHandlers({ repos, groq, orchestrator: orch, getWindow: () => null });
  });

  afterEach(async () => {
    await orch.stopAndDrain(2000);
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const invoke = (channel: string, ...args: unknown[]) => mockIpcHandlers.get(channel)!({}, ...args);

  it('persists permanent rules from chat and applies them in the local filter', async () => {
    const history = (await invoke(IPC_CHANNELS.CHAT_SEND, {
      text: 'Não aceite salários inferiores a R$ 7.000 para vagas pleno',
    })) as Array<{ role: string; content: string }>;
    expect(history.at(-1)!.role).toBe('agent');
    expect(history.at(-1)!.content).toMatch(/regra permanente/);

    await invoke(IPC_CHANNELS.CHAT_SEND, { text: 'Pare de buscar vagas de suporte' });
    // Same scope replaces instead of stacking.
    await invoke(IPC_CHANNELS.CHAT_SEND, { text: 'Não aceite salário abaixo de R$ 8.000 para vagas pleno' });

    const rules = (await invoke(IPC_CHANNELS.RULES_LIST)) as Array<{ id: string; kind: string; payload: Record<string, unknown> }>;
    expect(rules.filter((r) => r.kind === 'min_salary')).toHaveLength(1);
    expect(rules.find((r) => r.kind === 'min_salary')!.payload.amount).toBe(8000);

    const profile = repos.getProfile();
    const job = {
      title: 'Analista de Suporte Pleno',
      company: 'Empresa Ficticia',
      location: '',
      workMode: 'any' as const,
      contractType: 'any' as const,
      description: '',
      postedAt: null,
      salaryText: null,
    };
    expect(evaluateDeterministicCriteria(job, profile, repos.listAgentRules(true)).passed).toBe(false);

    const exclude = rules.find((r) => r.kind === 'exclude_keyword')!;
    await invoke(IPC_CHANNELS.RULES_TOGGLE, { id: exclude.id, active: false });
    expect(evaluateDeterministicCriteria(job, profile, repos.listAgentRules(true)).passed).toBe(true);

    const left = (await invoke(IPC_CHANNELS.RULES_DELETE, exclude.id)) as unknown[];
    expect(left).toHaveLength(1);

    // History survives a restart (persisted).
    expect(((await invoke(IPC_CHANNELS.CHAT_LIST)) as unknown[]).length).toBe(6);
  });

  it('explains discards, summarizes the day and reports status from real data', async () => {
    repos.upsertJob({
      externalId: 'd1',
      platform: 'greenhouse',
      title: 'Desenvolvedor Java',
      company: 'Empresa Ficticia',
      location: '',
      workMode: 'any',
      contractType: 'any',
      salaryText: null,
      description: '',
      url: 'https://boards.greenhouse.io/ficticia/jobs/9',
      applyUrl: 'https://boards.greenhouse.io/ficticia/jobs/9',
      postedAt: null,
      fingerprint: 'fp-chat-d1',
      status: 'discarded',
      discardReason: 'Compatibilidade 40/100 abaixo do mínimo configurado (70).',
      score: 40,
      analysis: null,
    });
    let history = (await invoke(IPC_CHANNELS.CHAT_SEND, { text: 'Por que descartou a vaga da Empresa Ficticia?' })) as Array<{ content: string }>;
    expect(history.at(-1)!.content).toContain('Desenvolvedor Java');
    expect(history.at(-1)!.content).toContain('40/100');

    history = (await invoke(IPC_CHANNELS.CHAT_SEND, { text: 'resumo das candidaturas de hoje' })) as Array<{ content: string }>;
    expect(history.at(-1)!.content).toMatch(/Hoje: 0 candidatura/);
    expect(history.at(-1)!.content).toMatch(/descartadas: 1/);

    history = (await invoke(IPC_CHANNELS.CHAT_SEND, { text: 'Qual a capital da França?' })) as Array<{ content: string }>;
    expect(history.at(-1)!.content).toMatch(/Não entendi/);
  });

  it('chat URL request respects mode/platform authorization and blocks duplicates', async () => {
    repos.saveSettings({ operationMode: 'manual' });
    let res = orch.requestApplicationFromUrl('https://jobs.lever.co/ficticia/abc');
    expect(res.action).toBe('registered_only');
    expect(repos.listTasks(20).filter((t) => t.type !== 'search_jobs')).toHaveLength(0);

    repos.saveSettings({ operationMode: 'assisted' });
    res = orch.requestApplicationFromUrl('https://jobs.lever.co/ficticia/abc?utm_source=x');
    expect(res.action).toBe('prepare_application');
    expect(res.jobId).toBeTruthy();
    expect(repos.listJobs({ limit: 10 }).filter((j) => j.url.includes('lever.co'))).toHaveLength(1);

    repos.saveSettings({ operationMode: 'autonomous' });
    repos.savePlatform('greenhouse', { enabled: true, allowAutonomous: true, capabilityStatus: 'active' });
    res = orch.requestApplicationFromUrl('https://boards.greenhouse.io/ficticia/jobs/77');
    expect(res.action).toBe('autonomous_apply');

    repos.createOrUpdateApplication({
      job: repos.getJobById(res.jobId!)!,
      mode: 'autonomous',
      status: 'confirmed',
      submittedAt: new Date().toISOString(),
    });
    expect(orch.requestApplicationFromUrl('https://boards.greenhouse.io/ficticia/jobs/77').action).toBe('already_applied');
    expect(orch.requestApplicationFromUrl('javascript:alert(1)').action).toBe('invalid_url');
  });

  it('imports and removes the English resume next to the Portuguese one, without touching profile sections', async () => {
    const src = path.join(tmpDir, 'resume-en.txt');
    fs.writeFileSync(src, 'Pessoa Teste\nSoftware Engineer\nExperience: Built Node.js APIs for payments at Empresa Ficticia.\n');
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [src] });
    const before = repos.getProfile();
    const res = (await invoke(IPC_CHANNELS.PROFILE_IMPORT_RESUME_EN_DIALOG)) as {
      cancelled: boolean;
      profile: { resumeEnFilePath: string; resumeEnFileName: string; experiences: unknown[]; resumeFilePath: string | null };
    };
    expect(res.cancelled).toBe(false);
    expect(res.profile.resumeEnFileName).toBe('resume-en.txt');
    expect(res.profile.resumeEnFilePath.startsWith(path.join(tmpDir, 'resumes'))).toBe(true);
    expect(fs.existsSync(res.profile.resumeEnFilePath)).toBe(true);
    expect(res.profile.experiences).toEqual(before.experiences);
    expect(res.profile.resumeFilePath).toBe(before.resumeFilePath);

    const removed = (await invoke(IPC_CHANNELS.PROFILE_REMOVE_RESUME_EN)) as { resumeEnFilePath: string | null };
    expect(removed.resumeEnFilePath).toBeNull();
    expect(fs.existsSync(res.profile.resumeEnFilePath)).toBe(false);
  });

  it('approval hash ignores the EN resume until one exists (no mass invalidation after upgrade)', () => {
    const p = repos.getProfile();
    expect(computeProfileApprovalHash({ ...p, resumeEnFilePath: null, resumeEnFileName: null })).toBe(
      computeProfileApprovalHash(p)
    );
    expect(computeProfileApprovalHash({ ...p, resumeEnFilePath: '/x/en.pdf', resumeEnFileName: 'en.pdf' })).not.toBe(
      computeProfileApprovalHash(p)
    );
  });

  it('saves detailed profile and vault via IPC; vault values never reach the activity log', async () => {
    const detailed = 'Projetos\nAPIs de pagamentos em Node.js.';
    const saved = (await invoke(IPC_CHANNELS.PROFILE_SAVE_DETAILED, { detailedProfile: detailed })) as { detailedProfile: string };
    expect(saved.detailedProfile).toBe(detailed);
    expect(() => invoke(IPC_CHANNELS.PROFILE_SAVE_DETAILED, { detailedProfile: 'x'.repeat(40_001) })).toThrow();

    await invoke(IPC_CHANNELS.VAULT_SAVE, { cpf: '000.000.000-00', addressCity: 'Cidade Ficticia' });
    const vault = (await invoke(IPC_CHANNELS.VAULT_GET)) as Record<string, string>;
    expect(vault.cpf).toBe('000.000.000-00');
    expect(() => invoke(IPC_CHANNELS.VAULT_SAVE, { unknownField: 'x' })).toThrow();

    // Stored encrypted-at-rest column never holds the clear value.
    const raw = db.all<{ encrypted_value: string }>('SELECT encrypted_value FROM personal_vault');
    expect(raw.every((r) => !r.encrypted_value.includes('000.000.000-00'))).toBe(true);
    const logs = JSON.stringify(repos.listLogs(200));
    expect(logs).toContain('Documentos e endereço protegidos');
    expect(logs).not.toContain('000.000.000-00');
  });
});
