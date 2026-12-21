import type { GroqModelInfo } from '../../shared/types';
import { classifyGroqModel, isChatCompletionModel } from './modelCatalog';

export const GROQ_BASE_URL = 'https://api.groq.com/openai/v1';

/** Groq documents `reasoning_effort` low/medium/high only for openai/gpt-oss-20b and -120b. */
export function supportsReasoningEffort(modelId: string): boolean {
  return /^openai\/gpt-oss-(20b|120b)$/i.test(modelId.trim());
}

export interface GroqRateLimitHeaders {
  limitRequests: number | null;
  remainingRequests: number | null;
  resetRequestsSeconds: number | null;
  limitTokens: number | null;
  remainingTokens: number | null;
  resetTokensSeconds: number | null;
  retryAfterSeconds: number | null;
}

export interface GroqResponseIdentityHints {
  organizationId: string | null;
  projectId: string | null;
}

export interface GroqModelsFetchResult {
  chatModels: GroqModelInfo[];
  allModels: GroqModelInfo[];
  identity: GroqResponseIdentityHints;
  rateLimits: GroqRateLimitHeaders;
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
  identity: GroqResponseIdentityHints;
  statusCode: number;
}

export type GroqRateLimitDimension =
  | 'tokens'
  | 'requests'
  | 'tpm'
  | 'tpd'
  | 'rpm'
  | 'rpd'
  | 'itpm'
  | 'otpm'
  | 'both'
  | 'unknown';

export class GroqHttpError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly rateLimits: GroqRateLimitHeaders,
    public readonly isRateLimit: boolean,
    public readonly isAuthError: boolean,
    public readonly rateLimitDimension: GroqRateLimitDimension = 'unknown',
    public readonly isBillingOrPaidError = false,
    public readonly isModelUnavailableError = false,
    public readonly rawErrorCode: string | null = null
  ) {
    super(message);
    this.name = 'GroqHttpError';
  }
}

export function extractIdentityHints(headers: Headers): GroqResponseIdentityHints {
  const orgCandidates = [
    'groq-organization',
    'x-groq-organization',
    'x-groq-organization-id',
    'openai-organization',
  ];
  const projCandidates = ['groq-project', 'x-groq-project', 'x-groq-project-id', 'openai-project'];

  let organizationId: string | null = null;
  for (const h of orgCandidates) {
    const val = headers.get(h)?.trim();
    if (val) {
      organizationId = val;
      break;
    }
  }

  let projectId: string | null = null;
  for (const h of projCandidates) {
    const val = headers.get(h)?.trim();
    if (val) {
      projectId = val;
      break;
    }
  }

  return { organizationId, projectId };
}

function parseErrorCode(bodyText: string): string | null {
  try {
    const parsed = JSON.parse(bodyText) as { error?: { code?: string; type?: string } };
    return parsed.error?.code ?? parsed.error?.type ?? null;
  } catch {
    return null;
  }
}

export function isBillingOrPaidBlock(statusCode: number, bodyText: string, errorCode: string | null): boolean {
  if (statusCode === 402) return true;
  const lower = `${errorCode ?? ''} ${bodyText}`.toLowerCase();
  if (
    lower.includes('blocked_api_access') ||
    lower.includes('spend_limit') ||
    lower.includes('billing') ||
    lower.includes('payment_required') ||
    lower.includes('paid tier') ||
    lower.includes('developer plan required') ||
    lower.includes('upgrade your plan')
  ) {
    return true;
  }
  return false;
}

export function isModelUnavailableBlock(
  statusCode: number,
  bodyText: string,
  errorCode: string | null
): boolean {
  if (statusCode !== 400 && statusCode !== 404) return false;
  const lower = `${errorCode ?? ''} ${bodyText}`.toLowerCase();
  return (
    lower.includes('model_not_found') ||
    lower.includes('model_decommissioned') ||
    lower.includes('decommissioned') ||
    lower.includes('model does not exist') ||
    lower.includes('does not exist or you do not have access')
  );
}

