import type { GroqModelInfo } from '../../shared/types';
import { classifyGroqModel, isChatCompletionModel } from './modelCatalog';

export const GROQ_BASE_URL = 'https://api.groq.com/openai/v1';

export interface GroqRateLimitHeaders {
  limitRequests: number | null;
  remainingRequests: number | null;
  resetRequestsSeconds: number | null;
  limitTokens: number | null;
  remainingTokens: number | null;
  resetTokensSeconds: number | null;
  retryAfterSeconds: number | null;
}

export interface GroqChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface GroqChatResponse {
  content: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  rateLimits: GroqRateLimitHeaders;
  statusCode: number;
}

export type GroqRateLimitDimension = 'tokens' | 'requests' | 'both' | 'unknown';

export class GroqHttpError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly rateLimits: GroqRateLimitHeaders,
    public readonly isRateLimit: boolean,
    public readonly isAuthError: boolean,
    public readonly rateLimitDimension: GroqRateLimitDimension = 'unknown'
  ) {
    super(message);
    this.name = 'GroqHttpError';
  }
}

export function classifyRateLimitDimension(
  headers: GroqRateLimitHeaders,
  bodyText: string
): GroqRateLimitDimension {
  const tokenZero = headers.remainingTokens !== null && headers.remainingTokens <= 0;
  const reqZero = headers.remainingRequests !== null && headers.remainingRequests <= 0;
  if (tokenZero && reqZero) return 'both';
  if (tokenZero) return 'tokens';
  if (reqZero) return 'requests';

  const lower = bodyText.toLowerCase();
  const mentionsTokens = /\b(tpm|tpd|tokens per minute|tokens per day|token limit)\b/.test(lower);
  const mentionsReqs = /\b(rpm|rpd|requests per minute|requests per day|request limit)\b/.test(lower);
  if (mentionsTokens && mentionsReqs) return 'both';
  if (mentionsTokens) return 'tokens';
  if (mentionsReqs) return 'requests';
  return 'unknown';
}

/**
 * Parses Groq duration header formats like "2m59.56s", "7.66s", "1h2m3s", "500ms".
 */
export function parseGroqDurationSeconds(value: string | null): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    return Number(trimmed);
  }
  let totalSeconds = 0;
  let matched = false;
  const regex = /(\d+(?:\.\d+)?)(ms|h|m|s)/gi;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(trimmed)) !== null) {
    matched = true;
    const amount = Number(m[1]);
    const unit = m[2].toLowerCase();
    if (unit === 'h') totalSeconds += amount * 3600;
    else if (unit === 'm') totalSeconds += amount * 60;
    else if (unit === 's') totalSeconds += amount;
    else if (unit === 'ms') totalSeconds += amount / 1000;
  }
  return matched ? Math.ceil(totalSeconds) : null;
}

export function extractRateLimitHeaders(headers: Headers): GroqRateLimitHeaders {
  const toInt = (name: string): number | null => {
    const raw = headers.get(name);
    if (raw === null || raw === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  };

  return {
    limitRequests: toInt('x-ratelimit-limit-requests'),
    remainingRequests: toInt('x-ratelimit-remaining-requests'),
    resetRequestsSeconds: parseGroqDurationSeconds(headers.get('x-ratelimit-reset-requests')),
    limitTokens: toInt('x-ratelimit-limit-tokens'),
    remainingTokens: toInt('x-ratelimit-remaining-tokens'),
    resetTokensSeconds: parseGroqDurationSeconds(headers.get('x-ratelimit-reset-tokens')),
    retryAfterSeconds: parseGroqDurationSeconds(headers.get('retry-after')),
  };
}

export type FetchFn = typeof fetch;

export class GroqClient {
  constructor(
    private readonly fetchImpl: FetchFn = fetch,
    private readonly baseUrl = GROQ_BASE_URL
  ) {}

  async listModels(apiKey: string, timeoutMs = 15000): Promise<GroqModelInfo[]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/models`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json',
        },
        signal: controller.signal,
      });

      const rateLimits = extractRateLimitHeaders(res.headers);
      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        const isRateLimit = res.status === 429;
        throw new GroqHttpError(
          `Erro HTTP ${res.status} ao consultar modelos Groq: ${bodyText.slice(0, 200)}`,
          res.status,
          rateLimits,
          isRateLimit,
          res.status === 401 || res.status === 403,
          isRateLimit ? classifyRateLimitDimension(rateLimits, bodyText) : 'unknown'
        );
      }

      const json = (await res.json()) as {
        data?: Array<{
          id: string;
          owned_by?: string;
          context_window?: number;
          active?: boolean;
        }>;
      };

      return (json.data ?? [])
        .filter((m) => m.active !== false && isChatCompletionModel(m.id))
        .map((m) => classifyGroqModel(m.id, m.owned_by ?? 'Groq', m.context_window, m.active ?? true))
        .sort((a, b) => a.id.localeCompare(b.id));
    } finally {
      clearTimeout(timer);
    }
  }

  async chatCompletion(params: {
    apiKey: string;
    model: string;
    messages: GroqChatMessage[];
    temperature?: number;
    maxTokens?: number;
    jsonMode?: boolean;
    timeoutMs?: number;
  }): Promise<GroqChatResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? 45000);
    try {
      const payload: Record<string, unknown> = {
        model: params.model,
        messages: params.messages,
        temperature: params.temperature ?? 0.2,
        max_tokens: params.maxTokens ?? 1500,
      };
      if (params.jsonMode) {
        payload.response_format = { type: 'json_object' };
      }

      const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${params.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      const rateLimits = extractRateLimitHeaders(res.headers);
      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        const isRateLimit = res.status === 429;
        throw new GroqHttpError(
          `Groq API HTTP ${res.status}: ${bodyText.slice(0, 240)}`,
          res.status,
          rateLimits,
          isRateLimit,
          res.status === 401 || res.status === 403,
          isRateLimit ? classifyRateLimitDimension(rateLimits, bodyText) : 'unknown'
        );
      }

      const json = (await res.json()) as {
        model?: string;
        choices?: Array<{ message?: { content?: string } }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
        };
      };

      const content = json.choices?.[0]?.message?.content ?? '';
      return {
        content,
        model: json.model ?? params.model,
        promptTokens: json.usage?.prompt_tokens ?? 0,
        completionTokens: json.usage?.completion_tokens ?? 0,
        totalTokens: json.usage?.total_tokens ?? 0,
        rateLimits,
        statusCode: res.status,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
