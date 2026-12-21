import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteDatabase } from '../../src/main/db/database';
import { AppRepositories } from '../../src/main/db/repositories';
import {
  classifyRecruitmentEmail,
  EmailMonitorService,
  matchEmailToApplication,
  parseRawImapFetchMessage,
  shouldUpdateOutcome,
  type FetchedEmailMessage,
  type ImapClientAdapter,
} from '../../src/main/email/emailMonitor';
import { SecretStore } from '../../src/main/security/secretStore';

describe('Authorized Email Monitor — classification, matching, deduplication & DPAPI storage', () => {
  let tmpDir: string;
  let db: SqliteDatabase;
  let repos: AppRepositories;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-email-'));
    db = new SqliteDatabase(path.join(tmpDir, 'email.sqlite'));
    await db.open();
    repos = new AppRepositories(db, new SecretStore(tmpDir, false));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('classifies interviews, offers, rejections, process updates and ignores unrelated mail', () => {
    expect(
      classifyRecruitmentEmail(
        'Convite para entrevista técnica - Engenheiro Backend',
        'Olá, gostaríamos de agendar uma entrevista técnica para a próxima semana.'
      )?.outcome
    ).toBe('interview');

    expect(
      classifyRecruitmentEmail(
        'Proposta formal de trabalho',
        'Estamos felizes em apresentar nossa carta proposta salarial.'
      )?.outcome
    ).toBe('offer');

    expect(
      classifyRecruitmentEmail(
        'Atualização sobre sua candidatura',
        'Infelizmente decidimos não prosseguir com sua candidatura nesta etapa.'
      )?.outcome
    ).toBe('rejected');

    expect(
      classifyRecruitmentEmail(
        'Próxima etapa: desafio técnico',
        'Você avançou no processo seletivo! Segue o link do teste técnico.'
      )?.outcome
    ).toBe('in_process');

    expect(
      classifyRecruitmentEmail('Fatura do cartão fechada', 'Confira sua fatura mensal no aplicativo.')
    ).toBeNull();
  });

  it('parses MIME encoded headers from raw IMAP FETCH payloads', () => {
    const raw =
      'Message-ID: <abc-123@acme.com>\r\n' +
      'From: Recrutamento Acme <rh@acme.com>\r\n' +
      'Subject: =?UTF-8?B?Q29udml0ZSBwYXJhIGVudHJldmlzdGE=?=\r\n' +
      'Date: Sat, 19 Dec 2026 14:30:00 +0000\r\n\r\n' +
      '<p>Olá! Queremos agendar uma entrevista técnica.</p>';
    const parsed = parseRawImapFetchMessage(raw, 'fallback');
    expect(parsed.messageId).toBe('<abc-123@acme.com>');
    expect(parsed.subject).toBe('Convite para entrevista');
    expect(parsed.bodyText).toContain('entrevista técnica');
  });

  it('stores IMAP password encrypted, syncs once without duplicates, and respects outcome precedence', async () => {
    const { record: job } = repos.upsertJob({
      externalId: 'em-1',
      platform: 'greenhouse',
      title: 'Engenheiro Full Stack',
      company: 'TechNova',
      location: 'Remoto',
      workMode: 'remote',
      contractType: 'clt',
      salaryText: null,
      description: 'TypeScript e React',
      url: 'https://boards.greenhouse.io/technova/jobs/1',
      applyUrl: 'https://boards.greenhouse.io/technova/jobs/1',
      postedAt: new Date().toISOString(),
      fingerprint: 'fp-em-1',
      status: 'applied',
      discardReason: null,
      score: 90,
      analysis: null,
    });
    const app = repos.createOrUpdateApplication({
      job,
      mode: 'autonomous',
      status: 'confirmed',
      submittedAt: new Date().toISOString(),
    });

    const messages: FetchedEmailMessage[] = [
      {
        messageId: '<msg-interview-1@technova.com>',
        from: 'People Team <jobs@technova.com>',
        subject: 'Convite para entrevista — Engenheiro Full Stack',
        date: '2026-12-20T12:00:00Z',
        bodyText: 'Olá! Gostaríamos de agendar sua entrevista técnica com o time.',
      },
      {
        messageId: '<msg-older-received@technova.com>',
        from: 'People Team <jobs@technova.com>',
        subject: 'Recebemos sua candidatura na TechNova',
        date: '2026-12-19T10:00:00Z',
        bodyText: 'Sua candidatura foi recebida com sucesso.',
      },
      {
        messageId: '<msg-unrelated@newsletter.com>',
        from: 'Promo <promo@newsletter.com>',
        subject: 'Desconto de natal',
        date: '2026-12-20T15:00:00Z',
        bodyText: 'Compre agora com 30% de desconto.',
      },
    ];

    expect(matchEmailToApplication(messages[0], [app])?.id).toBe(app.id);
    expect(shouldUpdateOutcome('interview', 'in_process')).toBe(false);
    expect(shouldUpdateOutcome('interview', 'offer')).toBe(true);

    const fakeImap: ImapClientAdapter = {
      testConnection: vi.fn().mockResolvedValue({ ok: true, message: 'OK' }),
      fetchRecentMessages: vi.fn().mockResolvedValue(messages),
    };
    const onUpdated = vi.fn();
    const service = new EmailMonitorService(repos, fakeImap, onUpdated);

    const saved = service.saveConfig({
      enabled: true,
      provider: 'gmail',
      host: 'imap.gmail.com',
      port: 993,
      username: 'usuario@exemplo.com',
      password: 'app-password-super-secreta',
      folder: 'INBOX',
    });
    expect(saved.enabled).toBe(true);
    expect(saved.hasPassword).toBe(true);

    // Password is never stored in clear in SQLite
    const rawRow = db.get<{ value_json: string }>(
      'SELECT value_json FROM app_settings WHERE key = ?',
      ['email_monitor_password']
    );
    expect(rawRow?.value_json).toBeTruthy();
    expect(rawRow?.value_json).not.toContain('app-password-super-secreta');

    // First sync matches both TechNova emails, advances outcome to 'interview' (does not downgrade to 'in_process')
    const sync1 = await service.syncNow();
    expect(sync1.error).toBeNull();
    expect(sync1.checked).toBe(3);
    expect(sync1.matched).toBe(2);
    expect(sync1.updated).toBe(1);
    expect(onUpdated).toHaveBeenCalledTimes(1);
    expect(repos.getApplicationById(app.id)?.outcome).toBe('interview');

    // Second sync deduplicates already-processed Message-IDs -> zero duplicate updates/notifications
    const sync2 = await service.syncNow();
    expect(sync2.matched).toBe(0);
    expect(sync2.updated).toBe(0);
    expect(onUpdated).toHaveBeenCalledTimes(1);
  });
});
