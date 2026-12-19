import type {
  GroqModelDefaultLimits,
  GroqModelInfo,
  GroqTaskComplexity,
  GroqTaskType,
} from '../../shared/types';

export const DEFAULT_FREE_MODEL_LIMITS: GroqModelDefaultLimits = {
  tpm: 8000,
  tpd: 200000,
  rpm: 10,
  rpd: 100,
  itpm: null,
  otpm: null,
};

export interface KnownModelSpec {
  tier: GroqTaskComplexity;
  contextWindow: number;
  ownedBy: string;
  isPaid: boolean;
  defaultLimits: GroqModelDefaultLimits;
}

/**
 * Curated classification and free-tier baseline limits for Groq chat/reasoning models.
 * Dynamically discovered models from /openai/v1/models are merged with these hints,
 * and every limit can be overridden by the user in the app UI without editing source code.
 */
export const KNOWN_MODEL_SPECS: Record<string, KnownModelSpec> = {
  'openai/gpt-oss-20b': {
    tier: 'standard',
    contextWindow: 131072,
    ownedBy: 'OpenAI',
    isPaid: false,
    defaultLimits: { ...DEFAULT_FREE_MODEL_LIMITS },
  },
  'openai/gpt-oss-120b': {
    tier: 'complex',
    contextWindow: 131072,
    ownedBy: 'OpenAI',
    isPaid: false,
    defaultLimits: { ...DEFAULT_FREE_MODEL_LIMITS },
  },
  'qwen/qwen3.8-27b': {
    tier: 'standard',
    contextWindow: 131072,
    ownedBy: 'Alibaba Cloud',
    isPaid: false,
    defaultLimits: { ...DEFAULT_FREE_MODEL_LIMITS },
  },
  'qwen/qwen3-32b': {
    tier: 'standard',
    contextWindow: 131072,
    ownedBy: 'Alibaba Cloud',
    isPaid: false,
    defaultLimits: { tpm: 6000, tpd: 500000, rpm: 60, rpd: 1000, itpm: null, otpm: null },
  },
  'llama-3.1-8b-instant': {
    tier: 'simple',
    contextWindow: 131072,
    ownedBy: 'Meta',
    isPaid: false,
    defaultLimits: { tpm: 6000, tpd: 500000, rpm: 30, rpd: 14400, itpm: null, otpm: null },
  },
  'llama-3.3-70b-versatile': {
    tier: 'complex',
    contextWindow: 131072,
    ownedBy: 'Meta',
    isPaid: false,
    defaultLimits: { tpm: 12000, tpd: 100000, rpm: 30, rpd: 1000, itpm: null, otpm: null },
  },
  'deepseek-r1-distill-llama-70b': {
    tier: 'complex',
    contextWindow: 131072,
    ownedBy: 'DeepSeek',
    isPaid: false,
    defaultLimits: { tpm: 6000, tpd: 100000, rpm: 30, rpd: 1000, itpm: null, otpm: null },
  },
  'meta-llama/llama-4-scout-17b-16e-instruct': {
    tier: 'standard',
    contextWindow: 131072,
    ownedBy: 'Meta',
    isPaid: false,
    defaultLimits: { tpm: 30000, tpd: 500000, rpm: 30, rpd: 1000, itpm: null, otpm: null },
  },
  'meta-llama/llama-4-maverick-17b-128e-instruct': {
    tier: 'complex',
    contextWindow: 131072,
    ownedBy: 'Meta',
    isPaid: false,
    defaultLimits: { tpm: 6000, tpd: 500000, rpm: 30, rpd: 1000, itpm: null, otpm: null },
  },
  'gemma2-9b-it': {
    tier: 'simple',
    contextWindow: 8192,
    ownedBy: 'Google',
    isPaid: false,
    defaultLimits: { tpm: 15000, tpd: 500000, rpm: 30, rpd: 14400, itpm: null, otpm: null },
  },
  'mixtral-8x7b-32768': {
    tier: 'standard',
    contextWindow: 32768,
    ownedBy: 'Mistral AI',
    isPaid: false,
    defaultLimits: { tpm: 5000, tpd: 500000, rpm: 30, rpd: 14400, itpm: null, otpm: null },
  },
  'llama-3.2-3b-preview': {
    tier: 'simple',
    contextWindow: 8192,
    ownedBy: 'Meta',
    isPaid: false,
    defaultLimits: { tpm: 7000, tpd: 500000, rpm: 30, rpd: 7000, itpm: null, otpm: null },
  },
  'llama-3.2-1b-preview': {
    tier: 'simple',
    contextWindow: 8192,
    ownedBy: 'Meta',
    isPaid: false,
    defaultLimits: { tpm: 7000, tpd: 500000, rpm: 30, rpd: 7000, itpm: null, otpm: null },
  },
};

