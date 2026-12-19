import type {
  GroqApiKeyRecord,
  GroqModelInfo,
  GroqQuotaState,
  GroqTaskComplexity,
  GroqUsageSummary,
} from '../../shared/types';
import type { AppRepositories } from '../db/repositories';
import {
  GroqClient,
  GroqHttpError,
  type GroqChatMessage,
  type GroqRateLimitHeaders,
} from './client';
import { classifyGroqModel, estimateTokens } from './modelCatalog';

export class GroqQuotaExhaustedError extends Error {
  constructor(
    message: string,
    public readonly resumeAt: string
  ) {
    super(message);
    this.name = 'GroqQuotaExhaustedError';
  }
}

export interface GroqExecutionResult {
  content: string;
  modelUsed: string;
  keyId: string;
  orgGroup: string;
  totalTokens: number;
}

/**
 * Centralized Groq API & quota manager:
 * - Multiple API keys encrypted via SecretStore (Windows DPAPI)
 * - Organization-level quota tracking (Groq enforces TPM/TPD/RPM/RPD per organization + per model)
 * - Automatic rotation across healthy keys/orgs & fallback models
 * - Complexity-aware model routing (simple -> fast/economical, complex -> capable)
 * - Persisted usage & reset window detection for automatic task resumption
 */
export class GroqManager {
  private discoveredModelsCache: GroqModelInfo[] = [];

  constructor(
    private readonly repos: AppRepositories,
    private readonly client: GroqClient = new GroqClient()
  ) {}

  listKeys(): GroqApiKeyRecord[] {
    return this.repos.listGroqKeys();
  }

  async addAndValidateKey(
    label: string,
    orgGroup: string,
    rawApiKey: string
  ): Promise<{ key: GroqApiKeyRecord; models: GroqModelInfo[]; error: string | null }> {
    const record = this.repos.addGroqKey(label, orgGroup, rawApiKey);
    const validation = await this.validateKey(record.id);
    return {
      key: this.repos.getGroqKeyById(record.id)!,
      models: validation.models,
      error: validation.error,
    };
  }

  async validateKey(
    keyId: string
  ): Promise<{ valid: boolean; models: GroqModelInfo[]; error: string | null }> {
    const rawKey = this.repos.getDecryptedGroqKey(keyId);
    if (!rawKey) {
      return { valid: false, models: [], error: 'Chave não encontrada ou indisponível.' };
    }

    try {
      const models = await this.client.listModels(rawKey);
      const ids = models.map((m) => m.id);
      this.repos.updateGroqKeyValidation(keyId, true, ids, null);
      this.mergeDiscoveredModels(models);
      this.repos.addLog('info', 'groq', `Chave validada com sucesso (${models.length} modelos disponíveis).`);
      return { valid: true, models, error: null };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.repos.updateGroqKeyValidation(keyId, false, [], message);
      this.repos.addLog('warn', 'groq', `Falha na validação da chave: ${message}`);
      return { valid: false, models: [], error: message };
    }
  }

  toggleKey(keyId: string, isActive: boolean): void {
    this.repos.toggleGroqKey(keyId, isActive);
  }

  deleteKey(keyId: string): void {
    this.repos.deleteGroqKey(keyId);
  }

  private mergeDiscoveredModels(models: GroqModelInfo[]): void {
    const map = new Map<string, GroqModelInfo>();
    for (const m of this.discoveredModelsCache) map.set(m.id, m);
    for (const m of models) map.set(m.id, m);
    this.discoveredModelsCache = Array.from(map.values()).sort((a, b) => a.id.localeCompare(b.id));
  }

