import crypto from 'node:crypto';
import tls from 'node:tls';
import type {
  ApplicationOutcome,
  ApplicationRecord,
  EmailMonitorConfig,
  EmailMonitorEvent,
} from '../../shared/types';
import type { AppRepositories } from '../db/repositories';

export interface FetchedEmailMessage {
  messageId: string;
  from: string;
  subject: string;
  date: string;
  bodyText: string;
  /** Optional permanent IMAP UID (from UID SEARCH / UID FETCH). */
  uid?: string | null;
  /** Optional mailbox UIDVALIDITY paired with `uid`. */
  uidValidity?: string | null;
}

export interface ImapClientAdapter {
  testConnection(config: EmailCredentials): Promise<{ ok: boolean; message: string }>;
  fetchRecentMessages(config: EmailCredentials, sinceDays: number, maxMessages: number): Promise<FetchedEmailMessage[]>;
}

export interface EmailCredentials {
  host: string;
  port: number;
  username: string;
  password: string;
  folder: string;
}

export interface EmailSyncResult {
  checked: number;
  matched: number;
  updated: number;
  failedMessages: number;
  events: EmailMonitorEvent[];
  error: string | null;
}

// ASCII control chars including NUL, CR, LF, TAB, ESC, DEL
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export function hasControlChars(value: string): boolean {
  return CONTROL_CHAR_RE.test(value);
}

export function assertNoControlChars(value: string, fieldName: string): void {
  if (hasControlChars(value)) {
    throw new Error(`Campo IMAP inválido (${fieldName}): caracteres de controle não são permitidos.`);
  }
}

export function validateImapCredentials(config: EmailCredentials): void {
  assertNoControlChars(config.host, 'host');
  assertNoControlChars(config.username, 'username');
  assertNoControlChars(config.password, 'password');
  assertNoControlChars(config.folder, 'folder');

  const host = config.host.trim();
  if (!host || /\s/.test(host)) {
    throw new Error('Servidor IMAP inválido: informe um hostname sem espaços.');
  }
  const port = Number(config.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Porta IMAP inválida: utilize um número entre 1 e 65535.');
  }
  if (!config.username.trim()) {
    throw new Error('Usuário IMAP obrigatório.');
  }
  if (!config.password) {
    throw new Error('Senha de aplicativo IMAP obrigatória.');
  }
  if (!config.folder.trim()) {
    throw new Error('Pasta IMAP obrigatória.');
  }
}