export interface GroqTaskProfile {
  type: GroqTaskType;
  label: string;
  description: string;
  defaultComplexity: GroqTaskComplexity;
  minCapability: GroqTaskComplexity;
  settingSlot: 'modelSimple' | 'modelStandard' | 'modelComplex';
}

export const GROQ_TASK_PROFILES: Record<GroqTaskType, GroqTaskProfile> = {
  routine: {
    type: 'routine',
    label: 'Tarefas rotineiras',
    description: 'Expansão de termos, geração rápida e rotinas diárias.',
    defaultComplexity: 'simple',
    minCapability: 'simple',
    settingSlot: 'modelSimple',
  },
  information_extraction: {
    type: 'information_extraction',
    label: 'Extração de informações',
    description: 'Extração estruturada de campos e respostas curtas.',
    defaultComplexity: 'simple',
    minCapability: 'simple',
    settingSlot: 'modelSimple',
  },
  job_analysis: {
    type: 'job_analysis',
    label: 'Análise de vagas',
    description: 'Leitura e avaliação de requisitos e descrições de vagas.',
    defaultComplexity: 'standard',
    minCapability: 'standard',
    settingSlot: 'modelStandard',
  },
  compatibility_classification: {
    type: 'compatibility_classification',
    label: 'Classificação de compatibilidade',
    description: 'Pontuação semântica 0–100 entre perfil e vaga.',
    defaultComplexity: 'standard',
    minCapability: 'standard',
    settingSlot: 'modelStandard',
  },
  resume_processing: {
    type: 'resume_processing',
    label: 'Processamento de currículos',
    description: 'Estruturação de experiências, competências e formação.',
    defaultComplexity: 'standard',
    minCapability: 'standard',
    settingSlot: 'modelStandard',
  },
  planning: {
    type: 'planning',
    label: 'Planejamento',
    description: 'Definição de estratégia e planos multi-etapa.',
    defaultComplexity: 'complex',
    minCapability: 'standard',
    settingSlot: 'modelComplex',
  },
  complex_reasoning: {
    type: 'complex_reasoning',
    label: 'Raciocínio complexo',
    description: 'Decisões analíticas profundas e ambíguas.',
    defaultComplexity: 'complex',
    minCapability: 'standard',
    settingSlot: 'modelComplex',
  },
  unknown_form_interpretation: {
    type: 'unknown_form_interpretation',
    label: 'Interpretação de formulários desconhecidos',
    description: 'Mapeamento e interpretação de campos complexos ou inéditos.',
    defaultComplexity: 'complex',
    minCapability: 'standard',
    settingSlot: 'modelComplex',
  },
  problem_solving: {
    type: 'problem_solving',
    label: 'Resolução de problemas',
    description: 'Diagnóstico e recuperação de falhas ou cenários atípicos.',
    defaultComplexity: 'complex',
    minCapability: 'standard',
    settingSlot: 'modelComplex',
  },
};

export const GROQ_TASK_TYPES_ORDERED: GroqTaskType[] = [
  'routine',
  'information_extraction',
  'job_analysis',
  'compatibility_classification',
  'resume_processing',
  'planning',
  'complex_reasoning',
  'unknown_form_interpretation',
  'problem_solving',
];

const NON_CHAT_PATTERNS = [
  'whisper',
  'distil-whisper',
  'playai-tts',
  'tts',
  'orpheus',
  'llama-guard',
  'prompt-guard',
  'safeguard',
  'embed',
  'moderation',
];

const TIER_RANK: Record<GroqTaskComplexity, number> = {
  simple: 1,
  standard: 2,
  complex: 3,
};

export function isChatCompletionModel(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return !NON_CHAT_PATTERNS.some((pattern) => lower.includes(pattern));
}

export function getDefaultModelLimits(modelId: string): GroqModelDefaultLimits {
  const spec = KNOWN_MODEL_SPECS[modelId];
  if (spec) {
    return { ...spec.defaultLimits };
  }
  return { ...DEFAULT_FREE_MODEL_LIMITS };
}

