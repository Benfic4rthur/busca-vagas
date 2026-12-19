import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '../../src/main/db/database';
import { AppRepositories } from '../../src/main/db/repositories';
import { GroqClient, parseGroqDurationSeconds } from '../../src/main/groq/client';
import { GroqManager, GroqQuotaExhaustedError } from '../../src/main/groq/manager';
import { SecretStore } from '../../src/main/security/secretStore';

describe('GroqManager — multi-key, org-level quotas, failover & persistence', () => {
  let tmpDir: string;
  let db: SqliteDatabase;
  let repos: AppRepositories;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-groq-'));
    db = new SqliteDatabase(path.join(tmpDir, 'test.sqlite'));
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

  it('rotates to another org key when primary org hits HTTP 429 and persists quotas/usage', async () => {
    let callCount = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';

      if (url.endsWith('/models')) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'llama-3.1-8b-instant', owned_by: 'Meta', context_window: 131072, active: true },
              { id: 'llama-3.3-70b-versatile', owned_by: 'Meta', context_window: 131072, active: true },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      callCount++;
      if (auth.includes('gsk_org1_key')) {
        return new Response('rate limit exceeded', {
          status: 429,
          headers: {
            'retry-after': '120',
            'x-ratelimit-limit-requests': '14400',
            'x-ratelimit-remaining-requests': '0',
            'x-ratelimit-reset-requests': '2m0s',
          },
        });
      }

      return new Response(
        JSON.stringify({
          model: 'llama-3.1-8b-instant',
          choices: [{ message: { content: '{"ok":true}' } }],
          usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
        }),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'x-ratelimit-limit-requests': '14400',
            'x-ratelimit-remaining-requests': '14399',
            'x-ratelimit-limit-tokens': '6000',
            'x-ratelimit-remaining-tokens': '5850',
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
      complexity: 'simple',
      messages: [{ role: 'user', content: 'Olá' }],
    });

    expect(callCount).toBe(2);
    expect(res.orgGroup).toBe('org-2');
    expect(res.totalTokens).toBe(150);

    const quotas = manager.listQuotas();
    expect(quotas.some((q) => q.orgGroup === 'org-1' && q.cooldownUntil !== null)).toBe(true);
    expect(quotas.some((q) => q.orgGroup === 'org-2' && q.remainingTokens === 5850)).toBe(true);

    const usage = manager.getUsageSummary();
    expect(usage.totalTokens).toBe(150);
    expect(usage.totalRequests).toBe(2);
  });

  it('throws GroqQuotaExhaustedError with resume timestamp when all models/keys are rate-limited', async () => {
    const mockFetch: typeof fetch = async (input) => {
      if (String(input).endsWith('/models')) {
        return new Response(
          JSON.stringify({
            data: [{ id: 'llama-3.1-8b-instant', owned_by: 'Meta', active: true }],
          }),
          { status: 200 }
        );
      }
      return new Response('too many requests', {
        status: 429,
        headers: { 'retry-after': '90' },
      });
    };

    const manager = new GroqManager(repos, new GroqClient(mockFetch));
    await manager.addAndValidateKey('Unica', 'org-unica', 'gsk_only_key_1234567890');
    repos.saveSettings({
      modelSimple: 'llama-3.1-8b-instant',
      fallbackModels: [],
    });

    await expect(
      manager.complete({
        taskName: 'quota_check',
        complexity: 'simple',
        messages: [{ role: 'user', content: 'Teste' }],
      })
    ).rejects.toBeInstanceOf(GroqQuotaExhaustedError);
  });
});
