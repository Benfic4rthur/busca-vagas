/**
 * Security utilities:
 * 1. Sanitize untrusted external web content to defend against prompt injection.
 * 2. Redact API keys, tokens, cookies, and sensitive identifiers from logs/LLM payloads.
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
  { regex: /(api[_-]?key|token|password|senha|cookie|authorization)\s*[:=]\s*["']?[^\s"',;]{6,}/gi, replacement: '$1=[REDACTED]' },
  { regex: /\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, replacement: '[REDACTED_CPF]' },
];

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
 * Redacts credentials, tokens, cookies, and CPF numbers from strings before logging or LLM calls.
 */
export function redactSecrets(input: string): string {
  let out = input || '';
  for (const { regex, replacement } of SECRET_PATTERNS) {
    out = out.replace(regex, replacement);
  }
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
