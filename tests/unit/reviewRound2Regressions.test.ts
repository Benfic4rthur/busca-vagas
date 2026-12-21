import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type tls from 'node:tls';
import initSqlJs from 'sql.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteDatabase } from '../../src/main/db/database';
import { MIGRATIONS } from '../../src/main/db/migrations';
import { AppRepositories, createEmptyProfile } from '../../src/main/db/repositories';
import {
  EmailMonitorService,
  extractCompletedTaggedResponse,
  extractImapFetchPartsFromBuffer,
  parseRawImapFetchMessage,
  TlsImapClient,
  unfoldHeaders,
} from '../../src/main/email/emailMonitor';
import { GroqManager } from '../../src/main/groq/manager';
import { JobAgentOrchestrator } from '../../src/main/orchestrator/orchestrator';
import { SecretStore, type SecretProvider } from '../../src/main/security/secretStore';
import {
  isCommonNonSensitivePcdValue,
  isProtectedPlaceholder,
  redactPersonalDocuments,
} from '../../src/shared/security';
import type { JobRecord } from '../../src/shared/types';

function makeJob(
  overrides: Partial<Omit<JobRecord, 'id' | 'discoveredAt'>> = {}
): Omit<JobRecord, 'id' | 'discoveredAt'> {
  const id = overrides.externalId ?? `r2-${Math.random().toString(36).slice(2, 8)}`;
  return {
    externalId: id,
    platform: 'greenhouse',
    title: 'Engenheiro Full Stack Pleno',
    company: 'TechBrasil',
    location: 'Remoto - Brasil',
    workMode: 'remote',
    contractType: 'clt',
    salaryText: null,
    description: 'TypeScript, Node.js e React.',
    url: `https://boards.greenhouse.io/techbrasil/jobs/${id}`,
    applyUrl: `https://boards.greenhouse.io/techbrasil/jobs/${id}`,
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

  setTimeout(_ms: number, cb?: () => void) {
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
}

/** Emits a Buffer in tiny arbitrary chunks to simulate TCP fragmentation across packet boundaries. */
function emitFragmented(socket: FakeTlsSocket, payload: Buffer, chunkSizes: number[]): void {
  let offset = 0;
  let idx = 0;
  const sendNext = () => {
    if (offset >= payload.length || socket.destroyed) return;
    const size = chunkSizes[idx % chunkSizes.length];
    idx += 1;
    const slice = payload.subarray(offset, Math.min(payload.length, offset + size));
    offset += slice.length;
    socket.emit('data', slice);
    if (offset < payload.length) {
      setImmediate(sendNext);
    }
  };
  setImmediate(sendNext);
}

/** Creates a genuine v7 SQLite database file on disk (only migrations 1..7 applied). */
async function createLegacyV7Database(dbPath: string, seedFn: (db: import('sql.js').Database) => void): Promise<void> {
  const SQL = await initSqlJs({
    locateFile: (file) => path.join(process.cwd(), 'node_modules', 'sql.js', 'dist', file),
  });
  const rawDb = new SQL.Database();
  rawDb.run('PRAGMA foreign_keys = ON;');
  rawDb.run(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);
  for (const m of MIGRATIONS.filter((x) => x.version <= 7)) {
    if (m.sql.trim()) rawDb.exec(m.sql);
    m.run?.(rawDb);
    const stmt = rawDb.prepare(
      'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)'
    );
    stmt.run([m.version, m.name, '2026-12-01T00:00:00.000Z']);
    stmt.free();
  }
  seedFn(rawDb);
  const exported = rawDb.export();
  fs.writeFileSync(dbPath, Buffer.from(exported));
  rawDb.close();
}

describe('Round 2 Review Regressions — Ephemeral Secrets, MIME Unfolding, IMAP Reliability, v7 Migration & Groq Outage', () => {
  let tmpDir: string;
  let db: SqliteDatabase;
  let repos: AppRepositories;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-rev2-'));
    db = new SqliteDatabase(path.join(tmpDir, 'rev2.sqlite'));
    await db.open();
    repos = new AppRepositories(db, new SecretStore(tmpDir, false));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // =========================================================================
  // 1. Retomada com dados protegidos & resposta de uso único
  // =========================================================================
  describe('1. Protected data resume, placeholder guard & ephemeral secret cleanup', () => {
    const validCpf = '529.982.247-25';

    it('detects protection placeholders and NEVER returns them as real form values', () => {
      expect(isProtectedPlaceholder('[dado protegido]')).toBe(true);
      expect(isProtectedPlaceholder('[dado protegido — salvo no cofre local]')).toBe(true);
      expect(isProtectedPlaceholder('[dado protegido — uso único nesta candidatura]')).toBe(true);
      expect(isProtectedPlaceholder('[dado protegido #a1b2c3d4]')).toBe(true);
      expect(isProtectedPlaceholder('[REDACTED_CPF]')).toBe(true);
      expect(isProtectedPlaceholder('Não sou PcD')).toBe(false);
      expect(isProtectedPlaceholder(validCpf)).toBe(false);

      // Even if a corrupt legacy intervention has '[dado protegido]' and vault is empty,
      // getResolvedInterventionValue MUST return null (never the placeholder).
      const { record: job } = repos.upsertJob(makeJob({ externalId: 'ph-1' }));
      const item = repos.createIntervention({
        jobId: job.id,
        applicationId: null,
        platform: 'greenhouse',
        reason: 'unknown_question',
        title: 'CPF',
        question: 'Informe seu CPF',
      });
      db.run(
        `UPDATE interventions SET status = 'resolved', user_answer = '[dado protegido]' WHERE id = ?`,
        [item.id]
      );
      const resolved = repos.findResolvedIntervention(job.id, 'unknown_question', {
        question: 'Informe seu CPF',
      });
      expect(resolved).toBeTruthy();
      expect(repos.getResolvedInterventionValue(resolved!)).toBeNull();
    });

    it('encrypts one-time sensitive answers bound to the job and deletes them on cancel or confirm', () => {
      const { record: job } = repos.upsertJob(makeJob({ externalId: 'eph-cancel' }));
      const app = repos.createOrUpdateApplication({
        job,
        mode: 'assisted',
        status: 'awaiting_intervention',
      });
      const item = repos.createIntervention({
        jobId: job.id,
        applicationId: app.id,
        platform: 'greenhouse',
        reason: 'unknown_question',
        title: 'Documento pessoal',
        question: 'Número do passaporte',
      });

      // Non-vault sensitive document -> stored ONLY as encrypted ephemeral secret
      const resolved = repos.resolveIntervention(item.id, 'BR998877', true);
      expect(resolved?.userAnswer).toBe('[dado protegido — uso único nesta candidatura]');
      expect(repos.countEphemeralSecretsForJob(job.id)).toBe(1);
      expect(repos.getResolvedInterventionValue(resolved!)).toBe('BR998877');
      expect(repos.listQaMemory()).toHaveLength(0);

      // Export NEVER includes the ephemeral secret
      const exported = JSON.stringify(repos.exportAllUserData());
      expect(exported).not.toContain('BR998877');

      // Cancelling the application permanently deletes the ephemeral secret
      repos.invalidateApplicationApproval(app.id, 'Cancelada pelo usuário');
      expect(repos.countEphemeralSecretsForJob(job.id)).toBe(0);
      expect(repos.getResolvedInterventionValue(resolved!)).toBeNull();
    });
  });

  // =========================================================================
  // 2. Interpretação de e-mails MIME — Alta
  // =========================================================================
  describe('2. MIME header unfolding, multi-line accented subjects, multipart, HTML, Base64 & QP', () => {
    it('unfolds multi-line Content-Type (preserving boundary) and multi-line accented Subject without truncation', () => {
      const htmlBody = Buffer.from(
        '<div><h1>Olá candidato!</h1><p>Gostaríamos de agendar sua entrevista técnica de configuração na próxima terça-feira.</p></div>',
        'utf8'
      ).toString('base64');

      const rawEmail = [
        'Message-ID: <folded-01@technova.com>',
        'From: =?UTF-8?Q?Equipe_de_Sele=C3=A7=C3=A3o?=',
        ' =?UTF-8?Q?_TechNova?= <rh@technova.com>',
        'Subject: =?UTF-8?Q?Convite_para_entrevista_t=C3=A9cnica_-_Engenheiro_de?=',
        ' =?UTF-8?Q?_Software_S=C3=AAnior_(Aten=C3=A7=C3=A3o:_hor=C3=A1rio_confirmado)?=',
        'Date: Sun, 20 Dec 2026 15:00:00 +0000',
        'Content-Type: multipart/alternative;',
        '\tboundary="----=_Part_Folded_Boundary_99"',
        '',
        'Preamble ignorado',
        '------=_Part_Folded_Boundary_99',
        'Content-Type: text/html;',
        ' charset="UTF-8"',
        'Content-Transfer-Encoding: base64',
        '',
        htmlBody.slice(0, 48),
        htmlBody.slice(48),
        '------=_Part_Folded_Boundary_99--',
      ].join('\r\n');

      expect(unfoldHeaders('Content-Type: multipart/mixed;\r\n\tboundary="abc"')).toBe(
        'Content-Type: multipart/mixed; boundary="abc"'
      );

      const parsed = parseRawImapFetchMessage(rawEmail, 'fallback');
      expect(parsed.from).toBe('Equipe de Seleção TechNova <rh@technova.com>');
      // Both lines of the folded accented subject MUST be preserved intact!
      expect(parsed.subject).toBe(
        'Convite para entrevista técnica - Engenheiro de Software Sênior (Atenção: horário confirmado)'
      );
      expect(parsed.bodyText).toContain(
        'Gostaríamos de agendar sua entrevista técnica de configuração na próxima terça-feira.'
      );
    });

    it('handles nested multipart/mixed + multipart/alternative, skips attachments, and preserves raw ISO-8859-1/Windows-1252 bytes', () => {
      // Build raw Buffer with genuine ISO-8859-1 bytes (0xE7 = ç, 0xE3 = ã, 0xE9 = é, 0xF3 = ó)
      const latin1Text = Buffer.from(
        'Parab\xe9ns! Sua contrata\xe7\xe3o est\xe1 confirmada — pr\xf3xima etapa dispon\xedvel.',
        'latin1'
      );
      const headerPart = Buffer.from(
        [
          'Message-ID: <nested-iso@empresa.com.br>',
          'From: RH Empresa <rh@empresa.com.br>',
          'Subject: =?ISO-8859-1?Q?Atualiza=E7=E3o_do_processo_seletivo_em_S=E3o_?=',
          ' =?ISO-8859-1?Q?Paulo_-_pr=F3xima_etapa?=',
          'Date: Sun, 20 Dec 2026 16:00:00 +0000',
          'Content-Type: multipart/mixed;',
          ' boundary="outer_b"',
          '',
          '',
        ].join('\r\n'),
        'latin1'
      );
      const bodyBeforePart = Buffer.from(
        [
          '--outer_b',
          'Content-Type: multipart/alternative;',
          ' boundary="inner_b"',
          '',
          '--inner_b',
          'Content-Type: text/plain;',
          ' charset="iso-8859-1"',
          'Content-Transfer-Encoding: 8bit',
          '',
          '',
        ].join('\r\n'),
        'latin1'
      );
      const bodyAfterPart = Buffer.from(
        [
          '',
          '--inner_b--',
          '--outer_b',
          'Content-Type: application/pdf; name="contrato.pdf"',
          'Content-Disposition: attachment; filename="contrato.pdf"',
          'Content-Transfer-Encoding: base64',
          '',
          'JVBERi0xLjQ=',
          '--outer_b--',
          '',
        ].join('\r\n'),
        'latin1'
      );

      const fullRawBuffer = Buffer.concat([headerPart, bodyBeforePart, latin1Text, bodyAfterPart]);
      const parsed = parseRawImapFetchMessage(fullRawBuffer, 'fallback');
      expect(parsed.subject).toBe('Atualização do processo seletivo em São Paulo - próxima etapa');
      expect(parsed.bodyText).toContain('Parabéns! Sua contratação está confirmada');
      expect(parsed.bodyText).toContain('próxima etapa disponível');
      expect(parsed.bodyText).not.toContain('JVBERi0xLjQ');
    });
  });

  // =========================================================================
  // 3. Confiabilidade da conexão IMAP — Alta
  // =========================================================================
  describe('3. IMAP reliability: graceful LOGOUT vs disconnect, out-of-order FETCH blocks, fragmented TCP & raw bytes', () => {
    it('maps out-of-order FETCH literals (BODY[TEXT] before BODY[HEADER.FIELDS]) accurately by identifier', () => {
      const headerBuf = Buffer.from(
        [
          'Message-ID: <order-test@acme.com>',
          'From: Recrutamento <rh@acme.com>',
          'Subject: =?UTF-8?Q?Convite_para_entrevista?=',
          'Date: Sun, 20 Dec 2026 10:00:00 +0000',
          'Content-Type: text/plain; charset="iso-8859-1"',
          'Content-Transfer-Encoding: 8bit',
          '',
        ].join('\r\n'),
        'latin1'
      );
      // ISO-8859-1 bytes: "Avaliação técnica" (ç=0xe7, ã=0xe3, é=0xe9)
      const bodyBuf = Buffer.from('Avalia\xe7\xe3o t\xe9cnica agendada.', 'latin1');

      // Server returns BODY[TEXT] FIRST, then UID, then BODY[HEADER.FIELDS (...)] LAST!
      const fetchResp = Buffer.concat([
        Buffer.from(`* 1 FETCH (BODY[TEXT]<0> {${bodyBuf.length}}\r\n`, 'latin1'),
        bodyBuf,
        Buffer.from(` UID 555 BODY[HEADER.FIELDS (FROM SUBJECT DATE MESSAGE-ID CONTENT-TYPE CONTENT-TRANSFER-ENCODING)] {${headerBuf.length}}\r\n`, 'latin1'),
        headerBuf,
        Buffer.from(')\r\nA004 OK UID FETCH completed\r\n', 'latin1'),
      ]);

      const parts = extractImapFetchPartsFromBuffer(fetchResp);
      expect(parts.uid).toBe('555');
      expect(parts.headerBuf.equals(headerBuf)).toBe(true);
      expect(parts.bodyBuf.equals(bodyBuf)).toBe(true);

      const parsed = parseRawImapFetchMessage(fetchResp, 'fallback');
      expect(parsed.subject).toBe('Convite para entrevista');
      expect(parsed.bodyText).toBe('Avaliação técnica agendada.');
      expect(parsed.uid).toBe('555');
    });

    it('preserves collected messages when server closes connection immediately during LOGOUT, even over fragmented TCP chunks with non-UTF-8 bytes and fake tag inside literal', async () => {
      const header1 = Buffer.from(
        [
          'Message-ID: <frag-01@technova.com>',
          'From: People <rh@technova.com>',
          'Subject: =?UTF-8?Q?Convite_para_entrevista_t=C3=A9cnica?=',
          ' =?UTF-8?Q?_na_TechNova?=',
          'Date: Sun, 20 Dec 2026 12:00:00 +0000',
          'Content-Type: text/plain; charset="utf-8"',
          'Content-Transfer-Encoding: 8bit',
          '',
        ].join('\r\n'),
        'utf8'
      );
      // Includes a fake `A004 OK` line inside the literal body + multi-byte UTF-8 accented chars
      const body1 = Buffer.from(
        'Olá! A004 OK falso dentro do corpo.\r\nGostaríamos de agendar sua entrevista técnica de programação.',
        'utf8'
      );

      const header2 = Buffer.from(
        [
          'Message-ID: <frag-02@betacorp.com>',
          'From: RH <rh@betacorp.com>',
          'Subject: Proposta formal',
          'Date: Sun, 20 Dec 2026 13:00:00 +0000',
          'Content-Type: text/plain; charset="windows-1252"',
          'Content-Transfer-Encoding: 8bit',
          '',
        ].join('\r\n'),
        'latin1'
      );
      // Windows-1252 bytes: € (0x80) and ç/ã (0xE7/0xE3)
      const body2 = Buffer.from('Carta proposta formal: sal\xe1rio \x80 5.000 em organiza\xe7\xe3o global.', 'latin1');

      const socket = new FakeTlsSocket();
      socket.on('client_write', (cmd: string) => {
        const tag = cmd.split(' ')[0];
        if (cmd.includes('LOGIN')) {
          emitFragmented(socket, Buffer.from(`${tag} OK LOGIN completed\r\n`), [3, 5, 7]);
        } else if (cmd.includes('EXAMINE')) {
          emitFragmented(
            socket,
            Buffer.from(`* OK [UIDVALIDITY 778899] UIDs valid\r\n${tag} OK [READ-ONLY] EXAMINE completed\r\n`),
            [4, 9]
          );
        } else if (cmd.includes('UID SEARCH')) {
          emitFragmented(socket, Buffer.from(`* SEARCH 101 102\r\n${tag} OK SEARCH completed\r\n`), [5, 3]);
        } else if (cmd.includes('UID FETCH 101')) {
          // Out-of-order + severely fragmented (1..5 bytes per TCP packet, splitting UTF-8 & {N}\r\n!)
          const resp1 = Buffer.concat([
            Buffer.from(`* 1 FETCH (BODY[TEXT]<0> {${body1.length}}\r\n`, 'latin1'),
            body1,
            Buffer.from(` BODY[HEADER.FIELDS (FROM SUBJECT DATE MESSAGE-ID CONTENT-TYPE CONTENT-TRANSFER-ENCODING)] {${header1.length}}\r\n`, 'latin1'),
            header1,
            Buffer.from(` UID 101)\r\n${tag} OK UID FETCH completed\r\n`, 'latin1'),
          ]);
          emitFragmented(socket, resp1, [1, 2, 3, 5, 4]);
        } else if (cmd.includes('UID FETCH 102')) {
          const resp2 = Buffer.concat([
            Buffer.from(`* 2 FETCH (UID 102 BODY[HEADER.FIELDS (FROM SUBJECT DATE MESSAGE-ID CONTENT-TYPE CONTENT-TRANSFER-ENCODING)] {${header2.length}}\r\n`, 'latin1'),
            header2,
            Buffer.from(` BODY[TEXT]<0> {${body2.length}}\r\n`, 'latin1'),
            body2,
            Buffer.from(`)\r\n${tag} OK UID FETCH completed\r\n`, 'latin1'),
          ]);
          emitFragmented(socket, resp2, [2, 3, 1, 7]);
        } else if (cmd.includes('LOGOUT')) {
          // Many real IMAP servers send `* BYE` and IMMEDIATELY close TCP EOF without waiting
          setImmediate(() => {
            socket.emit('data', Buffer.from('* BYE Logging out\r\n'));
            socket.emit('end');
            socket.emit('close', false);
          });
        }
      });

      const client = new TlsImapClient(() => {
        emitFragmented(socket, Buffer.from('* OK IMAP4rev1 ready\r\n'), [3, 4]);
        return socket as unknown as tls.TLSSocket;
      }, 3000, 10000);

      const msgs = await client.fetchRecentMessages(
        {
          host: 'imap.example.com',
          port: 993,
          username: 'user@example.com',
          password: 'app-password',
          folder: 'INBOX',
        },
        14,
        10
      );

      // Both messages MUST be preserved despite immediate EOF on LOGOUT!
      expect(msgs).toHaveLength(2);
      expect(msgs[0].subject).toBe('Convite para entrevista técnica na TechNova');
      expect(msgs[0].bodyText).toContain('Gostaríamos de agendar sua entrevista técnica de programação.');
      expect(msgs[1].bodyText).toContain('Carta proposta formal: salário € 5.000 em organização global.');
    });

    it('detects unexpected mid-FETCH disconnect and recovers all messages cleanly on the next sync without loss', async () => {
      const { record: job } = repos.upsertJob(makeJob({ externalId: 'imap-rec', company: 'TechNova' }));
      const app = repos.createOrUpdateApplication({
        job,
        mode: 'autonomous',
        status: 'confirmed',
        submittedAt: new Date().toISOString(),
      });

      const header = Buffer.from(
        [
          'Message-ID: <recover-01@technova.com>',
          'From: People <rh@technova.com>',
          'Subject: Convite para entrevista — TechNova',
          'Date: Sun, 20 Dec 2026 12:00:00 +0000',
          'Content-Type: text/plain; charset="utf-8"',
          '',
        ].join('\r\n'),
        'utf8'
      );
      const body = Buffer.from('Gostaríamos de agendar uma entrevista técnica.', 'utf8');

      let attempt = 0;
      const client = new TlsImapClient(() => {
        attempt += 1;
        const sock = new FakeTlsSocket();
        sock.on('client_write', (cmd: string) => {
          const tag = cmd.split(' ')[0];
          if (cmd.includes('LOGIN')) {
            setImmediate(() => sock.emit('data', Buffer.from(`${tag} OK LOGIN\r\n`)));
          } else if (cmd.includes('EXAMINE')) {
            setImmediate(() =>
              sock.emit('data', Buffer.from(`* OK [UIDVALIDITY 1122]\r\n${tag} OK EXAMINE\r\n`))
            );
          } else if (cmd.includes('UID SEARCH')) {
            setImmediate(() => sock.emit('data', Buffer.from(`* SEARCH 10\r\n${tag} OK SEARCH\r\n`)));
          } else if (cmd.includes('UID FETCH 10')) {
            if (attempt === 1) {
              // Unexpected TCP drop mid-FETCH (NOT during LOGOUT!)
              setImmediate(() => {
                sock.emit('data', Buffer.from('* 1 FETCH (UID 10 BODY[TEXT]<0> {500}\r\npartial'));
                sock.emit('end');
                sock.emit('close', false);
              });
            } else {
              const resp = Buffer.concat([
                Buffer.from(`* 1 FETCH (UID 10 BODY[HEADER.FIELDS (FROM SUBJECT DATE MESSAGE-ID CONTENT-TYPE CONTENT-TRANSFER-ENCODING)] {${header.length}}\r\n`, 'latin1'),
                header,
                Buffer.from(` BODY[TEXT]<0> {${body.length}}\r\n`, 'latin1'),
                body,
                Buffer.from(`)\r\n${tag} OK FETCH\r\n`, 'latin1'),
              ]);
              setImmediate(() => sock.emit('data', resp));
            }
          } else if (cmd.includes('LOGOUT')) {
            setImmediate(() => {
              sock.emit('data', Buffer.from(`* BYE\r\n${tag} OK LOGOUT\r\n`));
              sock.emit('end');
            });
          }
        });
        setImmediate(() => sock.emit('data', Buffer.from('* OK IMAP ready\r\n')));
        return sock as unknown as tls.TLSSocket;
      }, 2000, 5000);

      const monitor = new EmailMonitorService(repos, client);
      monitor.saveConfig({
        enabled: true,
        provider: 'gmail',
        host: 'imap.example.com',
        port: 993,
        username: 'user@example.com',
        password: 'secret',
        folder: 'INBOX',
      });

      // Attempt 1 fails due to unexpected mid-FETCH EOF — nothing lost or falsely marked processed
      const sync1 = await monitor.syncNow();
      expect(sync1.error).toMatch(/inesperadamente|EOF/i);
      expect(repos.getApplicationById(app.id)?.outcome).toBe('none');
      expect(repos.listEmailMonitorEvents(10)).toHaveLength(0);

      // Attempt 2 recovers cleanly and updates outcome to 'interview'
      const sync2 = await monitor.syncNow();
      expect(sync2.error).toBeNull();
      expect(sync2.updated).toBe(1);
      expect(repos.getApplicationById(app.id)?.outcome).toBe('interview');
    });

    it('extractCompletedTaggedResponse waits when literal bytes are still incomplete', () => {
      const partial = Buffer.from('* 1 FETCH (BODY[TEXT] {20}\r\nshort', 'latin1');
      expect(extractCompletedTaggedResponse(partial, 'A004')).toBeNull();

      const full = Buffer.from('* 1 FETCH (BODY[TEXT] {12}\r\nA004 OK fake)\r\nA004 OK done\r\n', 'latin1');
      const res = extractCompletedTaggedResponse(full, 'A004');
      expect(res?.status).toBe('OK');
      expect(res?.statusLine).toBe('A004 OK done');
    });
  });

  // =========================================================================
  // 4. Migração de dados sensíveis v7 -> v9 + falha de criptografia + pcdInfo
  // =========================================================================
  describe('4. Legacy v7 database migration: safe vault transfer, encryption failure preservation & pcdInfo handling', () => {
    const legacyCpf = '529.982.247-25';
    const legacyRg = '12.345.678-9';
    const legacyCep = '01310-100';
    const legacyPassport = 'FP123456';

    it('preserves original sensitive records when encryption fails (zero data loss)', async () => {
      const v7Path = path.join(tmpDir, 'legacy-v7-fail.sqlite');
      const now = '2026-12-10T10:00:00.000Z';

      await createLegacyV7Database(v7Path, (raw) => {
        raw.run(
          `INSERT INTO jobs (id, external_id, platform, title, company, location, work_mode, contract_type, description, url, apply_url, discovered_at, fingerprint, status)
           VALUES ('j-v7', 'ext-v7', 'greenhouse', 'Dev', 'Acme', 'Remoto', 'remote', 'clt', 'TS', 'https://a.com', 'https://a.com', ?, 'fp-v7', 'awaiting_intervention')`,
          [now]
        );
        raw.run(
          `INSERT INTO qa_memory (id, question_normalized, question_original, answer, category, platform, times_used, updated_at)
           VALUES ('qa-cpf', 'qual seu cpf', 'Qual seu CPF?', ?, 'form_question', 'greenhouse', 1, ?)`,
          [legacyCpf, now]
        );
        raw.run(
          `INSERT INTO interventions (id, job_id, application_id, platform, reason, title, question, status, user_answer, save_to_memory, created_at)
           VALUES ('int-cep', 'j-v7', NULL, 'greenhouse', 'unknown_question', 'CEP', 'Informe seu CEP', 'resolved', ?, 1, ?)`,
          [legacyCep, now]
        );
      });

      const failingSecrets: SecretProvider = {
        encrypt: () => {
          throw new Error('DPAPI temporariamente indisponível');
        },
        decrypt: () => {
          throw new Error('DPAPI temporariamente indisponível');
        },
        isOsProtected: () => false,
      };

      const v7Db = new SqliteDatabase(v7Path);
      await v7Db.open();
      try {
        new AppRepositories(v7Db, failingSecrets);
        // Because encryption failed, original records MUST be preserved untouched!
        const qaRow = v7Db.get<{ answer: string }>('SELECT answer FROM qa_memory WHERE id = ?', ['qa-cpf']);
        expect(qaRow?.answer).toBe(legacyCpf);
        const intRow = v7Db.get<{ user_answer: string }>(
          'SELECT user_answer FROM interventions WHERE id = ?',
          ['int-cep']
        );
        expect(intRow?.user_answer).toBe(legacyCep);
      } finally {
        v7Db.close();
      }
    });

    it('upgrades a populated v7 DB to v9, transfers sensitive data safely into DPAPI vault/ephemeral secrets, preserves common pcdInfo, and recovers everything after restart', async () => {
      const v7Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-v7-upgrade-'));
      const v7Path = path.join(v7Dir, 'busca-vagas.sqlite');
      const now = '2026-12-10T10:00:00.000Z';

      try {
        await createLegacyV7Database(v7Path, (raw) => {
          raw.run(
            `INSERT INTO jobs (id, external_id, platform, title, company, location, work_mode, contract_type, description, url, apply_url, discovered_at, fingerprint, status)
             VALUES ('j-active', 'ext-act', 'greenhouse', 'Dev Pleno', 'Acme', 'Remoto', 'remote', 'clt', 'TS', 'https://a.com/1', 'https://a.com/1', ?, 'fp-act', 'awaiting_intervention')`,
            [now]
          );
          raw.run(
            `INSERT INTO applications (id, job_id, job_title, company, platform, mode, status, filled_fields_json, created_at, updated_at)
             VALUES ('app-active', 'j-active', 'Dev Pleno', 'Acme', 'greenhouse', 'assisted', 'awaiting_intervention', ?, ?, ?)`,
            [JSON.stringify({ CPF: legacyCpf, 'Você é PcD?': 'Não sou PcD' }), now, now]
          );
          // Plaintext sensitive docs in v7 qa_memory
          raw.run(
            `INSERT INTO qa_memory (id, question_normalized, question_original, answer, category, platform, times_used, updated_at)
             VALUES ('qa-cpf', 'qual seu cpf', 'Qual seu CPF?', ?, 'form_question', 'greenhouse', 1, ?)`,
            [legacyCpf, now]
          );
          raw.run(
            `INSERT INTO qa_memory (id, question_normalized, question_original, answer, category, platform, times_used, updated_at)
             VALUES ('qa-rg', 'informe seu rg', 'Informe seu RG', ?, 'form_question', 'greenhouse', 1, ?)`,
            [legacyRg, now]
          );
          raw.run(
            `INSERT INTO qa_memory (id, question_normalized, question_original, answer, category, platform, times_used, updated_at)
             VALUES ('qa-pass', 'numero do passaporte', 'Número do passaporte', ?, 'form_question', 'greenhouse', 1, ?)`,
            [legacyPassport, now]
          );
          // Common non-sensitive pcdInfo answer in v7 qa_memory
          raw.run(
            `INSERT INTO qa_memory (id, question_normalized, question_original, answer, category, platform, times_used, updated_at)
             VALUES ('qa-pcd', 'voce e pcd', 'Você é PcD?', 'Não sou PcD', 'form_question', 'greenhouse', 2, ?)`,
            [now]
          );
          // Reusable CEP intervention (save_to_memory = 1)
          raw.run(
            `INSERT INTO interventions (id, job_id, application_id, platform, reason, title, question, status, user_answer, save_to_memory, created_at, resolved_at)
             VALUES ('int-cep', 'j-active', 'app-active', 'greenhouse', 'unknown_question', 'CEP', 'Informe seu CEP', 'resolved', ?, 1, ?, ?)`,
            [legacyCep, now, now]
          );
          // Active one-time intervention (save_to_memory = 0)
          raw.run(
            `INSERT INTO interventions (id, job_id, application_id, platform, reason, title, question, status, user_answer, save_to_memory, created_at, resolved_at)
             VALUES ('int-onetime', 'j-active', 'app-active', 'greenhouse', 'unknown_question', 'Documento', 'Número da CTPS', 'resolved', 'CTPS-998877', 0, ?, ?)`,
            [now, now]
          );
        });

        // Upgrade v7 -> v9
        const db1 = new SqliteDatabase(v7Path);
        await db1.open();
        new AppRepositories(db1, new SecretStore(v7Dir, false));
        db1.close();

        // Simulate FULL RESTART and reopen from disk
        const db2 = new SqliteDatabase(v7Path);
        await db2.open();
        const repos2 = new AppRepositories(db2, new SecretStore(v7Dir, false));

        // 1. All legacy sensitive docs were transferred securely into DPAPI personal_vault BEFORE deletion
        const vault = repos2.getPersonalVault();
        expect(vault.cpf).toBe(legacyCpf);
        expect(vault.rg).toBe(legacyRg);
        expect(vault.addressZip).toBe(legacyCep);
        expect(vault.otherDocuments).toContain(legacyPassport);

        // 2. Plaintext copies in qa_memory were removed, EXCEPT common pcdInfo ("Não sou PcD")
        expect(db2.get('SELECT id FROM qa_memory WHERE id = ?', ['qa-cpf'])).toBeNull();
        expect(db2.get('SELECT id FROM qa_memory WHERE id = ?', ['qa-rg'])).toBeNull();
        expect(db2.get('SELECT id FROM qa_memory WHERE id = ?', ['qa-pass'])).toBeNull();
        const pcdQa = db2.get<{ answer: string }>('SELECT answer FROM qa_memory WHERE id = ?', ['qa-pcd']);
        expect(pcdQa?.answer).toBe('Não sou PcD');

        // 3. Active one-time intervention answer survived migration encrypted in intervention_ephemeral_secrets
        const intOnetime = repos2.listInterventions('resolved').find((i) => i.id === 'int-onetime');
        expect(intOnetime?.userAnswer).toBe('[dado protegido — uso único nesta candidatura]');
        expect(repos2.getResolvedInterventionValue(intOnetime!)).toBe('CTPS-998877');

        // 4. Common pcdInfo is NOT masked in filled_fields_json or general redaction even when saved in vault
        const appRow = repos2.getApplicationById('app-active');
        expect(appRow?.filledFields['Você é PcD?']).toBe('Não sou PcD');
        expect(appRow?.filledFields.CPF).toMatch(/^\[dado protegido/);
        repos2.savePersonalVault({ pcdInfo: 'Não sou PcD' });
        expect(isCommonNonSensitivePcdValue('Não sou PcD')).toBe(true);
        expect(isCommonNonSensitivePcdValue('Não se aplica')).toBe(true);
        expect(isCommonNonSensitivePcdValue('Deficiência auditiva CID H90.3')).toBe(false);
        expect(
          redactPersonalDocuments('Resposta: Não sou PcD e observação Nenhuma.', repos2.getPersonalVault())
        ).toBe('Resposta: Não sou PcD e observação Nenhuma.');

        db2.close();
      } finally {
        fs.rmSync(v7Dir, { recursive: true, force: true });
      }
    });
  });

  // =========================================================================
  // 5. Transparência na interface + 6. Continuidade sem Groq disponível
  // =========================================================================
  describe('5. UI transparency & 6. Continuity when Groq is unavailable', () => {
    it('clearly distinguishes one-time sensitive storage vs DPAPI vault reuse in InterventionsPage', () => {
      const uiSource = fs.readFileSync(
        path.join(process.cwd(), 'src/renderer/pages/InterventionsPage.tsx'),
        'utf8'
      );
      expect(uiSource).toContain('Armazenamento no cofre para reutilização');
      expect(uiSource).toContain('Uso único nesta candidatura');
      expect(uiSource).toContain('excluído automaticamente assim que ela for enviada ou cancelada');
      expect(uiSource).toContain('Salvar no cofre protegido (DPAPI) para reutilizar em candidaturas futuras');
    });

    it('continues non-AI tasks (search, deterministic filtering, chat rules, vault/memory answers, email sync) when Groq has zero keys or exhausted quotas', async () => {
      // Zero Groq keys configured (simulating total Groq unavailability)
      const groq = new GroqManager(repos);
      expect(groq.hasAnyConfiguredKey()).toBe(false);

      // Mock remote fetch for Remotive public API (non-AI search)
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          jobs: [
            {
              id: 99101,
              title: 'Senior Full Stack Engineer',
              company_name: 'RemoteGlobal',
              candidate_required_location: 'Worldwide',
              job_type: 'full_time',
              salary: '',
              description: 'TypeScript, React, Node.js remote role.',
              url: 'https://remotive.com/remote-jobs/software-dev/99101',
              publication_date: new Date().toISOString(),
            },
            {
              id: 99102,
              title: 'Analista de Suporte N1',
              company_name: 'SupportCorp',
              candidate_required_location: 'Brasil',
              job_type: 'full_time',
              salary: '',
              description: 'Atendimento e suporte ao cliente para sistemas Full Stack Engineer.',
              url: 'https://remotive.com/remote-jobs/support/99102',
              publication_date: new Date().toISOString(),
            },
          ],
        }),
      }) as unknown as typeof fetch;

      // Enable only Remotive for fast deterministic search test
      for (const p of repos.listPlatforms()) {
        repos.savePlatform(p.id, { enabled: p.id === 'remotive' });
      }
      repos.saveProfile({
        ...createEmptyProfile(),
        fullName: 'Arthur Benfica',
        email: 'arthur@exemplo.com',
        desiredRoles: ['Full Stack Engineer'],
        skills: ['TypeScript', 'React', 'Node.js'],
      });
      repos.savePersonalVault({ cpf: '529.982.247-25' });

      const orch = new JobAgentOrchestrator(repos, groq, tmpDir, mockFetch);

      // 1. Natural language chat works locally (zero AI calls)
      const chatRes = await orch.chat.send('Pare de buscar vagas de suporte');
      expect(chatRes.at(-1)?.content).toMatch(/suporte/i);

      // 2. Search cycle runs completely without Groq: discovers, deduplicates, filters deterministically
      const searchRes = await orch.executeSearchCycle();
      expect(searchRes.discovered).toBe(2);
      expect(searchRes.inserted).toBe(2);
      expect(searchRes.filteredOut).toBe(1); // "Analista de Suporte N1" filtered out deterministically

      // Eligible job stays safely in 'new' backlog awaiting Groq recovery
      expect(repos.countJobsAwaitingAnalysis()).toBe(1);

      // 3. Deterministic cover letter & vault/profile form answering work with zero Groq calls
      const validJob = repos.listJobs({ status: 'new' })[0];
      const cover = await orch.contentGenerator.generateCoverLetter(validJob, repos.getProfile());
      expect(cover).toContain('RemoteGlobal');
      const cpfAnswer = await orch.contentGenerator.answerCustomQuestion(
        'Informe seu CPF',
        repos.getProfile(),
        validJob
      );
      expect(cpfAnswer).toEqual({ answer: '529.982.247-25', source: 'vault' });

      await orch.stopAndDrain(1000);
    });
  });
});