function norm(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const OUTCOME_RANK: Record<ApplicationOutcome, number> = {
  none: 0,
  no_response: 1,
  in_process: 2,
  interview: 3,
  offer: 4,
  rejected: 3,
  closed: 2,
};

/**
 * Zero-token deterministic classifier for recruitment-related e-mails (PT-BR and EN).
 * Returns null for non-recruitment e-mails so newsletters and receipts are ignored.
 */
export function classifyRecruitmentEmail(
  subject: string,
  bodyText: string
): { outcome: Exclude<ApplicationOutcome, 'none' | 'no_response'>; summary: string } | null {
  const full = norm(`${subject}\n${bodyText.slice(0, 2500)}`);
  const subj = norm(subject);

  // 1. Formal offer
  if (
    /\b(carta proposta|proposta de emprego|proposta salarial|proposta formal|formal offer|job offer|pleased to offer|happy to offer|extend an offer)\b/.test(
      full
    )
  ) {
    return { outcome: 'offer', summary: 'Proposta de contratação identificada no e-mail.' };
  }

  // 2. Rejection / closed position
  if (
    /\b(nao seguiremos|nao avancaremos|decidimos nao prosseguir|decidimos nao seguir|seguimos com outros candidatos|optamos por seguir com outro|encerramos sua participacao|nao foi selecionado|nao foi aprovada|nao foi aprovado|unfortunately.{0,45}(not|other candidate|moving forward)|regret to inform|not moving forward|decided not to move forward|will not be moving forward|position has been filled)\b/.test(
      full
    )
  ) {
    return { outcome: 'rejected', summary: 'Retorno de encerramento/recusa identificado no e-mail.' };
  }

  // 3. Interview invitation
  if (
    /\b(convite para entrevista|agendar (uma |sua )?entrevista|entrevista tecnica|entrevista com (o )?rh|entrevista de|gostariamos de conversar|marcar um bate-papo|interview invitation|invite you to interview|schedule (an |your )?interview|technical interview|hiring manager interview|phone screen)\b/.test(
      full
    )
  ) {
    return { outcome: 'interview', summary: 'Convite ou agendamento de entrevista identificado no e-mail.' };
  }

  // 4. Process advancement / assessment / confirmation
  if (
    /\b(proxima etapa|avancou (no|para)|avancamos com|teste tecnico|desafio tecnico|avaliacao tecnica|case tecnico|etapa de|processo seletivo|recebemos sua candidatura|candidatura recebida|moving (you )?to the next (stage|step)|next step in (the|our) process|technical assessment|coding challenge|take-home|application received)\b/.test(
      full
    ) ||
    /\b(vaga|candidatura|processo seletivo|application)\b/.test(subj)
  ) {
    return { outcome: 'in_process', summary: 'Atualização de andamento do processo seletivo identificada.' };
  }

  return null;
}

/**
 * Associates a recruitment e-mail strictly to confirmed or verification-pending applications
 * by company name, sender domain, or job title. Drafts, prepared-only, cancelled, or failed
 * records are NEVER matched.
 */
export function matchEmailToApplication(
  email: FetchedEmailMessage,
  applications: ApplicationRecord[]
): ApplicationRecord | null {
  const candidates = applications.filter(
    (a) => a.status === 'confirmed' || a.status === 'submission_pending_verification'
  );
  if (candidates.length === 0) return null;

  const senderNorm = norm(email.from);
  const subjectNorm = norm(email.subject);
  const bodyNorm = norm(email.bodyText.slice(0, 2000));
  const domainMatch = /@([a-z0-9.-]+)/i.exec(email.from);
  const senderDomain = domainMatch ? domainMatch[1].toLowerCase() : '';

  let best: { app: ApplicationRecord; score: number } | null = null;

  for (const app of candidates) {
    const companyNorm = norm(app.company);
    const companySlug = companyNorm.replace(/[^a-z0-9]/g, '');
    const titleNorm = norm(app.jobTitle);
    let score = 0;

    if (companyNorm.length >= 3) {
      if (subjectNorm.includes(companyNorm)) score += 6;
      if (senderNorm.includes(companyNorm)) score += 5;
      if (companySlug.length >= 3 && senderDomain.includes(companySlug)) score += 6;
      if (bodyNorm.includes(companyNorm)) score += 2;
    }

    if (titleNorm.length >= 5) {
      if (subjectNorm.includes(titleNorm)) score += 6;
      else if (bodyNorm.includes(titleNorm)) score += 3;
    }

    if (score >= 5 && (!best || score > best.score)) {
      best = { app, score };
    }
  }

  return best?.app ?? null;
}

export function shouldUpdateOutcome(
  current: ApplicationOutcome,
  incoming: Exclude<ApplicationOutcome, 'none' | 'no_response'>
): boolean {
  if (current === incoming) return false;
  if (current === 'offer') return false;
  if (incoming === 'rejected' || incoming === 'offer') return true;
  if (current === 'rejected') return false;
  return OUTCOME_RANK[incoming] > OUTCOME_RANK[current];
}

/** Builds a stable deduplication key for a fetched email (never uses shifting sequence numbers). */
export function buildStableEmailDedupeKey(
  msg: FetchedEmailMessage,
  mailboxContext?: { host?: string; folder?: string }
): string {
  const rawId = (msg.messageId ?? '').trim();
  const normalizedMsgId = rawId.replace(/^<+|>+$/g, '').trim().toLowerCase();
  if (normalizedMsgId && !normalizedMsgId.startsWith('imap-seq-')) {
    return `msgid:${normalizedMsgId}`;
  }

  const host = (mailboxContext?.host ?? '').trim().toLowerCase();
  const folder = (mailboxContext?.folder ?? 'INBOX').trim().toLowerCase();
  if (msg.uid && msg.uidValidity) {
    return `uid:${host}:${folder}:${msg.uidValidity}:${msg.uid}`;
  }

  const digest = crypto
    .createHash('sha256')
    .update(`${host}|${folder}|${norm(msg.from)}|${norm(msg.subject)}|${msg.date.slice(0, 19)}`)
    .digest('hex')
    .slice(0, 32);
  return `hash:${digest}`;
}

export function escapeImapString(val: string): string {
  assertNoControlChars(val, 'argumento IMAP');
  return `"${val.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function formatImapSinceDate(daysAgo: number): string {
  const d = new Date(Date.now() - Math.max(1, daysAgo) * 86_400_000);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${d.getUTCDate()}-${months[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
}

function normalizeCharsetName(charset?: string | null): string {
  const c = (charset ?? 'utf-8').trim().toLowerCase().replace(/^["']|["']$/g, '');
  if (!c || c === 'utf8' || c === 'utf-8' || c === 'us-ascii' || c === 'ascii') return 'utf-8';
  if (c === 'latin1' || c === 'latin-1' || c === 'iso8859-1' || c === 'iso-8859-1') return 'iso-8859-1';
  if (c === 'windows-1252' || c === 'cp1252' || c === 'win-1252') return 'windows-1252';
  return c;
}

function decodeBytesWithCharset(bytes: Uint8Array, charset?: string | null): string {
  const normalized = normalizeCharsetName(charset);
  try {
    return new TextDecoder(normalized, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

function decodeHeaderRawBytes(buf: Buffer): string {
  // Prefer strict UTF-8 when valid, otherwise fall back to Windows-1252 / ISO-8859-1
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return decodeBytesWithCharset(buf, 'windows-1252');
  }
}

function decodeQuotedPrintableToBytes(input: string | Buffer): Uint8Array {
  const raw = Buffer.isBuffer(input) ? input.toString('latin1') : input;
  const unfolded = raw.replace(/=[ \t]*\r?\n/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < unfolded.length; i++) {
    const ch = unfolded[i];
    if (ch === '=' && i + 2 < unfolded.length && /^[0-9A-Fa-f]{2}$/.test(unfolded.slice(i + 1, i + 3))) {
      bytes.push(parseInt(unfolded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const code = unfolded.charCodeAt(i);
      if (code <= 0xff) {
        bytes.push(code);
      } else {
        for (const b of Buffer.from(ch, 'utf8')) bytes.push(b);
      }
    }
  }
  return Uint8Array.from(bytes);
}

export function decodeQuotedPrintable(input: string | Buffer, charset = 'utf-8'): string {
  return decodeBytesWithCharset(decodeQuotedPrintableToBytes(input), charset);
}

export function decodeBase64Content(input: string | Buffer, charset = 'utf-8'): string {
  const raw = Buffer.isBuffer(input) ? input.toString('ascii') : input;
  const cleaned = raw.replace(/[^A-Za-z0-9+/=]/g, '');
  if (!cleaned) return '';
  try {
    const buf = Buffer.from(cleaned, 'base64');
    return decodeBytesWithCharset(buf, charset);
  } catch {
    return typeof input === 'string' ? input : input.toString('utf8');
  }
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&aacute;/gi, 'á')
    .replace(/&eacute;/gi, 'é')
    .replace(/&iacute;/gi, 'í')
    .replace(/&oacute;/gi, 'ó')
    .replace(/&uacute;/gi, 'ú')
    .replace(/&atilde;/gi, 'ã')
    .replace(/&otilde;/gi, 'õ')
    .replace(/&acirc;/gi, 'â')
    .replace(/&ecirc;/gi, 'ê')
    .replace(/&ocirc;/gi, 'ô')
    .replace(/&ccedil;/gi, 'ç')
    .replace(/&#(\d+);/g, (_, num: string) => String.fromCodePoint(Number(num)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)));
}

function stripHtmlToPlainText(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6])\b[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Unfolds RFC 5322 multi-line headers (CRLF/LF followed by linear whitespace SPACE/TAB).
 */
export function unfoldHeaders(headerBlock: string): string {
  return (headerBlock || '').replace(/\r?\n[ \t]+/g, ' ');
}

/**
 * Parses an RFC 5322 header block into a case-insensitive map after properly unfolding
 * continuation lines (fixes multi-line Subject and Content-Type boundary truncation).
 */
export function parseHeaders(headerBlock: string): Map<string, string> {
  const map = new Map<string, string>();
  const unfolded = unfoldHeaders(headerBlock);
  const lines = unfolded.split(/\r?\n/);
  for (const line of lines) {
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) continue;
    const name = line.slice(0, colonIdx).trim().toLowerCase();
    if (!name || /[^a-z0-9_-]/.test(name)) continue;
    const value = line.slice(colonIdx + 1).trim();
    if (!map.has(name)) {
      map.set(name, value);
    }
  }
  return map;
}

export function decodeMimeHeader(raw: string): string {
  // 1. RFC 5322 header unfolding
  // 2. Per RFC 2047 §6.2, linear whitespace between adjacent encoded-words is ignored.
  const unfolded = unfoldHeaders(raw).replace(/(\?=)[ \t]+(?==\?[^?]+\?[BQ]\?)/gi, '$1');

  // Decode encoded-words, coalescing adjacent encoded-words with the same charset so
  // multi-byte UTF-8 sequences split across consecutive encoded-words decode cleanly.
  const tokenRe = /=\?([^?]+)\?([BQ])\?([^?]*)\?=/gi;
  const outParts: string[] = [];
  let lastIndex = 0;
  let pendingCharset: string | null = null;
  let pendingBytes: number[] = [];

  const flushPending = () => {
    if (pendingCharset !== null && pendingBytes.length > 0) {
      outParts.push(decodeBytesWithCharset(Uint8Array.from(pendingBytes), pendingCharset));
    }
    pendingCharset = null;
    pendingBytes = [];
  };

  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(unfolded)) !== null) {
    if (match.index > lastIndex) {
      flushPending();
      outParts.push(unfolded.slice(lastIndex, match.index));
    }
    const charset = normalizeCharsetName(match[1]);
    const enc = match[2].toUpperCase();
    const data = match[3];
    let decodedBytes: Uint8Array;
    if (enc === 'B') {
      decodedBytes = Buffer.from(data.replace(/[^A-Za-z0-9+/=]/g, ''), 'base64');
    } else {
      decodedBytes = decodeQuotedPrintableToBytes(data.replace(/_/g, ' '));
    }

    if (pendingCharset === charset) {
      for (const b of decodedBytes) pendingBytes.push(b);
    } else {
      flushPending();
      pendingCharset = charset;
      pendingBytes = Array.from(decodedBytes);
    }
    lastIndex = match.index + match[0].length;
  }

  flushPending();
  if (lastIndex < unfolded.length) {
    outParts.push(unfolded.slice(lastIndex));
  }

  return outParts.join('').trim();
}

function extractHeaderValue(headerBlock: string, name: string): string {
  return parseHeaders(headerBlock).get(name.toLowerCase()) ?? '';
}

function extractContentTypeParams(contentType: string): {
  mimeType: string;
  charset: string;
  boundary: string | null;
} {
  const unfolded = unfoldHeaders(contentType);
  const mimeType = (unfolded.split(';')[0] ?? 'text/plain').trim().toLowerCase() || 'text/plain';
  const charsetMatch = /charset\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(unfolded);
  const boundaryMatch = /boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(unfolded);
  return {
    mimeType,
    charset: normalizeCharsetName(charsetMatch?.[1] ?? charsetMatch?.[2] ?? 'utf-8'),
    boundary: boundaryMatch?.[1] ?? boundaryMatch?.[2] ?? null,
  };
}

function decodeBodyByEncoding(rawBody: string | Buffer, encoding: string, charset: string): string {
  const enc = encoding.trim().toLowerCase();
  if (enc === 'quoted-printable') {
    return decodeQuotedPrintable(rawBody, charset);
  }
  if (enc === 'base64') {
    return decodeBase64Content(rawBody, charset);
  }
  if (Buffer.isBuffer(rawBody)) {
    return decodeBytesWithCharset(rawBody, charset);
  }
  if (charset !== 'utf-8') {
    return decodeBytesWithCharset(Buffer.from(rawBody, 'latin1'), charset);
  }
  return rawBody;
}

function splitHeaderAndBodyBuffer(rawBuf: Buffer): { headerBuf: Buffer; bodyBuf: Buffer } | null {
  const latin1 = rawBuf.toString('latin1');
  const idx = latin1.search(/\r?\n\r?\n/);
  if (idx < 0) return null;
  const sepLen = latin1.slice(idx, idx + 4) === '\r\n\r\n' ? 4 : 2;
  return {
    headerBuf: rawBuf.subarray(0, idx),
    bodyBuf: rawBuf.subarray(idx + sepLen),
  };
}

/**
 * Recursively decodes MIME single-part and multipart bodies (including Quoted-Printable,
 * Base64, nested multipart/alternative and multipart/mixed, and HTML fallback) while
 * preserving original raw bytes (`Buffer`) until final charset decoding.
 */
export function decodeMimeBody(
  bodyPart: string | Buffer,
  contentTypeHeader: string,
  transferEncodingHeader: string,
  depth = 0
): string {
  if (!bodyPart || (typeof bodyPart === 'string' && !bodyPart.length) || (Buffer.isBuffer(bodyPart) && !bodyPart.length) || depth > 5) {
    return '';
  }

  const { mimeType, charset, boundary } = extractContentTypeParams(contentTypeHeader);

  if (mimeType.startsWith('multipart/') && boundary) {
    const rawBuf = Buffer.isBuffer(bodyPart) ? bodyPart : Buffer.from(bodyPart, 'utf8');
    // Latin1 is a strict 1:1 byte-to-char bijection in Node.js so regex offsets map directly to Buffer byte offsets.
    const rawLatin1 = rawBuf.toString('latin1');
    const escapedBoundary = boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const delimRe = new RegExp(`(?:^|\\r?\\n)--${escapedBoundary}(--)?[ \\t]*(?:\\r?\\n|$)`, 'g');

    const matches: Array<{ start: number; end: number; closing: boolean }> = [];
    let m: RegExpExecArray | null;
    while ((m = delimRe.exec(rawLatin1)) !== null) {
      matches.push({ start: m.index, end: m.index + m[0].length, closing: Boolean(m[1]) });
    }

    const plainParts: string[] = [];
    const htmlParts: string[] = [];

    for (let i = 0; i < matches.length; i++) {
      if (matches[i].closing) break;
      const partStart = matches[i].end;
      const partEnd = i + 1 < matches.length ? matches[i + 1].start : rawBuf.length;
      if (partEnd <= partStart) continue;

      const partBuf = rawBuf.subarray(partStart, partEnd);
      const split = splitHeaderAndBodyBuffer(partBuf);
      if (!split) continue;

      const partHeadersStr = decodeHeaderRawBytes(split.headerBuf);
      const partHeaders = parseHeaders(partHeadersStr);
      const partCt = partHeaders.get('content-type') || 'text/plain; charset=utf-8';
      const partEnc = partHeaders.get('content-transfer-encoding') || '7bit';
      const partDisp = (partHeaders.get('content-disposition') || '').toLowerCase();
      if (partDisp.startsWith('attachment')) continue;

      const partInfo = extractContentTypeParams(partCt);
      if (partInfo.mimeType.startsWith('multipart/')) {
        const nested = decodeMimeBody(split.bodyBuf, partCt, partEnc, depth + 1);
        if (nested) plainParts.push(nested);
      } else if (partInfo.mimeType === 'text/plain') {
        const decoded = decodeBodyByEncoding(split.bodyBuf, partEnc, partInfo.charset)
          .replace(/\s+/g, ' ')
          .trim();
        if (decoded) plainParts.push(decoded);
      } else if (partInfo.mimeType === 'text/html') {
        const decoded = stripHtmlToPlainText(
          decodeBodyByEncoding(split.bodyBuf, partEnc, partInfo.charset)
        );
        if (decoded) htmlParts.push(decoded);
      }
    }

    if (plainParts.length > 0) return plainParts.join('\n').trim();
    if (htmlParts.length > 0) return htmlParts.join('\n').trim();
  }

  const decoded = decodeBodyByEncoding(bodyPart, transferEncodingHeader, charset);
  if (mimeType === 'text/html' || /<(?:html|body|p|div|table|br)\b/i.test(decoded)) {
    return stripHtmlToPlainText(decoded);
  }
  return decoded.replace(/\s+/g, ' ').trim();
}

/**
 * Classifies an IMAP FETCH data item descriptor immediately preceding a literal `{N}\r\n`
 * so blocks are mapped by their IMAP identifier regardless of the order returned by the server.
 */
function classifyFetchItemDescriptor(
  prefixOutsideLiterals: string
): 'header' | 'text' | 'full' | 'other' {
  const tail = prefixOutsideLiterals.slice(-260).trimEnd();
  if (
    /(?:BODY(?:\.PEEK)?\[HEADER(?:\.FIELDS(?:\.NOT)?\s*\([^)]*\))?\](?:<\d+>)?|RFC822\.HEADER)\s*$/i.test(
      tail
    )
  ) {
    return 'header';
  }
  if (/(?:BODY(?:\.PEEK)?\[TEXT\](?:<\d+>)?|RFC822\.TEXT)\s*$/i.test(tail)) {
    return 'text';
  }
  if (/(?:BODY(?:\.PEEK)?\[\](?:<\d+>)?|RFC822)\s*$/i.test(tail)) {
    return 'full';
  }
  return 'other';
}

/**
 * Extracts header and body buffers from a framed IMAP FETCH response (mapping each literal
 * by its IMAP descriptor regardless of order and preserving original raw bytes) OR from a
 * raw RFC 5322 message.
 */
export function extractImapFetchPartsFromBuffer(rawBuf: Buffer): {
  headerBuf: Buffer;
  bodyBuf: Buffer;
  uid: string | null;
} {
  const rawLatin1 = rawBuf.toString('latin1');

  if (/(?:^|\r?\n)\*\s+\d+\s+FETCH\s*\(/i.test(rawLatin1)) {
    let headerBuf: Buffer | null = null;
    let bodyBuf: Buffer | null = null;
    let fullBuf: Buffer | null = null;
    const otherLiterals: Buffer[] = [];
    const outsideChunks: string[] = [];

    let cursor = 0;
    const literalRe = /\{(\d+)\}\r?\n/g;
    while (cursor < rawBuf.length) {
      literalRe.lastIndex = cursor;
      const m = literalRe.exec(rawLatin1);
      if (!m) {
        outsideChunks.push(rawLatin1.slice(cursor));
        break;
      }
      const prefix = rawLatin1.slice(cursor, m.index);
      outsideChunks.push(prefix);
      const byteLen = Number(m[1]);
      const litStart = m.index + m[0].length;
      const litEnd = Math.min(rawBuf.length, litStart + byteLen);
      const litBuf = rawBuf.subarray(litStart, litEnd);

      const kind = classifyFetchItemDescriptor(prefix);
      if (kind === 'header' && !headerBuf) {
        headerBuf = litBuf;
      } else if (kind === 'text' && !bodyBuf) {
        bodyBuf = litBuf;
      } else if (kind === 'full' && !fullBuf) {
        fullBuf = litBuf;
      } else {
        otherLiterals.push(litBuf);
      }

      cursor = litEnd;
    }

    const outsideText = outsideChunks.join(' ');
    const uidMatch = /\bUID\s+(\d+)\b/i.exec(outsideText);
    const uid = uidMatch ? uidMatch[1] : null;

    if (fullBuf && !headerBuf && !bodyBuf) {
      const split = splitHeaderAndBodyBuffer(fullBuf);
      if (split) {
        return { headerBuf: split.headerBuf, bodyBuf: split.bodyBuf, uid };
      }
      return { headerBuf: fullBuf, bodyBuf: Buffer.alloc(0), uid };
    }

    if (headerBuf || bodyBuf) {
      return {
        headerBuf: headerBuf ?? Buffer.alloc(0),
        bodyBuf: bodyBuf ?? Buffer.alloc(0),
        uid,
      };
    }

    // Fallback when a server returned unlabeled literals
    if (otherLiterals.length >= 2) {
      return { headerBuf: otherLiterals[0], bodyBuf: otherLiterals[1], uid };
    }
    if (otherLiterals.length === 1) {
      const split = splitHeaderAndBodyBuffer(otherLiterals[0]);
      if (split) return { headerBuf: split.headerBuf, bodyBuf: split.bodyBuf, uid };
      return { headerBuf: otherLiterals[0], bodyBuf: Buffer.alloc(0), uid };
    }
  }

  const split = splitHeaderAndBodyBuffer(rawBuf);
  if (split) {
    return { headerBuf: split.headerBuf, bodyBuf: split.bodyBuf, uid: null };
  }
  return { headerBuf: rawBuf.subarray(0, Math.min(rawBuf.length, 4000)), bodyBuf: Buffer.alloc(0), uid: null };
}

export function parseRawImapFetchMessage(
  raw: string | Buffer,
  fallbackId: string,
  meta?: { uid?: string | null; uidValidity?: string | null }
): FetchedEmailMessage {
  const rawBuf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
  const { headerBuf, bodyBuf, uid: extractedUid } = extractImapFetchPartsFromBuffer(rawBuf);
  const headerStr = decodeHeaderRawBytes(headerBuf);
  const headers = parseHeaders(headerStr);

  const rawMessageId = headers.get('message-id') ?? '';
  const messageId = decodeMimeHeader(rawMessageId) || fallbackId;
  const from = decodeMimeHeader(headers.get('from') ?? '');
  const subject = decodeMimeHeader(headers.get('subject') ?? '');
  const dateRaw = decodeMimeHeader(headers.get('date') ?? '');
  const contentType = headers.get('content-type') || 'text/plain; charset=utf-8';
  const transferEncoding = headers.get('content-transfer-encoding') || '7bit';

  const parsedDate =
    dateRaw && Number.isFinite(Date.parse(dateRaw))
      ? new Date(dateRaw).toISOString()
      : new Date().toISOString();

  const plainBody = decodeMimeBody(bodyBuf, contentType, transferEncoding).slice(0, 6000);

  return {
    messageId,
    from,
    subject,
    date: parsedDate,
    bodyText: plainBody,
    uid: meta?.uid ?? extractedUid ?? null,
    uidValidity: meta?.uidValidity ?? null,
  };
}

/**
 * Scans a raw IMAP byte buffer for a complete tagged response (`<tag> OK|NO|BAD ...\r\n`),
 * strictly skipping over IMAP literal byte payloads (`{N}\r\n<N bytes>`) so fragmented TCP
 * packets and literal body contents can never prematurely terminate or corrupt a response.
 */
export function extractCompletedTaggedResponse(
  buf: Buffer,
  tag: string
): {
  status: 'OK' | 'NO' | 'BAD';
  statusLine: string;
  payload: Buffer;
  remaining: Buffer;
} | null {
  let pos = 0;
  let atLineStart = true;
  const tagPrefix = `${tag} `;

  while (pos < buf.length) {
    const lfIdx = buf.indexOf(0x0a, pos);
    if (lfIdx < 0) return null;

    const lineEndNoCr = lfIdx > pos && buf[lfIdx - 1] === 0x0d ? lfIdx - 1 : lfIdx;
    const lineStr = buf.subarray(pos, lineEndNoCr).toString('latin1');

    // Check for IMAP literal length marker `{N}` at the end of the physical line
    const litMatch = /\{(\d+)\}$/.exec(lineStr);
    if (litMatch) {
      const litLen = Number(litMatch[1]);
      const litEnd = lfIdx + 1 + litLen;
      if (litEnd > buf.length) {
        // Wait for the rest of the literal bytes in subsequent TCP packets
        return null;
      }
      pos = litEnd;
      // After a literal, the current logical IMAP response line continues (e.g. ` BODY[...]` or `)\r\n`)
      atLineStart = false;
      continue;
    }

    if (atLineStart && lineStr.startsWith(tagPrefix)) {
      const rest = lineStr.slice(tagPrefix.length);
      const statusMatch = /^(OK|NO|BAD)\b/i.exec(rest);
      if (statusMatch) {
        const status = statusMatch[1].toUpperCase() as 'OK' | 'NO' | 'BAD';
        return {
          status,
          statusLine: lineStr.trim(),
          payload: buf.subarray(0, lfIdx + 1),
          remaining: buf.subarray(lfIdx + 1),
        };
      }
    }

    pos = lfIdx + 1;
    atLineStart = true;
  }

  return null;
}

export interface ImapSocketFactory {
  (options: tls.ConnectionOptions): tls.TLSSocket;
}

/**
 * Pure-Node TLS IMAP client (RFC 3501) requiring zero external npm dependencies.
 * - Rejects control characters in credentials and commands (prevents IMAP command injection)
 * - Preserves raw bytes (`Buffer`) until MIME/charset decoding (handles TCP fragmentation & non-UTF-8 charsets)
 * - Uses UIDVALIDITY + UID SEARCH / UID FETCH for stable message identification
 * - Distinguishes normal server shutdown during LOGOUT from unexpected disconnects (preserving collected messages)
 * - Opens mailbox read-only via EXAMINE and fetches via BODY.PEEK (never alters read/unread state)
 */
export class TlsImapClient implements ImapClientAdapter {
  constructor(
    private readonly connectFn: ImapSocketFactory = (opts) => tls.connect(opts),
    private readonly commandTimeoutMs = 15000,
    private readonly sessionTimeoutMs = 45000
  ) {}

  private async runSession<T>(
    config: EmailCredentials,
    fn: (send: (cmd: string) => Promise<Buffer>) => Promise<T>
  ): Promise<T> {
    validateImapCredentials(config);

    return new Promise<T>((resolve, reject) => {
      let socket: tls.TLSSocket;
      try {
        socket = this.connectFn({
          host: config.host.trim(),
          port: config.port || 993,
          servername: config.host.trim(),
          rejectUnauthorized: true,
        });
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      let rawBuffer: Buffer = Buffer.alloc(0);
      let tagSeq = 0;
      let waitingTag: string | null = null;
      let waitResolve: ((resp: Buffer) => void) | null = null;
      let waitReject: ((err: Error) => void) | null = null;
      let cmdTimer: ReturnType<typeof setTimeout> | null = null;
      let greeted = false;
      let loggingOut = false;
      let settled = false;

      const clearCmdTimer = () => {
        if (cmdTimer) {
          clearTimeout(cmdTimer);
          cmdTimer = null;
        }
      };

      const sessionTimer = setTimeout(() => {
        finish(new Error('Tempo limite total da sessão IMAP atingido.'));
      }, this.sessionTimeoutMs);

      const rejectInFlight = (err: Error) => {
        clearCmdTimer();
        const rej = waitReject;
        waitingTag = null;
        waitResolve = null;
        waitReject = null;
        rej?.(err);
      };

      const resolveLogoutGracefully = () => {
        clearCmdTimer();
        const res = waitResolve;
        const payload = rawBuffer;
        waitingTag = null;
        waitResolve = null;
        waitReject = null;
        rawBuffer = Buffer.alloc(0);
        res?.(payload);
      };

      const finish = (err: Error | null, value?: T) => {
        if (settled) return;
        settled = true;
        clearTimeout(sessionTimer);
        clearCmdTimer();
        if (err) {
          rejectInFlight(err);
        }
        try {
          socket.removeAllListeners();
          socket.end();
          socket.destroy();
        } catch {
          // ignore teardown errors
        }
        if (err) reject(err);
        else resolve(value as T);
      };

      socket.setTimeout(this.commandTimeoutMs, () => {
        if (loggingOut) {
          resolveLogoutGracefully();
          return;
        }
        finish(new Error('Tempo esgotado na conexão IMAP.'));
      });

      socket.on('error', (err) => {
        if (loggingOut) {
          // Peer reset/EOF while closing after LOGOUT must not discard already collected messages
          resolveLogoutGracefully();
          return;
        }
        finish(err instanceof Error ? err : new Error(String(err)));
      });

      socket.on('end', () => {
        if (settled) return;
        if (loggingOut) {
          // Normal IMAP server EOF right after `* BYE` during LOGOUT
          resolveLogoutGracefully();
          return;
        }
        finish(new Error('Servidor IMAP encerrou a conexão inesperadamente (EOF).'));
      });

      socket.on('close', (hadError) => {
        if (settled) return;
        if (loggingOut) {
          resolveLogoutGracefully();
          return;
        }
        finish(
          new Error(
            hadError
              ? 'Conexão IMAP fechada após erro de transporte.'
              : 'Conexão IMAP encerrada inesperadamente antes da conclusão da sessão.'
          )
        );
      });

      const tryResolveWaitingCommand = () => {
        if (!waitingTag) return;
        const completed = extractCompletedTaggedResponse(rawBuffer, waitingTag);
        if (!completed) return;
        clearCmdTimer();
        const res = waitResolve;
        const rej = waitReject;
        waitingTag = null;
        waitResolve = null;
        waitReject = null;
        rawBuffer = completed.remaining;
        if (completed.status === 'OK') {
          res?.(completed.payload);
        } else {
          rej?.(new Error(`Servidor IMAP recusou comando (${completed.status}): ${completed.statusLine}`));
        }
      };

      const sendCommand = (command: string): Promise<Buffer> =>
        new Promise((res, rej) => {
          if (settled) {
            rej(new Error('Sessão IMAP já encerrada.'));
            return;
          }
          if (hasControlChars(command)) {
            rej(new Error('Comando IMAP rejeitado: caracteres de controle não são permitidos.'));
            return;
          }
          const isLogout = /^LOGOUT\b/i.test(command.trim());
          if (isLogout) {
            loggingOut = true;
          }
          if (socket.destroyed) {
            if (isLogout) {
              res(Buffer.alloc(0));
              return;
            }
            rej(new Error('Sessão IMAP já encerrada.'));
            return;
          }
          tagSeq += 1;
          const tag = `A${String(tagSeq).padStart(3, '0')}`;
          waitingTag = tag;
          waitResolve = res;
          waitReject = rej;
          clearCmdTimer();
          cmdTimer = setTimeout(() => {
            if (isLogout) {
              resolveLogoutGracefully();
              return;
            }
            finish(new Error(`Tempo esgotado aguardando resposta do servidor IMAP (${tag}).`));
          }, this.commandTimeoutMs);
          socket.write(`${tag} ${command}\r\n`);
          // In case buffered bytes already contain the response
          tryResolveWaitingCommand();
        });

      socket.on('data', (chunk) => {
        if (settled) return;
        const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        rawBuffer = rawBuffer.length === 0 ? chunkBuf : Buffer.concat([rawBuffer, chunkBuf]);

        if (!greeted) {
          const lfIdx = rawBuffer.indexOf(0x0a);
          if (lfIdx >= 0) {
            const lineEnd = lfIdx > 0 && rawBuffer[lfIdx - 1] === 0x0d ? lfIdx - 1 : lfIdx;
            const greetingLine = rawBuffer.subarray(0, lineEnd).toString('latin1');
            greeted = true;
            rawBuffer = rawBuffer.subarray(lfIdx + 1);
            if (/^\*\s+BYE/i.test(greetingLine)) {
              finish(new Error(`Servidor IMAP recusou a conexão: ${greetingLine}`));
              return;
            }
            void fn(sendCommand)
              .then((val) => finish(null, val))
              .catch((err) => finish(err instanceof Error ? err : new Error(String(err))));
          }
          return;
        }

        tryResolveWaitingCommand();
      });
    });
  }

  async testConnection(config: EmailCredentials): Promise<{ ok: boolean; message: string }> {
    try {
      await this.runSession(config, async (send) => {
        await send(`LOGIN ${escapeImapString(config.username.trim())} ${escapeImapString(config.password)}`);
        await send(`EXAMINE ${escapeImapString(config.folder.trim() || 'INBOX')}`);
        await send('LOGOUT').catch(() => {});
      });
      return {
        ok: true,
        message: `Conexão IMAP verificada em ${config.host.trim()} (${config.folder.trim() || 'INBOX'}).`,
      };
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async fetchRecentMessages(
    config: EmailCredentials,
    sinceDays = 14,
    maxMessages = 25
  ): Promise<FetchedEmailMessage[]> {
    return this.runSession(config, async (send) => {
      await send(`LOGIN ${escapeImapString(config.username.trim())} ${escapeImapString(config.password)}`);
      const examineResp = (
        await send(`EXAMINE ${escapeImapString(config.folder.trim() || 'INBOX')}`)
      ).toString('latin1');
      const uidValidityMatch = /\[UIDVALIDITY\s+(\d+)\]/i.exec(examineResp);
      const uidValidity = uidValidityMatch ? uidValidityMatch[1] : null;

      const since = formatImapSinceDate(sinceDays);
      const searchResp = (await send(`UID SEARCH SINCE ${since}`)).toString('latin1');
      const searchLine = searchResp.split(/\r?\n/).find((l) => /^\*\s+SEARCH/i.test(l));
      const uids = searchLine
        ? searchLine
            .replace(/^\*\s+SEARCH/i, '')
            .trim()
            .split(/\s+/)
            .filter((x) => /^\d+$/.test(x))
        : [];
      const recentUids = uids.slice(-Math.max(1, maxMessages));
      const messages: FetchedEmailMessage[] = [];
      for (const uid of recentUids) {
        try {
          const fetchedBuf = await send(
            `UID FETCH ${uid} (BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE MESSAGE-ID CONTENT-TYPE CONTENT-TRANSFER-ENCODING)] BODY.PEEK[TEXT]<0.16384>)`
          );
          const fallbackId = uidValidity
            ? `uid:${config.host.trim().toLowerCase()}:${config.folder.trim().toLowerCase()}:${uidValidity}:${uid}`
            : '';
          messages.push(parseRawImapFetchMessage(fetchedBuf, fallbackId, { uid, uidValidity }));
        } catch (fetchErr) {
          // If the connection itself broke unexpectedly, propagate so the caller knows sync was interrupted
          if (
            fetchErr instanceof Error &&
            /(inesperadamente|EOF|encerrada|Tempo esgotado|transporte)/i.test(fetchErr.message)
          ) {
            throw fetchErr;
          }
          // Skip individual malformed fetch without aborting remaining messages
        }
      }
      await send('LOGOUT').catch(() => {});
      return messages;
    });
  }
}

export class EmailMonitorService {
  constructor(
    private readonly repos: AppRepositories,
    private readonly imapClient: ImapClientAdapter = new TlsImapClient(),
    private readonly onOutcomeUpdated?: (evt: {
      application: ApplicationRecord;
      event: EmailMonitorEvent;
    }) => void
  ) {}

  getConfig(): EmailMonitorConfig {
    return this.repos.getEmailMonitorConfig();
  }

  saveConfig(input: {
    enabled: boolean;
    provider: 'gmail' | 'outlook' | 'custom';
    host: string;
    port: number;
    username: string;
    password?: string;
    folder: string;
  }): EmailMonitorConfig {
    assertNoControlChars(input.host, 'host');
    assertNoControlChars(input.username, 'username');
    assertNoControlChars(input.folder, 'folder');
    if (input.password !== undefined) {
      assertNoControlChars(input.password, 'password');
    }
    return this.repos.saveEmailMonitorConfig(input);
  }

  async testConnection(): Promise<{ ok: boolean; message: string }> {
    const creds = this.repos.getEmailCredentials();
    if (!creds) {
      return { ok: false, message: 'Informe servidor, e-mail e senha de aplicativo antes de testar.' };
    }
    const result = await this.imapClient.testConnection(creds);
    this.repos.updateEmailMonitorSyncStatus(null, result.ok ? null : result.message);
    return result;
  }

  async syncNow(sinceDays = 14): Promise<EmailSyncResult> {
    const cfg = this.repos.getEmailMonitorConfig();
    if (!cfg.enabled) {
      return { checked: 0, matched: 0, updated: 0, failedMessages: 0, events: [], error: null };
    }
    const creds = this.repos.getEmailCredentials();
    if (!creds) {
      const error = 'Monitoramento de e-mails habilitado, mas faltam credenciais IMAP configuradas.';
      this.repos.updateEmailMonitorSyncStatus(null, error);
      return { checked: 0, matched: 0, updated: 0, failedMessages: 0, events: [], error };
    }

    try {
      const messages = await this.imapClient.fetchRecentMessages(creds, sinceDays, 30);
      const apps = this.repos.listAllApplications();
      let matched = 0;
      let updated = 0;
      let failedMessages = 0;
      const newEvents: EmailMonitorEvent[] = [];
      const perMessageErrors: string[] = [];

      for (const msg of messages) {
        try {
          if (!msg || typeof msg !== 'object') {
            throw new Error('Mensagem de e-mail malformada recebida do cliente IMAP.');
          }
          const subject = typeof msg.subject === 'string' ? msg.subject : '';
          const bodyText = typeof msg.bodyText === 'string' ? msg.bodyText : '';
          const from = typeof msg.from === 'string' ? msg.from : '';
          const date = typeof msg.date === 'string' && msg.date ? msg.date : new Date().toISOString();

          const safeMsg: FetchedEmailMessage = {
            ...msg,
            subject,
            bodyText,
            from,
            date,
          };

          const msgKey = buildStableEmailDedupeKey(safeMsg, {
            host: creds.host,
            folder: creds.folder,
          });
          if (this.repos.hasProcessedEmailMessage(msgKey)) continue;

          const classified = classifyRecruitmentEmail(subject, bodyText);
          if (!classified) continue;

          const app = matchEmailToApplication(safeMsg, apps);
          if (!app) continue;

          const willUpdateOutcome = shouldUpdateOutcome(app.outcome, classified.outcome);

          // Atomic transaction: inserts email event and updates application outcome together.
          // If anything fails, SQLite rolls back both so the message can be reprocessed safely later.
          const txResult = this.repos.recordEmailMonitorOutcome({
            messageId: msgKey,
            applicationId: app.id,
            sender: from.slice(0, 200),
            subject: subject.slice(0, 300),
            receivedAt: date,
            classifiedOutcome: classified.outcome,
            summary: classified.summary,
            shouldUpdateOutcome: willUpdateOutcome,
          });

          if (txResult.duplicate) continue;

          matched += 1;
          newEvents.push(txResult.event);

          if (txResult.outcomeUpdated && txResult.application) {
            app.outcome = txResult.application.outcome;
            updated += 1;
            this.repos.addLog(
              'decision',
              'email',
              `E-mail de ${app.company} atualizou "${app.jobTitle}" para "${classified.outcome}": ${subject.slice(0, 100)}`,
              { platform: app.platform }
            );
            this.onOutcomeUpdated?.({ application: txResult.application, event: txResult.event });
          }
        } catch (msgErr) {
          failedMessages += 1;
          const errText = msgErr instanceof Error ? msgErr.message : String(msgErr);
          perMessageErrors.push(errText);
          this.repos.addLog(
            'warn',
            'email',
            `Falha ao processar uma mensagem de e-mail (será tentada novamente na próxima sincronização): ${errText}`
          );
        }
      }

      const nowIso = new Date().toISOString();
      const partialError =
        failedMessages > 0
          ? `${failedMessages} mensagem(ns) falharam e serão reprocessadas na próxima sincronização: ${perMessageErrors[0]}`
          : null;
      this.repos.updateEmailMonitorSyncStatus(nowIso, partialError);
      return {
        checked: messages.length,
        matched,
        updated,
        failedMessages,
        events: newEvents,
        error: partialError,
      };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.repos.updateEmailMonitorSyncStatus(null, error);
      this.repos.addLog('warn', 'email', `Falha ao sincronizar e-mails: ${error}`);
      return { checked: 0, matched: 0, updated: 0, failedMessages: 0, events: [], error };
    }
  }
}
