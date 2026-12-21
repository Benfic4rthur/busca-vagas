import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '../../src/main/db/database';
import { AppRepositories } from '../../src/main/db/repositories';
import { buildUniqueOrgName } from '../../src/main/db/migrations';
import { GroqClient } from '../../src/main/groq/client';
import { GroqManager, GroqQuotaExhaustedError } from '../../src/main/groq/manager';
import { SecretStore } from '../../src/main/security/secretStore';

const MODELS = [
  { id: 'openai/gpt-oss-20b', owned_by: 'OpenAI', context_window: 131072, active: true },
  { id: 'openai/gpt-oss-120b', owned_by: 'OpenAI', context_window: 131072, active: true },
];

/** Builds a fake Groq API: `/models` succeeds, chat succeeds unless the key is listed as exhausted. */
function buildFetch(options: { exhaustedKeys?: string[]; calls?: string[] } = {}): typeof fetch {
  return async (input, init) => {
    const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';
    const token = auth.replace('Bearer ', '');
    if (String(input).endsWith('/models')) {
      return new Response(JSON.stringify({ data: MODELS }), { status: 200 });
    }
    options.calls?.push(token);
    if (options.exhaustedKeys?.some((k) => token.includes(k))) {
      return new Response('Rate limit reached for requests per day (RPD)', {
        status: 429,
        headers: {
          'x-ratelimit-limit-requests': '1000',
          'x-ratelimit-remaining-requests': '0',
          'x-ratelimit-reset-requests': '6h',
          'retry-after': '21600',
        },
      });
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
    return new Response(
      JSON.stringify({
        model: body.model,
        choices: [{ message: { content: '{"ok":true}' } }],
        usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
      }),
      { status: 200 }
    );
  };
}

const callTask = (manager: GroqManager) =>
  manager.complete({
    taskName: 'org_balance_test',
    taskType: 'routine',
    complexity: 'simple',
    messages: [{ role: 'user', content: 'Olá' }],
    maxTokens: 50,
  });

describe('Groq — one organization per key, editing, legacy split migration and balancing', () => {
  let tmpDir: string;
  let dbPath: string;
  let db: SqliteDatabase;
  let repos: AppRepositories;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-orgs-'));
    dbPath = path.join(tmpDir, 'test.sqlite');
    db = new SqliteDatabase(dbPath);
    await db.open();
    repos = new AppRepositories(db, new SecretStore(tmpDir, false));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function reopen(): Promise<void> {
    db.close();
    db = new SqliteDatabase(dbPath);
    await db.open();
    repos = new AppRepositories(db, new SecretStore(tmpDir, false));
  }

  it('builds readable, unique organization names', () => {
    const taken = new Set<string>(['org-chave-1']);
    expect(buildUniqueOrgName('chave 1', 'x', taken)).toBe('org-chave-1-2');
    expect(buildUniqueOrgName('Conta Ção', 'x', taken)).toBe('org-conta-cao');
    expect(buildUniqueOrgName('', 'abcdef123456', taken)).toBe('org-abcdef12');
  });

  it('migration splits 12 legacy "org-principal" keys into 12 distinct orgs, keeping encrypted keys and usage', async () => {
    const rawKeys: string[] = [];
    for (let i = 1; i <= 12; i++) {
      const raw = `gsk_legacy_key_${i}_abcdefghijklmnop`;
      rawKeys.push(raw);
      const rec = repos.addGroqKey(`chave ${i}`, 'org-principal', raw, { orgSource: 'manual' });
      repos.recordGroqUsage({
        keyId: rec.id,
        orgGroup: 'org-principal',
        projectGroup: 'default',
        modelId: 'openai/gpt-oss-20b',
        taskName: 'legacy',
        taskType: 'routine',
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
        statusCode: 200,
      });
    }
    db.run(
      `INSERT INTO groq_quotas (org_group, model_id, limit_requests, remaining_requests, updated_at)
       VALUES ('org-principal', 'openai/gpt-oss-20b', 1000, 0, ?)`,
      [new Date().toISOString()]
    );
    const encryptedBefore = db.all<{ id: string; encrypted_key: string }>(
      'SELECT id, encrypted_key FROM groq_keys ORDER BY id'
    );

    // Simulate an installation that has not yet applied migration v5, then restart the app.
    db.run('DELETE FROM schema_migrations WHERE version = 5');
    await reopen();

    const keys = repos.listGroqKeys();
    expect(keys).toHaveLength(12);
    const orgs = new Set(keys.map((k) => k.orgGroup));
    expect(orgs.size).toBe(12);
    expect(orgs.has('org-principal')).toBe(false);
    expect(keys.find((k) => k.label === 'chave 7')?.orgGroup).toBe('org-chave-7');
    expect(keys.every((k) => k.orgSource === 'auto')).toBe(true);

    // Encrypted key material is untouched and still decrypts to the same secret.
    const encryptedAfter = db.all<{ id: string; encrypted_key: string }>(
      'SELECT id, encrypted_key FROM groq_keys ORDER BY id'
    );
    expect(encryptedAfter).toEqual(encryptedBefore);
    const decrypted = keys.map((k) => repos.getDecryptedGroqKey(k.id)).sort();
    expect(decrypted).toEqual([...rawKeys].sort());

    // Usage follows its key; the mixed legacy quota snapshot is discarded.
    const usageOrgs = db.all<{ org_group: string }>('SELECT DISTINCT org_group FROM groq_usage');
    expect(usageOrgs).toHaveLength(12);
    expect(db.all("SELECT * FROM groq_quotas WHERE org_group = 'org-principal'")).toHaveLength(0);

    // A backup of the previous schema is kept before upgrading.
    expect(fs.existsSync(`${dbPath}.bak-v4`)).toBe(true);
  });

  it('new keys without an organization always receive their own organization', async () => {
    const manager = new GroqManager(repos, new GroqClient(buildFetch()));
    await manager.addAndValidateKey('Conta A', '', 'gsk_conta_a_1234567890');
    await manager.addAndValidateKey('Conta B', 'default', 'gsk_conta_b_1234567890');
    const batch = await manager.addKeysBatch([
      { label: 'Conta C', orgGroup: '', apiKey: 'gsk_conta_c_1234567890' },
      { label: 'Conta C', orgGroup: '', apiKey: 'gsk_conta_c2_1234567890' },
    ]);
    expect(batch.validCount).toBe(2);
    const orgs = manager.listKeys().map((k) => k.orgGroup);
    expect(new Set(orgs).size).toBe(4);
    expect(orgs).not.toContain('default');
  });

  it('editing name/org/project/plan persists after restart without re-entering the key', async () => {
    const manager = new GroqManager(repos, new GroqClient(buildFetch()));
    const { key } = await manager.addAndValidateKey('chave 1', '', 'gsk_edit_me_1234567890');
    const updated = manager.updateKeyMeta(key.id, {
      label: 'Conta pessoal',
      orgGroup: 'org-pessoal',
      projectGroup: 'busca-vagas',
      planTier: 'free',
    });
    expect(updated?.orgGroup).toBe('org-pessoal');
    expect(updated?.orgSource).toBe('manual');

    await reopen();
    const reloaded = repos.getGroqKeyById(key.id)!;
    expect(reloaded.label).toBe('Conta pessoal');
    expect(reloaded.orgGroup).toBe('org-pessoal');
    expect(reloaded.projectGroup).toBe('busca-vagas');
    expect(repos.getDecryptedGroqKey(key.id)).toBe('gsk_edit_me_1234567890');

    // Clearing the organization never falls back to a shared bucket.
    const manager2 = new GroqManager(repos, new GroqClient(buildFetch()));
    const cleared = manager2.updateKeyMeta(key.id, { orgGroup: '' });
    expect(cleared?.orgGroup).toBe('org-pessoal');
  });

  it('clearing the organization of a key in a shared custom group gives it an independent org', async () => {
    const manager = new GroqManager(repos, new GroqClient(buildFetch()));
    const a = (await manager.addAndValidateKey('Time A', 'org-time', 'gsk_team_a_1234567890')).key;
    const b = (await manager.addAndValidateKey('Time B', 'org-time', 'gsk_team_b_1234567890')).key;
    expect(a.orgGroup).toBe('org-time');
    expect(b.orgGroup).toBe('org-time');
    await callTask(manager);
    await callTask(manager);
    const usageBefore = db.all<{ key_id: string }>('SELECT key_id FROM groq_usage').length;

    const cleared = manager.updateKeyMeta(b.id, { orgGroup: '' });
    expect(cleared?.orgGroup).not.toBe('org-time');
    expect(cleared?.orgGroup).toMatch(/^org-time-b/);
    expect(cleared?.orgSource).toBe('auto');
    // The other key keeps its custom org; nothing is lost.
    expect(repos.getGroqKeyById(a.id)?.orgGroup).toBe('org-time');
    expect(repos.getDecryptedGroqKey(b.id)).toBe('gsk_team_b_1234567890');
    expect(db.all('SELECT key_id FROM groq_usage')).toHaveLength(usageBefore);
    const bUsageOrgs = db.all<{ org_group: string }>('SELECT DISTINCT org_group FROM groq_usage WHERE key_id = ?', [b.id]);
    expect(bUsageOrgs.map((r) => r.org_group)).toEqual([cleared!.orgGroup]);

    // Now "org-time" has only key A: clearing A keeps it (it is already independent).
    expect(manager.updateKeyMeta(a.id, { orgGroup: '' })?.orgGroup).toBe('org-time');
  });

  it('12 keys sharing one custom org end up in 12 distinct orgs by clearing the field, keeping credentials and usage', async () => {
    const manager = new GroqManager(repos, new GroqClient(buildFetch()));
    const ids: string[] = [];
    for (let i = 1; i <= 12; i++) {
      ids.push((await manager.addAndValidateKey(`chave ${i}`, 'org-compartilhada', `gsk_shared_${i}_1234567890`)).key.id);
    }
    for (let i = 0; i < 6; i++) await callTask(manager);
    const usageBefore = db.all('SELECT id FROM groq_usage').length;
    for (const id of ids) manager.updateKeyMeta(id, { orgGroup: '' });

    await reopen();
    const keys = repos.listGroqKeys();
    expect(new Set(keys.map((k) => k.orgGroup)).size).toBe(12);
    for (let i = 0; i < 12; i++) expect(repos.getDecryptedGroqKey(ids[i])).toBe(`gsk_shared_${i + 1}_1234567890`);
    expect(db.all('SELECT id FROM groq_usage')).toHaveLength(usageBefore);
  });

  it('ranking is a deterministic total order with close headroom across 12 organizations', async () => {
    const manager = new GroqManager(repos, new GroqClient(buildFetch()));
    for (let i = 1; i <= 12; i++) {
      await manager.addAndValidateKey(`K${i}`, `org-${String(i).padStart(2, '0')}`, `gsk_rank_${i}_1234567890`);
    }
    const keys = manager.listKeys();
    // Close balances (all inside one 5% band) plus the classic non-transitive trio 0.50/0.515/0.53.
    const scores: Record<string, number> = {};
    keys.forEach((k, i) => {
      scores[k.orgGroup] = i < 9 ? 0.951 + i * 0.005 : [0.5, 0.515, 0.53][i - 9];
    });
    const tracker = (manager as unknown as { quotaTracker: { computeHeadroomScore: (org: string) => number } }).quotaTracker;
    tracker.computeHeadroomScore = (org: string) => scores[org];

    const rank = (input: typeof keys) => manager.rankKeysForModel(input, 'openai/gpt-oss-20b').map((k) => k.orgGroup);
    const reference = rank(keys);
    // Same result for any input order (a non-transitive comparator would depend on it).
    let seed = 7;
    for (let round = 0; round < 50; round++) {
      const shuffled = [...keys];
      for (let i = shuffled.length - 1; i > 0; i--) {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        const j = seed % (i + 1);
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      expect(rank(shuffled)).toEqual(reference);
    }
    // The 9 high-headroom orgs come before the 3 low ones.
    expect(reference.slice(0, 9).every((org) => scores[org] > 0.9)).toBe(true);

    // Round-robin inside the band: 27 picks spread exactly 3 per high-headroom org.
    const markUsed = (manager as unknown as { markOrgUsed: (k: (typeof keys)[number]) => void }).markOrgUsed.bind(manager);
    const picks: Record<string, number> = {};
    for (let i = 0; i < 27; i++) {
      const first = manager.rankKeysForModel(keys, 'openai/gpt-oss-20b')[0];
      picks[first.orgGroup] = (picks[first.orgGroup] ?? 0) + 1;
      markUsed(first);
    }
    expect(Object.keys(picks)).toHaveLength(9);
    expect(Object.values(picks).every((n) => n === 3)).toBe(true);
  });

  it('balances 12 real organizations evenly through complete()', async () => {
    const manager = new GroqManager(repos, new GroqClient(buildFetch()));
    for (let i = 1; i <= 12; i++) {
      await manager.addAndValidateKey(`chave ${i}`, '', `gsk_twelve_${i}_1234567890`);
    }
    const used: Record<string, number> = {};
    for (let i = 0; i < 24; i++) {
      const org = (await callTask(manager)).orgGroup;
      used[org] = (used[org] ?? 0) + 1;
    }
    expect(Object.keys(used)).toHaveLength(12);
    expect(Object.values(used).every((n) => n === 2)).toBe(true);
  });

  it('splitSharedOrganizations moves keys sharing an organization into independent ones', async () => {
    const manager = new GroqManager(repos, new GroqClient(buildFetch()));
    await manager.addAndValidateKey('k1', 'org-x', 'gsk_split_1_1234567890');
    await manager.addAndValidateKey('k2', 'org-x', 'gsk_split_2_1234567890');
    await manager.addAndValidateKey('k3', 'org-principal', 'gsk_split_3_1234567890');
    const res = manager.splitSharedOrganizations();
    expect(res.movedCount).toBe(2);
    const orgs = res.keys.map((k) => k.orgGroup);
    expect(new Set(orgs).size).toBe(3);
    expect(orgs).toContain('org-x');
    expect(orgs).not.toContain('org-principal');
  });

  it('balances equal-capacity organizations in round-robin, including concurrent calls', async () => {
    const manager = new GroqManager(repos, new GroqClient(buildFetch()));
    await manager.addAndValidateKey('A', 'org-a', 'gsk_bal_a_1234567890');
    await manager.addAndValidateKey('B', 'org-b', 'gsk_bal_b_1234567890');
    await manager.addAndValidateKey('C', 'org-c', 'gsk_bal_c_1234567890');

    const concurrent = await Promise.all([callTask(manager), callTask(manager), callTask(manager)]);
    expect(new Set(concurrent.map((r) => r.orgGroup)).size).toBe(3);

    const sequential: string[] = [];
    for (let i = 0; i < 6; i++) sequential.push((await callTask(manager)).orgGroup);
    const counts = sequential.reduce<Record<string, number>>((acc, org) => {
      acc[org] = (acc[org] ?? 0) + 1;
      return acc;
    }, {});
    expect(counts).toEqual({ 'org-a': 2, 'org-b': 2, 'org-c': 2 });
  });

  it('keeps working on the other organizations when one is exhausted, and remembers it after restart', async () => {
    const calls: string[] = [];
    const manager = new GroqManager(
      repos,
      new GroqClient(buildFetch({ exhaustedKeys: ['gsk_exh_a'], calls }))
    );
    await manager.addAndValidateKey('A', 'org-a', 'gsk_exh_a_1234567890');
    await manager.addAndValidateKey('B', 'org-b', 'gsk_exh_b_1234567890');
    await manager.addAndValidateKey('C', 'org-c', 'gsk_exh_c_1234567890');

    const results: string[] = [];
    for (let i = 0; i < 6; i++) results.push((await callTask(manager)).orgGroup);
    expect(results).not.toContain('org-a');
    expect(new Set(results)).toEqual(new Set(['org-b', 'org-c']));
    // org-a is hit at most once per model, then skipped locally (no repeated HTTP calls).
    expect(calls.filter((c) => c.includes('gsk_exh_a')).length).toBeLessThanOrEqual(2);

    // Restart: the RPD exhaustion of org-a is persisted, so no new call goes to it.
    await reopen();
    const calls2: string[] = [];
    const manager2 = new GroqManager(
      repos,
      new GroqClient(buildFetch({ exhaustedKeys: ['gsk_exh_a'], calls: calls2 }))
    );
    for (let i = 0; i < 4; i++) await callTask(manager2);
    expect(calls2.filter((c) => c.includes('gsk_exh_a'))).toHaveLength(0);
  });

  it('explains why a task waits when every organization is exhausted', async () => {
    const manager = new GroqManager(
      repos,
      new GroqClient(buildFetch({ exhaustedKeys: ['gsk_all_'] }))
    );
    await manager.addAndValidateKey('A', 'org-a', 'gsk_all_a_1234567890');
    await manager.addAndValidateKey('B', 'org-b', 'gsk_all_b_1234567890');

    let caught: unknown = null;
    try {
      await callTask(manager);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(GroqQuotaExhaustedError);
    const err = caught as GroqQuotaExhaustedError;
    expect(err.reasons.length).toBeGreaterThanOrEqual(2);
    expect(err.reasons.some((r) => r.includes('org-a'))).toBe(true);
    expect(err.reasons.some((r) => r.includes('org-b'))).toBe(true);
    expect(Date.parse(err.resumeAt)).toBeGreaterThan(Date.now());
  });
});
