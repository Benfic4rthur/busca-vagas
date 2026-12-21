import type {
  BatchGroqKeyItemInput,
  BatchGroqKeyResult,
  GroqApiKeyRecord,
  GroqModelInfo,
  GroqModelLimitConfig,
  GroqModelValidationItem,
  GroqOrgCapacitySummary,
  GroqOrgSource,
  GroqPlanTier,
  GroqQuotaDashboard,
  GroqQuotaState,
  GroqTaskComplexity,
  GroqTaskType,
  GroqUsageSummary,
} from '../../shared/types';
import type { AppRepositories } from '../db/repositories';
import { GroqClient, GroqHttpError, type GroqChatMessage } from './client';
import {
  classifyGroqModel,
  estimateTokenBreakdown,
  evaluateModelCapability,
  getDefaultModelLimits,
  GROQ_TASK_PROFILES,
  inferTaskType,
} from './modelCatalog';
import { GroqQuotaTracker } from './quotaTracker';
import { buildUniqueOrgName, LEGACY_SHARED_ORG_GROUPS } from '../db/migrations';

export class GroqQuotaExhaustedError extends Error {
  constructor(
    message: string,
    public readonly resumeAt: string,
    /** Human-readable reason per organization/model explaining why the task must wait. */
    public readonly reasons: string[] = []
  ) {
    super(message);
    this.name = 'GroqQuotaExhaustedError';
  }
}

export class GroqPaidCallsBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GroqPaidCallsBlockedError';
  }
}

export interface GroqExecutionResult {
  content: string;
  modelUsed: string;
  keyId: string;
  orgGroup: string;
  projectGroup: string;
  taskType: GroqTaskType;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  usedFallbackModel: boolean;
}

const MODEL_CATALOG_TTL_MS = 15 * 60_000;

/**
 * Independent, reusable Groq API, Model Router & Quota Manager shared by all agents.
 *
 * Capabilities:
 * - Batch & single API key management (encrypted via Windows DPAPI / SecretStore)
 * - Organization & project grouping (shared org ceilings, auto-detection + manual grouping)
 * - Full quota tracking (TPM, TPD, RPM, RPD, ITPM, OTPM) with pre-flight reservation & reconciliation
 * - Confirmed HTTP header tracking vs local estimates, persisted across restarts
 * - Intelligent task/complexity-aware model routing (GPT-OSS 20B / GPT-OSS 120B / Qwen 3.8 27B)
 * - Strict paid-call blocking without explicit user authorization
 * - Live API model validation & capability/context enforcement
 */
export class GroqManager {
  private discoveredModelsCache: GroqModelInfo[] = [];
  private lastCatalogRefreshMs = 0;
  readonly quotaTracker: GroqQuotaTracker;

  constructor(
    private readonly repos: AppRepositories,
    private readonly client: GroqClient = new GroqClient()
  ) {
    this.quotaTracker = new GroqQuotaTracker(repos);
    this.hydrateCatalogFromDb();
  }

  private hydrateCatalogFromDb(): void {
    const persisted = this.repos.listGroqModelCatalog();
    if (persisted.length > 0) {
      this.discoveredModelsCache = persisted;
      const latestCheck = persisted
        .map((m) => (m.lastCheckedAt ? Date.parse(m.lastCheckedAt) : 0))
        .reduce((a, b) => Math.max(a, b), 0);
      this.lastCatalogRefreshMs = Number.isFinite(latestCheck) ? latestCheck : 0;
    }
  }

  listKeys(): GroqApiKeyRecord[] {
    return this.repos.listGroqKeys();
  }

  async addAndValidateKey(
    label: string,
    orgGroup: string,
    rawApiKey: string,
    options?: {
      projectGroup?: string;
      orgSource?: GroqOrgSource;
      planTier?: GroqPlanTier;
      allowPaidUsage?: boolean;
    }
  ): Promise<{ key: GroqApiKeyRecord; models: GroqModelInfo[]; error: string | null }> {
    const trimmedOrg = orgGroup.trim();
    const needsOwnOrg = !trimmedOrg || trimmedOrg === 'default';
    // Every key belongs to its own organization unless the user explicitly groups it.
    const cleanedOrg = needsOwnOrg ? this.generateUniqueOrgName(label) : trimmedOrg;
    const inferredOrgSource: GroqOrgSource = needsOwnOrg ? 'auto' : options?.orgSource ?? 'manual';
    const record = this.repos.addGroqKey(label, cleanedOrg, rawApiKey, {
      projectGroup: options?.projectGroup?.trim() || 'default',
      orgSource: inferredOrgSource,
      planTier: options?.planTier ?? 'free',
      allowPaidUsage: options?.allowPaidUsage ?? false,
    });
    const validation = await this.validateKey(record.id);
    return {
      key: this.repos.getGroqKeyById(record.id)!,
      models: validation.models,
      error: validation.error,
    };
  }