  listAvailableModels(): GroqModelInfo[] {
    if (this.discoveredModelsCache.length > 0) {
      return this.discoveredModelsCache;
    }
    const keys = this.repos.listGroqKeys();
    const ids = new Set<string>();
    for (const k of keys) {
      for (const m of k.availableModels) ids.add(m);
    }
    if (ids.size === 0) {
      // Known official Groq chat models before first validation
      return [
        classifyGroqModel('llama-3.1-8b-instant'),
        classifyGroqModel('llama-3.3-70b-versatile'),
        classifyGroqModel('qwen/qwen3-32b'),
        classifyGroqModel('gemma2-9b-it'),
      ];
    }
    return Array.from(ids)
      .map((id) => classifyGroqModel(id))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  async refreshAllModels(): Promise<GroqModelInfo[]> {
    const keys = this.repos.listGroqKeys().filter((k) => k.isActive);
    for (const k of keys) {
      await this.validateKey(k.id);
    }
    return this.listAvailableModels();
  }

  listQuotas(): GroqQuotaState[] {
    return this.repos.listGroqQuotas();
  }

  getUsageSummary(): GroqUsageSummary {
    return this.repos.getGroqUsageSummary();
  }

  hasAnyConfiguredKey(): boolean {
    return this.repos.listGroqKeys().some((k) => k.isActive && k.isValid);
  }

  private buildCandidateModels(complexity: GroqTaskComplexity): string[] {
    const settings = this.repos.getSettings();
    const primary =
      complexity === 'simple'
        ? settings.modelSimple
        : complexity === 'complex'
          ? settings.modelComplex
          : settings.modelStandard;

    const list = [primary, ...settings.fallbackModels];
    return Array.from(new Set(list.filter(Boolean)));
  }

  private getQuotaFor(orgGroup: string, modelId: string): GroqQuotaState | null {
    return (
      this.repos
        .listGroqQuotas()
        .find((q) => q.orgGroup === orgGroup && q.modelId === modelId) ?? null
    );
  }

  private isCandidateAvailable(
    orgGroup: string,
    modelId: string,
    estimatedTokens: number,
    nowMs: number
  ): { available: boolean; waitUntilMs: number | null } {
    const q = this.getQuotaFor(orgGroup, modelId);
    if (!q) return { available: true, waitUntilMs: null };

    if (q.cooldownUntil) {
      const cd = Date.parse(q.cooldownUntil);
      if (Number.isFinite(cd) && cd > nowMs) {
        return { available: false, waitUntilMs: cd };
      }
    }

    if (q.remainingRequests !== null && q.remainingRequests <= 0) {
      const resetAt = q.resetRequestsAt ? Date.parse(q.resetRequestsAt) : nowMs + 60_000;
      if (Number.isFinite(resetAt) && resetAt > nowMs) {
        return { available: false, waitUntilMs: resetAt };
      }
    }

    if (q.remainingTokens !== null && q.remainingTokens < estimatedTokens) {
      const resetAt = q.resetTokensAt ? Date.parse(q.resetTokensAt) : nowMs + 60_000;
      if (Number.isFinite(resetAt) && resetAt > nowMs) {
        return { available: false, waitUntilMs: resetAt };
      }
    }

    return { available: true, waitUntilMs: null };
  }

  private persistRateLimits(
    orgGroup: string,
    modelId: string,
    headers: GroqRateLimitHeaders,
    isRateLimitError: boolean
  ): string | null {
    const now = Date.now();
    const resetReqAt =
      headers.resetRequestsSeconds !== null
        ? new Date(now + headers.resetRequestsSeconds * 1000).toISOString()
        : null;
    const resetTokAt =
      headers.resetTokensSeconds !== null
        ? new Date(now + headers.resetTokensSeconds * 1000).toISOString()
        : null;

    let cooldownUntil: string | null = null;
    if (isRateLimitError) {
      const waitSec =
        headers.retryAfterSeconds ??
        headers.resetTokensSeconds ??
        headers.resetRequestsSeconds ??
        60;
      cooldownUntil = new Date(now + Math.max(5, waitSec) * 1000).toISOString();
    }

    this.repos.upsertGroqQuota({
      orgGroup,
      modelId,
      limitRequests: headers.limitRequests,
      remainingRequests: isRateLimitError ? 0 : headers.remainingRequests,
      resetRequestsAt: resetReqAt,
      limitTokens: headers.limitTokens,
      remainingTokens: headers.remainingTokens,
      resetTokensAt: resetTokAt,
      cooldownUntil,
      updatedAt: new Date(now).toISOString(),
    });

    return cooldownUntil;
  }

  /**
   * Executes a chat completion respecting per-task token caps, org-level quotas,
   * automatic key rotation, and model fallback.
   * Throws GroqQuotaExhaustedError with an exact resume timestamp when all pairs are depleted.
   */
  async complete(params: {
    taskName: string;
    complexity: GroqTaskComplexity;
    messages: GroqChatMessage[];
    temperature?: number;
    maxTokens?: number;
    jsonMode?: boolean;
  }): Promise<GroqExecutionResult> {
    const settings = this.repos.getSettings();
    const promptConcat = params.messages.map((m) => m.content).join('\n');
    const estimated = estimateTokens(promptConcat, params.maxTokens ?? 1000);

    if (estimated > settings.maxTokensPerTask) {
      throw new Error(
        `Consumo estimado (${estimated} tokens) excede o limite configurado por tarefa (${settings.maxTokensPerTask} tokens).`
      );
    }

    const activeKeys = this.repos
      .listGroqKeys()
      .filter((k) => k.isActive && k.isValid);

    if (activeKeys.length === 0) {
      throw new Error('Nenhuma chave Groq ativa e validada. Cadastre e valide uma chave em APIs & Modelos.');
    }

    const candidateModels = this.buildCandidateModels(params.complexity);
    const nowMs = Date.now();
    let earliestResumeMs: number | null = null;
    let lastNonQuotaError: string | null = null;

    // Group keys by orgGroup so we respect Groq's organization-shared quota ceilings
    const seenOrgModel = new Set<string>();

    for (const modelId of candidateModels) {
      for (const key of activeKeys) {
        if (key.availableModels.length > 0 && !key.availableModels.includes(modelId)) {
          continue;
        }

        const pairKey = `${key.orgGroup}::${modelId}`;
        if (seenOrgModel.has(pairKey)) continue;

        const avail = this.isCandidateAvailable(key.orgGroup, modelId, estimated, nowMs);
        if (!avail.available) {
          if (avail.waitUntilMs !== null) {
            earliestResumeMs =
              earliestResumeMs === null
                ? avail.waitUntilMs
                : Math.min(earliestResumeMs, avail.waitUntilMs);
          }
          continue;
        }

        const rawKey = this.repos.getDecryptedGroqKey(key.id);
        if (!rawKey) continue;

        seenOrgModel.add(pairKey);

        try {
          const response = await this.client.chatCompletion({
            apiKey: rawKey,
            model: modelId,
            messages: params.messages,
            temperature: params.temperature,
            maxTokens: params.maxTokens,
            jsonMode: params.jsonMode,
          });

          this.persistRateLimits(key.orgGroup, modelId, response.rateLimits, false);
          this.repos.recordGroqUsage({
            keyId: key.id,
            orgGroup: key.orgGroup,
            modelId,
            taskName: params.taskName,
            promptTokens: response.promptTokens,
            completionTokens: response.completionTokens,
            totalTokens: response.totalTokens,
            statusCode: response.statusCode,
          });

          return {
            content: response.content,
            modelUsed: modelId,
            keyId: key.id,
            orgGroup: key.orgGroup,
            totalTokens: response.totalTokens,
          };
        } catch (err) {
          if (err instanceof GroqHttpError) {
            this.repos.recordGroqUsage({
              keyId: key.id,
              orgGroup: key.orgGroup,
              modelId,
              taskName: params.taskName,
              promptTokens: 0,
              completionTokens: 0,
              totalTokens: 0,
              statusCode: err.statusCode,
            });

            if (err.isRateLimit) {
              const cd = this.persistRateLimits(key.orgGroup, modelId, err.rateLimits, true);
              if (cd) {
                const cdMs = Date.parse(cd);
                earliestResumeMs =
                  earliestResumeMs === null ? cdMs : Math.min(earliestResumeMs, cdMs);
              }
              this.repos.addLog(
                'warn',
                'groq',
                `Rate limit atingido na org "${key.orgGroup}" / modelo "${modelId}". Tentando alternativa.`,
                { details: { cooldownUntil: cd } }
              );
              continue;
            }

            if (err.isAuthError) {
              this.repos.updateGroqKeyValidation(key.id, false, key.availableModels, err.message);
              this.repos.addLog(
                'error',
                'groq',
                `Chave "${key.label}" falhou na autenticação e foi marcada como inválida.`
              );
              lastNonQuotaError = err.message;
              continue;
            }

            lastNonQuotaError = err.message;
            continue;
          }

          lastNonQuotaError = err instanceof Error ? err.message : String(err);
        }
      }
    }

    if (earliestResumeMs !== null) {
      const resumeIso = new Date(earliestResumeMs).toISOString();
      throw new GroqQuotaExhaustedError(
        `Todas as cotas Groq disponíveis foram temporariamente esgotadas. Retomada prevista para ${resumeIso}.`,
        resumeIso
      );
    }

    throw new Error(
      lastNonQuotaError ?? 'Não foi possível concluir a requisição na API do Groq.'
    );
  }
}
