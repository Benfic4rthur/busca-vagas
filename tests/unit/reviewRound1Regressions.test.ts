import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type tls from 'node:tls';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteDatabase } from '../../src/main/db/database';
import { AppRepositories, createEmptyProfile } from '../../src/main/db/repositories';
import { SecretStore } from '../../src/main/security/secretStore';
import { GroqManager } from '../../src/main/groq/manager';
import { JobAgentOrchestrator } from '../../src/main/orchestrator/orchestrator';
import {
  buildStableEmailDedupeKey,
  EmailMonitorService,
  escapeImapString,
  matchEmailToApplication,
  parseRawImapFetchMessage,
  TlsImapClient,
  type FetchedEmailMessage,
  type ImapClientAdapter,
} from '../../src/main/email/emailMonitor';
import { parseChatIntent } from '../../src/main/agent/chatService';
import { evaluateDeterministicCriteria } from '../../src/main/matching/deterministicFilter';
import { parseChatSalaryAmount, parseMonthlyBrlSalary } from '../../src/main/matching/salaryParser';
import { SaveEmailConfigSchema } from '../../src/shared/ipc';
import { containsSensitivePersonalData, isValidBrazilianCpfDigits, redactPersonalDocuments } from '../../src/shared/security';
import type { JobRecord } from '../../src/shared/types';

function makeJob(overrides: Partial<Omit<JobRecord, 'id' | 'discoveredAt'>> = {}): Omit<JobRecord, 'id' | 'discoveredAt'> {
  const id = overrides.externalId ?? `ext-${Math.random().toString(36).slice(2, 8)}`;
  return {
    externalId: id,
    platform: 'greenhouse',
    title: 'Desenvolvedor Full Stack Pleno',
    company: 'Empresa Exemplo',
    location: 'Remoto - Brasil',
    workMode: 'remote',
    contractType: 'clt',
    salaryText: null,
    description: 'TypeScript, React e Node.js.',
    url: `https://boards.greenhouse.io/exemplo/jobs/${id}`,
    applyUrl: `https://boards.greenhouse.io/exemplo/jobs/${id}`,
    postedAt: new Date().toISOString(),
    fingerprint: `fp-${id}`,
    status: 'new',
    discardReason: null,
    score: null,
    analysis: null,
    ...overrides,
  };
}

class FakeTlsSocket extends EventEmitter {
  destroyed = false;
  written: string[] = [];
  private timeoutMs = 0;

  setTimeout(ms: number, cb?: () => void) {
    this.timeoutMs = ms;
    if (cb) this.on('timeout', cb);
    return this;
  }

  write(data: string) {
    this.written.push(data);
    this.emit('client_write', data);
    return true;
  }

  end() {
    this.destroyed = true;
    return this;
  }

  destroy() {
    this.destroyed = true;
    return this;
  }

  getTimeoutMs() {
    return this.timeoutMs;
  }
}