export function inferTaskType(
  taskName: string,
  complexity: GroqTaskComplexity,
  explicitTaskType?: GroqTaskType
): GroqTaskType {
  if (explicitTaskType) return explicitTaskType;
  const lower = taskName.toLowerCase();
  if (lower.includes('compat')) return 'compatibility_classification';
  if (lower.includes('analyze_job') || lower.includes('job_analysis')) return 'job_analysis';
  if (lower.includes('resume') || lower.includes('curriculo') || lower.includes('profile')) {
    return 'resume_processing';
  }
  if (lower.includes('unknown_form') || lower.includes('interpret_form')) {
    return 'unknown_form_interpretation';
  }
  if (lower.includes('plan')) return 'planning';
  if (lower.includes('problem') || lower.includes('debug') || lower.includes('resolve')) {
    return 'problem_solving';
  }
  if (lower.includes('extract') || lower.includes('answer_form')) {
    return 'information_extraction';
  }
  if (complexity === 'complex') return 'complex_reasoning';
  if (complexity === 'standard') return 'job_analysis';
  return 'routine';
}

export function classifyGroqModel(
  id: string,
  ownedBy?: string,
  contextWindow?: number,
  active = true,
  isPaid?: boolean
): GroqModelInfo {
  const known = KNOWN_MODEL_SPECS[id];
  if (known) {
    return {
      id,
      ownedBy: ownedBy ?? known.ownedBy,
      contextWindow: contextWindow ?? known.contextWindow,
      tier: known.tier,
      active,
      isPaid: isPaid ?? known.isPaid,
      defaultLimits: { ...known.defaultLimits },
    };
  }

  const lower = id.toLowerCase();
  let tier: GroqTaskComplexity = 'standard';
  if (
    lower.includes('120b') ||
    lower.includes('70b') ||
    lower.includes('maverick') ||
    lower.includes('versatile') ||
    lower.includes('reasoning') ||
    lower.includes('r1')
  ) {
    tier = 'complex';
  } else if (
    lower.includes('8b') ||
    lower.includes('3b') ||
    lower.includes('1b') ||
    lower.includes('instant') ||
    lower.includes('9b') ||
    lower.includes('mini')
  ) {
    tier = 'simple';
  }

  return {
    id,
    ownedBy: ownedBy ?? 'Groq',
    contextWindow: contextWindow ?? 32768,
    tier,
    active,
    isPaid: isPaid ?? false,
    defaultLimits: { ...DEFAULT_FREE_MODEL_LIMITS },
  };
}

/**
 * Checks whether a model satisfies structural capability & context requirements for a task.
 */
export function evaluateModelCapability(
  model: GroqModelInfo,
  requiredTokens: number,
  minCapability: GroqTaskComplexity
): { adequate: boolean; reason: string | null } {
  if (!model.active) {
    return { adequate: false, reason: 'Modelo desativado ou indisponível na API Groq.' };
  }
  if (!isChatCompletionModel(model.id)) {
    return { adequate: false, reason: 'Modelo não é compatível com chat completions.' };
  }
  if (model.contextWindow > 0 && requiredTokens > model.contextWindow) {
    return {
      adequate: false,
      reason: `Janela de contexto insuficiente (${model.contextWindow} < ${requiredTokens} tokens necessários).`,
    };
  }
  if (TIER_RANK[model.tier] < TIER_RANK[minCapability]) {
    return {
      adequate: false,
      reason: `Capacidade insuficiente (modelo nível "${model.tier}", tarefa exige mínimo "${minCapability}").`,
    };
  }
  return { adequate: true, reason: null };
}

export interface TokenEstimateBreakdown {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

/**
 * Estimates prompt and completion tokens separately (1 token ≈ 3.6 chars in PT/EN + framing margin).
 */
export function estimateTokenBreakdown(
  text: string,
  expectedCompletionTokens = 600
): TokenEstimateBreakdown {
  const promptTokens = Math.ceil((text || '').length / 3.6) + 80;
  const completionTokens = Math.max(16, Math.round(expectedCompletionTokens));
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
  };
}

/**
 * Rough total token estimator kept for backwards compatibility.
 */
export function estimateTokens(text: string, expectedCompletionTokens = 600): number {
  return estimateTokenBreakdown(text, expectedCompletionTokens).totalTokens;
}
