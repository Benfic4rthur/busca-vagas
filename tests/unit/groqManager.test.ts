import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '../../src/main/db/database';
import { AppRepositories } from '../../src/main/db/repositories';
import { GroqClient, parseGroqDurationSeconds } from '../../src/main/groq/client';
import {
  GroqManager,
  GroqPaidCallsBlockedError,
  GroqQuotaExhaustedError,
} from '../../src/main/groq/manager';
import { PersistentTaskQueue } from '../../src/main/orchestrator/taskQueue';
import { SecretStore } from '../../src/main/security/secretStore';

const ALL_THREE_MODELS = [
  { id: 'openai/gpt-oss-20b', owned_by: 'OpenAI', context_window: 131072, active: true },
  { id: 'openai/gpt-oss-120b', owned_by: 'OpenAI', context_window: 131072, active: true },
  { id: 'qwen/qwen3.8-27b', owned_by: 'Alibaba Cloud', context_window: 131072, active: true },
];

describe('GroqManager — quotas (TPM/TPD/RPM/RPD/ITPM/OTPM), 12-key batch, smart routing & billing guard', () => {
  let tmpDir: string;
  let dbPath: string;
  let db: SqliteDatabase;
  let repos: AppRepositories;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-groq-'));
    dbPath = path.join(tmpDir, 'test.sqlite');
    db = new SqliteDatabase(dbPath);
    await db.open();
    repos = new AppRepositories(db, new SecretStore(tmpDir, false));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses official Groq reset duration headers accurately', () => {
    expect(parseGroqDurationSeconds('2m59.56s')).toBe(180);
    expect(parseGroqDurationSeconds('7.66s')).toBe(8);
    expect(parseGroqDurationSeconds('1h2m3s')).toBe(3723);
    expect(parseGroqDurationSeconds('500ms')).toBe(1);
    expect(parseGroqDurationSeconds('45')).toBe(45);
    expect(parseGroqDurationSeconds(null)).toBeNull();
  });

  it('distinguishes confirmed HTTP headers vs local estimates and preserves remainingRequests on a TPM 429', async () => {
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';

      if (url.endsWith('/models')) {
        return new Response(JSON.stringify({ data: ALL_THREE_MODELS }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (auth.includes('gsk_org1_key')) {
        return new Response('Rate limit reached for tokens per minute (TPM)', {
          status: 429,
          headers: {
            'x-ratelimit-limit-requests': '100',
            'x-ratelimit-remaining-requests': '95',
            'x-ratelimit-reset-requests': '12h',
            'x-ratelimit-limit-tokens': '8000',
            'x-ratelimit-remaining-tokens': '0',
            'x-ratelimit-reset-tokens': '45s',
          },
        });
      }

      return new Response(
        JSON.stringify({
          model: 'openai/gpt-oss-20b',
          choices: [{ message: { content: '{"ok":true}' } }],
          usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
        }),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'x-ratelimit-limit-requests': '100',
            'x-ratelimit-remaining-requests': '99',
            'x-ratelimit-reset-requests': '12h',
            'x-ratelimit-limit-tokens': '8000',
            'x-ratelimit-remaining-tokens': '7850',
            'x-ratelimit-reset-tokens': '15s',
          },
        }
      );
    };

    const manager = new GroqManager(repos, new GroqClient(mockFetch));
    await manager.addAndValidateKey('Chave Org 1', 'org-1', 'gsk_org1_key_1234567890');
    await manager.addAndValidateKey('Chave Org 2', 'org-2', 'gsk_org2_key_1234567890');

    const res = await manager.complete({
      taskName: 'unit_test_task',
      taskType: 'routine',
      complexity: 'simple',
      messages: [{ role: 'user', content: 'Olá' }],
    });

    expect(res.orgGroup).toBe('org-2');
    expect(res.modelUsed).toBe('openai/gpt-oss-20b');

    const org1Quota = manager
      .listQuotas()
      .find((q) => q.orgGroup === 'org-1' && q.modelId === 'openai/gpt-oss-20b')!;
    expect(org1Quota.remainingRequests).toBe(95);
    expect(org1Quota.rpdSource).toBe('confirmed');
    expect(org1Quota.remainingTokens).toBe(0);
    expect(org1Quota.tpmSource).toBe('confirmed');
    expect(org1Quota.tpdSource).toBe('estimated');
    expect(org1Quota.rpmSource).toBe('estimated');
    expect(org1Quota.cooldownUntil).not.toBeNull();
  });

  it('routes routine/job analysis/compatibility/resume tasks to GPT-OSS 20B and complex planning/forms/problem-solving to GPT-OSS 120B', async () => {
    const calledModels: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      if (String(input).endsWith('/models')) {
        return new Response(JSON.stringify({ data: ALL_THREE_MODELS }), { status: 200 });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
      calledModels.push(body.model);
      return new Response(
        JSON.stringify({
          model: body.model,
          choices: [{ message: { content: '{"ok":true}' } }],
          usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
        }),
        { status: 200 }
      );
    };

    const manager = new GroqManager(repos, new GroqClient(mockFetch));
    await manager.addAndValidateKey('Conta Principal', 'org-1', 'gsk_routing_test_1234567890');

    const routine = await manager.complete({
      taskName: 'routine_check',
      taskType: 'routine',
      complexity: 'simple',
      messages: [{ role: 'user', content: 'Classifique rapidamente' }],
    });
    const jobAnalysis = await manager.complete({
      taskName: 'analyze_job',
      taskType: 'job_analysis',
      complexity: 'standard',
      messages: [{ role: 'user', content: 'Analise esta vaga' }],
    });
    const compat = await manager.complete({
      taskName: 'analyze_job_compatibility',
      taskType: 'compatibility_classification',
      complexity: 'standard',
      messages: [{ role: 'user', content: 'Calcule compatibilidade' }],
    });
    const resume = await manager.complete({
      taskName: 'structure_resume_profile',
      taskType: 'resume_processing',
      complexity: 'standard',
      messages: [{ role: 'user', content: 'Extraia currículo' }],
    });
    const planning = await manager.complete({
      taskName: 'career_plan',
      taskType: 'planning',
      complexity: 'complex',
      messages: [{ role: 'user', content: 'Planeje estratégia complexa' }],
    });
    const unknownForm = await manager.complete({
      taskName: 'interpret_unknown_form',
      taskType: 'unknown_form_interpretation',
      complexity: 'complex',
      messages: [{ role: 'user', content: 'Interprete este formulário desconhecido' }],
    });
    const problemSolving = await manager.complete({
      taskName: 'solve_failure',
      taskType: 'problem_solving',
      complexity: 'complex',
      messages: [{ role: 'user', content: 'Diagnostique o problema' }],
    });

    expect(routine.modelUsed).toBe('openai/gpt-oss-20b');
    expect(jobAnalysis.modelUsed).toBe('openai/gpt-oss-20b');
    expect(compat.modelUsed).toBe('openai/gpt-oss-20b');
    expect(resume.modelUsed).toBe('openai/gpt-oss-20b');
    expect(planning.modelUsed).toBe('openai/gpt-oss-120b');
    expect(unknownForm.modelUsed).toBe('openai/gpt-oss-120b');
    expect(problemSolving.modelUsed).toBe('openai/gpt-oss-120b');
    expect(calledModels).toEqual([
      'openai/gpt-oss-20b',
      'openai/gpt-oss-20b',
      'openai/gpt-oss-20b',
      'openai/gpt-oss-20b',
      'openai/gpt-oss-120b',
      'openai/gpt-oss-120b',
      'openai/gpt-oss-120b',
    ]);
  });

  it('falls back to Qwen 3.8 27B when primary model is exhausted, and skips Qwen cleanly when unavailable in API', async () => {
    // Scenario 1: GPT-OSS 20B hits 429, Qwen 3.8 27B is available -> uses Qwen
    const mockFetchWithQwen: typeof fetch = async (input, init) => {
      if (String(input).endsWith('/models')) {
        return new Response(JSON.stringify({ data: ALL_THREE_MODELS }), { status: 200 });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
      if (body.model === 'openai/gpt-oss-20b') {
        return new Response('TPM limit exceeded', {
          status: 429,
          headers: { 'retry-after': '45', 'x-ratelimit-remaining-tokens': '0' },
        });
      }
      return new Response(
        JSON.stringify({
          model: body.model,
          choices: [{ message: { content: '{"via":"qwen"}' } }],
          usage: { prompt_tokens: 30, completion_tokens: 15, total_tokens: 45 },
        }),
        { status: 200 }
      );
    };

    const manager1 = new GroqManager(repos, new GroqClient(mockFetchWithQwen));
    await manager1.addAndValidateKey('Conta A', 'org-a', 'gsk_qwen_available_123456');

    const fallbackRes = await manager1.complete({
      taskName: 'analyze_job',
      taskType: 'job_analysis',
      complexity: 'standard',
      messages: [{ role: 'user', content: 'Analisar vaga' }],
    });
    expect(fallbackRes.modelUsed).toBe('qwen/qwen3.8-27b');
    expect(fallbackRes.usedFallbackModel).toBe(true);

    // Scenario 2: Qwen 3.8 27B NOT returned by /models (only qwen/qwen3-32b & gpt-oss-120b exist)
    const attemptedModels: string[] = [];
    const mockFetchNoQwen: typeof fetch = async (input, init) => {
      if (String(input).endsWith('/models')) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'openai/gpt-oss-20b', owned_by: 'OpenAI', context_window: 131072, active: true },
              { id: 'openai/gpt-oss-120b', owned_by: 'OpenAI', context_window: 131072, active: true },
              { id: 'qwen/qwen3-32b', owned_by: 'Alibaba Cloud', context_window: 131072, active: true },
            ],
          }),
          { status: 200 }
        );
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
      attemptedModels.push(body.model);
      if (body.model === 'openai/gpt-oss-20b') {
        return new Response('TPM limit exceeded', {
          status: 429,
          headers: { 'retry-after': '40' },
        });
      }
      return new Response(
        JSON.stringify({
          model: body.model,
          choices: [{ message: { content: '{"via":"120b"}' } }],
          usage: { prompt_tokens: 30, completion_tokens: 15, total_tokens: 45 },
        }),
        { status: 200 }
      );
    };

    const db2 = new SqliteDatabase(path.join(tmpDir, 'test2.sqlite'));
    await db2.open();
    const repos2 = new AppRepositories(db2, new SecretStore(tmpDir, false));
    const manager2 = new GroqManager(repos2, new GroqClient(mockFetchNoQwen));
    await manager2.addAndValidateKey('Conta B', 'org-b', 'gsk_no_qwen38_1234567890');

    const validation = await manager2.validateConfiguredModels(
      ['openai/gpt-oss-20b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-120b'],
      false
    );
    expect(validation.find((v) => v.modelId === 'qwen/qwen3.8-27b')?.available).toBe(false);
    expect(validation.find((v) => v.modelId === 'openai/gpt-oss-20b')?.available).toBe(true);

    const res2 = await manager2.complete({
      taskName: 'analyze_job',
      taskType: 'job_analysis',
      complexity: 'standard',
      messages: [{ role: 'user', content: 'Analisar vaga sem qwen' }],
    });

    // Never wastes an HTTP call on unavailable qwen/qwen3.8-27b; jumps straight to gpt-oss-120b
    expect(attemptedModels).not.toContain('qwen/qwen3.8-27b');
    expect(res2.modelUsed).toBe('openai/gpt-oss-120b');
    db2.close();
  });

  it('blocks inadequate alternative models (too small capability tier or context window) for complex tasks', async () => {
    const calledModels: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      if (String(input).endsWith('/models')) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'openai/gpt-oss-120b', owned_by: 'OpenAI', context_window: 131072, active: true },
              { id: 'llama-3.2-1b-preview', owned_by: 'Meta', context_window: 2000, active: true },
            ],
          }),
          { status: 200 }
        );
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
      calledModels.push(body.model);
      return new Response('TPM limit reached', {
        status: 429,
        headers: { 'retry-after': '30' },
      });
    };

    const manager = new GroqManager(repos, new GroqClient(mockFetch));
    await manager.addAndValidateKey('Conta C', 'org-c', 'gsk_inadequate_alt_123456');
    repos.saveSettings({
      modelComplex: 'openai/gpt-oss-120b',
      preferredAlternativeModel: 'llama-3.2-1b-preview',
      fallbackModels: ['llama-3.2-1b-preview'],
    });

    await expect(
      manager.complete({
        taskName: 'deep_planning',
        taskType: 'planning',
        complexity: 'complex',
        messages: [{ role: 'user', content: 'Planeje a estratégia completa de carreira.' }],
      })
    ).rejects.toBeInstanceOf(GroqQuotaExhaustedError);

    // Must NEVER fall back to llama-3.2-1b-preview (tier 'simple' < minCapability 'standard')
    expect(calledModels).toEqual(['openai/gpt-oss-120b']);
  });

  it('registers 12 keys in batch across 12 distinct organizations, enforces shared org ceilings without duplication, and balances load', async () => {
    const callsByAuth = new Map<string, number>();
    const mockFetch: typeof fetch = async (input, init) => {
      const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';
      if (String(input).endsWith('/models')) {
        return new Response(JSON.stringify({ data: ALL_THREE_MODELS }), { status: 200 });
      }
      callsByAuth.set(auth, (callsByAuth.get(auth) ?? 0) + 1);
      return new Response(
        JSON.stringify({
          model: 'openai/gpt-oss-20b',
          choices: [{ message: { content: '{"ok":true}' } }],
          usage: { prompt_tokens: 1500, completion_tokens: 500, total_tokens: 2000 },
        }),
        { status: 200 }
      );
    };

    const manager = new GroqManager(repos, new GroqClient(mockFetch));
    const batchItems = Array.from({ length: 12 }, (_, idx) => ({
      label: `Conta Teste ${idx + 1}`,
      orgGroup: `org-${idx + 1}`,
      projectGroup: 'busca-vagas',
      apiKey: `gsk_batch_account_${String(idx + 1).padStart(2, '0')}_secretkey`,
    }));

    const batchResult = await manager.addKeysBatch(batchItems);
    expect(batchResult.addedCount).toBe(12);
    expect(batchResult.validCount).toBe(12);
    expect(batchResult.failedCount).toBe(0);

    // Add a 2nd key inside org-1 to prove org-level consolidation (13 keys, still 12 distinct orgs!)
    await manager.addAndValidateKey('Conta Teste 1 - Extra', 'org-1', 'gsk_batch_org1_second_key', {
      projectGroup: 'projeto-secundario',
    });

    const dashboard = manager.getQuotaDashboard();
    expect(dashboard.totalKeys).toBe(13);
    expect(dashboard.distinctOrganizations).toBe(12);
    expect(dashboard.activeDistinctOrganizations).toBe(12);

    // Dispatch 12 calls: headroom balancing should spread them across all 12 distinct orgs!
    const orgsUsed = new Set<string>();
    for (let i = 0; i < 12; i++) {
      const res = await manager.complete({
        taskName: `job_batch_${i}`,
        taskType: 'job_analysis',
        complexity: 'standard',
        maxTokens: 500,
        messages: [{ role: 'user', content: `Vaga ${i}` }],
      });
      orgsUsed.add(res.orgGroup);
    }
    expect(orgsUsed.size).toBe(12);
  });

  it('enforces shared organization ceiling across sibling keys and performs pre-flight reservation for concurrent calls', async () => {
    let releaseFirstCall!: () => void;
    const firstCallGate = new Promise<void>((resolve) => {
      releaseFirstCall = resolve;
    });
    const usedOrgsInOrder: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';
      if (String(input).endsWith('/models')) {
        return new Response(JSON.stringify({ data: ALL_THREE_MODELS }), { status: 200 });
      }
      if (auth.includes('org_shared_k1')) {
        usedOrgsInOrder.push('org-shared');
        await firstCallGate;
      } else if (auth.includes('org_shared_k2')) {
        usedOrgsInOrder.push('org-shared-sibling-SHOULD-NOT-RUN');
      } else {
        usedOrgsInOrder.push('org-backup');
      }

      return new Response(
        JSON.stringify({
          model: 'openai/gpt-oss-20b',
          choices: [{ message: { content: '{"ok":true}' } }],
          usage: { prompt_tokens: 4500, completion_tokens: 500, total_tokens: 5000 },
        }),
        { status: 200 }
      );
    };

    const manager = new GroqManager(repos, new GroqClient(mockFetch));
    await manager.addAndValidateKey('Shared K1', 'org-shared', 'gsk_org_shared_k1_123456');
    await manager.addAndValidateKey('Shared K2', 'org-shared', 'gsk_org_shared_k2_123456');
    await manager.addAndValidateKey('Backup K', 'org-backup', 'gsk_org_backup_k1_123456');

    // Configure strict 6,000 TPM limit for openai/gpt-oss-20b so 2 concurrent ~4,600-token calls cannot fit in one org
    manager.saveModelLimit({
      modelId: 'openai/gpt-oss-20b',
      tpm: 6000,
      tpd: 200000,
      rpm: 10,
      rpd: 100,
    });

    const largePrompt = 'A'.repeat(14_000); // ~3,970 prompt tokens + 1,000 maxTokens = ~4,970 reserved tokens
    const p1 = manager.complete({
      taskName: 'concurrent_1',
      taskType: 'job_analysis',
      complexity: 'standard',
      maxTokens: 1000,
      messages: [{ role: 'user', content: largePrompt }],
    });

    // While p1 holds ~4,970 reserved tokens in org-shared, p2 MUST see the in-flight reservation and route to org-backup
    const p2 = manager.complete({
      taskName: 'concurrent_2',
      taskType: 'job_analysis',
      complexity: 'standard',
      maxTokens: 1000,
      messages: [{ role: 'user', content: largePrompt }],
    });

    const res2 = await p2;
    expect(res2.orgGroup).toBe('org-backup');

    releaseFirstCall();
    const res1 = await p1;
    expect(res1.orgGroup).toBe('org-shared');
    expect(usedOrgsInOrder).not.toContain('org-shared-sibling-SHOULD-NOT-RUN');

    // After reconciliation, in-flight reservations must return to 0 and actual usage must be persisted
    const state = manager.quotaTracker.getEffectiveQuotaState('org-shared', 'openai/gpt-oss-20b');
    expect(state.reservedRequests).toBe(0);
    expect(state.reservedTokens).toBe(0);
    expect(state.usedTpd).toBe(5000);
  });

  it('enforces local ITPM, OTPM, RPM, and TPD limits and persists counters + manual settings across restarts', async () => {
    const mockFetch: typeof fetch = async (input) => {
      if (String(input).endsWith('/models')) {
        return new Response(JSON.stringify({ data: ALL_THREE_MODELS }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          model: 'openai/gpt-oss-120b',
          choices: [{ message: { content: '{"ok":true}' } }],
          usage: { prompt_tokens: 900, completion_tokens: 400, total_tokens: 1300 },
        }),
        { status: 200 }
      );
    };

    const manager1 = new GroqManager(repos, new GroqClient(mockFetch));
    await manager1.addAndValidateKey('Persist Key', 'org-persist', 'gsk_persist_key_1234567890', {
      projectGroup: 'proj-alpha',
    });

    // Save manual override: force routine tasks to use openai/gpt-oss-120b, disable fallback, and set strict ITPM/OTPM/RPM
    repos.saveSettings({
      taskModelOverrides: { routine: 'openai/gpt-oss-120b' },
      autoFallbackEnabled: false,
    });
    manager1.saveModelLimit({
      orgGroup: 'org-persist',
      modelId: 'openai/gpt-oss-120b',
      tpm: 8000,
      tpd: 2000,
      rpm: 1,
      rpd: 100,
      itpm: 1200,
      otpm: 600,
    });

    const firstRes = await manager1.complete({
      taskName: 'manual_override_test',
      taskType: 'routine',
      complexity: 'simple',
      maxTokens: 300,
      messages: [{ role: 'user', content: 'Teste de persistência' }],
    });
    expect(firstRes.modelUsed).toBe('openai/gpt-oss-120b');
    expect(firstRes.projectGroup).toBe('proj-alpha');

    // Simulate full application restart (close DB & reopen fresh instances)
    db.close();
    db = new SqliteDatabase(dbPath);
    await db.open();
    repos = new AppRepositories(db, new SecretStore(tmpDir, false));
    const manager2 = new GroqManager(repos, new GroqClient(mockFetch));

    // Verify manual settings & limits persisted
    expect(repos.getSettings().taskModelOverrides.routine).toBe('openai/gpt-oss-120b');
    expect(repos.getSettings().autoFallbackEnabled).toBe(false);
    expect(manager2.listModelLimits()).toHaveLength(1);

    // Because rpm=1 was already consumed before restart (and persisted in SQLite), a second immediate call must pause!
    const quotaAfterRestart = manager2.quotaTracker.getEffectiveQuotaState(
      'org-persist',
      'openai/gpt-oss-120b'
    );
    expect(quotaAfterRestart.usedRpm).toBe(1);
    expect(quotaAfterRestart.remainingRpm).toBe(0);
    expect(quotaAfterRestart.usedTpd).toBe(1300);
    expect(quotaAfterRestart.usedItpm).toBe(900);
    expect(quotaAfterRestart.usedOtpm).toBe(400);

    await expect(
      manager2.complete({
        taskName: 'after_restart_should_pause',
        taskType: 'routine',
        complexity: 'simple',
        maxTokens: 300,
        messages: [{ role: 'user', content: 'Segunda chamada imediata' }],
      })
    ).rejects.toBeInstanceOf(GroqQuotaExhaustedError);
  });

  it('strictly blocks paid keys, paid models, and billing errors unless explicitly authorized by user', async () => {
    let httpCalls = 0;
    const mockFetch: typeof fetch = async (input) => {
      if (String(input).endsWith('/models')) {
        return new Response(JSON.stringify({ data: ALL_THREE_MODELS }), { status: 200 });
      }
      httpCalls++;
      return new Response(
        JSON.stringify({
          model: 'openai/gpt-oss-20b',
          choices: [{ message: { content: '{"paid":true}' } }],
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        }),
        { status: 200 }
      );
    };

    const manager = new GroqManager(repos, new GroqClient(mockFetch));
    const added = await manager.addAndValidateKey('Chave Paga', 'org-paid', 'gsk_paid_key_1234567890', {
      planTier: 'paid',
      allowPaidUsage: false,
    });

    // Default settings have allowPaidCalls = false -> must block with zero chat completion calls!
    expect(repos.getSettings().allowPaidCalls).toBe(false);
    await expect(
      manager.complete({
        taskName: 'paid_guard_check',
        taskType: 'routine',
        complexity: 'simple',
        messages: [{ role: 'user', content: 'Teste' }],
      })
    ).rejects.toBeInstanceOf(GroqPaidCallsBlockedError);
    expect(httpCalls).toBe(0);

    // Even with a free key, marking a model as isPaidModel=true blocks it while allowPaidCalls=false
    await manager.addAndValidateKey('Chave Free', 'org-free', 'gsk_free_key_1234567890', {
      planTier: 'free',
    });
    manager.saveModelLimit({
      modelId: 'openai/gpt-oss-20b',
      tpm: 8000,
      tpd: 200000,
      rpm: 10,
      rpd: 100,
      isPaidModel: true,
    });
    repos.saveSettings({ autoFallbackEnabled: false });

    await expect(
      manager.complete({
        taskName: 'paid_model_guard',
        taskType: 'routine',
        complexity: 'simple',
        messages: [{ role: 'user', content: 'Teste modelo pago' }],
      })
    ).rejects.toBeInstanceOf(GroqPaidCallsBlockedError);
    expect(httpCalls).toBe(0);

    // Once user explicitly authorizes paid calls & paid usage on key, execution succeeds
    repos.saveSettings({ allowPaidCalls: true });
    manager.updateKeyMeta(added.key.id, { allowPaidUsage: true });
    const res = await manager.complete({
      taskName: 'authorized_paid_call',
      taskType: 'routine',
      complexity: 'simple',
      messages: [{ role: 'user', content: 'Autorizado' }],
    });
    expect(res.content).toBe('{"paid":true}');
    expect(httpCalls).toBe(1);
  });

  it('fails over to another key within the SAME organization when an individual key gets HTTP 401', async () => {
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';

      if (url.endsWith('/models')) {
        return new Response(JSON.stringify({ data: ALL_THREE_MODELS }), { status: 200 });
      }

      if (auth.includes('gsk_same_org_revoked')) {
        return new Response('Invalid API key', { status: 401 });
      }

      return new Response(
        JSON.stringify({
          model: 'openai/gpt-oss-20b',
          choices: [{ message: { content: '{"recovered":true}' } }],
          usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    const manager = new GroqManager(repos, new GroqClient(mockFetch));
    const k1 = await manager.addAndValidateKey(
      'Chave Revogada',
      'org-shared',
      'gsk_same_org_revoked_12345'
    );
    const k2 = await manager.addAndValidateKey(
      'Chave Saudável',
      'org-shared',
      'gsk_same_org_healthy_12345'
    );

    const res = await manager.complete({
      taskName: 'same_org_auth_failover',
      taskType: 'routine',
      complexity: 'simple',
      messages: [{ role: 'user', content: 'Teste' }],
    });

    expect(res.keyId).toBe(k2.key.id);
    expect(res.orgGroup).toBe('org-shared');
    expect(manager.listKeys().find((k) => k.id === k1.key.id)?.isValid).toBe(false);
    expect(manager.listKeys().find((k) => k.id === k2.key.id)?.isValid).toBe(true);
  });

  it('validates configured models against active Groq API keys and detects deactivated models', async () => {
    const mockFetch: typeof fetch = async (input) => {
      if (String(input).endsWith('/models')) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'openai/gpt-oss-20b', owned_by: 'OpenAI', context_window: 131072, active: true },
              { id: 'openai/gpt-oss-120b', owned_by: 'OpenAI', context_window: 131072, active: true },
              { id: 'qwen/qwen3.8-27b', owned_by: 'Alibaba Cloud', context_window: 131072, active: false },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 200 });
    };

    const manager = new GroqManager(repos, new GroqClient(mockFetch));
    await manager.addAndValidateKey('Principal', 'org-1', 'gsk_models_check_1234567890');

    const report = await manager.validateConfiguredModels(
      ['openai/gpt-oss-20b', 'qwen/qwen3.8-27b', 'modelo-inexistente-xyz'],
      true
    );

    expect(report.find((r) => r.modelId === 'openai/gpt-oss-20b')?.available).toBe(true);
    expect(report.find((r) => r.modelId === 'qwen/qwen3.8-27b')?.available).toBe(false);
    expect(report.find((r) => r.modelId === 'qwen/qwen3.8-27b')?.active).toBe(false);
    expect(report.find((r) => r.modelId === 'modelo-inexistente-xyz')?.available).toBe(false);
  });

  it('throws GroqQuotaExhaustedError with resume timestamp when all models/keys are rate-limited', async () => {
    const mockFetch: typeof fetch = async (input) => {
      if (String(input).endsWith('/models')) {
        return new Response(JSON.stringify({ data: ALL_THREE_MODELS }), { status: 200 });
      }
      return new Response('too many requests', {
        status: 429,
        headers: { 'retry-after': '90' },
      });
    };

    const manager = new GroqManager(repos, new GroqClient(mockFetch));
    await manager.addAndValidateKey('Unica', 'org-unica', 'gsk_only_key_1234567890');
    repos.saveSettings({
      modelSimple: 'openai/gpt-oss-20b',
      autoFallbackEnabled: false,
    });

    await expect(
      manager.complete({
        taskName: 'quota_check',
        taskType: 'routine',
        complexity: 'simple',
        messages: [{ role: 'user', content: 'Teste' }],
      })
    ).rejects.toBeInstanceOf(GroqQuotaExhaustedError);
  });

  it('tracks separate project consumption/reservations while simultaneously enforcing shared organization ceilings', async () => {
    const mockFetch: typeof fetch = async (input) => {
      if (String(input).endsWith('/models')) {
        return new Response(JSON.stringify({ data: ALL_THREE_MODELS }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          model: 'openai/gpt-oss-20b',
          choices: [{ message: { content: '{"ok":true}' } }],
          usage: { prompt_tokens: 400, completion_tokens: 100, total_tokens: 500 },
        }),
        { status: 200 }
      );
    };

    const manager = new GroqManager(repos, new GroqClient(mockFetch));
    await manager.addAndValidateKey('Chave Proj A', 'org-shared', 'gsk_proj_a_key_1234567890', {
      projectGroup: 'proj-a',
    });
    await manager.addAndValidateKey('Chave Proj B', 'org-shared', 'gsk_proj_b_key_1234567890', {
      projectGroup: 'proj-b',
    });

    // Org ceiling: 2 RPM total; Project A cap: 1 RPM; Project B cap: 2 RPM
    repos.saveSettings({ autoFallbackEnabled: false });
    manager.saveModelLimit({
      orgGroup: 'org-shared',
      modelId: 'openai/gpt-oss-20b',
      tpm: 8000,
      tpd: 200000,
      rpm: 2,
      rpd: 100,
      itpm: 2000,
      otpm: 1000,
    });
    manager.saveModelLimit({
      orgGroup: 'org-shared',
      projectGroup: 'proj-a',
      modelId: 'openai/gpt-oss-20b',
      tpm: 4000,
      tpd: 50000,
      rpm: 1,
      rpd: 50,
      itpm: 1000,
      otpm: 500,
    });
    manager.saveModelLimit({
      orgGroup: 'org-shared',
      projectGroup: 'proj-b',
      modelId: 'openai/gpt-oss-20b',
      tpm: 4000,
      tpd: 50000,
      rpm: 2,
      rpd: 50,
      itpm: 1000,
      otpm: 500,
    });

    // Call 1 uses one of the projects (say proj-a or proj-b); Call 2 must succeed using the other project
    const r1 = await manager.complete({
      taskName: 'proj_call_1',
      taskType: 'routine',
      complexity: 'simple',
      maxTokens: 200,
      messages: [{ role: 'user', content: 'Chamada 1' }],
    });
    const r2 = await manager.complete({
      taskName: 'proj_call_2',
      taskType: 'routine',
      complexity: 'simple',
      maxTokens: 200,
      messages: [{ role: 'user', content: 'Chamada 2' }],
    });
    expect(r1.orgGroup).toBe('org-shared');
    expect(r2.orgGroup).toBe('org-shared');

    // Call 3 must be blocked by the shared org RPM=2 ceiling even if proj-b had RPM=2 individually!
    await expect(
      manager.complete({
        taskName: 'proj_call_3',
        taskType: 'routine',
        complexity: 'simple',
        maxTokens: 200,
        messages: [{ role: 'user', content: 'Chamada 3' }],
      })
    ).rejects.toBeInstanceOf(GroqQuotaExhaustedError);

    const dashboard = manager.getQuotaDashboard();
    const orgSummary = dashboard.organizations.find((o) => o.orgGroup === 'org-shared')!;
    expect(orgSummary.projects.sort()).toEqual(['proj-a', 'proj-b']);
    expect(orgSummary.projectQuotas.length).toBeGreaterThanOrEqual(2);
    const projA = orgSummary.projectQuotas.find(
      (p) => p.projectGroup === 'proj-a' && p.modelId === 'openai/gpt-oss-20b'
    )!;
    const projB = orgSummary.projectQuotas.find(
      (p) => p.projectGroup === 'proj-b' && p.modelId === 'openai/gpt-oss-20b'
    )!;
    expect(projA.hasProjectLimits).toBe(true);
    expect(projB.hasProjectLimits).toBe(true);
    // Shared org ceiling is 0 remaining RPM, so effectiveRemainingRpm on BOTH projects must be 0
    expect(projA.effectiveRemainingRpm).toBe(0);
    expect(projB.effectiveRemainingRpm).toBe(0);
    // ITPM/OTPM availability is populated
    expect(projA.effectiveRemainingItpm).not.toBeNull();
    expect(projA.effectiveRemainingOtpm).not.toBeNull();
  });

  it('preserves last confirmed header anchor separately, deducts subsequent unreconciled consumption, and expires accurately', async () => {
    let fakeNowMs = Date.parse('2026-12-19T12:00:00.000Z');
    const timedRepos = new AppRepositories(
      db,
      new SecretStore(tmpDir, false),
      () => new Date(fakeNowMs)
    );

    let callIndex = 0;
    const mockFetch: typeof fetch = async (input) => {
      if (String(input).endsWith('/models')) {
        return new Response(JSON.stringify({ data: ALL_THREE_MODELS }), { status: 200 });
      }
      callIndex++;
      if (callIndex === 1) {
        // Call 1 returns BOTH RPD and TPM confirmed headers
        return new Response(
          JSON.stringify({
            model: 'openai/gpt-oss-20b',
            choices: [{ message: { content: '{"step":1}' } }],
            usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
          }),
          {
            status: 200,
            headers: {
              'x-ratelimit-limit-requests': '100',
              'x-ratelimit-remaining-requests': '95',
              'x-ratelimit-reset-requests': '12h',
              'x-ratelimit-limit-tokens': '8000',
              'x-ratelimit-remaining-tokens': '7000',
              'x-ratelimit-reset-tokens': '30s',
            },
          }
        );
      }
      if (callIndex === 2) {
        // Call 2 returns ONLY TPM headers (omits all RPD headers!)
        return new Response(
          JSON.stringify({
            model: 'openai/gpt-oss-20b',
            choices: [{ message: { content: '{"step":2}' } }],
            usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
          }),
          {
            status: 200,
            headers: {
              'x-ratelimit-limit-tokens': '8000',
              'x-ratelimit-remaining-tokens': '6500',
              'x-ratelimit-reset-tokens': '25s',
            },
          }
        );
      }
      // Call 3 returns ONLY RPD headers (omits all TPM headers!)
      return new Response(
        JSON.stringify({
          model: 'openai/gpt-oss-20b',
          choices: [{ message: { content: '{"step":3}' } }],
          usage: { prompt_tokens: 140, completion_tokens: 60, total_tokens: 200 },
        }),
        {
          status: 200,
          headers: {
            'x-ratelimit-limit-requests': '100',
            'x-ratelimit-remaining-requests': '93',
            'x-ratelimit-reset-requests': '11h59m',
          },
        }
      );
    };

    const manager = new GroqManager(timedRepos, new GroqClient(mockFetch));
    await manager.addAndValidateKey('Header Key', 'org-hdr', 'gsk_partial_headers_1234567');

    await manager.complete({
      taskName: 'hdr_1',
      taskType: 'routine',
      complexity: 'simple',
      messages: [{ role: 'user', content: 'Um' }],
    });

    // Advance 5 seconds and execute call 2 with partial headers (no RPD headers)
    fakeNowMs += 5_000;
    await manager.complete({
      taskName: 'hdr_2',
      taskType: 'routine',
      complexity: 'simple',
      messages: [{ role: 'user', content: 'Dois' }],
    });

    // Raw DB preserves the last confirmed RPD anchor (95) separately with 1 unreconciled request
    const rawAfterCall2 = timedRepos.getRawGroqQuota('org-hdr', 'openai/gpt-oss-20b')!;
    expect(rawAfterCall2.remainingRequests).toBe(95);
    expect(rawAfterCall2.rpdUnreconciledRequests).toBe(1);
    expect(rawAfterCall2.rpdSource).toBe('confirmed');

    // Effective quota deducts the 1 unreconciled request -> 94 (estimated from confirmed anchor)
    const stateAfterCall2 = manager.quotaTracker.getEffectiveQuotaState(
      'org-hdr',
      'openai/gpt-oss-20b'
    );
    expect(stateAfterCall2.remainingRequests).toBe(94);
    expect(stateAfterCall2.rpdSource).toBe('estimated');
    expect(stateAfterCall2.remainingTokens).toBe(6500);
    expect(stateAfterCall2.tpmSource).toBe('confirmed');

    // Advance 5 seconds and execute call 3 with ONLY RPD headers (omits TPM, consumes 200 tokens)
    fakeNowMs += 5_000;
    await manager.complete({
      taskName: 'hdr_3',
      taskType: 'routine',
      complexity: 'simple',
      messages: [{ role: 'user', content: 'Tres' }],
    });

    const rawAfterCall3 = timedRepos.getRawGroqQuota('org-hdr', 'openai/gpt-oss-20b')!;
    expect(rawAfterCall3.remainingRequests).toBe(93);
    expect(rawAfterCall3.rpdUnreconciledRequests).toBe(0);
    expect(rawAfterCall3.remainingTokens).toBe(6500);
    expect(rawAfterCall3.tpmUnreconciledTokens).toBe(200);

    const stateAfterCall3 = manager.quotaTracker.getEffectiveQuotaState(
      'org-hdr',
      'openai/gpt-oss-20b'
    );
    expect(stateAfterCall3.remainingRequests).toBe(93);
    expect(stateAfterCall3.rpdSource).toBe('confirmed');
    expect(stateAfterCall3.remainingTokens).toBe(6300);
    expect(stateAfterCall3.tpmSource).toBe('estimated');

    // Advance 35 seconds (past TPM 25s reset, well before RPD reset)
    fakeNowMs += 35_000;
    const stateAfterTpmExpiry = manager.quotaTracker.getEffectiveQuotaState(
      'org-hdr',
      'openai/gpt-oss-20b'
    );
    expect(stateAfterTpmExpiry.tpmSource).toBe('estimated');
    expect(stateAfterTpmExpiry.rpdSource).toBe('confirmed');
    expect(stateAfterTpmExpiry.remainingRequests).toBe(93);

    // Advance 13 hours (past RPD reset) -> RPD must expire cleanly to estimated
    fakeNowMs += 13 * 3600 * 1000;
    const stateAfterRpdExpiry = manager.quotaTracker.getEffectiveQuotaState(
      'org-hdr',
      'openai/gpt-oss-20b'
    );
    expect(stateAfterRpdExpiry.rpdSource).toBe('estimated');
  });

  it('auto-detects organization and project from API headers when not manually grouped and preserves explicit manual grouping', async () => {
    const mockFetch: typeof fetch = async (input, init) => {
      const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';
      if (String(input).endsWith('/models')) {
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (auth.includes('gsk_auto_key')) {
          headers['groq-organization'] = 'org_detected_alpha';
          headers['groq-project'] = 'proj_detected_1';
        }
        return new Response(JSON.stringify({ data: ALL_THREE_MODELS }), { status: 200, headers });
      }
      return new Response('{}', { status: 200 });
    };

    const manager = new GroqManager(repos, new GroqClient(mockFetch));

    // Batch add with empty orgGroup (conservative default -> eligible for auto-detection)
    const batch = await manager.addKeysBatch([
      {
        label: 'Auto Key',
        orgGroup: '',
        apiKey: 'gsk_auto_key_1234567890',
      },
      {
        label: 'No Header Key 1',
        orgGroup: '',
        apiKey: 'gsk_no_header_1_1234567890',
      },
      {
        label: 'No Header Key 2',
        orgGroup: '',
        apiKey: 'gsk_no_header_2_1234567890',
      },
    ]);

    expect(batch.results[0].key?.orgGroup).toBe('org_detected_alpha');
    expect(batch.results[0].key?.projectGroup).toBe('proj_detected_1');
    expect(batch.results[0].key?.orgSource).toBe('auto');

    // Keys without API org header get their OWN independent organization (each key = distinct account),
    // never a shared 'default' bucket.
    expect(batch.results[1].key?.orgGroup).toBe('org-no-header-key-1');
    expect(batch.results[2].key?.orgGroup).toBe('org-no-header-key-2');
    expect(batch.results[1].key?.orgSource).toBe('auto');

    // Explicit manual grouping is preserved even on re-validation
    const manualKey = batch.results[0].key!;
    manager.updateKeyMeta(manualKey.id, { orgGroup: 'org-manual-override' });
    await manager.validateKey(manualKey.id);
    const reloaded = manager.listKeys().find((k) => k.id === manualKey.id)!;
    expect(reloaded.orgGroup).toBe('org-manual-override');
    expect(reloaded.orgSource).toBe('manual');
  });

  it('computes recovery time as MAX of ONLY blocked dimensions per alternative and MIN across eligible alternatives (including daily exhaustion)', async () => {
    const fakeNowMs = Date.parse('2026-12-19T12:00:00.000Z');
    const timedRepos = new AppRepositories(
      db,
      new SecretStore(tmpDir, false),
      () => new Date(fakeNowMs)
    );

    const mockFetch: typeof fetch = async (input, init) => {
      const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';
      if (String(input).endsWith('/models')) {
        return new Response(JSON.stringify({ data: ALL_THREE_MODELS }), { status: 200 });
      }
      if (auth.includes('gsk_rec_org1')) {
        // Org 1: BOTH cooldown (30s) AND RPD exhausted (reset in 10h) -> MAX blocked = 10h!
        return new Response('Rate limit exceeded for RPD', {
          status: 429,
          headers: {
            'retry-after': '30',
            'x-ratelimit-limit-requests': '100',
            'x-ratelimit-remaining-requests': '0',
            'x-ratelimit-reset-requests': '10h',
            'x-ratelimit-limit-tokens': '8000',
            'x-ratelimit-remaining-tokens': '5000',
            'x-ratelimit-reset-tokens': '10s',
          },
        });
      }
      // Org 2: ONLY TPM exhausted (reset in 45s) while RPD has 90 remaining (reset in 12h) -> MAX blocked = 45s (ignores unblocked 12h RPD)!
      return new Response('Rate limit exceeded for TPM', {
        status: 429,
        headers: {
          'x-ratelimit-limit-requests': '100',
          'x-ratelimit-remaining-requests': '90',
          'x-ratelimit-reset-requests': '12h',
          'x-ratelimit-limit-tokens': '8000',
          'x-ratelimit-remaining-tokens': '0',
          'x-ratelimit-reset-tokens': '45s',
        },
      });
    };

    const manager = new GroqManager(timedRepos, new GroqClient(mockFetch));
    await manager.addAndValidateKey('Org 1', 'org-1', 'gsk_rec_org1_1234567890');
    await manager.addAndValidateKey('Org 2', 'org-2', 'gsk_rec_org2_1234567890');
    timedRepos.saveSettings({ autoFallbackEnabled: false });

    let caught: GroqQuotaExhaustedError | null = null;
    try {
      await manager.complete({
        taskName: 'recovery_calc_test',
        taskType: 'routine',
        complexity: 'simple',
        messages: [{ role: 'user', content: 'Teste recuperação' }],
      });
    } catch (err) {
      if (err instanceof GroqQuotaExhaustedError) caught = err;
    }

    expect(caught).not.toBeNull();
    // Org 1 recovery MUST be 10h (max of 30s cooldown and 10h RPD), Org 2 MUST be 45s (only TPM blocked)
    const q1 = manager.quotaTracker.getEffectiveQuotaState('org-1', 'openai/gpt-oss-20b');
    const q2 = manager.quotaTracker.getEffectiveQuotaState('org-2', 'openai/gpt-oss-20b');
    expect(Date.parse(q1.recoveryAt!)).toBe(fakeNowMs + 10 * 3600 * 1000);
    expect(Date.parse(q2.recoveryAt!)).toBe(fakeNowMs + 45 * 1000);

    // Overall recovery across eligible alternatives MUST be MIN(10h, 45s) = 45s!
    expect(Date.parse(caught!.resumeAt)).toBe(fakeNowMs + 45 * 1000);
    const dashboard = manager.getQuotaDashboard();
    expect(Date.parse(dashboard.nextRecoveryAt!)).toBe(fakeNowMs + 45 * 1000);

    // Usage summary MUST differentiate successful (0) vs failed (2) attempts!
    expect(dashboard.usage.totalRequests).toBe(2);
    expect(dashboard.usage.successfulRequests).toBe(0);
    expect(dashboard.usage.failedRequests).toBe(2);
    expect(dashboard.usage.todaySuccessfulRequests).toBe(0);
    expect(dashboard.usage.todayFailedRequests).toBe(2);
  });

  it('immediately stops task queue retries without backoff when GroqPaidCallsBlockedError is thrown', async () => {
    const queue = new PersistentTaskQueue(repos);
    let handlerExecutions = 0;

    queue.registerHandler('analyze_job', async () => {
      handlerExecutions++;
      throw new GroqPaidCallsBlockedError('Chamadas pagas bloqueadas.');
    });

    const task = queue.enqueue('analyze_job', { jobId: 'job-paid-blocked' }, 3);
    const processed = await queue.processNextOnce();
    expect(processed).toBe(true);
    expect(handlerExecutions).toBe(1);

    const updated = repos.listTasks(10).find((t) => t.id === task.id)!;
    expect(updated.status).toBe('failed');
    expect(updated.attempts).toBe(1);

    // Ensure no further retry is scheduled or claimed
    const secondRun = await queue.processNextOnce();
    expect(secondRun).toBe(false);
    expect(handlerExecutions).toBe(1);
  });

  it('evaluates recovery individually across sibling projects in the same org even when one project has simultaneous org+project blocks', async () => {
    const fakeNowMs = Date.parse('2026-12-19T12:00:00.000Z');
    const timedRepos = new AppRepositories(
      db,
      new SecretStore(tmpDir, false),
      () => new Date(fakeNowMs)
    );

    const mockFetch: typeof fetch = async (input) => {
      if (String(input).endsWith('/models')) {
        return new Response(JSON.stringify({ data: ALL_THREE_MODELS }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          model: 'openai/gpt-oss-20b',
          choices: [{ message: { content: '{"ok":true}' } }],
          usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
        }),
        { status: 200 }
      );
    };

    const manager = new GroqManager(timedRepos, new GroqClient(mockFetch));
    // Register proj-a first so it is evaluated BEFORE proj-b
    await manager.addAndValidateKey('Proj A Key', 'org-shared', 'gsk_both_proja_1234567890', {
      projectGroup: 'proj-a',
    });
    await manager.addAndValidateKey('Proj B Key', 'org-shared', 'gsk_both_projb_1234567890', {
      projectGroup: 'proj-b',
    });
    timedRepos.saveSettings({ autoFallbackEnabled: false });

    // Org ceiling: RPM=1 (1 minute recovery); Proj A: RPD=1 (next UTC day = 12h recovery); Proj B: RPD=10 (plenty of daily headroom)
    manager.saveModelLimit({
      orgGroup: 'org-shared',
      modelId: 'openai/gpt-oss-20b',
      tpm: 8000,
      tpd: 200000,
      rpm: 1,
      rpd: 100,
    });
    manager.saveModelLimit({
      orgGroup: 'org-shared',
      projectGroup: 'proj-a',
      modelId: 'openai/gpt-oss-20b',
      tpm: 8000,
      tpd: 200000,
      rpm: 10,
      rpd: 1,
    });
    manager.saveModelLimit({
      orgGroup: 'org-shared',
      projectGroup: 'proj-b',
      modelId: 'openai/gpt-oss-20b',
      tpm: 8000,
      tpd: 200000,
      rpm: 10,
      rpd: 10,
    });

    // Consume 1 call specifically on proj-a so BOTH org RPM (1 min) AND proj-a RPD (12h) are exhausted
    timedRepos.recordGroqUsage({
      keyId: manager.listKeys()[0].id,
      orgGroup: 'org-shared',
      projectGroup: 'proj-a',
      modelId: 'openai/gpt-oss-20b',
      taskName: 'seed_proja',
      taskType: 'routine',
      promptTokens: 100,
      completionTokens: 50,
      totalTokens: 150,
      statusCode: 200,
    });

    // proj-a is blocked by BOTH org RPM (1m) and proj-a RPD (12h) -> 12h;
    // proj-b is blocked ONLY by org RPM (1m) -> 1m!
    let caught: GroqQuotaExhaustedError | null = null;
    try {
      await manager.complete({
        taskName: 'sibling_proj_recovery',
        taskType: 'routine',
        complexity: 'simple',
        messages: [{ role: 'user', content: 'Teste retomada entre projetos' }],
      });
    } catch (err) {
      if (err instanceof GroqQuotaExhaustedError) caught = err;
    }

    expect(caught).not.toBeNull();
    // Must resume in 1 minute (proj-b), NOT 12 hours (proj-a)!
    expect(Date.parse(caught!.resumeAt)).toBe(fakeNowMs + 60_000);
  });

  it('excludes unavailable or unauthorized paid models from dashboard nextRecoveryAt calculation', async () => {
    const fakeNowMs = Date.parse('2026-12-19T12:00:00.000Z');
    const timedRepos = new AppRepositories(
      db,
      new SecretStore(tmpDir, false),
      () => new Date(fakeNowMs)
    );

    // Key only supports gpt-oss-20b and gpt-oss-120b (NOT qwen/qwen3.8-27b)
    const mockFetch: typeof fetch = async (input) => {
      if (String(input).endsWith('/models')) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'openai/gpt-oss-20b', owned_by: 'OpenAI', context_window: 131072, active: true },
              { id: 'openai/gpt-oss-120b', owned_by: 'OpenAI', context_window: 131072, active: true },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 200 });
    };

    const manager = new GroqManager(timedRepos, new GroqClient(mockFetch));
    await manager.addAndValidateKey('Free Key', 'org-elig', 'gsk_elig_dashboard_1234567');

    // Mark gpt-oss-120b as paid while allowPaidCalls = false (unauthorized paid model)
    manager.saveModelLimit({
      modelId: 'openai/gpt-oss-120b',
      tpm: 8000,
      tpd: 200000,
      rpm: 10,
      rpd: 100,
      isPaidModel: true,
    });

    // Put short cooldowns on BOTH ineligible models:
    // 1) qwen/qwen3.8-27b (not available on credential): 15s
    // 2) openai/gpt-oss-120b (paid without authorization): 20s
    manager.quotaTracker.persistRateLimitHeaders(
      'org-elig',
      'qwen/qwen3.8-27b',
      {
        limitRequests: null,
        remainingRequests: null,
        resetRequestsSeconds: null,
        limitTokens: null,
        remainingTokens: 0,
        resetTokensSeconds: 15,
        retryAfterSeconds: 15,
      },
      true,
      'tpm'
    );
    manager.quotaTracker.persistRateLimitHeaders(
      'org-elig',
      'openai/gpt-oss-120b',
      {
        limitRequests: null,
        remainingRequests: null,
        resetRequestsSeconds: null,
        limitTokens: null,
        remainingTokens: 0,
        resetTokensSeconds: 20,
        retryAfterSeconds: 20,
      },
      true,
      'tpm'
    );

    // While eligible gpt-oss-20b is NOT blocked, dashboard.nextRecoveryAt MUST be null (ignore ineligible models)
    expect(manager.getQuotaDashboard().nextRecoveryAt).toBeNull();

    // Now block eligible gpt-oss-20b for 90s -> dashboard.nextRecoveryAt MUST be 90s (NOT 15s or 20s!)
    manager.quotaTracker.persistRateLimitHeaders(
      'org-elig',
      'openai/gpt-oss-20b',
      {
        limitRequests: null,
        remainingRequests: null,
        resetRequestsSeconds: null,
        limitTokens: null,
        remainingTokens: 0,
        resetTokensSeconds: 90,
        retryAfterSeconds: 90,
      },
      true,
      'tpm'
    );
    const dash = manager.getQuotaDashboard();
    expect(dash.nextRecoveryAt).not.toBeNull();
    expect(Date.parse(dash.nextRecoveryAt!)).toBe(fakeNowMs + 90_000);
  });
});