describe('Round 1 Review Regressions — Security, IMAP, PII, Chat, Prioritization, Salary & UX', () => {
  let tmpDir: string;
  let db: SqliteDatabase;
  let repos: AppRepositories;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-rev1-'));
    db = new SqliteDatabase(path.join(tmpDir, 'rev1.sqlite'));
    await db.open();
    repos = new AppRepositories(db, new SecretStore(tmpDir, false));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // =========================================================================
  // 1. Monitoramento de e-mails — Alta
  // =========================================================================
  describe('1. Email monitoring: status scoping, atomicity, per-message fault isolation & reprocessing', () => {
    it('associates recruitment emails ONLY to confirmed or submission_pending_verification applications', () => {
      const statuses = [
        'preparing',
        'awaiting_approval',
        'awaiting_intervention',
        'submitting',
        'cancelled',
        'failed',
        'confirmed',
        'submission_pending_verification',
      ] as const;

      const apps = statuses.map((status, idx) => {
        const { record: job } = repos.upsertJob(
          makeJob({
            externalId: `st-${idx}`,
            company: `CompanyStatus${idx}`,
            title: `Engenheiro Backend ${idx}`,
          })
        );
        return repos.createOrUpdateApplication({
          job,
          mode: 'assisted',
          status,
          submittedAt: status === 'confirmed' || status === 'submission_pending_verification' ? new Date().toISOString() : null,
        });
      });

      for (let i = 0; i < statuses.length; i++) {
        const msg: FetchedEmailMessage = {
          messageId: `<m-${i}@companystatus${i}.com>`,
          from: `RH <rh@companystatus${i}.com>`,
          subject: `Convite para entrevista — CompanyStatus${i}`,
          date: '2026-12-20T12:00:00Z',
          bodyText: 'Gostaríamos de agendar sua entrevista técnica.',
        };
        const matched = matchEmailToApplication(msg, apps);
        if (statuses[i] === 'confirmed' || statuses[i] === 'submission_pending_verification') {
          expect(matched?.id).toBe(apps[i].id);
        } else {
          expect(matched).toBeNull();
        }
      }
    });

    it('rolls back event + outcome atomically on failure and isolates failing messages for safe reprocessing', async () => {
      const { record: jobA } = repos.upsertJob(makeJob({ externalId: 'em-a', company: 'AlphaCorp', title: 'Backend Pleno' }));
      const { record: jobB } = repos.upsertJob(makeJob({ externalId: 'em-b', company: 'BetaCorp', title: 'Frontend Pleno' }));
      const appA = repos.createOrUpdateApplication({ job: jobA, mode: 'autonomous', status: 'confirmed', submittedAt: new Date().toISOString() });
      const appB = repos.createOrUpdateApplication({ job: jobB, mode: 'autonomous', status: 'confirmed', submittedAt: new Date().toISOString() });

      const msgA: FetchedEmailMessage = {
        messageId: '<alpha-1@alphacorp.com>',
        from: 'rh@alphacorp.com',
        subject: 'Convite para entrevista técnica AlphaCorp',
        date: '2026-12-20T10:00:00Z',
        bodyText: 'Queremos agendar uma entrevista técnica.',
      };
      const msgB: FetchedEmailMessage = {
        messageId: '<beta-1@betacorp.com>',
        from: 'rh@betacorp.com',
        subject: 'Proposta formal BetaCorp',
        date: '2026-12-20T11:00:00Z',
        bodyText: 'Temos prazer em apresentar sua carta proposta formal.',
      };

      const fakeImap: ImapClientAdapter = {
        testConnection: vi.fn().mockResolvedValue({ ok: true, message: 'OK' }),
        fetchRecentMessages: vi.fn().mockResolvedValue([msgA, msgB]),
      };

      // Simulate a failure specifically when recording msgA on the first sync
      const origRecord = repos.recordEmailMonitorOutcome.bind(repos);
      let failOnce = true;
      vi.spyOn(repos, 'recordEmailMonitorOutcome').mockImplementation((input) => {
        if (failOnce && input.applicationId === appA.id) {
          failOnce = false;
          throw new Error('Falha transitória simulada na gravação de AlphaCorp');
        }
        return origRecord(input);
      });

      const service = new EmailMonitorService(repos, fakeImap);
      service.saveConfig({
        enabled: true,
        provider: 'gmail',
        host: 'imap.gmail.com',
        port: 993,
        username: 'user@example.com',
        password: 'app-password',
        folder: 'INBOX',
      });

      // Sync 1: msgA fails, msgB STILL succeeds, msgA is NOT marked processed
      const sync1 = await service.syncNow();
      expect(sync1.failedMessages).toBe(1);
      expect(sync1.matched).toBe(1);
      expect(sync1.updated).toBe(1);
      expect(sync1.error).toContain('1 mensagem(ns) falharam');
      expect(repos.getApplicationById(appB.id)?.outcome).toBe('offer');
      expect(repos.getApplicationById(appA.id)?.outcome).toBe('none');
      expect(repos.hasProcessedEmailMessage(buildStableEmailDedupeKey(msgA, { host: 'imap.gmail.com', folder: 'INBOX' }))).toBe(false);

      // Sync 2: msgA is safely reprocessed, msgB is deduplicated (no duplicate event)
      const sync2 = await service.syncNow();
      expect(sync2.failedMessages).toBe(0);
      expect(sync2.error).toBeNull();
      expect(sync2.matched).toBe(1);
      expect(sync2.updated).toBe(1);
      expect(repos.getApplicationById(appA.id)?.outcome).toBe('interview');
      expect(repos.listEmailMonitorEvents(20)).toHaveLength(2);
    });

    it('rejects recordEmailMonitorOutcome atomically if application is not confirmed/pending_verification', () => {
      const { record: job } = repos.upsertJob(makeJob({ externalId: 'em-draft', company: 'DraftCo' }));
      const app = repos.createOrUpdateApplication({ job, mode: 'assisted', status: 'awaiting_approval' });

      expect(() =>
        repos.recordEmailMonitorOutcome({
          messageId: 'msgid:draft-1@draftco.com',
          applicationId: app.id,
          sender: 'rh@draftco.com',
          subject: 'Convite para entrevista',
          receivedAt: '2026-12-20T12:00:00Z',
          classifiedOutcome: 'interview',
          summary: 'Entrevista',
          shouldUpdateOutcome: true,
        })
      ).toThrow(/confirmadas ou aguardando verificação/);

      // Neither the event nor the outcome was written
      expect(repos.hasProcessedEmailMessage('msgid:draft-1@draftco.com')).toBe(false);
      expect(repos.getApplicationById(app.id)?.outcome).toBe('none');
    });
  });

  // =========================================================================
  // 2. Segurança e confiabilidade do IMAP — Alta
  // =========================================================================
  describe('2. IMAP security & reliability: control chars, MIME QP/Base64/multipart, stable IDs & disconnects', () => {
    it('rejects CRLF / NUL / control characters in IMAP config schema, repository, and command escaping', () => {
      expect(() =>
        SaveEmailConfigSchema.parse({
          enabled: true,
          provider: 'custom',
          host: 'imap.example.com\r\nLOGOUT',
          port: 993,
          username: 'user@example.com',
          folder: 'INBOX',
        })
      ).toThrow();

      expect(() =>
        SaveEmailConfigSchema.parse({
          enabled: true,
          provider: 'gmail',
          host: 'imap.gmail.com',
          port: 993,
          username: 'user@example.com',
          password: 'pass\nA002 DELETE INBOX',
          folder: 'INBOX',
        })
      ).toThrow();

      expect(() =>
        repos.saveEmailMonitorConfig({
          enabled: true,
          provider: 'gmail',
          host: 'imap.gmail.com',
          port: 993,
          username: 'user@example.com',
          password: 'ok',
          folder: 'INBOX\r\nEXPUNGE',
        })
      ).toThrow(/caracteres de controle/);

      expect(() => escapeImapString('INBOX\x00evil')).toThrow(/caracteres de controle/);
    });

    it('decodes Quoted-Printable UTF-8, Base64, and multipart/alternative emails accurately', () => {
      const qpRaw = [
        'Message-ID: <QP-01@TechNova.COM>',
        'From: =?UTF-8?Q?Recrutamento_S=C3=A3o_Paulo?= <rh@technova.com>',
        'Subject: =?UTF-8?Q?Convite_para_entrevista_t=C3=A9cnica?=',
        'Date: Sat, 19 Dec 2026 14:30:00 +0000',
        'Content-Type: text/plain; charset=UTF-8',
        'Content-Transfer-Encoding: quoted-printable',
        '',
        'Ol=C3=A1! Gostar=C3=ADamos de agendar uma entrevista t=C3=A9cnica na pr=C3=B3x=',
        'ima semana para a vaga de configura=C3=A7=C3=A3o.',
      ].join('\r\n');

      const qpParsed = parseRawImapFetchMessage(qpRaw, 'fallback');
      expect(qpParsed.from).toBe('Recrutamento São Paulo <rh@technova.com>');
      expect(qpParsed.subject).toBe('Convite para entrevista técnica');
      expect(qpParsed.bodyText).toContain('Olá! Gostaríamos de agendar uma entrevista técnica na próxima semana para a vaga de configuração.');

      const b64Text = Buffer.from('Parabéns! Segue sua carta proposta formal de contratação.', 'utf8').toString('base64');
      const multipartRaw = [
        'Message-ID: <MP-01@Acme.com>',
        'From: People <people@acme.com>',
        'Subject: Proposta formal',
        'Date: Sat, 19 Dec 2026 16:00:00 +0000',
        'Content-Type: multipart/alternative; boundary="bndry42"',
        '',
        '--bndry42',
        'Content-Type: text/plain; charset="utf-8"',
        'Content-Transfer-Encoding: base64',
        '',
        b64Text,
        '--bndry42',
        'Content-Type: text/html; charset="utf-8"',
        'Content-Transfer-Encoding: quoted-printable',
        '',
        '<p>Vers=C3=A3o HTML</p>',
        '--bndry42--',
      ].join('\r\n');

      const mpParsed = parseRawImapFetchMessage(multipartRaw, 'fallback');
      expect(mpParsed.bodyText).toContain('Parabéns! Segue sua carta proposta formal de contratação.');
      expect(mpParsed.bodyText).not.toContain('Versão HTML');
    });

    it('builds stable deduplication keys independent of angle brackets, casing, or shifting sequence numbers', () => {
      const k1 = buildStableEmailDedupeKey({
        messageId: '<ABC-123@Example.COM>',
        from: 'a@b.com',
        subject: 'Hi',
        date: '2026-12-20T00:00:00Z',
        bodyText: '',
      });
      const k2 = buildStableEmailDedupeKey({
        messageId: 'abc-123@example.com',
        from: 'a@b.com',
        subject: 'Hi',
        date: '2026-12-20T00:00:00Z',
        bodyText: '',
      });
      expect(k1).toBe(k2);

      // Without Message-ID, uses UID + UIDVALIDITY (permanent per RFC 3501)
      const uidKey = buildStableEmailDedupeKey(
        {
          messageId: '',
          from: 'rh@x.com',
          subject: 'Entrevista',
          date: '2026-12-20T00:00:00Z',
          bodyText: '',
          uid: '4589',
          uidValidity: '991122',
        },
        { host: 'imap.gmail.com', folder: 'INBOX' }
      );
      expect(uidKey).toBe('uid:imap.gmail.com:inbox:991122:4589');
    });

    it('handles unexpected socket disconnects and command timeouts cleanly without hanging', async () => {
      const socket1 = new FakeTlsSocket();
      socket1.on('client_write', (cmd: string) => {
        if (cmd.includes('LOGIN')) {
          // Simulate server abruptly closing the connection mid-LOGIN
          setImmediate(() => socket1.emit('close', false));
        }
      });

      const client1 = new TlsImapClient(() => {
        setImmediate(() => socket1.emit('data', Buffer.from('* OK IMAP ready\r\n')));
        return socket1 as unknown as tls.TLSSocket;
      }, 2000, 5000);

      const res1 = await client1.testConnection({
        host: 'imap.example.com',
        port: 993,
        username: 'user@example.com',
        password: 'secret',
        folder: 'INBOX',
      });
      expect(res1.ok).toBe(false);
      expect(res1.message).toMatch(/encerrada inesperadamente/i);

      // Command timeout when server never replies
      const socket2 = new FakeTlsSocket();
      const client2 = new TlsImapClient(() => {
        setImmediate(() => socket2.emit('data', Buffer.from('* OK IMAP ready\r\n')));
        return socket2 as unknown as tls.TLSSocket;
      }, 80, 500);

      const res2 = await client2.testConnection({
        host: 'imap.example.com',
        port: 993,
        username: 'user@example.com',
        password: 'secret',
        folder: 'INBOX',
      });
      expect(res2.ok).toBe(false);
      expect(res2.message).toMatch(/Tempo esgotado/i);
    });
  });

  // =========================================================================
  // 3. Proteção dos documentos pessoais — Alta
  // =========================================================================
  describe('3. Personal document protection across interventions, Q&A, filledFields, logs, exports & legacy rows', () => {
    // Valid synthetic CPF (passes mod-11 check digits): 52998224725 -> 529.982.247-25
    const validCpfDigits = '52998224725';
    const validCpfFormatted = '529.982.247-25';
    const sampleRgFormatted = '12.345.678-9';
    const sampleCepFormatted = '01310-100';
    const sampleCepDigits = '01310100';

    it('detects and redacts formatted AND unformatted CPF, RG, CEP, and vault values', () => {
      expect(isValidBrazilianCpfDigits(validCpfDigits)).toBe(true);
      expect(containsSensitivePersonalData(validCpfDigits)).toBe(true);
      expect(containsSensitivePersonalData(validCpfFormatted)).toBe(true);
      expect(containsSensitivePersonalData(`RG: ${sampleRgFormatted}`)).toBe(true);
      expect(containsSensitivePersonalData(`CEP ${sampleCepDigits}`)).toBe(true);
      expect(containsSensitivePersonalData(sampleCepFormatted)).toBe(true);

      const redacted = redactPersonalDocuments(
        `Doc ${validCpfDigits} / ${validCpfFormatted} / RG 123456789 / CEP ${sampleCepDigits}`
      );
      expect(redacted).not.toContain(validCpfDigits);
      expect(redacted).not.toContain(validCpfFormatted);
      expect(redacted).not.toContain('123456789');
      expect(redacted).not.toContain(sampleCepDigits);
    });

    it('never persists raw CPF/RG/CEP in interventions.user_answer (even when saveToMemory=false) and routes saveToMemory=true to DPAPI vault', () => {
      const { record: job } = repos.upsertJob(makeJob({ externalId: 'pii-1' }));

      // Case A: saveToMemory = false -> must NOT store raw CPF in interventions.user_answer or qa_memory
      const i1 = repos.createIntervention({
        jobId: job.id,
        applicationId: null,
        platform: 'greenhouse',
        reason: 'unknown_question',
        title: 'Documento necessário',
        question: 'Informe seu CPF',
      });
      const r1 = repos.resolveIntervention(i1.id, validCpfDigits, false);
      expect(r1?.userAnswer).toBe('[dado protegido — uso único nesta candidatura]');
      expect(repos.listQaMemory()).toHaveLength(0);
      expect(repos.getPersonalVault().cpf).toBe('');

      const rawRow1 = db.get<{ user_answer: string }>('SELECT user_answer FROM interventions WHERE id = ?', [i1.id]);
      expect(rawRow1?.user_answer).not.toContain(validCpfDigits);

      // Case B: saveToMemory = true -> routes to DPAPI personal_vault, NOT interventions.user_answer or qa_memory
      const i2 = repos.createIntervention({
        jobId: job.id,
        applicationId: null,
        platform: 'greenhouse',
        reason: 'unknown_question',
        title: 'CEP',
        question: 'Informe seu CEP residencial',
      });
      const r2 = repos.resolveIntervention(i2.id, sampleCepDigits, true);
      expect(r2?.userAnswer).toBe('[dado protegido — salvo no cofre local]');
      expect(repos.listQaMemory()).toHaveLength(0);
      expect(repos.getPersonalVault().addressZip).toBe(sampleCepDigits);

      const rawVault = db.get<{ encrypted_value: string }>(
        'SELECT encrypted_value FROM personal_vault WHERE field_key = ?',
        ['addressZip']
      );
      expect(rawVault?.encrypted_value).toBeTruthy();
      expect(rawVault?.encrypted_value).not.toContain(sampleCepDigits);
    });

    it('blocks saving sensitive documents into qa_memory, scrubs filledFields, logs, chat and exportAllUserData', () => {
      repos.savePersonalVault({
        cpf: validCpfFormatted,
        rg: sampleRgFormatted,
        addressZip: sampleCepFormatted,
      });

      expect(() =>
        repos.saveQaMemory({ questionOriginal: 'Qual o seu CPF?', answer: validCpfDigits })
      ).toThrow(/cofre protegido/i);
      expect(() =>
        repos.saveQaMemory({ questionOriginal: 'Observações', answer: `Meu CPF é ${validCpfDigits}` })
      ).toThrow(/cofre protegido/i);

      const { record: job } = repos.upsertJob(makeJob({ externalId: 'pii-2' }));
      const app = repos.createOrUpdateApplication({
        job,
        mode: 'assisted',
        status: 'awaiting_approval',
        filledFields: {
          Nome: 'Pessoa Teste',
          CPF: validCpfDigits,
          'Documento Geral': `RG ${sampleRgFormatted} CEP ${sampleCepDigits}`,
        },
      });
      expect(app.filledFields.CPF).toMatch(/^\[dado protegido #[a-f0-9]{8}\]$/);
      expect(app.filledFields['Documento Geral']).not.toContain(sampleRgFormatted);
      expect(app.filledFields['Documento Geral']).not.toContain(sampleCepDigits);

      repos.addLog('info', 'apply', `Enviando CPF ${validCpfDigits} e CEP ${sampleCepDigits}`);
      repos.addChatMessage('user', `Meu documento ${validCpfFormatted} e ${validCpfDigits}`);

      const exported = JSON.stringify(repos.exportAllUserData());
      expect(exported).not.toContain(validCpfDigits);
      expect(exported).not.toContain(validCpfFormatted);
      expect(exported).not.toContain(sampleRgFormatted);
      expect(exported).not.toContain(sampleCepFormatted);
      expect(exported).not.toContain(sampleCepDigits);
    });

    it('scrubs pre-existing legacy sensitive records in SQLite on sanitization pass', () => {
      const { record: job } = repos.upsertJob(makeJob({ externalId: 'pii-legacy' }));
      const now = new Date().toISOString();

      // Simulate legacy rows inserted before protection existed
      db.run(
        `INSERT INTO interventions (id, job_id, application_id, platform, reason, title, question, status, user_answer, save_to_memory, created_at)
         VALUES ('leg-int-1', ?, NULL, 'greenhouse', 'unknown_question', 'CPF', 'Informe seu CPF', 'resolved', ?, 0, ?)`,
        [job.id, validCpfDigits, now]
      );
      db.run(
        `INSERT INTO qa_memory (id, question_normalized, question_original, answer, category, platform, times_used, updated_at)
         VALUES ('leg-qa-1', 'qual seu rg', 'Qual seu RG?', ?, 'form_question', 'greenhouse', 1, ?)`,
        [sampleRgFormatted, now]
      );
      db.run(
        `INSERT INTO applications (id, job_id, job_title, company, platform, mode, status, filled_fields_json, created_at, updated_at)
         VALUES ('leg-app-1', ?, 'Dev', 'Acme', 'greenhouse', 'assisted', 'awaiting_approval', ?, ?, ?)`,
        [job.id, JSON.stringify({ CPF: validCpfDigits, CEP: sampleCepDigits }), now, now]
      );
      db.run(
        `INSERT INTO activity_logs (id, level, module, message, created_at)
         VALUES ('leg-log-1', 'info', 'apply', ?, ?)`,
        [`Log antigo com CPF ${validCpfDigits} e CEP ${sampleCepFormatted}`, now]
      );

      const scrubbed = repos.sanitizeExistingSensitiveRecords();
      expect(scrubbed).toBeGreaterThanOrEqual(4);

      expect(db.get<{ user_answer: string }>('SELECT user_answer FROM interventions WHERE id = ?', ['leg-int-1'])?.user_answer).toBe('[dado protegido — uso único nesta candidatura]');
      // Legacy RG in qa_memory was deleted from plaintext AND migrated into DPAPI personal_vault
      expect(db.get<{ id: string }>('SELECT id FROM qa_memory WHERE id = ?', ['leg-qa-1'])).toBeNull();
      expect(repos.getPersonalVault().rg).toBe(sampleRgFormatted);

      const appRow = db.get<{ filled_fields_json: string }>('SELECT filled_fields_json FROM applications WHERE id = ?', ['leg-app-1']);
      expect(appRow?.filled_fields_json).not.toContain(validCpfDigits);
      expect(appRow?.filled_fields_json).not.toContain(sampleCepDigits);

      const logRow = db.get<{ message: string }>('SELECT message FROM activity_logs WHERE id = ?', ['leg-log-1']);
      expect(logRow?.message).not.toContain(validCpfDigits);
      expect(logRow?.message).not.toContain(sampleCepFormatted);
    });
  });

  // =========================================================================
  // 4. Comunicação e priorização das vagas — Média
  // =========================================================================
  describe('4. Chat communication & prioritization: accents, multi-space companies, location/desc priority & joint explain', () => {
    it('extracts company names with multiple spaces intact and matches regardless of accents/spaces', () => {
      const intent = parseChatIntent('Não me candidate na empresa   Banco   do   Brasil!!');
      expect(intent).toEqual({
        type: 'add_rule',
        kind: 'exclude_company',
        payload: { company: 'Banco do Brasil' },
      });

      const rule = repos.saveAgentRule('exclude_company', { company: 'São Paulo Tech' }, 'Evite a empresa São   Paulo   Tech');
      const profile = createEmptyProfile();
      const res = evaluateDeterministicCriteria(
        {
          title: 'Engenheiro Pleno',
          company: 'Sao   Paulo   Tech Ltda',
          location: 'Remoto',
          workMode: 'remote',
          contractType: 'clt',
          description: 'Node.js',
          postedAt: null,
          salaryText: null,
        },
        profile,
        [rule]
      );
      expect(res.passed).toBe(false);
    });

    it('prioritizes awaiting-analysis jobs by title, location AND description with accent/space normalization', () => {
      repos.upsertJob(
        makeJob({
          externalId: 'p-none',
          title: 'Desenvolvedor Geral',
          location: 'Curitiba - PR',
          description: 'Atuação em sistemas legados.',
        })
      );
      repos.upsertJob(
        makeJob({
          externalId: 'p-desc',
          title: 'Engenheiro Backend',
          location: 'Belo Horizonte',
          description: 'Projetos em   inteligencia   artificial   e automação.',
        })
      );
      repos.upsertJob(
        makeJob({
          externalId: 'p-loc',
          title: 'Engenheiro de Software',
          location: 'São   Paulo - SP',
          description: 'APIs Node.js.',
        })
      );
      repos.upsertJob(
        makeJob({
          externalId: 'p-title',
          title: 'Líder   Técnico Frontend',
          location: 'Remoto',
          description: 'React e TypeScript.',
        })
      );

      // Prioritize by accented/spaced location ("Sao Paulo") -> finds "São   Paulo - SP" first
      const byLoc = repos.listJobsAwaitingAnalysis(10, { keywords: ['Sao Paulo'] });
      expect(byLoc[0].externalId).toBe('p-loc');

      // Prioritize by accented/spaced description ("inteligência artificial") -> finds p-desc first
      const byDesc = repos.listJobsAwaitingAnalysis(10, { keywords: ['inteligência artificial'] });
      expect(byDesc[0].externalId).toBe('p-desc');

      // Prioritize by accented/spaced title ("lider tecnico") -> finds p-title first
      const byTitle = repos.listJobsAwaitingAnalysis(10, { keywords: ['lider tecnico'] });
      expect(byTitle[0].externalId).toBe('p-title');
    });

    it('explains discarded, filtered_out, AND expired jobs jointly even when other discarded jobs exist', async () => {
      const groq = new GroqManager(repos);
      const orch = new JobAgentOrchestrator(repos, groq, tmpDir);

      repos.upsertJob(
        makeJob({
          externalId: 'exp-1',
          title: 'Analista de Dados',
          company: 'Descartada Ltda',
          status: 'discarded',
          discardReason: 'Compatibilidade 35/100 abaixo do mínimo.',
          score: 35,
        })
      );
      repos.upsertJob(
        makeJob({
          externalId: 'exp-2',
          title: 'Engenheiro Sênior',
          company: 'Filtrada   Solução',
          status: 'filtered_out',
          discardReason: 'Salário informado abaixo do mínimo.',
        })
      );
      repos.upsertJob(
        makeJob({
          externalId: 'exp-3',
          title: 'Desenvolvedor Node',
          company: 'Encerrada   Tech',
          status: 'expired',
          discardReason: 'Vaga encerrada pela empresa.',
        })
      );

      // Even though 'discarded' exists, asking about 'filtered_out' (without accents) finds it!
      let msgs = await orch.chat.send('Por que descartou a vaga da Filtrada Solucao?');
      expect(msgs.at(-1)?.content).toContain('Engenheiro Sênior');
      expect(msgs.at(-1)?.content).toContain('Salário informado abaixo do mínimo');

      // Asking about 'expired' job also finds and explains it!
      msgs = await orch.chat.send('Por que descartou a vaga da Encerrada Tech?');
      expect(msgs.at(-1)?.content).toContain('Desenvolvedor Node');
      expect(msgs.at(-1)?.content).toMatch(/encerrada/i);

      await orch.stopAndDrain(1000);
    });
  });

  // =========================================================================
  // 5. Interpretação salarial unificada — Média
  // =========================================================================
  describe('5. Unified salary parsing across chat and deterministic filter', () => {
    it('parses every required format identically in chat and deterministic filter', () => {
      expect(parseChatSalaryAmount('R$ 7.000')).toBe(7000);
      expect(parseChatSalaryAmount('R$ 7,5 mil')).toBe(7500);
      expect(parseChatSalaryAmount('7.5k')).toBe(7500);
      expect(parseChatSalaryAmount('12,8 mil')).toBe(12800);

      expect(parseMonthlyBrlSalary('R$ 7.000')).toBe(7000);
      expect(parseMonthlyBrlSalary('R$ 7,5 mil')).toBe(7500);
      expect(parseMonthlyBrlSalary('R$ 7.5k')).toBe(7500);
      expect(parseMonthlyBrlSalary('R$ 12,8 mil')).toBe(12800);

      // Chat intents using fractional k / mil
      expect(parseChatIntent('Não aceite salários inferiores a R$ 7,5 mil para vagas pleno')).toEqual({
        type: 'add_rule',
        kind: 'min_salary',
        payload: { amount: 7500, seniority: 'mid' },
      });
      expect(parseChatIntent('Para pleno, mínimo de 7.5k')).toEqual({
        type: 'add_rule',
        kind: 'min_salary',
        payload: { amount: 7500, seniority: 'mid' },
      });
      expect(parseChatIntent('Não aceite salário abaixo de 12,8 mil para sênior')).toEqual({
        type: 'add_rule',
        kind: 'min_salary',
        payload: { amount: 12800, seniority: 'senior' },
      });

      // Deterministic filter uses the same parser so 7,5 mil passes a 7.5k rule and 7.000 fails it
      const rule = repos.saveAgentRule('min_salary', { amount: 7500, seniority: 'mid' }, 'min 7.5k');
      const profile = { ...createEmptyProfile(), seniority: 'mid' as const };

      expect(
        evaluateDeterministicCriteria(
          {
            ...makeJob({ title: 'Desenvolvedor Pleno', salaryText: 'R$ 7.000' }),
          },
          profile,
          [rule]
        ).passed
      ).toBe(false);

      expect(
        evaluateDeterministicCriteria(
          {
            ...makeJob({ title: 'Desenvolvedor Pleno', salaryText: 'R$ 7,5 mil' }),
          },
          profile,
          [rule]
        ).passed
      ).toBe(true);
    });
  });

  // =========================================================================
  // 6. Experiência do usuário — Média
  // =========================================================================
  describe('6. UX: explicit feedback when tasks wait for paused/stopped agent & Glassdoor filter', () => {
    it('explicitly informs the user when tasks are queued while agent is idle or paused', async () => {
      const groq = new GroqManager(repos);
      const orch = new JobAgentOrchestrator(repos, groq, tmpDir);
      repos.saveSettings({ operationMode: 'assisted' });

      // Agent starts in 'idle'
      const resIdle = orch.requestApplicationFromUrl('https://jobs.lever.co/exemplo/abc');
      expect(resIdle.ok).toBe(true);
      expect(resIdle.message).toMatch(/parado/i);
      expect(orch.getStatus().currentAction).toMatch(/aguardando o agente sair do estado parado/i);

      const chatIdle = await orch.chat.send('status');
      expect(chatIdle.at(-1)?.content).toMatch(/aguardando o agente sair do estado parado/i);

      // Pause the agent and enqueue another task
      orch.pause();
      const resPaused = orch.requestApplicationFromUrl('https://jobs.lever.co/exemplo/def');
      expect(resPaused.ok).toBe(true);
      expect(resPaused.message).toMatch(/pausado/i);
      expect(orch.getStatus().currentAction).toMatch(/aguardando o agente sair do estado pausado/i);

      await orch.stopAndDrain(1000);
    });

    it('supports Glassdoor filtering in dashboard metrics and exposes Glassdoor in dashboard UI filter', () => {
      repos.upsertJob(makeJob({ externalId: 'gd-1', platform: 'glassdoor', title: 'Engenheiro Glassdoor' }));
      const metrics = repos.getDashboardMetrics({ platform: 'glassdoor' });
      expect(metrics.totalJobs).toBe(1);
      expect(metrics.byPlatform[0]?.platform).toBe('glassdoor');

      const dashSource = fs.readFileSync(
        path.join(process.cwd(), 'src/renderer/pages/DashboardPage.tsx'),
        'utf8'
      );
      expect(dashSource).toContain('<option value="glassdoor">Glassdoor</option>');
    });
  });
});
