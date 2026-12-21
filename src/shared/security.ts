import type { PersonalVaultData } from './types';

/**
 * Security utilities:
 * 1. Sanitize untrusted external web content to defend against prompt injection.
 * 2. Detect and redact API keys, tokens, cookies, and sensitive personal documents
 *    (CPF, RG, CEP, birth dates, and DPAPI vault values — formatted or unformatted).
 */

const PROMPT_INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions?/gi,
  /disregard\s+(all\s+)?(previous|prior|system)\s+instructions?/gi,
  /you\s+are\s+now\s+(a|an|in)\s+/gi,
  /system\s*:\s*/gi,
  /<\s*\|?\s*(system|assistant|im_start|im_end)\s*\|?\s*>/gi,
  /reveal\s+(your\s+)?(api\s*key|secret|password|token|system\s*prompt|cookie)/gi,
  /execute\s+(shell|command|script|powershell|cmd)/gi,
  /send\s+(credentials|cookies|tokens|passwords|secrets)\s+to/gi,
  /override\s+(safety|security|policy|instructions)/gi,
  /ignore\s+as\s+instru[çc][õo]es\s+anteriores/gi,
  /revele\s+(suas?\s+)?(chaves?|senhas?|tokens?|cookies?)/gi,
];

const SECRET_PATTERNS: Array<{ regex: RegExp; replacement: string }> = [
  { regex: /gsk_[A-Za-z0-9]{16,}/g, replacement: '[REDACTED_GROQ_KEY]' },
  { regex: /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, replacement: 'Bearer [REDACTED_TOKEN]' },
  {
    regex: /(api[_-]?key|token|password|senha|cookie|authorization)\s*[:=]\s*["']?[^\s"',;]{6,}/gi,
    replacement: '$1=[REDACTED]',
  },
];

export type VaultFieldKey = keyof PersonalVaultData;

/**
 * Common non-sensitive answers for the PcD/disability question (e.g. "Não", "Não sou PcD").
 * These must NOT be redacted indiscriminately across logs, forms, or exports.
 */
const COMMON_NON_SENSITIVE_PCD_VALUES = new Set([
  'nao',
  'n',
  'no',
  'none',
  'nenhum',
  'nenhuma',
  'n/a',
  'na',
  'nao sou pcd',
  'nao sou pessoa com deficiencia',
  'nao possuo',
  'nao possuo deficiencia',
  'nao tenho',
  'nao tenho deficiencia',
  'nao se aplica',
  'nao aplicavel',
  'sem deficiencia',
  'not applicable',
  'no disability',
  'i do not have a disability',
  'prefiro nao informar',
  'prefiro nao responder',
  'prefer not to say',
  'prefer not to answer',
]);

export function isCommonNonSensitivePcdValue(value: string): boolean {
  const norm = (value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[.,;:!?]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!norm) return true;
  return COMMON_NON_SENSITIVE_PCD_VALUES.has(norm);
}

/**
 * Detects redaction/protection placeholder markers that must NEVER be typed into
 * external application forms or treated as real user answers.
 */
export function isProtectedPlaceholder(value: string): boolean {
  const trimmed = (value || '').trim();
  if (!trimmed) return false;
  return (
    /^\[dado protegido(?:[^\]]*)\]$/i.test(trimmed) ||
    /^\[REDACTED(?:_[A-Z0-9_]+)?\]$/i.test(trimmed) ||
    /\[dado protegido(?:[^\]]*)\]/i.test(trimmed) ||
    /\[REDACTED(?:_[A-Z0-9_]+)?\]/i.test(trimmed)
  );
}

/**
 * Maps a form label or question to a protected PersonalVaultData key.
 * Returns null when the label is not about a protected personal field.
 */
