import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '../../src/main/db/database';
import { AppRepositories } from '../../src/main/db/repositories';
import { SecretStore } from '../../src/main/security/secretStore';

describe('SQLite Persistence, Secret Encryption & Privacy (Export/Purge)', () => {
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
