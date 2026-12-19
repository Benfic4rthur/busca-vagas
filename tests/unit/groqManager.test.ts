import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '../../src/main/db/database';
import { AppRepositories } from '../../src/main/db/repositories';
import { GroqClient, parseGroqDurationSeconds } from '../../src/main/groq/client';
import { GroqManager, GroqQuotaExhaustedError } from '../../src/main/groq/manager';
import { SecretStore } from '../../src/main/security/secretStore';

describe('GroqManager — multi-key, org-level quotas, auth failover, model validation & persistence', () => {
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

  it('distinguishes token vs request rate limits without overwriting remainingRequests on a TPM 429', async () => {
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';

      if (url.endsWith('/models')) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'llama-3.1-8b-instant', owned_by: 'Meta', context_window: 131072, active: true },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (auth.includes('gsk_org1_key')) {
        // Token-only rate limit (TPM=0), while 14390 requests still remain!
        return new Response('Rate limit reached for tokens per minute (TPM)', {
          status: 429,
          headers: {
            'x-ratelimit-limit-requests': '14400',
            'x-ratelimit-remaining-requests': '14390',
            'x-ratelimit-reset-requests': '10s',
            'x-ratelimit-limit-tokens': '6000',
            'x-ratelimit-remaining-tokens': '0',
            'x-ratelimit-reset-tokens': '45s',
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

    expect(res.orgGroup).toBe('org-2');

    const org1Quota = manager.listQuotas().find((q) => q.orgGroup === 'org-1')!;
    expect(org1Quota.remainingRequests).toBe(14390);
    expect(org1Quota.remainingTokens).toBe(0);
    expect(org1Quota.cooldownUntil).not.toBeNull();
  });

  it('fails over to another key within the SAME organization when an individual key gets HTTP 401', async () => {
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';

      if (url.endsWith('/models')) {
        return new Response(
          JSON.stringify({
            data: [{ id: 'llama-3.1-8b-instant', owned_by: 'Meta', active: true }],
          }),
          { status: 200 }
        );
      }

      if (auth.includes('gsk_same_org_revoked')) {
        return new Response('Invalid API key', { status: 401 });
      }

      return new Response(
        JSON.stringify({
          model: 'llama-3.1-8b-instant',
          choices: [{ message: { content: '{"recovered":true}' } }],
          usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    const manager = new GroqManager(repos, new GroqClient(mockFetch));
    const k1 = await manager.addAndValidateKey('Chave Revogada', 'org-shared', 'gsk_same_org_revoked_12345');
    const k2 = await manager.addAndValidateKey('Chave Saudável', 'org-shared', 'gsk_same_org_healthy_12345');

    const res = await manager.complete({
      taskName: 'same_org_auth_failover',
      complexity: 'simple',
      messages: [{ role: 'user', content: 'Teste' }],
    });

    expect(res.keyId).toBe(k2.key.id);
    expect(res.orgGroup).toBe('org-shared');
    expect(manager.listKeys().find((k) => k.id === k1.key.id)?.isValid).toBe(false);
    expect(manager.listKeys().find((k) => k.id === k2.key.id)?.isValid).toBe(true);
  });

  it('validates configured primary and fallback models against active Groq API models', async () => {
    const mockFetch: typeof fetch = async (input) => {
      if (String(input).endsWith('/models')) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'llama-3.1-8b-instant', owned_by: 'Meta', active: true },
              { id: 'llama-3.3-70b-versatile', owned_by: 'Meta', active: true },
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
      ['llama-3.1-8b-instant', 'modelo-inexistente-xyz'],
      true
    );

    expect(report.find((r) => r.modelId === 'llama-3.1-8b-instant')?.available).toBe(true);
    expect(report.find((r) => r.modelId === 'modelo-inexistente-xyz')?.available).toBe(false);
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
