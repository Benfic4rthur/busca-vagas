import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '../../src/main/db/database';
import { AppRepositories } from '../../src/main/db/repositories';
import { GroqManager } from '../../src/main/groq/manager';
import { JobAgentOrchestrator } from '../../src/main/orchestrator/orchestrator';
import { SecretStore } from '../../src/main/security/secretStore';

describe('SQLite Persistence, Secret Encryption & Full/Partial Privacy Purge', () => {
  let tmpDir: string;
  let dbPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-db-'));
    dbPath = path.join(tmpDir, 'app.sqlite');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('persists encrypted keys, profile, jobs, Q&A memory across restarts without leaking plaintext secrets', async () => {
    const secrets = new SecretStore(tmpDir, false);
    const db1 = new SqliteDatabase(dbPath);
    await db1.open();
    const repos1 = new AppRepositories(db1, secrets);

    const rawSecret = 'gsk_super_secret_integration_key_999999';
    const keyRec = repos1.addGroqKey('Conta Teste', 'org-a', rawSecret);
    repos1.saveProfile({ fullName: 'Arthur Benfica', desiredRoles: ['Engenheiro de Software'] });
    repos1.saveQaMemory({
      questionOriginal: 'Qual sua disponibilidade para início imediato?',
      answer: 'Imediata',
    });

    db1.close();

    // Ensure raw API key NEVER appears in plaintext in the SQLite file on disk
    const rawFileContent = fs.readFileSync(dbPath, 'latin1');
    expect(rawFileContent).not.toContain(rawSecret);

    // Reopen fresh DB instance
    const db2 = new SqliteDatabase(dbPath);
    await db2.open();
    const repos2 = new AppRepositories(db2, new SecretStore(tmpDir, false));

    expect(repos2.getProfile().fullName).toBe('Arthur Benfica');
    expect(repos2.getDecryptedGroqKey(keyRec.id)).toBe(rawSecret);

    // Fuzzy Q&A lookup
    const qaHit = repos2.findMatchingQaAnswer('Disponibilidade para inicio imediato?');
    expect(qaHit?.answer).toBe('Imediata');

    // Privacy export must NOT expose raw secrets
    const exported = JSON.stringify(repos2.exportAllUserData());
    expect(exported).not.toContain(rawSecret);
    expect(exported).toContain('Arthur Benfica');

    // Full purge clears user data cleanly
    repos2.purgeAllUserData();
    expect(repos2.getProfile().fullName).toBe('');
    expect(repos2.listGroqKeys()).toHaveLength(0);
    expect(repos2.listQaMemory()).toHaveLength(0);

    db2.close();
  });

  it('purgeAllLocalData removes platform tokens, resumes, evidence, browser profiles, and reports partial failures', async () => {
    const db = new SqliteDatabase(dbPath);
    await db.open();
    const repos = new AppRepositories(db, new SecretStore(tmpDir, false));
    const groq = new GroqManager(repos);
    const orch = new JobAgentOrchestrator(repos, groq, tmpDir);

    // Seed sensitive data in DB + disk
    repos.saveProfile({ fullName: 'Arthur Benfica' });
    repos.addGroqKey('K1', 'org1', 'gsk_secret_to_delete_1234567890');
    repos.savePlatform('gupy', { enabled: true }, 'bearer_secret_gupy_token_12345');

    const resumesDir = path.join(tmpDir, 'resumes');
    const tailoredDir = path.join(tmpDir, 'tailored-resumes');
    const evidenceDir = path.join(tmpDir, 'evidence');
    const profilesDir = path.join(tmpDir, 'browser-profiles', 'gupy');
    for (const d of [resumesDir, tailoredDir, evidenceDir, profilesDir]) {
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'sample.dat'), 'sensitive-data');
    }

    // 1. Complete purge removes everything cleanly
    const fullRes = await orch.purgeAllLocalData();
    expect(fullRes.ok).toBe(true);
    expect(fullRes.partial).toBe(false);
    expect(fullRes.failedItems).toHaveLength(0);

    expect(repos.getProfile().fullName).toBe('');
    expect(repos.listGroqKeys()).toHaveLength(0);
    expect(repos.getPlatform('gupy')?.authToken).toBeNull();
    expect(repos.getPlatform('gupy')?.config.hasAuthToken).toBe(false);
    expect(fs.existsSync(resumesDir)).toBe(false);
    expect(fs.existsSync(tailoredDir)).toBe(false);
    expect(fs.existsSync(evidenceDir)).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, 'browser-profiles'))).toBe(false);

    // 2. Partial purge failure MUST be explicitly surfaced to the user
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(evidenceDir, 'locked.png'), 'png');
    const partialRes = await orch.purgeAllLocalData((targetPath) => {
      if (targetPath.endsWith('evidence')) {
        throw new Error('EBUSY: arquivo em uso');
      }
      fs.rmSync(targetPath, { recursive: true, force: true });
    });
    expect(partialRes.ok).toBe(false);
    expect(partialRes.partial).toBe(true);
    expect(partialRes.failedItems.some((f) => f.target === 'evidencias_candidaturas')).toBe(true);
    expect(partialRes.message).toMatch(/exclusão parcial/i);

    db.close();
  });

  it('prevents overwriting a confirmed application (duplicate submission protection)', async () => {
    const db = new SqliteDatabase(dbPath);
    await db.open();
    const repos = new AppRepositories(db, new SecretStore(tmpDir, false));

    const { record: job } = repos.upsertJob({
      externalId: 'j1',
      platform: 'greenhouse',
      title: 'Backend Engineer',
      company: 'Acme',
      location: 'Remoto',
      workMode: 'remote',
      contractType: 'clt',
      salaryText: null,
      description: 'Node.js & SQL',
      url: 'https://example.com/j1',
      applyUrl: 'https://example.com/j1',
      postedAt: null,
      fingerprint: 'fp-dup-guard',
      status: 'analyzed',
      discardReason: null,
      score: 90,
      analysis: null,
    });

    const confirmed = repos.createOrUpdateApplication({
      job,
      mode: 'assisted',
      status: 'confirmed',
      submittedAt: new Date().toISOString(),
    });
    expect(confirmed.status).toBe('confirmed');

    // Attempting to overwrite with preparing/failed must remain confirmed
    const secondAttempt = repos.createOrUpdateApplication({
      job,
      mode: 'autonomous',
      status: 'preparing',
    });
    expect(secondAttempt.status).toBe('confirmed');
    expect(secondAttempt.id).toBe(confirmed.id);

    db.close();
  });
});