  /**
   * Batch registers and validates multiple Groq API keys (e.g. 12 test keys across 12 accounts)
   * with bounded concurrency to avoid bursts or unnecessary calls.
   */
  async addKeysBatch(items: BatchGroqKeyItemInput[]): Promise<BatchGroqKeyResult> {
    const results: BatchGroqKeyResult['results'] = [];
    const concurrency = 4;

    const processItem = async (item: BatchGroqKeyItemInput) => {
      const label = item.label.trim();
      const trimmedOrg = item.orgGroup.trim();
      const orgGroup = trimmedOrg && trimmedOrg !== 'default' ? trimmedOrg : '';
      const projectGroup = item.projectGroup?.trim() || 'default';
      const orgSource: GroqOrgSource = orgGroup ? item.orgSource ?? 'manual' : 'auto';
      const rawKey = item.apiKey.trim();

      if (!label || rawKey.length < 10) {
        return {
          label: label || '(sem nome)',
          orgGroup: orgGroup || '(própria)',
          projectGroup,
          key: null,
          valid: false,
          modelsCount: 0,
          error: 'Chave ou identificação inválida (mínimo 10 caracteres para a chave).',
        };
      }

      try {
        const res = await this.addAndValidateKey(label, orgGroup, rawKey, {
          projectGroup,
          orgSource,
          planTier: item.planTier ?? 'free',
          allowPaidUsage: item.allowPaidUsage ?? false,
        });
        return {
          label: res.key.label,
          orgGroup: res.key.orgGroup,
          projectGroup: res.key.projectGroup,
          key: res.key,
          valid: res.key.isValid,
          modelsCount: res.models.length,
          error: res.error,
        };
      } catch (err) {
        return {
          label,
          orgGroup: orgGroup || '(própria)',
          projectGroup,
          key: null,
          valid: false,
          modelsCount: 0,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    };

    for (let i = 0; i < items.length; i += concurrency) {
      const chunk = items.slice(i, i + concurrency);
      const chunkResults = await Promise.all(chunk.map(processItem));
      results.push(...chunkResults);
    }

    const addedCount = results.filter((r) => r.key !== null).length;
    const validCount = results.filter((r) => r.valid).length;
    const failedCount = results.length - validCount;

    this.repos.addLog(
      'info',
      'groq',
      `Cadastro em lote concluído: ${addedCount} adicionada(s), ${validCount} válida(s), ${failedCount} com falha.`
    );

    return { addedCount, validCount, failedCount, results };
  }

  updateKeyMeta(
    keyId: string,
    patch: {
      label?: string;
      orgGroup?: string;
      projectGroup?: string;
      planTier?: GroqPlanTier;
      allowPaidUsage?: boolean;
    }
  ): GroqApiKeyRecord | null {
    const before = this.repos.getGroqKeyById(keyId);
    let requestedOrg = patch.orgGroup?.trim();
    let orgSource: GroqOrgSource | undefined;
    if (requestedOrg !== undefined && before) {
      if (!requestedOrg || requestedOrg === 'default') {
        // Clearing the organization means "own organization": never stay in a shared one.
        // A new independent org is generated when the current one is a legacy shared name OR
        // is used by any other key (including custom groupings typed by the user).
        const sharedWithOthers = this.repos
          .listGroqKeys()
          .some((k) => k.id !== keyId && k.orgGroup === before.orgGroup);
        requestedOrg =
          LEGACY_SHARED_ORG_GROUPS.includes(before.orgGroup) || sharedWithOthers
            ? this.generateUniqueOrgName(patch.label ?? before.label)
            : before.orgGroup;
        orgSource = 'auto';
      } else {
        orgSource = 'manual';
      }
    }
    const orgChanged = requestedOrg !== undefined && before !== null && requestedOrg !== before.orgGroup;
    const updated = this.repos.updateGroqKeyMeta(keyId, {
      ...patch,
      orgGroup: requestedOrg,
      orgSource: orgChanged ? orgSource : undefined,
    });
    if (updated && before && orgChanged) {
      this.repos.reassignGroqUsageOrg(keyId, updated.orgGroup);
      this.repos.clearGroqQuotaSnapshots(before.orgGroup);
    }
    if (updated) {
      this.repos.addLog(
        'info',
        'groq',
        `Metadados da chave "${updated.label}" atualizados (org: ${updated.orgGroup}, projeto: ${updated.projectGroup}, plano: ${updated.planTier}).`
      );
    }
    return updated;
  }

  /** Generates an organization name derived from the label that no other key uses yet. */
  generateUniqueOrgName(label: string): string {
    const taken = new Set(this.repos.listGroqKeys().map((k) => k.orgGroup));
    return buildUniqueOrgName(label, `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, taken);
  }

  /**
   * Moves every key that shares an organization with another key into its own independent
   * organization (the user confirmed each key always comes from a different Groq account).
   * Encrypted key material is untouched; returns the number of keys moved.
   */
  splitSharedOrganizations(): { movedCount: number; keys: GroqApiKeyRecord[] } {
    const keys = this.repos.listGroqKeys();
    const byOrg = new Map<string, GroqApiKeyRecord[]>();
    for (const k of keys) {
      const list = byOrg.get(k.orgGroup) ?? [];
      list.push(k);
      byOrg.set(k.orgGroup, list);
    }
    const taken = new Set(keys.map((k) => k.orgGroup));
    let movedCount = 0;
    for (const [org, orgKeys] of byOrg) {
      const isLegacy = LEGACY_SHARED_ORG_GROUPS.includes(org);
      if (orgKeys.length < 2 && !isLegacy) continue;
      // Keep the first key in a manually named org; legacy shared names are always replaced.
      const toMove = isLegacy ? orgKeys : orgKeys.slice(1);
      for (const k of toMove) {
        const nextOrg = buildUniqueOrgName(k.label, k.id, taken);
        this.repos.updateGroqKeyMeta(k.id, { orgGroup: nextOrg, orgSource: 'auto' });
        this.repos.reassignGroqUsageOrg(k.id, nextOrg);
        movedCount += 1;
      }
      if (isLegacy || toMove.length > 0) this.repos.clearGroqQuotaSnapshots(org);
    }
    if (movedCount > 0) {
      this.repos.addLog(
        'info',
        'groq',
        `${movedCount} chave(s) Groq movidas para organizações independentes (uma organização por chave).`
      );
    }
    return { movedCount, keys: this.repos.listGroqKeys() };
  }

  private applyDetectedIdentity(
    keyId: string,
    identity: { organizationId: string | null; projectId: string | null }
  ): GroqApiKeyRecord | null {
    const current = this.repos.getGroqKeyById(keyId);
    if (!current) return null;

    const patch: {
      orgGroup?: string;
      projectGroup?: string;
      orgSource?: GroqOrgSource;
    } = {};

    if (
      identity.organizationId &&
      (current.orgSource === 'auto' || current.orgGroup === 'default')
    ) {
      patch.orgGroup = identity.organizationId;
      patch.orgSource = 'auto';
    }

    if (
      identity.projectId &&
      (current.projectGroup === 'default' || current.orgSource === 'auto')
    ) {
      patch.projectGroup = identity.projectId;
    }

    if (Object.keys(patch).length > 0) {
      return this.repos.updateGroqKeyMeta(keyId, patch);
    }
    return current;
  }

  async validateKey(
    keyId: string
  ): Promise<{ valid: boolean; models: GroqModelInfo[]; error: string | null }> {
    const keyRecord = this.repos.getGroqKeyById(keyId);
    const rawKey = this.repos.getDecryptedGroqKey(keyId);
    if (!rawKey || !keyRecord) {
      return { valid: false, models: [], error: 'Chave não encontrada ou indisponível.' };
    }

    try {
      const fetchRes = await this.client.listModelsWithMetadata(rawKey);
      const ids = fetchRes.chatModels.map((m) => m.id);
      this.repos.updateGroqKeyValidation(keyId, true, ids, null);
      this.applyDetectedIdentity(keyId, fetchRes.identity);

      this.mergeDiscoveredModels(fetchRes.allModels);
      this.lastCatalogRefreshMs = this.repos.now().getTime();
      this.repos.addLog(
        'info',
        'groq',
        `Chave "${keyRecord.label}" validada com sucesso (${fetchRes.chatModels.length} modelos ativos disponíveis).`
      );
      return { valid: true, models: fetchRes.chatModels, error: null };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.repos.updateGroqKeyValidation(keyId, false, [], message);
      this.repos.addLog('warn', 'groq', `Falha na validação da chave "${keyRecord.label}": ${message}`);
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
    if (models.length > 0) {
      this.repos.upsertGroqModelCatalog(models);
    }
  }

  private getModelInfo(modelId: string): GroqModelInfo {
    const cached = this.discoveredModelsCache.find((m) => m.id === modelId);
    if (cached) {
      return {
        ...cached,
        defaultLimits: cached.defaultLimits ?? getDefaultModelLimits(modelId),
      };
    }
    return classifyGroqModel(modelId);
  }

  listAvailableModels(): GroqModelInfo[] {
    if (this.discoveredModelsCache.length > 0) {
      return this.discoveredModelsCache
        .filter((m) => m.active)
        .map((m) => ({
          ...m,
          defaultLimits: m.defaultLimits ?? getDefaultModelLimits(m.id),
        }));
    }
    const keys = this.repos.listGroqKeys();
    const ids = new Set<string>();
    for (const k of keys) {
      for (const m of k.availableModels) ids.add(m);
    }
    if (ids.size === 0) {
      // Baseline catalog before first live API validation
      return [
        classifyGroqModel('openai/gpt-oss-20b'),
        classifyGroqModel('openai/gpt-oss-120b'),
        classifyGroqModel('qwen/qwen3.8-27b'),
        classifyGroqModel('qwen/qwen3-32b'),
        classifyGroqModel('llama-3.1-8b-instant'),
        classifyGroqModel('llama-3.3-70b-versatile'),
      ];
    }
    return Array.from(ids)
      .map((id) => classifyGroqModel(id))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  /**
   * Refreshes model availability across active keys, skipping redundant remote calls
   * when cache is fresh (unless force = true).
   */
  async refreshAllModels(force = false): Promise<GroqModelInfo[]> {
    const nowMs = this.repos.now().getTime();
    const activeKeys = this.repos.listGroqKeys().filter((k) => k.isActive);

    if (!force && activeKeys.length > 0) {
      const allFresh = activeKeys.every(
        (k) => k.lastValidatedAt && nowMs - Date.parse(k.lastValidatedAt) < MODEL_CATALOG_TTL_MS
      );
      if (allFresh && this.discoveredModelsCache.length > 0) {
        return this.listAvailableModels();
      }
    }

    for (const k of activeKeys) {
      const isFresh =
        !force && k.lastValidatedAt && nowMs - Date.parse(k.lastValidatedAt) < MODEL_CATALOG_TTL_MS;
      if (isFresh) continue;
      await this.validateKey(k.id);
    }
    return this.listAvailableModels();
  }

  /**
   * Validates configured primary, alternative, fallback, and per-task override models
   * directly against active Groq API keys, flagging deactivated or unavailable IDs.
   */
  async validateConfiguredModels(
    modelIds?: string[],
    refreshRemote = true
  ): Promise<GroqModelValidationItem[]> {
    if (refreshRemote) {
      await this.refreshAllModels(true);
    }
    const settings = this.repos.getSettings();
    const overrideModels = Object.values(settings.taskModelOverrides ?? {}).filter(
      (m): m is string => Boolean(m && m.trim())
    );
    const targets = Array.from(
      new Set(
        (modelIds && modelIds.length > 0
          ? modelIds
          : [
              settings.modelSimple,
              settings.modelStandard,
              settings.modelComplex,
              settings.preferredAlternativeModel,
              ...settings.fallbackModels,
              ...overrideModels,
            ]
        )
          .map((m) => m.trim())
          .filter(Boolean)
      )
    );

    const activeValidKeys = this.repos.listGroqKeys().filter((k) => k.isActive && k.isValid);
    const allCatalogById = new Map(this.discoveredModelsCache.map((m) => [m.id, m]));

    if (activeValidKeys.length === 0) {
      return targets.map((modelId) => {
        const info = allCatalogById.get(modelId) ?? classifyGroqModel(modelId);
        return {
          modelId,
          available: false,
          active: info.active,
          contextWindow: info.contextWindow,
          tier: info.tier,
          isPaid: Boolean(info.isPaid),
          supportedKeyLabels: [],
          supportedOrgGroups: [],
          reason: 'Nenhuma chave Groq ativa e validada para confirmar disponibilidade na API.',
        };
      });
    }

    return targets.map((modelId) => {
      const supported = activeValidKeys.filter((k) => k.availableModels.includes(modelId));
      const catalogEntry = allCatalogById.get(modelId);
      const info = catalogEntry ?? classifyGroqModel(modelId);
      const limits = this.quotaTracker.resolveLimits('', modelId);
      const isPaid = Boolean(info.isPaid || limits.isPaidModel);

      if (catalogEntry && !catalogEntry.active) {
        return {
          modelId,
          available: false,
          active: false,
          contextWindow: info.contextWindow,
          tier: info.tier,
          isPaid,
          supportedKeyLabels: [],
          supportedOrgGroups: [],
          reason:
            catalogEntry.unavailableReason ??
            'Modelo marcado como inativo/desativado pela API Groq.',
        };
      }

      const supportedOrgs = Array.from(new Set(supported.map((k) => k.orgGroup)));
      return {
        modelId,
        available: supported.length > 0,
        active: supported.length > 0 ? info.active : false,
        contextWindow: info.contextWindow,
        tier: info.tier,
        isPaid,
        supportedKeyLabels: supported.map((k) => k.label),
        supportedOrgGroups: supportedOrgs,
        reason:
          supported.length > 0
            ? null
            : 'Modelo não encontrado na lista /models retornada pelas chaves Groq ativas.',
      };
    });
  }

  // ---- MODEL LIMITS CONFIGURATION ----
  listModelLimits(): GroqModelLimitConfig[] {
    return this.repos.listGroqModelLimits();
  }

  saveModelLimit(input: {
    orgGroup?: string | null;
    projectGroup?: string | null;
    modelId: string;
    tpm: number | null;
    tpd: number | null;
    rpm: number | null;
    rpd: number | null;
    itpm?: number | null;
    otpm?: number | null;
    isPaidModel?: boolean;
  }): GroqModelLimitConfig {
    const saved = this.repos.upsertGroqModelLimit(input);
    this.repos.addLog(
      'info',
      'groq',
      `Limites do modelo "${saved.modelId}" atualizados (${saved.scopeKey}): TPM=${saved.tpm ?? 'auto'}, TPD=${saved.tpd ?? 'auto'}, RPM=${saved.rpm ?? 'auto'}, RPD=${saved.rpd ?? 'auto'}.`
    );
    return saved;
  }

  deleteModelLimit(id: string): void {
    this.repos.deleteGroqModelLimit(id);
  }

  // ---- QUOTAS & CONSOLIDATED DASHBOARD ----
  listQuotas(): GroqQuotaState[] {
    const settings = this.repos.getSettings();
    const trackedModels = Array.from(
      new Set(
        [
          settings.modelSimple,
          settings.modelStandard,
          settings.modelComplex,
          settings.preferredAlternativeModel,
        ].filter(Boolean)
      )
    );
    return this.quotaTracker.listAllEffectiveQuotas(trackedModels);
  }

  getUsageSummary(): GroqUsageSummary {
    return this.repos.getGroqUsageSummary();
  }

  /**
   * Builds the consolidated organization-level and project-level quota dashboard without duplicating
   * shared quotas when multiple API keys belong to the same Groq organization.
   */
  getQuotaDashboard(): GroqQuotaDashboard {
    const keys = this.repos.listGroqKeys();
    const settings = this.repos.getSettings();
    const trackedModels = Array.from(
      new Set(
        [
          settings.modelSimple,
          settings.modelStandard,
          settings.modelComplex,
          settings.preferredAlternativeModel,
        ].filter(Boolean)
      )
    );
    const allQuotas = this.quotaTracker.listAllEffectiveQuotas(trackedModels);
    const usage = this.repos.getGroqUsageSummary();
    const nowMs = this.repos.now().getTime();

    const byOrgMap = new Map<string, GroqApiKeyRecord[]>();
    for (const k of keys) {
      const list = byOrgMap.get(k.orgGroup) ?? [];
      list.push(k);
      byOrgMap.set(k.orgGroup, list);
    }

    const organizations: GroqOrgCapacitySummary[] = Array.from(byOrgMap.entries())
      .map(([orgGroup, orgKeys]) => {
        const projects = Array.from(new Set(orgKeys.map((k) => k.projectGroup || 'default')));
        const activeValid = orgKeys.filter((k) => k.isActive && k.isValid);
        const planTier: GroqPlanTier = orgKeys.some((k) => k.planTier === 'paid') ? 'paid' : 'free';
        const orgSource: GroqOrgSource = orgKeys.some((k) => k.orgSource === 'auto')
          ? 'auto'
          : 'manual';
        const orgQuotas = allQuotas.filter((q) => q.orgGroup === orgGroup);
        const projectQuotas = this.quotaTracker.listProjectQuotas(orgGroup, trackedModels);

        return {
          orgGroup,
          keyCount: orgKeys.length,
          activeValidKeyCount: activeValid.length,
          projects,
          planTier,
          orgSource,
          quotas: orgQuotas,
          projectQuotas,
        };
      })
      .sort((a, b) => a.orgGroup.localeCompare(b.orgGroup));

    // Compute nextRecoveryAt using ONLY blocked dimensions and ONLY eligible (key, model) alternatives
    // applying the exact same eligibility criteria as dispatch (active, valid, billing-authorized,
    // model confirmed on credential, model active in catalog, and paid-model authorization).
    let earliestRecoveryMs: number | null = null;
    const eligibleKeys = keys.filter(
      (k) => k.isActive && k.isValid && this.isKeyAuthorizedForBilling(k, settings.allowPaidCalls)
    );

    for (const org of organizations) {
      for (const pq of org.projectQuotas) {
        if (!pq.recoveryAt) continue;
        const hasEligibleCredentialForModel = eligibleKeys.some(
          (k) =>
            k.orgGroup === pq.orgGroup &&
            (k.projectGroup || 'default') === pq.projectGroup &&
            this.isKeyModelEligible(k, pq.modelId, settings.allowPaidCalls)
        );
        if (!hasEligibleCredentialForModel) continue;

        const ms = Date.parse(pq.recoveryAt);
        if (Number.isFinite(ms) && ms > nowMs) {
          earliestRecoveryMs =
            earliestRecoveryMs === null ? ms : Math.min(earliestRecoveryMs, ms);
        }
      }
    }

    return {
      totalKeys: keys.length,
      activeValidKeys: keys.filter((k) => k.isActive && k.isValid).length,
      distinctOrganizations: organizations.length,
      activeDistinctOrganizations: organizations.filter((o) => o.activeValidKeyCount > 0).length,
      paidCallsAllowed: settings.allowPaidCalls,
      nextRecoveryAt: earliestRecoveryMs ? new Date(earliestRecoveryMs).toISOString() : null,
      organizations,
      usage,
    };
  }

  hasAnyConfiguredKey(): boolean {
    const settings = this.repos.getSettings();
    return this.repos
      .listGroqKeys()
      .some((k) => k.isActive && k.isValid && this.isKeyAuthorizedForBilling(k, settings.allowPaidCalls));
  }

  private isKeyAuthorizedForBilling(key: GroqApiKeyRecord, allowPaidCalls: boolean): boolean {
    if (key.planTier === 'free') return true;
    return allowPaidCalls && key.allowPaidUsage;
  }

  /**
   * Shared eligibility check used identically by both request dispatch and dashboard recovery calculations.
   */
  private isKeyModelEligible(
    key: GroqApiKeyRecord,
    modelId: string,
    allowPaidCalls: boolean
  ): boolean {
    if (!key.isActive || !key.isValid) return false;
    if (!this.isKeyAuthorizedForBilling(key, allowPaidCalls)) return false;
    if (key.availableModels.length === 0 || !key.availableModels.includes(modelId)) return false;
    const modelInfo = this.getModelInfo(modelId);
    if (!modelInfo.active) return false;
    const limits = this.quotaTracker.resolveLimits(key.orgGroup, modelId, key.projectGroup);
    if ((modelInfo.isPaid || limits.isPaidModel) && !allowPaidCalls) return false;
    return true;
  }

  private buildCandidateModels(
    taskType: GroqTaskType,
    complexity: GroqTaskComplexity,
    preferredModel?: string
  ): { primaryModel: string; candidates: string[] } {
    const settings = this.repos.getSettings();
    const profile = GROQ_TASK_PROFILES[taskType];

    const overrideModel = settings.taskModelOverrides?.[taskType]?.trim();
    const slotModel = settings.autoModelSelection
      ? settings[profile.settingSlot]
      : complexity === 'simple'
        ? settings.modelSimple
        : complexity === 'complex'
          ? settings.modelComplex
          : settings.modelStandard;

    const primaryModel = preferredModel?.trim() || overrideModel || slotModel;

    if (!settings.autoFallbackEnabled) {
      return { primaryModel, candidates: [primaryModel].filter(Boolean) };
    }

    const ordered = [
      primaryModel,
      settings.preferredAlternativeModel?.trim(),
      ...settings.fallbackModels,
    ].filter((m): m is string => Boolean(m && m.trim()));

    return {
      primaryModel,
      candidates: Array.from(new Set(ordered)),
    };
  }

  private markModelUnavailableForKey(key: GroqApiKeyRecord, modelId: string, reason: string): void {
    const remaining = key.availableModels.filter((m) => m !== modelId);
    this.repos.updateGroqKeyValidation(key.id, key.isValid, remaining, null);
    const info = this.getModelInfo(modelId);
    this.mergeDiscoveredModels([
      {
        ...info,
        active: false,
        unavailableReason: reason,
        lastCheckedAt: this.repos.now().toISOString(),
      },
    ]);
  }

  /** Monotonic usage sequence per organization / key, used for round-robin tie-breaking. */
  private usageSeq = 0;
  private readonly lastUsedSeqByOrg = new Map<string, number>();
  private readonly lastUsedSeqByKey = new Map<string, number>();

  private markOrgUsed(key: GroqApiKeyRecord): void {
    this.usageSeq += 1;
    this.lastUsedSeqByOrg.set(key.orgGroup, this.usageSeq);
    this.lastUsedSeqByKey.set(key.id, this.usageSeq);
  }

  /** Width of a headroom band: organizations within the same 5% band count as "equal capacity". */
  static readonly HEADROOM_BAND = 0.05;

  /** Maps a headroom score (-1 = cooling down, 0..1 = remaining ratio) to an integer band. */
  static headroomBand(score: number): number {
    if (!Number.isFinite(score)) return score > 0 ? Number.MAX_SAFE_INTEGER : -Number.MAX_SAFE_INTEGER;
    // The tiny epsilon keeps exact band edges (0.95, 0.9 ...) stable against float noise.
    return Math.floor(score / GroqManager.HEADROOM_BAND + 1e-9);
  }

  /**
   * Orders keys for a model. Each key gets a fixed sort tuple, so the ordering is a strict
   * total order (transitive and deterministic, unlike an "|a-b| < epsilon" comparator):
   *   1. headroom band, highest first (organizations with clearly more capacity go first);
   *   2. least recently used organization (round-robin among equal-capacity organizations);
   *   3. least recently used key;
   *   4. raw headroom score, highest first;
   *   5. creation date, then id (stable final tie-break).
   */
  rankKeysForModel(keys: GroqApiKeyRecord[], modelId: string): GroqApiKeyRecord[] {
    const scored = keys.map((k) => {
      const score = this.quotaTracker.computeHeadroomScore(k.orgGroup, modelId, k.projectGroup);
      return {
        key: k,
        score: Number.isNaN(score) ? -1 : score,
        band: GroqManager.headroomBand(Number.isNaN(score) ? -1 : score),
        orgSeq: this.lastUsedSeqByOrg.get(k.orgGroup) ?? 0,
        keySeq: this.lastUsedSeqByKey.get(k.id) ?? 0,
      };
    });
    scored.sort(
      (a, b) =>
        b.band - a.band ||
        a.orgSeq - b.orgSeq ||
        a.keySeq - b.keySeq ||
        b.score - a.score ||
        a.key.createdAt.localeCompare(b.key.createdAt) ||
        a.key.id.localeCompare(b.key.id)
    );
    return scored.map((s) => s.key);
  }

  private describeWaitReason(
    orgGroup: string,
    modelId: string,
    dimensions: string[],
    waitUntilMs: number | null
  ): string {
    const dims = dimensions.length > 0 ? dimensions.join(', ') : 'cota';
    const until =
      waitUntilMs !== null && Number.isFinite(waitUntilMs)
        ? ` até ${new Date(waitUntilMs).toISOString()}`
        : '';
    return `org "${orgGroup}" / ${modelId}: limite ${dims}${until}`;
  }

  /**
   * Executes a chat completion with intelligent model selection, organization-level quota control,
   * pre-flight token reservation & reconciliation, strict paid-call prevention, and automatic failover.
   */
  async complete(params: {
    taskName: string;
    complexity: GroqTaskComplexity;
    taskType?: GroqTaskType;
    preferredModel?: string;
    minCapability?: GroqTaskComplexity;
    messages: GroqChatMessage[];
    temperature?: number;
    maxTokens?: number;
    jsonMode?: boolean;
    /** Only sent to models that support it (gpt-oss). Defaults to 'low' for simple tasks to save tokens. */
    reasoningEffort?: 'low' | 'medium' | 'high';
  }): Promise<GroqExecutionResult> {
    const settings = this.repos.getSettings();
    const taskType = inferTaskType(params.taskName, params.complexity, params.taskType);
    const taskProfile = GROQ_TASK_PROFILES[taskType];
    const minCapability = params.minCapability ?? taskProfile.minCapability;

    const promptConcat = params.messages.map((m) => m.content).join('\n');
    const estimate = estimateTokenBreakdown(promptConcat, params.maxTokens ?? 1000);

    if (estimate.totalTokens > settings.maxTokensPerTask) {
      throw new Error(
        `Consumo estimado (${estimate.totalTokens} tokens) excede o limite configurado por tarefa (${settings.maxTokensPerTask} tokens).`
      );
    }

    const allActiveValidKeys = this.repos.listGroqKeys().filter((k) => k.isActive && k.isValid);
    if (allActiveValidKeys.length === 0) {
      throw new Error(
        'Nenhuma chave Groq ativa e validada. Cadastre e valide ao menos uma chave em APIs & Modelos.'
      );
    }

    const authorizedKeys = allActiveValidKeys.filter((k) =>
      this.isKeyAuthorizedForBilling(k, settings.allowPaidCalls)
    );
    if (authorizedKeys.length === 0) {
      throw new GroqPaidCallsBlockedError(
        'Chamadas pagas estão bloqueadas nas configurações e todas as chaves ativas pertencem a planos pagos. Autorize explicitamente em APIs & Modelos ou cadastre chaves gratuitas.'
      );
    }

    const { primaryModel, candidates } = this.buildCandidateModels(
      taskType,
      params.complexity,
      params.preferredModel
    );

    let earliestResumeMs: number | null = null;
    let lastNonQuotaError: string | null = null;
    let blockedByPaidPolicy = false;
    let skippedInadequateReasons: string[] = [];
    const waitReasons: string[] = [];

    // Track (org, project, model) pairs already evaluated/blocked in this call so we never
    // discard sibling projects of the same org when computing individual recovery times,
    // and track org+model pairs that already hit a live HTTP 429 so we never fire redundant HTTP calls.
    // Individual key auth failures (401/403) must NOT block sibling keys in the same orgGroup.
    const httpRateLimitedOrgModel = new Set<string>();
    const evaluatedBlockedProjectModel = new Set<string>();
    const billingBlockedOrgs = new Set<string>();

    for (const modelId of candidates) {
      const modelInfo = this.getModelInfo(modelId);
      const isPrimary = modelId === primaryModel;

      // Never auto-select an inadequate alternative model (insufficient tier or context window or deactivated)
      // For the primary model explicitly requested, still enforce context window & active status.
      const effectiveMinCapability: GroqTaskComplexity = isPrimary
        ? settings.autoModelSelection
          ? minCapability
          : 'simple'
        : minCapability;

      const capCheck = evaluateModelCapability(modelInfo, estimate.totalTokens, effectiveMinCapability);
      if (!capCheck.adequate) {
        skippedInadequateReasons.push(`${modelId}: ${capCheck.reason}`);
        continue;
      }

      // Filter keys that actually confirmed this model via /models (prevents calling unavailable models like unconfirmed Qwen)
      const supportingKeys = authorizedKeys.filter(
        (k) => k.availableModels.length > 0 && k.availableModels.includes(modelId)
      );
      if (supportingKeys.length === 0) {
        continue;
      }

      // Check paid-model policy per org/project/global limit config
      const eligibleKeys = supportingKeys.filter((k) => {
        if (billingBlockedOrgs.has(k.orgGroup)) {
          blockedByPaidPolicy = true;
          return false;
        }
        if (!this.isKeyModelEligible(k, modelId, settings.allowPaidCalls)) {
          blockedByPaidPolicy = true;
          return false;
        }
        return true;
      });
      if (eligibleKeys.length === 0) {
        continue;
      }

      // Rank candidate keys by organization + project headroom so load spreads naturally across
      // distinct orgs/projects; organizations with (near) equal headroom rotate in round-robin order.
      const rankedKeys = this.rankKeysForModel(eligibleKeys, modelId);

      for (const key of rankedKeys) {
        if (billingBlockedOrgs.has(key.orgGroup)) continue;
        const orgPairKey = `${key.orgGroup}::${modelId}`;
        const projPairKey = `${key.orgGroup}::${key.projectGroup}::${modelId}`;
        if (evaluatedBlockedProjectModel.has(projPairKey)) {
          continue;
        }

        const reservation = this.quotaTracker.tryReserve({
          orgGroup: key.orgGroup,
          projectGroup: key.projectGroup,
          modelId,
          estimate,
        });

        if (!reservation.reserved || !reservation.reservationId) {
          evaluatedBlockedProjectModel.add(projPairKey);
          waitReasons.push(
            this.describeWaitReason(
              key.orgGroup,
              modelId,
              reservation.blockedDimensions ?? (reservation.blockedBy ? [reservation.blockedBy] : []),
              reservation.waitUntilMs
            )
          );
          if (reservation.waitUntilMs !== null) {
            earliestResumeMs =
              earliestResumeMs === null
                ? reservation.waitUntilMs
                : Math.min(earliestResumeMs, reservation.waitUntilMs);
          }
          continue;
        }

        // Safety guard: never fire a second live HTTP call to an org+model that already returned 429 in this turn
        if (httpRateLimitedOrgModel.has(orgPairKey)) {
          this.quotaTracker.releaseReservation(reservation.reservationId);
          evaluatedBlockedProjectModel.add(projPairKey);
          continue;
        }

        const rawKey = this.repos.getDecryptedGroqKey(key.id);
        if (!rawKey) {
          this.quotaTracker.releaseReservation(reservation.reservationId);
          continue;
        }

        // Mark the org/key as used right away so concurrent tasks rotate to the next organization.
        this.markOrgUsed(key);

        let reconciled = false;
        try {
          const response = await this.client.chatCompletion({
            apiKey: rawKey,
            model: modelId,
            messages: params.messages,
            temperature: params.temperature,
            maxTokens: params.maxTokens,
            jsonMode: params.jsonMode,
            reasoningEffort: params.reasoningEffort ?? (params.complexity === 'simple' ? 'low' : undefined),
          });

          const updatedKey = this.applyDetectedIdentity(key.id, response.identity) ?? key;

          this.quotaTracker.reconcileSuccess({
            reservationId: reservation.reservationId,
            keyId: updatedKey.id,
            orgGroup: updatedKey.orgGroup,
            projectGroup: updatedKey.projectGroup,
            modelId,
            taskName: params.taskName,
            taskType,
            promptTokens: response.promptTokens,
            completionTokens: response.completionTokens,
            totalTokens: response.totalTokens,
            statusCode: response.statusCode,
            headers: response.rateLimits,
          });
          reconciled = true;

          return {
            content: response.content,
            modelUsed: modelId,
            keyId: updatedKey.id,
            orgGroup: updatedKey.orgGroup,
            projectGroup: updatedKey.projectGroup,
            taskType,
            promptTokens: response.promptTokens,
            completionTokens: response.completionTokens,
            totalTokens: response.totalTokens,
            usedFallbackModel: modelId !== primaryModel,
          };
        } catch (err) {
          if (err instanceof GroqHttpError) {
            if (err.isRateLimit) {
              httpRateLimitedOrgModel.add(orgPairKey);
              evaluatedBlockedProjectModel.add(projPairKey);
              const recoveryIso = this.quotaTracker.reconcileRateLimitError({
                reservationId: reservation.reservationId,
                keyId: key.id,
                orgGroup: key.orgGroup,
                projectGroup: key.projectGroup,
                modelId,
                taskName: params.taskName,
                taskType,
                statusCode: err.statusCode,
                headers: err.rateLimits,
                dimension: err.rateLimitDimension,
              });
              reconciled = true;
              waitReasons.push(
                this.describeWaitReason(
                  key.orgGroup,
                  modelId,
                  [`429 ${err.rateLimitDimension}`],
                  Date.parse(recoveryIso)
                )
              );
              const recMs = Date.parse(recoveryIso);
              if (Number.isFinite(recMs)) {
                earliestResumeMs =
                  earliestResumeMs === null ? recMs : Math.min(earliestResumeMs, recMs);
              }
              this.repos.addLog(
                'warn',
                'groq',
                `Rate limit (${err.rateLimitDimension}) na org "${key.orgGroup}" / modelo "${modelId}". Alternando para próxima opção disponível.`,
                { details: { recoveryAt: recoveryIso, dimension: err.rateLimitDimension } }
              );
              continue;
            }

            this.quotaTracker.releaseReservation(reservation.reservationId);
            reconciled = true;

            this.repos.recordGroqUsage({
              keyId: key.id,
              orgGroup: key.orgGroup,
              projectGroup: key.projectGroup,
              modelId,
              taskName: params.taskName,
              taskType,
              promptTokens: 0,
              completionTokens: 0,
              totalTokens: 0,
              statusCode: err.statusCode,
            });

            if (err.isBillingOrPaidError) {
              blockedByPaidPolicy = true;
              billingBlockedOrgs.add(key.orgGroup);
              evaluatedBlockedProjectModel.add(projPairKey);
              this.repos.addLog(
                'warn',
                'groq',
                `Chamada bloqueada por política de cobrança/plano pago na org "${key.orgGroup}" (${err.rawErrorCode ?? err.statusCode}). Nenhuma ação paga será executada sem autorização.`
              );
              continue;
            }

            if (err.isModelUnavailableError) {
              this.markModelUnavailableForKey(key, modelId, err.message);
              this.repos.addLog(
                'warn',
                'groq',
                `Modelo "${modelId}" indisponível/desativado na chave "${key.label}". Removido da seleção automática.`
              );
              continue;
            }

            if (err.isAuthError) {
              this.repos.updateGroqKeyValidation(key.id, false, key.availableModels, err.message);
              this.repos.addLog(
                'error',
                'groq',
                `Chave "${key.label}" falhou na autenticação (${err.statusCode}) e foi marcada como inválida; tentando outra credencial.`
              );
              lastNonQuotaError = err.message;
              continue;
            }

            lastNonQuotaError = err.message;
            continue;
          }

          lastNonQuotaError = err instanceof Error ? err.message : String(err);
        } finally {
          if (!reconciled) {
            this.quotaTracker.releaseReservation(reservation.reservationId);
          }
        }
      }
    }

    if (earliestResumeMs !== null) {
      const resumeIso = new Date(earliestResumeMs).toISOString();
      const uniqueReasons = Array.from(new Set(waitReasons));
      const orgCount = new Set(authorizedKeys.map((k) => k.orgGroup)).size;
      this.repos.addLog(
        'warn',
        'groq',
        `Tarefa "${params.taskName}" aguardando cota: todas as ${orgCount} organização(ões) e modelos alternativos autorizados estão no limite. Retomada prevista para ${resumeIso}.`,
        { details: { resumeAt: resumeIso, reasons: uniqueReasons.slice(0, 40) } }
      );
      throw new GroqQuotaExhaustedError(
        `Todas as cotas Groq disponíveis (${orgCount} organização(ões), modelos alternativos incluídos) foram temporariamente esgotadas. Retomada prevista para ${resumeIso}.`,
        resumeIso,
        uniqueReasons
      );
    }

    if (blockedByPaidPolicy) {
      throw new GroqPaidCallsBlockedError(
        'Os modelos ou credenciais elegíveis exigem chamadas pagas, que estão bloqueadas nas configurações. Autorize explicitamente em APIs & Modelos se desejar usá-los.'
      );
    }

    if (skippedInadequateReasons.length > 0 && !lastNonQuotaError) {
      throw new Error(
        `Nenhum modelo disponível atende aos requisitos de capacidade/contexto da tarefa (${skippedInadequateReasons.join('; ')}).`
      );
    }

    throw new Error(
      lastNonQuotaError ??
        `Nenhum dos modelos configurados (${candidates.join(', ')}) está disponível nas chaves Groq ativas.`
    );
  }
}
