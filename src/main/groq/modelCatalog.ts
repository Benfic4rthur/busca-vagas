import type { GroqModelInfo, GroqTaskComplexity } from '../../shared/types';

/**
 * Curated classification of Groq chat/reasoning models by speed/cost tier.
 * Dynamically discovered models from /openai/v1/models are merged with these hints.
 */
const KNOWN_MODEL_TIERS: Record<string, { tier: GroqTaskComplexity; contextWindow: number }> = {
  'llama-3.1-8b-instant': { tier: 'simple', contextWindow: 131072 },
  'gemma2-9b-it': { tier: 'simple', contextWindow: 8192 },
  'llama-3.2-3b-preview': { tier: 'simple', contextWindow: 8192 },
  'llama-3.2-1b-preview': { tier: 'simple', contextWindow: 8192 },
  'qwen/qwen3-32b': { tier: 'standard', contextWindow: 131072 },
  'mixtral-8x7b-32768': { tier: 'standard', contextWindow: 32768 },
  'llama-3.3-70b-versatile': { tier: 'complex', contextWindow: 131072 },
  'deepseek-r1-distill-llama-70b': { tier: 'complex', contextWindow: 131072 },
  'meta-llama/llama-4-scout-17b-16e-instruct': { tier: 'standard', contextWindow: 131072 },
  'meta-llama/llama-4-maverick-17b-128e-instruct': { tier: 'complex', contextWindow: 131072 },
};

const NON_CHAT_PREFIXES = ['whisper', 'distil-whisper', 'playai-tts', 'llama-guard', 'prompt-guard'];

export function isChatCompletionModel(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return !NON_CHAT_PREFIXES.some((prefix) => lower.includes(prefix));
}

export function classifyGroqModel(
  id: string,
  ownedBy = 'Groq',
  contextWindow?: number,
  active = true
): GroqModelInfo {
  const known = KNOWN_MODEL_TIERS[id];
  if (known) {
    return {
      id,
      ownedBy,
      contextWindow: contextWindow ?? known.contextWindow,
      tier: known.tier,
      active,
    };
  }

  const lower = id.toLowerCase();
  let tier: GroqTaskComplexity = 'standard';
  if (lower.includes('8b') || lower.includes('3b') || lower.includes('1b') || lower.includes('instant') || lower.includes('9b')) {
    tier = 'simple';
  } else if (lower.includes('70b') || lower.includes('120b') || lower.includes('maverick') || lower.includes('versatile')) {
    tier = 'complex';
  }

  return {
    id,
    ownedBy,
    contextWindow: contextWindow ?? 32768,
    tier,
    active,
  };
}

/**
 * Rough token estimator (1 token ≈ 3.6 chars in Portuguese/English mixed text + safety margin).
 */
export function estimateTokens(text: string, expectedCompletionTokens = 600): number {
  const promptTokens = Math.ceil((text || '').length / 3.6) + 80;
  return promptTokens + expectedCompletionTokens;
}