export function classifyRateLimitDimension(
  headers: GroqRateLimitHeaders,
  bodyText: string
): GroqRateLimitDimension {
  const lower = bodyText.toLowerCase();
  if (/\b(tpd|tokens per day)\b/.test(lower)) return 'tpd';
  if (/\b(rpd|requests per day)\b/.test(lower)) return 'rpd';
  if (/\b(rpm|requests per minute)\b/.test(lower)) return 'rpm';
  if (/\b(itpm|input tokens per minute)\b/.test(lower)) return 'itpm';
  if (/\b(otpm|output tokens per minute)\b/.test(lower)) return 'otpm';
  if (/\b(tpm|tokens per minute)\b/.test(lower)) return 'tokens';

  const tokenZero = headers.remainingTokens !== null && headers.remainingTokens <= 0;
  const reqZero = headers.remainingRequests !== null && headers.remainingRequests <= 0;
  if (tokenZero && reqZero) return 'both';
  if (tokenZero) return 'tokens';
  if (reqZero) return 'requests';

  const mentionsTokens = /\b(token limit|tokens)\b/.test(lower);
  const mentionsReqs = /\b(request limit|requests)\b/.test(lower);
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
    return Math.ceil(Number(trimmed));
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

  async listModelsWithMetadata(apiKey: string, timeoutMs = 15000): Promise<GroqModelsFetchResult> {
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
      const identity = extractIdentityHints(res.headers);

      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        const errorCode = parseErrorCode(bodyText);
        const isRateLimit = res.status === 429;
        const isBilling = isBillingOrPaidBlock(res.status, bodyText, errorCode);
        throw new GroqHttpError(
          `Erro HTTP ${res.status} ao consultar modelos Groq: ${bodyText.slice(0, 200)}`,
          res.status,
          rateLimits,
          isRateLimit,
          res.status === 401 || res.status === 403,
          isRateLimit ? classifyRateLimitDimension(rateLimits, bodyText) : 'unknown',
          isBilling,
          false,
          errorCode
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

      const checkedAt = new Date().toISOString();
      const allModels = (json.data ?? [])
        .filter((m) => isChatCompletionModel(m.id))
        .map((m) => ({
          ...classifyGroqModel(m.id, m.owned_by ?? 'Groq', m.context_window, m.active !== false),
          lastCheckedAt: checkedAt,
          unavailableReason: m.active === false ? 'Modelo marcado como inativo pela API Groq.' : null,
        }))
        .sort((a, b) => a.id.localeCompare(b.id));

      const chatModels = allModels.filter((m) => m.active);
      return { chatModels, allModels, identity, rateLimits };
    } finally {
      clearTimeout(timer);
    }
  }

  async listModels(apiKey: string, timeoutMs = 15000): Promise<GroqModelInfo[]> {
    const res = await this.listModelsWithMetadata(apiKey, timeoutMs);
    return res.chatModels;
  }

  async chatCompletion(params: {
    apiKey: string;
    model: string;
    messages: GroqChatMessage[];
    temperature?: number;
    maxTokens?: number;
    jsonMode?: boolean;
    timeoutMs?: number;
    /** Only sent to GPT-OSS models (the only ones documented to accept low/medium/high). */
    reasoningEffort?: 'low' | 'medium' | 'high';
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
      if (params.reasoningEffort && supportsReasoningEffort(params.model)) {
        payload.reasoning_effort = params.reasoningEffort;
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
      const identity = extractIdentityHints(res.headers);

      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        const errorCode = parseErrorCode(bodyText);
        const isRateLimit = res.status === 429;
        const isBilling = isBillingOrPaidBlock(res.status, bodyText, errorCode);
        const isModelUnavailable = isModelUnavailableBlock(res.status, bodyText, errorCode);
        throw new GroqHttpError(
          `Groq API HTTP ${res.status}: ${bodyText.slice(0, 240)}`,
          res.status,
          rateLimits,
          isRateLimit,
          res.status === 401 || res.status === 403,
          isRateLimit ? classifyRateLimitDimension(rateLimits, bodyText) : 'unknown',
          isBilling,
          isModelUnavailable,
          errorCode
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
        identity,
        statusCode: res.status,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