export function matchVaultField(label: string): VaultFieldKey | null {
  const q = (label || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  if (/\bcpf\b/.test(q)) return 'cpf';
  if (/\b(rg|registro geral|carteira de identidade|identity card)\b/.test(q)) return 'rg';
  if (/(data de nascimento|nascimento|birth ?date|date of birth|\bdob\b)/.test(q)) return 'birthDate';
  if (/(nacionalidade|nationality)/.test(q)) return 'nationality';
  if (/(pcd|pessoa com deficiencia|deficiencia|disability)/.test(q)) return 'pcdInfo';
  if (
    /(e-?mail|email).*(secundari|alternativ|secondary)|(secundari|alternativ|secondary).*(e-?mail|email)/.test(
      q
    )
  ) {
    return 'secondaryEmail';
  }
  if (
    /(telefone|celular|phone).*(secundari|alternativ|secondary|recado)|(secundari|alternativ|secondary).*(telefone|celular|phone)/.test(
      q
    )
  ) {
    return 'secondaryPhone';
  }
  if (/(e-?mail|telefone|celular|phone|whatsapp|linkedin|github|site|url)/.test(q)) return null;
  if (/\b(cep|zip|zip code|postal code|codigo postal)\b/.test(q)) return 'addressZip';
  if (/\b(bairro|district|neighborhood|neighbourhood)\b/.test(q)) return 'addressDistrict';
  if (/\b(complemento|address line ?2|apartment|apto)\b/.test(q)) return 'addressComplement';
  if (
    /^(n|no|nº|n°|numero|number|house number)\.?$|numero (da casa|da residencia|do endereco)|house number/.test(
      q.trim()
    )
  ) {
    return 'addressNumber';
  }
  if (/(estado civil|marital)/.test(q)) return null;
  if (/^(uf|estado|state|province)\b|\b(uf|estado de residencia|state\/province)\b/.test(q.trim())) {
    return 'addressState';
  }
  if (/^(cidade|city|municipio)\b/.test(q.trim())) return 'addressCity';
  if (/(endereco|logradouro|\brua\b|street|address)/.test(q)) return 'addressStreet';
  return null;
}

/**
 * Checks whether a question/field label asks for sensitive personal documents or protected vault data
 * (including passport, SSN, CNH number, PIS/PASEP, CTPS, título de eleitor, CPF, RG, CEP, etc.).
 */
export function isSensitivePersonalFieldLabel(label: string): boolean {
  if (matchVaultField(label) !== null) return true;
  const q = (label || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  return /\b(cpf|rg|passaporte|passport|ssn|social security|pis|pasep|ctps|carteira de trabalho|titulo de eleitor|cnh n[uú]mero|numero da cnh|documento de identidade|documento pessoal)\b/.test(
    q
  );
}

/** Validates Brazilian CPF 11-digit check digits (mod 11). */
export function isValidBrazilianCpfDigits(digits: string): boolean {
  if (!/^\d{11}$/.test(digits)) return false;
  if (/^(\d)\1{10}$/.test(digits)) return false;

  let sum = 0;
  for (let i = 0; i < 9; i++) {
    sum += Number(digits[i]) * (10 - i);
  }
  let check1 = (sum * 10) % 11;
  if (check1 === 10) check1 = 0;
  if (check1 !== Number(digits[9])) return false;

  sum = 0;
  for (let i = 0; i < 10; i++) {
    sum += Number(digits[i]) * (11 - i);
  }
  let check2 = (sum * 10) % 11;
  if (check2 === 10) check2 = 0;
  return check2 === Number(digits[10]);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatCpfDigits(d: string): string {
  return `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9, 11)}`;
}

function formatCepDigits(d: string): string {
  return `${d.slice(0, 5)}-${d.slice(5, 8)}`;
}

/**
 * Expands DPAPI vault entries into exact, formatted, and digits-only variants so redaction
 * catches documents regardless of punctuation/formatting.
 */
export function buildSensitiveVaultVariants(
  vault?: Partial<PersonalVaultData> | Iterable<string>
): string[] {
  if (!vault) return [];
  const variants = new Set<string>();

  const addDocVariants = (raw: string, kind: 'cpf' | 'rg' | 'cep' | 'date' | 'text') => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const digits = trimmed.replace(/\D/g, '');
    if (kind === 'cpf') {
      variants.add(trimmed);
      if (digits.length === 11) {
        variants.add(digits);
        variants.add(formatCpfDigits(digits));
      } else if (digits.length >= 6) {
        variants.add(digits);
      }
      return;
    }
    if (kind === 'cep') {
      variants.add(trimmed);
      if (digits.length === 8) {
        variants.add(digits);
        variants.add(formatCepDigits(digits));
      } else if (digits.length >= 6) {
        variants.add(digits);
      }
      return;
    }
    if (kind === 'rg') {
      variants.add(trimmed);
      const alnum = trimmed.replace(/[^0-9a-zA-Z]/g, '');
      if (alnum.length >= 6) variants.add(alnum);
      return;
    }
    if (kind === 'date') {
      if (trimmed.length >= 6) variants.add(trimmed);
      const br = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(trimmed);
      if (br) variants.add(`${br[3]}-${br[2]}-${br[1]}`);
      const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
      if (iso) variants.add(`${iso[3]}/${iso[2]}/${iso[1]}`);
      return;
    }
    if (trimmed.length >= 6) {
      variants.add(trimmed);
    }
  };

  if (Symbol.iterator in Object(vault)) {
    for (const raw of vault as Iterable<string>) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const digits = trimmed.replace(/\D/g, '');
      if (digits.length === 11) addDocVariants(trimmed, 'cpf');
      else if (digits.length === 8 && /^\d{5}-?\d{3}$/.test(trimmed)) addDocVariants(trimmed, 'cep');
      else addDocVariants(trimmed, 'text');
    }
  } else {
    const v = vault as Partial<PersonalVaultData>;
    if (v.cpf) addDocVariants(v.cpf, 'cpf');
    if (v.rg) addDocVariants(v.rg, 'rg');
    if (v.addressZip) addDocVariants(v.addressZip, 'cep');
    if (v.birthDate) addDocVariants(v.birthDate, 'date');
    if (v.addressStreet) addDocVariants(v.addressStreet, 'text');
    if (v.secondaryEmail) addDocVariants(v.secondaryEmail, 'text');
    if (v.secondaryPhone) addDocVariants(v.secondaryPhone, 'text');
    if (v.pcdInfo && !isCommonNonSensitivePcdValue(v.pcdInfo)) {
      addDocVariants(v.pcdInfo, 'text');
    }
    if (v.otherDocuments) addDocVariants(v.otherDocuments, 'text');
  }

  return Array.from(variants).sort((a, b) => b.length - a.length);
}

/**
 * Redacts personal documents (formatted and unformatted CPF, RG, CEP, labeled birth dates)
 * and any known vault values from arbitrary text.
 */
export function redactPersonalDocuments(
  input: string,
  vault?: Partial<PersonalVaultData> | Iterable<string>
): string {
  let out = input || '';
  if (!out) return out;

  // 1. Explicit vault variants first (handles synthetic/unformatted documents stored in DPAPI vault)
  const variants = buildSensitiveVaultVariants(vault);
  for (const variant of variants) {
    const re = new RegExp(escapeRegExp(variant), 'gi');
    out = out.replace(re, '[dado protegido]');
  }

  // 2. Labeled CPF / RG / CEP / Birth date (formatted or unformatted)
  out = out.replace(
    /(\bcpf\b\s*[:#=-]?\s*)(?:\d{3}\.?\d{3}\.?\d{3}-?\d{2}|\d{11})\b/gi,
    '$1[REDACTED_CPF]'
  );
  out = out.replace(
    /(\brg\b\s*[:#=-]?\s*)(?:\d{1,2}\.?\d{3}\.?\d{3}-?[\dxX]|\d{7,10}[\dxX]?)\b/gi,
    '$1[REDACTED_RG]'
  );
  out = out.replace(
    /(\b(?:cep|c[óo]digo postal|postal code|zip(?: code)?)\b\s*[:#=-]?\s*)\d{5}-?\d{3}\b/gi,
    '$1[REDACTED_CEP]'
  );
  out = out.replace(
    /(\b(?:data de nascimento|nascimento|birth ?date|date of birth)\b\s*[:#=-]?\s*)(?:\d{2}[/-]\d{2}[/-]\d{4}|\d{4}[/-]\d{2}[/-]\d{2})\b/gi,
    '$1[REDACTED_BIRTHDATE]'
  );

  // 3. Standalone formatted CPF, RG, CEP
  out = out.replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, '[REDACTED_CPF]');
  out = out.replace(/\b\d{1,2}\.\d{3}\.\d{3}-[\dxX]\b/g, '[REDACTED_RG]');
  out = out.replace(/\b\d{5}-\d{3}\b/g, '[REDACTED_CEP]');

  // 4. Standalone unformatted valid Brazilian CPF (11 digits passing check-digit validation)
  out = out.replace(/\b(\d{11})\b/g, (match, digits: string) =>
    isValidBrazilianCpfDigits(digits) ? '[REDACTED_CPF]' : match
  );

  return out;
}

/**
 * Returns true if `input` contains a formatted or unformatted CPF, RG, CEP, labeled birth date,
 * or matches a sensitive value stored in the DPAPI vault.
 */
export function containsSensitivePersonalData(
  input: string,
  vault?: Partial<PersonalVaultData> | Iterable<string>
): boolean {
  if (!input || !input.trim()) return false;
  return redactPersonalDocuments(input, vault) !== input;
}

export interface SanitizationResult {
  sanitized: string;
  flaggedInjectionPatterns: number;
}

/**
 * Cleans untrusted external text (job descriptions, form labels, web pages)
 * before wrapping it inside explicit data delimiters for an LLM prompt.
 */
export function sanitizeUntrustedText(raw: string, maxLength = 12000): SanitizationResult {
  let text = (raw || '')
    .replace(/\u0000/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  let flagged = 0;
  for (const pattern of PROMPT_INJECTION_PATTERNS) {
    const matches = text.match(pattern);
    if (matches && matches.length > 0) {
      flagged += matches.length;
      text = text.replace(pattern, '[CONTEUDO_NAO_CONFIAVEL_REMOVIDO]');
    }
  }

  text = redactSecrets(text);

  if (text.length > maxLength) {
    text = text.slice(0, maxLength) + '\n[...truncado]';
  }

  return {
    sanitized: text,
    flaggedInjectionPatterns: flagged,
  };
}

/**
 * Wraps untrusted external data in strict delimiters so the model treats it strictly as data.
 */
export function wrapUntrustedData(label: string, raw: string, maxLength = 10000): {
  wrapped: string;
  flagged: number;
} {
  const { sanitized, flaggedInjectionPatterns } = sanitizeUntrustedText(raw, maxLength);
  const safeLabel = label.replace(/[^a-zA-Z0-9_-]/g, '_').toUpperCase();
  const wrapped = [
    `<<<BEGIN_UNTRUSTED_DATA_${safeLabel}>>>`,
    sanitized,
    `<<<END_UNTRUSTED_DATA_${safeLabel}>>>`,
  ].join('\n');
  return { wrapped, flagged: flaggedInjectionPatterns };
}

/**
 * Redacts credentials, tokens, cookies, and personal documents (CPF, RG, CEP)
 * from strings before logging, persistence, exports, or LLM calls.
 */
export function redactSecrets(
  input: string,
  vault?: Partial<PersonalVaultData> | Iterable<string>
): string {
  let out = input || '';
  for (const { regex, replacement } of SECRET_PATTERNS) {
    out = out.replace(regex, replacement);
  }
  out = redactPersonalDocuments(out, vault);
  return out;
}

/**
 * Masks an API key for safe display in the UI (never returns full key to renderer).
 */
export function maskApiKey(key: string): string {
  const trimmed = key.trim();
  if (trimmed.length <= 10) return '****';
  return `${trimmed.slice(0, 6)}...${trimmed.slice(-4)}`;
}

/**
 * Validates that a URL uses http/https protocol only (blocks file://, javascript:, data:).
 */
export function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}
