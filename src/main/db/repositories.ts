import crypto from 'node:crypto';
import type {
  ActivityLogRecord,
  ApplicationEvidence,
  ApplicationRecord,
  ApplicationStatus,
  AppSettings,
  CompatibilityAnalysis,
  DashboardMetrics,
  GroqApiKeyRecord,
  GroqMetricSource,
  GroqModelInfo,
  GroqModelLimitConfig,
  GroqOrgSource,
  GroqPlanTier,
  GroqQuotaState,
  GroqTaskComplexity,
  GroqTaskType,
  GroqUsageSummary,
  InterventionReason,
  InterventionRecord,
  JobRecord,
  JobStatus,
  LogLevel,
  OperationMode,
  PlatformConfig,
  PlatformId,
  ProfessionalProfile,
  QaMemoryItem,
  TaskRecord,
  TaskStatus,
  TaskType,
} from '../../shared/types';
import { getLocalDateKey, getNextLocalDayStartIso } from '../../shared/date';
import { maskApiKey, redactSecrets } from '../../shared/security';
import { computeProfileApprovalHash } from '../apply/approvalGuard';
import type { SecretProvider } from '../security/secretStore';
import type { SqliteDatabase } from './database';

export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'system',
  operationMode: 'assisted',
  minCompatibilityScore: 70,
  searchIntervalMinutes: 60,
  maxJobsAnalyzedPerRun: 25,
  maxApplicationsPerDay: 10,
  maxConcurrentTasks: 2,
  maxTokensPerTask: 8000,
  minimizeToTray: true,
  notificationsEnabled: true,
  headlessBrowser: true,
  modelSimple: 'openai/gpt-oss-20b',
  modelStandard: 'openai/gpt-oss-20b',
  modelComplex: 'openai/gpt-oss-120b',
  preferredAlternativeModel: 'qwen/qwen3.8-27b',
  fallbackModels: ['qwen/qwen3.8-27b', 'openai/gpt-oss-20b', 'openai/gpt-oss-120b'],
  taskModelOverrides: {},
  autoModelSelection: true,
  autoFallbackEnabled: true,
  autoResumeAfterQuota: true,
  allowPaidCalls: false,
};

export const DEFAULT_PLATFORMS: PlatformConfig[] = [
  {
    id: 'greenhouse',
    name: 'Greenhouse (API Oficial Pública)',
    enabled: true,
    allowAutonomous: false,
    capabilityStatus: 'active',
    notes: 'API pública oficial por empresa (sem autenticação) e formulários web padronizados compatíveis com candidatura assistida/autônoma.',
    targets: ['gitlab', 'datadog', 'cloudflare', 'brex'],
    maxResultsPerRun: 30,
  },
  {
    id: 'lever',
    name: 'Lever (API Oficial Pública)',
    enabled: true,
    allowAutonomous: false,
    capabilityStatus: 'active',
    notes: 'API pública oficial de vagas e formulários HTML acessíveis compatíveis com candidatura assistida/autônoma.',
    targets: ['palantir', 'netflix'],
    maxResultsPerRun: 25,
  },
  {
    id: 'ashby',
    name: 'Ashby (API Oficial Pública)',
    enabled: true,
    allowAutonomous: false,
    capabilityStatus: 'active',
    notes: 'API pública oficial de quadros de vagas de empresas de tecnologia.',
    targets: ['linear', 'notion'],
    maxResultsPerRun: 20,
  },
  {
    id: 'vagas',
    name: 'Vagas.com.br',
    enabled: true,
    allowAutonomous: false,
    capabilityStatus: 'assisted_only',
    notes: 'Busca pública no portal brasileiro. Candidatura requer sessão autenticada do candidato (modo assistido).',
    targets: [],
    maxResultsPerRun: 25,
  },
  {
    id: 'remotive',
    name: 'Remotive (Vagas Remotas)',
    enabled: true,
    allowAutonomous: false,
    capabilityStatus: 'active',
    notes: 'API pública oficial de oportunidades remotas internacionais e LATAM.',
    targets: [],
    maxResultsPerRun: 25,
  },
  {
    id: 'arbeitnow',
    name: 'Arbeitnow (API Pública)',
    enabled: false,
    allowAutonomous: false,
    capabilityStatus: 'active',
    notes: 'API pública aberta de vagas remotas e europeias.',
    targets: [],
    maxResultsPerRun: 20,
  },
  {
    id: 'gupy',
    name: 'Gupy (Páginas Corporativas *.gupy.io)',
    enabled: true,
    allowAutonomous: false,
    capabilityStatus: 'assisted_only',
    notes: 'O antigo portal público global retornou HTTP 404 na verificação técnica. O adaptador lê páginas públicas corporativas (*.gupy.io) ou API oficial v2 com token. Candidatura em modo assistido devido a login/reCAPTCHA.',
    targets: ['gupy'],
    maxResultsPerRun: 25,
  },
  {
    id: 'corporate',
    name: 'Páginas Corporativas (JSON-LD)',
    enabled: false,
    allowAutonomous: false,
    capabilityStatus: 'assisted_only',
    notes: 'Lê vagas estruturadas Schema.org JobPosting em URLs corporativas informadas pelo usuário.',
    targets: [],
    maxResultsPerRun: 20,
  },
  {
    id: 'linkedin',
    name: 'LinkedIn',
    enabled: false,
    allowAutonomous: false,
    capabilityStatus: 'restricted',
    notes: 'Restrito por termos de uso e controles anti-automação. Mantido apenas para acompanhamento manual/assistido com ação direta do usuário.',
    targets: [],
    maxResultsPerRun: 10,
  },
  {
    id: 'indeed',
    name: 'Indeed',
    enabled: false,
    allowAutonomous: false,
    capabilityStatus: 'restricted',
    notes: 'API pública de busca restrita a parceiros e proteção Cloudflare ativa. Não contornamos mecanismos anti-bot.',
    targets: [],
    maxResultsPerRun: 10,
  },
  {
    id: 'glassdoor',
    name: 'Glassdoor',
    enabled: false,
    allowAutonomous: false,
    capabilityStatus: 'restricted',
    notes: 'Exige login e possui bloqueios anti-bot. Integração automatizada adiada até haver fonte autorizada.',
    targets: [],
    maxResultsPerRun: 10,
  },
];

export function createEmptyProfile(): ProfessionalProfile {
  return {
    id: 'primary',
    fullName: '',
    email: '',
    phone: '',
    location: 'Brasil',
    linkedinUrl: '',
    portfolioUrl: '',
    githubUrl: '',
    headline: '',
    summary: '',
    seniority: 'mid',
    yearsOfExperience: 0,
    skills: [],
    experiences: [],
    education: [],
    languages: [{ language: 'Português', level: 'native' }],
    certifications: [],
    projects: [],
    desiredRoles: [],
    desiredSalaryMin: null,
    desiredSalaryCurrency: 'BRL',
    desiredLocations: ['Brasil', 'Remoto'],
    workModes: ['remote', 'hybrid'],
    contractTypes: ['clt', 'pj'],
    availability: 'Imediata',
    targetCompanies: [],
    excludedCompanies: [],
    excludedKeywords: [],
    mandatoryKeywords: [],
    resumeFilePath: null,
    resumeFileName: null,
    resumeRawText: '',
    updatedAt: new Date().toISOString(),
  };
}

export function normalizeQuestion(q: string): string {
  return q
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export class AppRepositories {
  constructor(
    private readonly db: SqliteDatabase,
    private readonly secrets: SecretProvider,
    private readonly nowProvider: () => Date = () => new Date()
  ) {
    this.ensureDefaults();
  }

  now(): Date {
    return this.nowProvider();
  }

  private ensureDefaults(): void {
    const existingSettings = this.db.get<{ value_json: string }>(
      'SELECT value_json FROM app_settings WHERE key = ?',
      ['main']
    );
    if (!existingSettings) {
      this.db.run(
        'INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)',
        ['main', JSON.stringify(DEFAULT_SETTINGS), new Date().toISOString()]
      );
    }

    for (const p of DEFAULT_PLATFORMS) {
      const exists = this.db.get<{ id: string }>('SELECT id FROM platform_configs WHERE id = ?', [
        p.id,
      ]);
      if (!exists) {
        this.db.run(
          'INSERT INTO platform_configs (id, config_json, encrypted_token, updated_at) VALUES (?, ?, NULL, ?)',
          [p.id, JSON.stringify(p), new Date().toISOString()]
        );
      }
    }
  }

  // ---- PROFILE ----
  getProfile(): ProfessionalProfile {
    const row = this.db.get<{ data_json: string }>('SELECT data_json FROM profile WHERE id = ?', [
      'primary',
    ]);
    if (!row) return createEmptyProfile();
    return { ...createEmptyProfile(), ...JSON.parse(row.data_json) };
  }

  saveProfile(profile: Partial<ProfessionalProfile>): ProfessionalProfile {
    const current = this.getProfile();
    const prevHash = computeProfileApprovalHash(current);
    const merged: ProfessionalProfile = {
      ...current,
      ...profile,
      id: 'primary',
      updatedAt: this.nowProvider().toISOString(),
    };
    const nextHash = computeProfileApprovalHash(merged);

    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO profile (id, data_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at`,
        ['primary', JSON.stringify(merged), merged.updatedAt]
      );
      if (prevHash !== nextHash) {
        this.invalidateStaleApprovalsForProfileChange(nextHash);
      }
    });
    return merged;
  }

  invalidateStaleApprovalsForProfileChange(currentProfileHash: string): number {
    const stale = this.db.all<{ id: string; job_id: string }>(
      `SELECT id, job_id FROM applications
       WHERE status = 'awaiting_approval'
         AND (approval_profile_hash IS NULL OR approval_profile_hash != ?)`,
      [currentProfileHash]
    );
    if (stale.length === 0) return 0;
    const now = this.nowProvider().toISOString();
    const msg =
      'Aprovação invalidada automaticamente: o perfil profissional foi alterado após a preparação. Prepare a candidatura novamente para revisar.';
    for (const row of stale) {
      this.db.run(
        `UPDATE applications
         SET status = 'cancelled',
             approval_token = NULL,
             error_message = ?,
             updated_at = ?
         WHERE id = ? AND status = 'awaiting_approval'`,
        [msg, now, row.id]
      );
      this.db.run(`UPDATE jobs SET status = 'analyzed' WHERE id = ? AND status = 'awaiting_approval'`, [
        row.job_id,
      ]);
    }
    return stale.length;
  }

  // ---- SETTINGS ----
  getSettings(): AppSettings {
    const row = this.db.get<{ value_json: string }>(
      'SELECT value_json FROM app_settings WHERE key = ?',
      ['main']
    );
    if (!row) return { ...DEFAULT_SETTINGS };
    return { ...DEFAULT_SETTINGS, ...JSON.parse(row.value_json) };
  }

  saveSettings(patch: Partial<AppSettings>): AppSettings {
    const merged: AppSettings = { ...this.getSettings(), ...patch };
    this.db.run(
      `INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      ['main', JSON.stringify(merged), new Date().toISOString()]
    );
    return merged;
  }

  /** Small internal key/value flags (one-time data upgrades, etc.). Never exposed to the renderer. */
  getMetaFlag(key: string): string | null {
    const row = this.db.get<{ value_json: string }>(
      'SELECT value_json FROM app_settings WHERE key = ?',
      [`meta:${key}`]
    );
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.value_json);
      return typeof parsed === 'string' ? parsed : JSON.stringify(parsed);
    } catch {
      return row.value_json;
    }
  }

  setMetaFlag(key: string, value: string): void {
    this.db.run(
      `INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      [`meta:${key}`, JSON.stringify(value), this.nowProvider().toISOString()]
    );
  }

  // ---- PLATFORMS ----
  listPlatforms(): PlatformConfig[] {
    const rows = this.db.all<{ config_json: string; encrypted_token: string | null }>(
      'SELECT config_json, encrypted_token FROM platform_configs ORDER BY id ASC'
    );
    const order = DEFAULT_PLATFORMS.map((p) => p.id);
    return rows
      .map((r) => {
        const cfg = JSON.parse(r.config_json) as PlatformConfig;
        return { ...cfg, hasAuthToken: Boolean(r.encrypted_token) };
      })
      .sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  }

  getPlatform(id: PlatformId): { config: PlatformConfig; authToken: string | null } | null {
    const row = this.db.get<{ config_json: string; encrypted_token: string | null }>(
      'SELECT config_json, encrypted_token FROM platform_configs WHERE id = ?',
      [id]
    );
    if (!row) return null;
    const cfg = JSON.parse(row.config_json) as PlatformConfig;
    let authToken: string | null = null;
    if (row.encrypted_token) {
      try {
        authToken = this.secrets.decrypt(row.encrypted_token);
      } catch {
        authToken = null;
      }
    }
    return { config: { ...cfg, hasAuthToken: Boolean(row.encrypted_token) }, authToken };
  }

  savePlatform(
    id: PlatformId,
    patch: Partial<PlatformConfig>,
    authToken?: string
  ): PlatformConfig {
    const existing = this.getPlatform(id);
    if (!existing) throw new Error(`Plataforma desconhecida: ${id}`);
    const updated: PlatformConfig = {
      ...existing.config,
      ...patch,
      id,
    };
    delete updated.hasAuthToken;
    const now = new Date().toISOString();
    if (authToken !== undefined) {
      const enc = authToken.trim() ? this.secrets.encrypt(authToken.trim()) : null;
      this.db.run(
        'UPDATE platform_configs SET config_json = ?, encrypted_token = ?, updated_at = ? WHERE id = ?',
        [JSON.stringify(updated), enc, now, id]
      );
    } else {
      this.db.run('UPDATE platform_configs SET config_json = ?, updated_at = ? WHERE id = ?', [
        JSON.stringify(updated),
        now,
        id,
      ]);
    }
    return this.getPlatform(id)!.config;
  }

  // ---- GROQ KEYS, QUOTAS, LIMITS, CATALOG & USAGE ----
  addGroqKey(
    label: string,
    orgGroup: string,
    rawApiKey: string,
    options?: {
      projectGroup?: string;
      orgSource?: GroqOrgSource;
      planTier?: GroqPlanTier;
      allowPaidUsage?: boolean;
    }
  ): GroqApiKeyRecord {
    const id = crypto.randomUUID();
    const encrypted = this.secrets.encrypt(rawApiKey.trim());
    const masked = maskApiKey(rawApiKey);
    const now = this.nowProvider().toISOString();
    const projectGroup = options?.projectGroup?.trim() || 'default';
    const orgSource: GroqOrgSource = options?.orgSource ?? 'manual';
    const planTier: GroqPlanTier = options?.planTier ?? 'free';
    const allowPaidUsage = options?.allowPaidUsage ? 1 : 0;

    this.db.run(
      `INSERT INTO groq_keys (
        id, label, org_group, project_group, org_source, plan_tier, allow_paid_usage,
        encrypted_key, masked_key, is_active, is_valid, available_models_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, '[]', ?)`,
      [
        id,
        label.trim(),
        orgGroup.trim() || 'default',
        projectGroup,
        orgSource,
        planTier,
        allowPaidUsage,
        encrypted,
        masked,
        now,
      ]
    );
    return this.getGroqKeyById(id)!;
  }

  updateGroqKeyMeta(
    id: string,
    patch: {
      label?: string;
      orgGroup?: string;
      projectGroup?: string;
      orgSource?: GroqOrgSource;
      planTier?: GroqPlanTier;
      allowPaidUsage?: boolean;
    }
  ): GroqApiKeyRecord | null {
    const existing = this.getGroqKeyById(id);
    if (!existing) return null;
    const nextLabel = patch.label !== undefined ? patch.label.trim() || existing.label : existing.label;
    const nextOrg =
      patch.orgGroup !== undefined ? patch.orgGroup.trim() || 'default' : existing.orgGroup;
    const nextProj =
      patch.projectGroup !== undefined
        ? patch.projectGroup.trim() || 'default'
        : existing.projectGroup;
    const nextOrgSource = patch.orgSource ?? existing.orgSource;
    const nextPlanTier = patch.planTier ?? existing.planTier;
    const nextAllowPaid =
      patch.allowPaidUsage !== undefined ? patch.allowPaidUsage : existing.allowPaidUsage;

    this.db.run(
      `UPDATE groq_keys
       SET label = ?, org_group = ?, project_group = ?, org_source = ?, plan_tier = ?, allow_paid_usage = ?
       WHERE id = ?`,
      [nextLabel, nextOrg, nextProj, nextOrgSource, nextPlanTier, nextAllowPaid ? 1 : 0, id]
    );
    return this.getGroqKeyById(id);
  }

  /** Re-attributes the usage history of a key to the organization it now belongs to. */
  reassignGroqUsageOrg(keyId: string, orgGroup: string): void {
    this.db.run('UPDATE groq_usage SET org_group = ? WHERE key_id = ?', [orgGroup, keyId]);
  }

  /**
   * Drops persisted quota snapshots of an organization when no key belongs to it anymore
   * (snapshots of a mixed/legacy group are not reliable for any single organization).
   */
  clearGroqQuotaSnapshots(orgGroup: string): void {
    const stillUsed = this.db.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM groq_keys WHERE org_group = ?',
      [orgGroup]
    );
    if ((stillUsed?.n ?? 0) > 0) return;
    this.db.run('DELETE FROM groq_quotas WHERE org_group = ?', [orgGroup]);
  }

  listGroqKeys(): GroqApiKeyRecord[] {
    const rows = this.db.all<{
      id: string;
      label: string;
      org_group: string;
      project_group: string | null;
      org_source: string | null;
      plan_tier: string | null;
      allow_paid_usage: number | null;
      masked_key: string;
      is_active: number;
      is_valid: number;
      last_validated_at: string | null;
      last_error: string | null;
      available_models_json: string;
      created_at: string;
    }>(
      `SELECT id, label, org_group, project_group, org_source, plan_tier, allow_paid_usage,
              masked_key, is_active, is_valid, last_validated_at, last_error, available_models_json, created_at
       FROM groq_keys ORDER BY created_at ASC`
    );

    return rows.map((r) => ({
      id: r.id,
      label: r.label,
      orgGroup: r.org_group,
      projectGroup: r.project_group || 'default',
      orgSource: (r.org_source === 'auto' ? 'auto' : 'manual') as GroqOrgSource,
      planTier: (r.plan_tier === 'paid' ? 'paid' : 'free') as GroqPlanTier,
      allowPaidUsage: Number(r.allow_paid_usage ?? 0) === 1,
      maskedKey: r.masked_key,
      isActive: r.is_active === 1,
      isValid: r.is_valid === 1,
      lastValidatedAt: r.last_validated_at,
      lastError: r.last_error,
      availableModels: JSON.parse(r.available_models_json || '[]') as string[],
      createdAt: r.created_at,
    }));
  }

  getGroqKeyById(id: string): GroqApiKeyRecord | null {
    return this.listGroqKeys().find((k) => k.id === id) ?? null;
  }

  getDecryptedGroqKey(id: string): string | null {
    const row = this.db.get<{ encrypted_key: string }>(
      'SELECT encrypted_key FROM groq_keys WHERE id = ?',
      [id]
    );
    if (!row) return null;
    return this.secrets.decrypt(row.encrypted_key);
  }

  updateGroqKeyValidation(
    id: string,
    isValid: boolean,
    availableModels: string[],
    lastError: string | null
  ): void {
    this.db.run(
      `UPDATE groq_keys SET is_valid = ?, available_models_json = ?, last_validated_at = ?, last_error = ? WHERE id = ?`,
      [
        isValid ? 1 : 0,
        JSON.stringify(availableModels),
        this.nowProvider().toISOString(),
        lastError ? redactSecrets(lastError) : null,
        id,
      ]
    );
  }

  toggleGroqKey(id: string, isActive: boolean): void {
    this.db.run('UPDATE groq_keys SET is_active = ? WHERE id = ?', [isActive ? 1 : 0, id]);
  }

  deleteGroqKey(id: string): void {
    this.db.run('DELETE FROM groq_keys WHERE id = ?', [id]);
  }

  upsertGroqQuota(state: {
    orgGroup: string;
    modelId: string;
    limitRequests: number | null;
    remainingRequests: number | null;
    resetRequestsAt: string | null;
    rpdSource?: GroqMetricSource;
    rpdUnreconciledRequests?: number;
    limitTokens: number | null;
    remainingTokens: number | null;
    resetTokensAt: string | null;
    tpmSource?: GroqMetricSource;
    tpmUnreconciledTokens?: number;
    cooldownUntil: string | null;
    lastRateLimitDimension?: string | null;
    updatedAt: string;
    replaceExact?: boolean;
  }): void {
    if (state.replaceExact) {
      this.db.run(
        `INSERT INTO groq_quotas (
          org_group, model_id, limit_requests, remaining_requests, reset_requests_at, rpd_source,
          rpd_unreconciled_requests, limit_tokens, remaining_tokens, reset_tokens_at, tpm_source,
          tpm_unreconciled_tokens, cooldown_until, last_rate_limit_dimension, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(org_group, model_id) DO UPDATE SET
          limit_requests = excluded.limit_requests,
          remaining_requests = excluded.remaining_requests,
          reset_requests_at = excluded.reset_requests_at,
          rpd_source = excluded.rpd_source,
          rpd_unreconciled_requests = excluded.rpd_unreconciled_requests,
          limit_tokens = excluded.limit_tokens,
          remaining_tokens = excluded.remaining_tokens,
          reset_tokens_at = excluded.reset_tokens_at,
          tpm_source = excluded.tpm_source,
          tpm_unreconciled_tokens = excluded.tpm_unreconciled_tokens,
          cooldown_until = excluded.cooldown_until,
          last_rate_limit_dimension = excluded.last_rate_limit_dimension,
          updated_at = excluded.updated_at`,
        [
          state.orgGroup,
          state.modelId,
          state.limitRequests,
          state.remainingRequests,
          state.resetRequestsAt,
          state.rpdSource ?? 'estimated',
          state.rpdUnreconciledRequests ?? 0,
          state.limitTokens,
          state.remainingTokens,
          state.resetTokensAt,
          state.tpmSource ?? 'estimated',
          state.tpmUnreconciledTokens ?? 0,
          state.cooldownUntil,
          state.lastRateLimitDimension ?? null,
          state.updatedAt,
        ]
      );
      return;
    }

    this.db.run(
      `INSERT INTO groq_quotas (
        org_group, model_id, limit_requests, remaining_requests, reset_requests_at, rpd_source,
        rpd_unreconciled_requests, limit_tokens, remaining_tokens, reset_tokens_at, tpm_source,
        tpm_unreconciled_tokens, cooldown_until, last_rate_limit_dimension, updated_at
      ) VALUES (?, ?, ?, ?, ?, COALESCE(?, 'estimated'), ?, ?, ?, ?, COALESCE(?, 'estimated'), ?, ?, ?, ?)
      ON CONFLICT(org_group, model_id) DO UPDATE SET
        limit_requests = COALESCE(excluded.limit_requests, groq_quotas.limit_requests),
        remaining_requests = COALESCE(excluded.remaining_requests, groq_quotas.remaining_requests),
        reset_requests_at = COALESCE(excluded.reset_requests_at, groq_quotas.reset_requests_at),
        rpd_source = COALESCE(?, groq_quotas.rpd_source),
        rpd_unreconciled_requests = COALESCE(?, groq_quotas.rpd_unreconciled_requests),
        limit_tokens = COALESCE(excluded.limit_tokens, groq_quotas.limit_tokens),
        remaining_tokens = COALESCE(excluded.remaining_tokens, groq_quotas.remaining_tokens),
        reset_tokens_at = COALESCE(excluded.reset_tokens_at, groq_quotas.reset_tokens_at),
        tpm_source = COALESCE(?, groq_quotas.tpm_source),
        tpm_unreconciled_tokens = COALESCE(?, groq_quotas.tpm_unreconciled_tokens),
        cooldown_until = excluded.cooldown_until,
        last_rate_limit_dimension = COALESCE(excluded.last_rate_limit_dimension, groq_quotas.last_rate_limit_dimension),
        updated_at = excluded.updated_at`,
      [
        state.orgGroup,
        state.modelId,
        state.limitRequests,
        state.remainingRequests,
        state.resetRequestsAt,
        state.rpdSource ?? null,
        state.rpdUnreconciledRequests ?? 0,
        state.limitTokens,
        state.remainingTokens,
        state.resetTokensAt,
        state.tpmSource ?? null,
        state.tpmUnreconciledTokens ?? 0,
        state.cooldownUntil,
        state.lastRateLimitDimension ?? null,
        state.updatedAt,
        state.rpdSource ?? null,
        state.rpdUnreconciledRequests ?? null,
        state.tpmSource ?? null,
        state.tpmUnreconciledTokens ?? null,
      ]
    );
  }

  getRawGroqQuota(orgGroup: string, modelId: string): {
    orgGroup: string;
    modelId: string;
    limitRequests: number | null;
    remainingRequests: number | null;
    resetRequestsAt: string | null;
    rpdSource: GroqMetricSource;
    rpdUnreconciledRequests: number;
    limitTokens: number | null;
    remainingTokens: number | null;
    resetTokensAt: string | null;
    tpmSource: GroqMetricSource;
    tpmUnreconciledTokens: number;
    cooldownUntil: string | null;
    lastRateLimitDimension: string | null;
    updatedAt: string;
  } | null {
    const r = this.db.get<{
      org_group: string;
      model_id: string;
      limit_requests: number | null;
      remaining_requests: number | null;
      reset_requests_at: string | null;
      rpd_source: string | null;
      rpd_unreconciled_requests: number | null;
      limit_tokens: number | null;
      remaining_tokens: number | null;
      reset_tokens_at: string | null;
      tpm_source: string | null;
      tpm_unreconciled_tokens: number | null;
      cooldown_until: string | null;
      last_rate_limit_dimension: string | null;
      updated_at: string;
    }>('SELECT * FROM groq_quotas WHERE org_group = ? AND model_id = ?', [orgGroup, modelId]);
    if (!r) return null;
    return {
      orgGroup: r.org_group,
      modelId: r.model_id,
      limitRequests: r.limit_requests,
      remainingRequests: r.remaining_requests,
      resetRequestsAt: r.reset_requests_at,
      rpdSource: (r.rpd_source === 'confirmed' ? 'confirmed' : 'estimated') as GroqMetricSource,
      rpdUnreconciledRequests: Number(r.rpd_unreconciled_requests ?? 0),
      limitTokens: r.limit_tokens,
      remainingTokens: r.remaining_tokens,
      resetTokensAt: r.reset_tokens_at,
      tpmSource: (r.tpm_source === 'confirmed' ? 'confirmed' : 'estimated') as GroqMetricSource,
      tpmUnreconciledTokens: Number(r.tpm_unreconciled_tokens ?? 0),
      cooldownUntil: r.cooldown_until,
      lastRateLimitDimension: r.last_rate_limit_dimension ?? null,
      updatedAt: r.updated_at,
    };
  }

  listRawGroqQuotas(): Array<{
    orgGroup: string;
    modelId: string;
    limitRequests: number | null;
    remainingRequests: number | null;
    resetRequestsAt: string | null;
    rpdSource: GroqMetricSource;
    rpdUnreconciledRequests: number;
    limitTokens: number | null;
    remainingTokens: number | null;
    resetTokensAt: string | null;
    tpmSource: GroqMetricSource;
    tpmUnreconciledTokens: number;
    cooldownUntil: string | null;
    lastRateLimitDimension: string | null;
    updatedAt: string;
  }> {
    const rows = this.db.all<{
      org_group: string;
      model_id: string;
      limit_requests: number | null;
      remaining_requests: number | null;
      reset_requests_at: string | null;
      rpd_source: string | null;
      rpd_unreconciled_requests: number | null;
      limit_tokens: number | null;
      remaining_tokens: number | null;
      reset_tokens_at: string | null;
      tpm_source: string | null;
      tpm_unreconciled_tokens: number | null;
      cooldown_until: string | null;
      last_rate_limit_dimension: string | null;
      updated_at: string;
    }>('SELECT * FROM groq_quotas ORDER BY updated_at DESC');

    return rows.map((r) => ({
      orgGroup: r.org_group,
      modelId: r.model_id,
      limitRequests: r.limit_requests,
      remainingRequests: r.remaining_requests,
      resetRequestsAt: r.reset_requests_at,
      rpdSource: (r.rpd_source === 'confirmed' ? 'confirmed' : 'estimated') as GroqMetricSource,
      rpdUnreconciledRequests: Number(r.rpd_unreconciled_requests ?? 0),
      limitTokens: r.limit_tokens,
      remainingTokens: r.remaining_tokens,
      resetTokensAt: r.reset_tokens_at,
      tpmSource: (r.tpm_source === 'confirmed' ? 'confirmed' : 'estimated') as GroqMetricSource,
      tpmUnreconciledTokens: Number(r.tpm_unreconciled_tokens ?? 0),
      cooldownUntil: r.cooldown_until,
      lastRateLimitDimension: r.last_rate_limit_dimension ?? null,
      updatedAt: r.updated_at,
    }));
  }

  listGroqQuotas(): GroqQuotaState[] {
    return this.listRawGroqQuotas().map((r) => ({
      ...r,
      limitTpd: null,
      usedTpd: 0,
      remainingTpd: null,
      resetTpdAt: null,
      tpdSource: 'estimated',
      limitRpm: null,
      usedRpm: 0,
      remainingRpm: null,
      resetRpmAt: null,
      rpmSource: 'estimated',
      limitItpm: null,
      usedItpm: 0,
      remainingItpm: null,
      itpmSource: 'estimated',
      limitOtpm: null,
      usedOtpm: 0,
      remainingOtpm: null,
      otpmSource: 'estimated',
      reservedRequests: 0,
      reservedTokens: 0,
      reservedInputTokens: 0,
      reservedOutputTokens: 0,
      blockedDimensions: [],
      recoveryAt: null,
    }));
  }

  // ---- GROQ MODEL LIMITS ----
  listGroqModelLimits(): GroqModelLimitConfig[] {
    const rows = this.db.all<{
      id: string;
      scope_key: string;
      org_group: string | null;
      project_group: string | null;
      model_id: string;
      tpm: number | null;
      tpd: number | null;
      rpm: number | null;
      rpd: number | null;
      itpm: number | null;
      otpm: number | null;
      is_paid_model: number;
      updated_at: string;
    }>('SELECT * FROM groq_model_limits ORDER BY scope_key ASC, model_id ASC');

    return rows.map((r) => ({
      id: r.id,
      scopeKey: r.scope_key,
      orgGroup: r.org_group,
      projectGroup: r.project_group,
      modelId: r.model_id,
      tpm: r.tpm,
      tpd: r.tpd,
      rpm: r.rpm,
      rpd: r.rpd,
      itpm: r.itpm,
      otpm: r.otpm,
      isPaidModel: Number(r.is_paid_model) === 1,
      updatedAt: r.updated_at,
    }));
  }

  upsertGroqModelLimit(input: {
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
    const org = input.orgGroup?.trim() || null;
    const proj = org && input.projectGroup?.trim() ? input.projectGroup.trim() : null;
    const scopeKey = org ? (proj ? `org:${org}:proj:${proj}` : `org:${org}`) : 'global';
    const modelId = input.modelId.trim();
    const now = this.nowProvider().toISOString();
    const id = crypto.randomUUID();

    this.db.run(
      `INSERT INTO groq_model_limits (
        id, scope_key, org_group, project_group, model_id,
        tpm, tpd, rpm, rpd, itpm, otpm, is_paid_model, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope_key, model_id) DO UPDATE SET
        org_group = excluded.org_group,
        project_group = excluded.project_group,
        tpm = excluded.tpm,
        tpd = excluded.tpd,
        rpm = excluded.rpm,
        rpd = excluded.rpd,
        itpm = excluded.itpm,
        otpm = excluded.otpm,
        is_paid_model = excluded.is_paid_model,
        updated_at = excluded.updated_at`,
      [
        id,
        scopeKey,
        org,
        proj,
        modelId,
        input.tpm,
        input.tpd,
        input.rpm,
        input.rpd,
        input.itpm ?? null,
        input.otpm ?? null,
        input.isPaidModel ? 1 : 0,
        now,
      ]
    );

    return this.listGroqModelLimits().find((l) => l.scopeKey === scopeKey && l.modelId === modelId)!;
  }

  deleteGroqModelLimit(id: string): void {
    this.db.run('DELETE FROM groq_model_limits WHERE id = ?', [id]);
  }

  // ---- GROQ MODEL CATALOG CACHE ----
  upsertGroqModelCatalog(models: GroqModelInfo[]): void {
    const now = this.nowProvider().toISOString();
    this.db.transaction(() => {
      for (const m of models) {
        this.db.run(
          `INSERT INTO groq_model_catalog (
            model_id, owned_by, context_window, tier, active, is_paid, unavailable_reason, last_checked_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(model_id) DO UPDATE SET
            owned_by = excluded.owned_by,
            context_window = excluded.context_window,
            tier = excluded.tier,
            active = excluded.active,
            is_paid = excluded.is_paid,
            unavailable_reason = excluded.unavailable_reason,
            last_checked_at = excluded.last_checked_at`,
          [
            m.id,
            m.ownedBy,
            m.contextWindow,
            m.tier,
            m.active ? 1 : 0,
            m.isPaid ? 1 : 0,
            m.unavailableReason ?? null,
            m.lastCheckedAt ?? now,
          ]
        );
      }
    });
  }

  listGroqModelCatalog(): GroqModelInfo[] {
    const rows = this.db.all<{
      model_id: string;
      owned_by: string;
      context_window: number;
      tier: string;
      active: number;
      is_paid: number;
      unavailable_reason: string | null;
      last_checked_at: string;
    }>('SELECT * FROM groq_model_catalog ORDER BY model_id ASC');

    return rows.map((r) => ({
      id: r.model_id,
      ownedBy: r.owned_by,
      contextWindow: Number(r.context_window),
      tier: (r.tier === 'simple' || r.tier === 'complex' ? r.tier : 'standard') as GroqTaskComplexity,
      active: Number(r.active) === 1,
      isPaid: Number(r.is_paid) === 1,
      unavailableReason: r.unavailable_reason,
      lastCheckedAt: r.last_checked_at,
    }));
  }

  recordGroqUsage(entry: {
    keyId: string;
    orgGroup: string;
    projectGroup?: string;
    modelId: string;
    taskName: string;
    taskType?: GroqTaskType;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    statusCode: number;
  }): void {
    this.db.run(
      `INSERT INTO groq_usage (
        id, key_id, org_group, project_group, model_id, task_name, task_type,
        prompt_tokens, completion_tokens, total_tokens, status_code, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        crypto.randomUUID(),
        entry.keyId,
        entry.orgGroup,
        entry.projectGroup?.trim() || 'default',
        entry.modelId,
        entry.taskName,
        entry.taskType ?? 'routine',
        entry.promptTokens,
        entry.completionTokens,
        entry.totalTokens,
        entry.statusCode,
        this.nowProvider().toISOString(),
      ]
    );
  }

  /**
   * Returns persisted usage aggregates within a sliding window [sinceIso, now] for an org + model
   * (or optionally narrowed to a single projectGroup within that org).
   * Counts successful calls (2xx) for token/request budgets; also exposes oldest event timestamp
   * so exact rolling window recovery times can be computed.
   */
  getGroqWindowUsage(
    orgGroup: string,
    modelId: string,
    sinceIso: string,
    projectGroup?: string | null
  ): {
    requests: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    oldestCreatedAt: string | null;
  } {
    const row = projectGroup
      ? this.db.get<{
          reqs: number;
          prompt: number;
          completion: number;
          tokens: number;
          oldest: string | null;
        }>(
          `SELECT COUNT(*) as reqs,
                  COALESCE(SUM(prompt_tokens), 0) as prompt,
                  COALESCE(SUM(completion_tokens), 0) as completion,
                  COALESCE(SUM(total_tokens), 0) as tokens,
                  MIN(created_at) as oldest
           FROM groq_usage
           WHERE org_group = ? AND project_group = ? AND model_id = ? AND status_code >= 200 AND status_code < 300 AND created_at >= ?`,
          [orgGroup, projectGroup, modelId, sinceIso]
        )
      : this.db.get<{
          reqs: number;
          prompt: number;
          completion: number;
          tokens: number;
          oldest: string | null;
        }>(
          `SELECT COUNT(*) as reqs,
                  COALESCE(SUM(prompt_tokens), 0) as prompt,
                  COALESCE(SUM(completion_tokens), 0) as completion,
                  COALESCE(SUM(total_tokens), 0) as tokens,
                  MIN(created_at) as oldest
           FROM groq_usage
           WHERE org_group = ? AND model_id = ? AND status_code >= 200 AND status_code < 300 AND created_at >= ?`,
          [orgGroup, modelId, sinceIso]
        );

    return {
      requests: Number(row?.reqs ?? 0),
      promptTokens: Number(row?.prompt ?? 0),
      completionTokens: Number(row?.completion ?? 0),
      totalTokens: Number(row?.tokens ?? 0),
      oldestCreatedAt: row?.oldest ?? null,
    };
  }

  getGroqUsageSummary(): GroqUsageSummary {
    const total = this.db.get<{
      reqs: number;
      ok_reqs: number;
      fail_reqs: number;
      prompt: number;
      completion: number;
      tokens: number;
    }>(
      `SELECT COUNT(*) as reqs,
              SUM(CASE WHEN status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) as ok_reqs,
              SUM(CASE WHEN status_code < 200 OR status_code >= 300 THEN 1 ELSE 0 END) as fail_reqs,
              COALESCE(SUM(prompt_tokens), 0) as prompt,
              COALESCE(SUM(completion_tokens), 0) as completion,
              COALESCE(SUM(total_tokens), 0) as tokens
       FROM groq_usage`
    );

    const todayPrefix = this.nowProvider().toISOString().slice(0, 10);
    const today = this.db.get<{
      reqs: number;
      ok_reqs: number;
      fail_reqs: number;
      tokens: number;
    }>(
      `SELECT COUNT(*) as reqs,
              SUM(CASE WHEN status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) as ok_reqs,
              SUM(CASE WHEN status_code < 200 OR status_code >= 300 THEN 1 ELSE 0 END) as fail_reqs,
              COALESCE(SUM(total_tokens), 0) as tokens
       FROM groq_usage WHERE created_at LIKE ?`,
      [`${todayPrefix}%`]
    );

    const byModel = this.db.all<{
      model_id: string;
      reqs: number;
      ok_reqs: number;
      fail_reqs: number;
      tokens: number;
    }>(
      `SELECT model_id,
              COUNT(*) as reqs,
              SUM(CASE WHEN status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) as ok_reqs,
              SUM(CASE WHEN status_code < 200 OR status_code >= 300 THEN 1 ELSE 0 END) as fail_reqs,
              COALESCE(SUM(total_tokens), 0) as tokens
       FROM groq_usage GROUP BY model_id ORDER BY tokens DESC`
    );

    const byOrg = this.db.all<{
      org_group: string;
      reqs: number;
      ok_reqs: number;
      fail_reqs: number;
      tokens: number;
      today_reqs: number;
      today_ok_reqs: number;
      today_fail_reqs: number;
      today_tokens: number;
    }>(
      `SELECT org_group,
              COUNT(*) as reqs,
              SUM(CASE WHEN status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) as ok_reqs,
              SUM(CASE WHEN status_code < 200 OR status_code >= 300 THEN 1 ELSE 0 END) as fail_reqs,
              COALESCE(SUM(total_tokens), 0) as tokens,
              SUM(CASE WHEN created_at LIKE ? THEN 1 ELSE 0 END) as today_reqs,
              SUM(CASE WHEN created_at LIKE ? AND status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) as today_ok_reqs,
              SUM(CASE WHEN created_at LIKE ? AND (status_code < 200 OR status_code >= 300) THEN 1 ELSE 0 END) as today_fail_reqs,
              COALESCE(SUM(CASE WHEN created_at LIKE ? THEN total_tokens ELSE 0 END), 0) as today_tokens
       FROM groq_usage
       GROUP BY org_group
       ORDER BY tokens DESC`,
      [`${todayPrefix}%`, `${todayPrefix}%`, `${todayPrefix}%`, `${todayPrefix}%`]
    );

    const byProject = this.db.all<{
      org_group: string;
      project_group: string | null;
      model_id: string;
      reqs: number;
      ok_reqs: number;
      fail_reqs: number;
      prompt: number;
      completion: number;
      tokens: number;
    }>(
      `SELECT org_group, project_group, model_id,
              COUNT(*) as reqs,
              SUM(CASE WHEN status_code >= 200 AND status_code < 300 THEN 1 ELSE 0 END) as ok_reqs,
              SUM(CASE WHEN status_code < 200 OR status_code >= 300 THEN 1 ELSE 0 END) as fail_reqs,
              COALESCE(SUM(prompt_tokens), 0) as prompt,
              COALESCE(SUM(completion_tokens), 0) as completion,
              COALESCE(SUM(total_tokens), 0) as tokens
       FROM groq_usage
       GROUP BY org_group, project_group, model_id
       ORDER BY tokens DESC`
    );

    return {
      totalRequests: Number(total?.reqs ?? 0),
      successfulRequests: Number(total?.ok_reqs ?? 0),
      failedRequests: Number(total?.fail_reqs ?? 0),
      totalPromptTokens: Number(total?.prompt ?? 0),
      totalCompletionTokens: Number(total?.completion ?? 0),
      totalTokens: Number(total?.tokens ?? 0),
      todayRequests: Number(today?.reqs ?? 0),
      todaySuccessfulRequests: Number(today?.ok_reqs ?? 0),
      todayFailedRequests: Number(today?.fail_reqs ?? 0),
      todayTokens: Number(today?.tokens ?? 0),
      byModel: byModel.map((m) => ({
        modelId: m.model_id,
        requests: Number(m.reqs),
        successfulRequests: Number(m.ok_reqs ?? 0),
        failedRequests: Number(m.fail_reqs ?? 0),
        tokens: Number(m.tokens),
      })),
      byOrganization: byOrg.map((o) => ({
        orgGroup: o.org_group,
        requests: Number(o.reqs),
        successfulRequests: Number(o.ok_reqs ?? 0),
        failedRequests: Number(o.fail_reqs ?? 0),
        tokens: Number(o.tokens),
        todayRequests: Number(o.today_reqs ?? 0),
        todaySuccessfulRequests: Number(o.today_ok_reqs ?? 0),
        todayFailedRequests: Number(o.today_fail_reqs ?? 0),
        todayTokens: Number(o.today_tokens ?? 0),
      })),
      byProject: byProject.map((p) => ({
        orgGroup: p.org_group,
        projectGroup: p.project_group || 'default',
        modelId: p.model_id,
        requests: Number(p.reqs),
        successfulRequests: Number(p.ok_reqs ?? 0),
        failedRequests: Number(p.fail_reqs ?? 0),
        promptTokens: Number(p.prompt),
        completionTokens: Number(p.completion),
        totalTokens: Number(p.tokens),
      })),
    };
  }

  // ---- JOBS ----
  upsertJob(job: Omit<JobRecord, 'id' | 'discoveredAt'>): { record: JobRecord; inserted: boolean } {
    const existing = this.db.get<{ id: string }>('SELECT id FROM jobs WHERE fingerprint = ?', [
      job.fingerprint,
    ]);
    if (existing) {
      return { record: this.getJobById(existing.id)!, inserted: false };
    }
    const id = crypto.randomUUID();
    const discoveredAt = new Date().toISOString();
    this.db.run(
      `INSERT INTO jobs (
        id, external_id, platform, title, company, location, work_mode, contract_type,
        salary_text, description, url, apply_url, posted_at, discovered_at,
        fingerprint, status, discard_reason, score, analysis_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        job.externalId,
        job.platform,
        job.title,
        job.company,
        job.location,
        job.workMode,
        job.contractType,
        job.salaryText,
        job.description,
        job.url,
        job.applyUrl,
        job.postedAt,
        discoveredAt,
        job.fingerprint,
        job.status,
        job.discardReason,
        job.score,
        job.analysis ? JSON.stringify(job.analysis) : null,
      ]
    );
    return { record: this.getJobById(id)!, inserted: true };
  }

  private mapJobRow(r: Record<string, unknown>): JobRecord {
    return {
      id: String(r.id),
      externalId: String(r.external_id),
      platform: r.platform as PlatformId,
      title: String(r.title),
      company: String(r.company),
      location: String(r.location),
      workMode: r.work_mode as JobRecord['workMode'],
      contractType: r.contract_type as JobRecord['contractType'],
      salaryText: r.salary_text ? String(r.salary_text) : null,
      description: String(r.description),
      url: String(r.url),
      applyUrl: String(r.apply_url),
      postedAt: r.posted_at ? String(r.posted_at) : null,
      discoveredAt: String(r.discovered_at),
      fingerprint: String(r.fingerprint),
      status: r.status as JobStatus,
      discardReason: r.discard_reason ? String(r.discard_reason) : null,
      score: r.score !== null && r.score !== undefined ? Number(r.score) : null,
      analysis: r.analysis_json ? (JSON.parse(String(r.analysis_json)) as CompatibilityAnalysis) : null,
    };
  }

  getJobById(id: string): JobRecord | null {
    const row = this.db.get<Record<string, unknown>>('SELECT * FROM jobs WHERE id = ?', [id]);
    return row ? this.mapJobRow(row) : null;
  }

  listJobs(filter?: {
    status?: string;
    platform?: string;
    search?: string;
    minScore?: number;
    limit?: number;
  }): JobRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (filter?.status && filter.status !== 'all') {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter?.platform && filter.platform !== 'all') {
      clauses.push('platform = ?');
      params.push(filter.platform);
    }
    if (filter?.minScore !== undefined) {
      clauses.push('score >= ?');
      params.push(filter.minScore);
    }
    if (filter?.search?.trim()) {
      clauses.push('(LOWER(title) LIKE ? OR LOWER(company) LIKE ? OR LOWER(location) LIKE ?)');
      const pattern = `%${filter.search.trim().toLowerCase()}%`;
      params.push(pattern, pattern, pattern);
    }

    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = filter?.limit ?? 200;
    const rows = this.db.all<Record<string, unknown>>(
      `SELECT * FROM jobs ${where} ORDER BY COALESCE(score, -1) DESC, discovered_at DESC LIMIT ?`,
      [...params, limit]
    );
    return rows.map((r) => this.mapJobRow(r));
  }

  updateJobStatus(id: string, status: JobStatus, discardReason: string | null = null): void {
    this.db.run('UPDATE jobs SET status = ?, discard_reason = ? WHERE id = ?', [
      status,
      discardReason,
      id,
    ]);
  }

  saveJobAnalysis(id: string, analysis: CompatibilityAnalysis, newStatus: JobStatus): void {
    this.db.run(
      'UPDATE jobs SET score = ?, analysis_json = ?, status = ?, discard_reason = NULL WHERE id = ?',
      [analysis.score, JSON.stringify(analysis), newStatus, id]
    );
  }

  // ---- APPLICATIONS ----
  getApplicationByJobId(jobId: string): ApplicationRecord | null {
    const row = this.db.get<Record<string, unknown>>(
      'SELECT * FROM applications WHERE job_id = ?',
      [jobId]
    );
    return row ? this.mapApplicationRow(row) : null;
  }

  getApplicationById(id: string): ApplicationRecord | null {
    const row = this.db.get<Record<string, unknown>>('SELECT * FROM applications WHERE id = ?', [
      id,
    ]);
    return row ? this.mapApplicationRow(row) : null;
  }

  private mapApplicationRow(r: Record<string, unknown>): ApplicationRecord {
    return {
      id: String(r.id),
      jobId: String(r.job_id),
      jobTitle: String(r.job_title),
      company: String(r.company),
      platform: r.platform as PlatformId,
      mode: r.mode as OperationMode,
      status: r.status as ApplicationStatus,
      coverLetter: r.cover_letter ? String(r.cover_letter) : null,
      tailoredResumePath: r.tailored_resume_path ? String(r.tailored_resume_path) : null,
      filledFields: JSON.parse(String(r.filled_fields_json || '{}')) as Record<string, string>,
      evidence: r.evidence_json ? (JSON.parse(String(r.evidence_json)) as ApplicationEvidence) : null,
      errorMessage: r.error_message ? String(r.error_message) : null,
      approvalToken: r.approval_token ? String(r.approval_token) : null,
      approvalProfileHash: r.approval_profile_hash ? String(r.approval_profile_hash) : null,
      approvalFormHash: r.approval_form_hash ? String(r.approval_form_hash) : null,
      approvalUsedAt: r.approval_used_at ? String(r.approval_used_at) : null,
      submittedLocalDate: r.submitted_local_date ? String(r.submitted_local_date) : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      submittedAt: r.submitted_at ? String(r.submitted_at) : null,
    };
  }

  createOrUpdateApplication(input: {
    job: JobRecord;
    mode: OperationMode;
    status: ApplicationStatus;
    coverLetter?: string | null;
    tailoredResumePath?: string | null;
    filledFields?: Record<string, string>;
    evidence?: ApplicationEvidence | null;
    errorMessage?: string | null;
    submittedAt?: string | null;
    submittedLocalDate?: string | null;
    approvalToken?: string | null;
    approvalProfileHash?: string | null;
    approvalFormHash?: string | null;
    approvalUsedAt?: string | null;
  }): ApplicationRecord {
    const existing = this.getApplicationByJobId(input.job.id);
    const nowDate = this.nowProvider();
    const now = nowDate.toISOString();
    const isSubmittedState =
      input.status === 'confirmed' || input.status === 'submission_pending_verification';
    const computedLocalDate =
      input.submittedLocalDate !== undefined
        ? input.submittedLocalDate
        : isSubmittedState
          ? getLocalDateKey(input.submittedAt ? new Date(input.submittedAt) : nowDate)
          : existing?.submittedLocalDate ?? null;

    if (existing) {
      if (
        existing.status === 'confirmed' ||
        existing.status === 'submission_pending_verification'
      ) {
        // Hard guard against duplicate or unverified re-submission
        return existing;
      }

      const nextApprovalToken =
        input.approvalToken !== undefined
          ? input.approvalToken
          : input.status === 'awaiting_approval'
            ? existing.approvalToken
            : null;
      const nextApprovalProfileHash =
        input.approvalProfileHash !== undefined
          ? input.approvalProfileHash
          : existing.approvalProfileHash;
      const nextApprovalFormHash =
        input.approvalFormHash !== undefined ? input.approvalFormHash : existing.approvalFormHash;
      const nextApprovalUsedAt =
        input.approvalUsedAt !== undefined ? input.approvalUsedAt : existing.approvalUsedAt;

      this.db.run(
        `UPDATE applications SET
          mode = ?, status = ?, cover_letter = ?, tailored_resume_path = ?,
          filled_fields_json = ?, evidence_json = ?, error_message = ?,
          approval_token = ?, approval_profile_hash = ?, approval_form_hash = ?,
          approval_used_at = ?, submitted_local_date = ?,
          updated_at = ?, submitted_at = ?
         WHERE id = ?`,
        [
          input.mode,
          input.status,
          input.coverLetter !== undefined ? input.coverLetter : existing.coverLetter,
          input.tailoredResumePath !== undefined
            ? input.tailoredResumePath
            : existing.tailoredResumePath,
          JSON.stringify(input.filledFields ?? existing.filledFields),
          input.evidence !== undefined
            ? input.evidence
              ? JSON.stringify(input.evidence)
              : null
            : existing.evidence
              ? JSON.stringify(existing.evidence)
              : null,
          input.errorMessage !== undefined ? input.errorMessage : existing.errorMessage,
          nextApprovalToken,
          nextApprovalProfileHash,
          nextApprovalFormHash,
          nextApprovalUsedAt,
          computedLocalDate,
          now,
          input.submittedAt !== undefined
            ? input.submittedAt
            : isSubmittedState && !existing.submittedAt
              ? now
              : existing.submittedAt,
          existing.id,
        ]
      );
      return this.getApplicationById(existing.id)!;
    }

    const id = crypto.randomUUID();
    const initialSubmittedAt =
      input.submittedAt !== undefined ? input.submittedAt : isSubmittedState ? now : null;
    this.db.run(
      `INSERT INTO applications (
        id, job_id, job_title, company, platform, mode, status,
        cover_letter, tailored_resume_path, filled_fields_json, evidence_json,
        error_message, approval_token, approval_profile_hash, approval_form_hash,
        approval_used_at, submitted_local_date, created_at, updated_at, submitted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.job.id,
        input.job.title,
        input.job.company,
        input.job.platform,
        input.mode,
        input.status,
        input.coverLetter ?? null,
        input.tailoredResumePath ?? null,
        JSON.stringify(input.filledFields ?? {}),
        input.evidence ? JSON.stringify(input.evidence) : null,
        input.errorMessage ?? null,
        input.approvalToken ?? null,
        input.approvalProfileHash ?? null,
        input.approvalFormHash ?? null,
        input.approvalUsedAt ?? null,
        computedLocalDate,
        now,
        now,
        initialSubmittedAt,
      ]
    );
    return this.getApplicationById(id)!;
  }

  /**
   * Atomically validates and consumes a single-use approval token in the main process.
   * Ensures the application is strictly in awaiting_approval, matches the current profile hash,
   * and can never be replayed or approved concurrently.
   */
  consumeApplicationApproval(input: {
    jobId: string;
    approvalToken: string;
    expectedProfileHash: string;
  }):
    | {
        ok: true;
        application: ApplicationRecord;
        expectedFormHash: string | null;
        expectedProfileHash: string;
      }
    | {
        ok: false;
        code: 'not_found' | 'wrong_status' | 'invalid_token' | 'already_used' | 'profile_changed';
        reason: string;
      } {
    return this.db.transaction(() => {
      const existing = this.getApplicationByJobId(input.jobId);
      if (!existing) {
        return {
          ok: false as const,
          code: 'not_found' as const,
          reason: 'Nenhuma candidatura preparada foi encontrada para esta vaga.',
        };
      }

      if (existing.status !== 'awaiting_approval') {
        if (existing.approvalUsedAt) {
          return {
            ok: false as const,
            code: 'already_used' as const,
            reason:
              'Esta aprovação já foi consumida anteriormente e não pode ser reutilizada.',
          };
        }
        return {
          ok: false as const,
          code: 'wrong_status' as const,
          reason: `A candidatura não está aguardando aprovação (status atual: ${existing.status}).`,
        };
      }

      if (existing.approvalUsedAt) {
        return {
          ok: false as const,
          code: 'already_used' as const,
          reason: 'Esta aprovação já foi utilizada anteriormente.',
        };
      }

      if (!existing.approvalToken || existing.approvalToken !== input.approvalToken) {
        return {
          ok: false as const,
          code: 'invalid_token' as const,
          reason:
            'Autorização de envio inválida ou expirada. Prepare a candidatura novamente antes de aprovar.',
        };
      }

      const now = this.nowProvider().toISOString();
      if (
        !existing.approvalProfileHash ||
        existing.approvalProfileHash !== input.expectedProfileHash
      ) {
        const msg =
          'Aprovação invalidada: o perfil profissional foi alterado após a preparação. Prepare a candidatura novamente para revisar.';
        this.db.run(
          `UPDATE applications
           SET status = 'cancelled', approval_token = NULL, error_message = ?, updated_at = ?
           WHERE id = ? AND status = 'awaiting_approval'`,
          [msg, now, existing.id]
        );
        this.db.run(`UPDATE jobs SET status = 'analyzed' WHERE id = ?`, [existing.jobId]);
        return {
          ok: false as const,
          code: 'profile_changed' as const,
          reason: msg,
        };
      }

      const changed = this.db.runAndGetChanges(
        `UPDATE applications
         SET status = 'submitting',
             approval_token = NULL,
             approval_used_at = ?,
             updated_at = ?
         WHERE id = ?
           AND status = 'awaiting_approval'
           AND approval_token = ?
           AND approval_used_at IS NULL
           AND approval_profile_hash = ?`,
        [now, now, existing.id, input.approvalToken, input.expectedProfileHash]
      );

      if (changed !== 1) {
        return {
          ok: false as const,
          code: 'already_used' as const,
          reason: 'Aprovação já consumida por outra execução concorrente.',
        };
      }

      const updated = this.getApplicationById(existing.id)!;
      return {
        ok: true as const,
        application: updated,
        expectedFormHash: existing.approvalFormHash,
        expectedProfileHash: existing.approvalProfileHash,
      };
    });
  }

  invalidateApplicationApproval(applicationId: string, reason: string): ApplicationRecord | null {
    return this.db.transaction(() => {
      const existing = this.getApplicationById(applicationId);
      if (
        !existing ||
        existing.status === 'confirmed' ||
        existing.status === 'submission_pending_verification'
      ) {
        return existing;
      }
      const now = this.nowProvider().toISOString();
      this.db.run(
        `UPDATE applications
         SET status = 'cancelled',
             approval_token = NULL,
             error_message = ?,
             updated_at = ?
         WHERE id = ?`,
        [reason, now, existing.id]
      );
      this.db.run(`UPDATE jobs SET status = 'analyzed' WHERE id = ?`, [existing.jobId]);
      return this.getApplicationById(existing.id);
    });
  }

  /**
   * Explicitly resolves an inconclusive submission after human verification.
   * Only this explicit human action can transition a submission_pending_verification record.
   */
  resolveSubmissionVerification(
    applicationId: string,
    verdict: 'confirmed' | 'not_submitted',
    note?: string
  ): ApplicationRecord | null {
    return this.db.transaction(() => {
      const existing = this.getApplicationById(applicationId);
      if (!existing || existing.status !== 'submission_pending_verification') {
        return null;
      }
      const nowDate = this.nowProvider();
      const now = nowDate.toISOString();
      const cleanNote = note?.trim() ? ` ${note.trim()}` : '';

      if (verdict === 'confirmed') {
        const localDate = existing.submittedLocalDate ?? getLocalDateKey(nowDate);
        const submittedAt = existing.submittedAt ?? now;
        this.db.run(
          `UPDATE applications
           SET status = 'confirmed',
               error_message = NULL,
               submitted_at = ?,
               submitted_local_date = ?,
               updated_at = ?
           WHERE id = ?`,
          [submittedAt, localDate, now, existing.id]
        );
        this.db.run(`UPDATE jobs SET status = 'applied', discard_reason = NULL WHERE id = ?`, [
          existing.jobId,
        ]);
        this.db.run(
          `UPDATE interventions
           SET status = 'resolved', user_answer = ?, save_to_memory = 0, resolved_at = ?
           WHERE job_id = ? AND reason = 'submission_verification' AND status = 'pending'`,
          [`Confirmada manualmente pelo usuário.${cleanNote}`, now, existing.jobId]
        );
      } else {
        const reason = `Verificação humana confirmou que a candidatura NÃO foi registrada pela plataforma.${cleanNote}`;
        this.db.run(
          `UPDATE applications
           SET status = 'failed',
               error_message = ?,
               submitted_at = NULL,
               submitted_local_date = NULL,
               updated_at = ?
           WHERE id = ?`,
          [reason, now, existing.id]
        );
        this.db.run(`UPDATE jobs SET status = 'analyzed', discard_reason = NULL WHERE id = ?`, [
          existing.jobId,
        ]);
        const todayLocal = getLocalDateKey(nowDate);
        this.db.run(
          `UPDATE daily_apply_reservations
           SET status = 'released', updated_at = ?
           WHERE job_id = ? AND local_date = ? AND status IN ('in_flight', 'consumed')`,
          [now, existing.jobId, todayLocal]
        );
        this.db.run(
          `UPDATE interventions
           SET status = 'resolved', user_answer = ?, save_to_memory = 0, resolved_at = ?
           WHERE job_id = ? AND reason = 'submission_verification' AND status = 'pending'`,
          [`Não enviada (verificado manualmente).${cleanNote}`, now, existing.jobId]
        );
      }

      return this.getApplicationById(existing.id);
    });
  }

  listApplications(limit = 200): ApplicationRecord[] {
    const rows = this.db.all<Record<string, unknown>>(
      'SELECT * FROM applications ORDER BY updated_at DESC LIMIT ?',
      [limit]
    );
    return rows.map((r) => this.mapApplicationRow(r));
  }

  /**
   * Counts applications for the user's LOCAL calendar day (never UTC), including:
   * - Confirmed applications submitted today (local date)
   * - Inconclusive submissions pending verification from today (local date)
   * - Active in-flight submission reservations for today (concurrency protection)
   */
  countTodayApplications(now?: Date): number {
    const targetDate = now ?? this.nowProvider();
    const localDate = getLocalDateKey(targetDate);
    const countedJobIds = new Set<string>();

    const appRows = this.db.all<{
      job_id: string;
      submitted_local_date: string | null;
      submitted_at: string | null;
    }>(
      `SELECT job_id, submitted_local_date, submitted_at
       FROM applications
       WHERE status IN ('confirmed', 'submission_pending_verification')`
    );

    for (const row of appRows) {
      if (row.submitted_local_date === localDate) {
        countedJobIds.add(row.job_id);
      } else if (!row.submitted_local_date && row.submitted_at) {
        const parsed = new Date(row.submitted_at);
        if (!Number.isNaN(parsed.getTime()) && getLocalDateKey(parsed) === localDate) {
          countedJobIds.add(row.job_id);
        }
      }
    }

    const inFlightRows = this.db.all<{ job_id: string }>(
      `SELECT job_id FROM daily_apply_reservations
       WHERE local_date = ? AND status = 'in_flight'`,
      [localDate]
    );
    for (const row of inFlightRows) {
      countedJobIds.add(row.job_id);
    }

    return countedJobIds.size;
  }

  /**
   * Atomically reserves one daily submission capacity slot inside a synchronous SQLite transaction.
   * Prevents concurrent submissions from exceeding maxApplicationsPerDay.
   */
  tryReserveDailyApplicationSlot(
    jobId: string,
    maxPerDay: number,
    now?: Date
  ): {
    reserved: boolean;
    reservationId: string | null;
    usedCount: number;
    alreadyInFlight: boolean;
    nextAvailableAt: string;
  } {
    return this.db.transaction(() => {
      const targetDate = now ?? this.nowProvider();
      const localDate = getLocalDateKey(targetDate);
      const nextAvailableAt = getNextLocalDayStartIso(targetDate);

      const activeForJob = this.db.get<{ id: string }>(
        `SELECT id FROM daily_apply_reservations
         WHERE job_id = ? AND local_date = ? AND status = 'in_flight' LIMIT 1`,
        [jobId, localDate]
      );
      const usedCount = this.countTodayApplications(targetDate);

      if (activeForJob) {
        return {
          reserved: false,
          reservationId: null,
          usedCount,
          alreadyInFlight: true,
          nextAvailableAt,
        };
      }

      if (usedCount >= maxPerDay) {
        return {
          reserved: false,
          reservationId: null,
          usedCount,
          alreadyInFlight: false,
          nextAvailableAt,
        };
      }

      const id = crypto.randomUUID();
      const nowIso = targetDate.toISOString();
      this.db.run(
        `INSERT INTO daily_apply_reservations (id, local_date, job_id, status, created_at, updated_at)
         VALUES (?, ?, ?, 'in_flight', ?, ?)`,
        [id, localDate, jobId, nowIso, nowIso]
      );

      return {
        reserved: true,
        reservationId: id,
        usedCount: usedCount + 1,
        alreadyInFlight: false,
        nextAvailableAt,
      };
    });
  }

  finalizeDailyApplicationSlot(reservationId: string, outcome: 'consumed' | 'released'): void {
    const now = this.nowProvider().toISOString();
    this.db.run(
      `UPDATE daily_apply_reservations
       SET status = ?, updated_at = ?
       WHERE id = ? AND status = 'in_flight'`,
      [outcome, now, reservationId]
    );
  }

  // ---- INTERVENTIONS ----
  createIntervention(input: {
    jobId: string;
    applicationId: string | null;
    platform: PlatformId;
    reason: InterventionReason;
    title: string;
    question: string;
    fieldSelector?: string | null;
    pageUrl?: string | null;
  }): InterventionRecord {
    // Deduplicate identical pending intervention for the same job + reason + question/selector
    const existingPending = this.listInterventions('pending').find(
      (i) =>
        i.jobId === input.jobId &&
        i.reason === input.reason &&
        ((input.fieldSelector && i.fieldSelector === input.fieldSelector) ||
          normalizeQuestion(i.question) === normalizeQuestion(input.question))
    );
    if (existingPending) {
      return existingPending;
    }

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db.run(
      `INSERT INTO interventions (id, job_id, application_id, platform, reason, title, question, field_selector, page_url, status, save_to_memory, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 1, ?)`,
      [
        id,
        input.jobId,
        input.applicationId,
        input.platform,
        input.reason,
        input.title,
        input.question,
        input.fieldSelector ?? null,
        input.pageUrl ?? null,
        now,
      ]
    );
    return this.listInterventions().find((i) => i.id === id)!;
  }

  findResolvedIntervention(
    jobId: string,
    reason: InterventionReason,
    options?: { fieldSelector?: string | null; question?: string | null }
  ): InterventionRecord | null {
    const resolved = this.listInterventions('resolved').filter(
      (i) => i.jobId === jobId && i.reason === reason
    );
    if (resolved.length === 0) return null;
    if (options?.fieldSelector) {
      const bySel = resolved.find((i) => i.fieldSelector === options.fieldSelector);
      if (bySel) return bySel;
    }
    if (options?.question) {
      const norm = normalizeQuestion(options.question);
      const byQ = resolved.find((i) => normalizeQuestion(i.question) === norm);
      if (byQ) return byQ;
      const byIncludes = resolved.find(
        (i) =>
          normalizeQuestion(i.question).includes(norm) ||
          norm.includes(normalizeQuestion(i.question))
      );
      if (byIncludes) return byIncludes;
    }
    if (!options?.fieldSelector && !options?.question) {
      return resolved[0];
    }
    return null;
  }

  listInterventions(status?: 'pending' | 'resolved' | 'dismissed'): InterventionRecord[] {
    const rows = status
      ? this.db.all<Record<string, unknown>>(
          'SELECT * FROM interventions WHERE status = ? ORDER BY created_at DESC',
          [status]
        )
      : this.db.all<Record<string, unknown>>('SELECT * FROM interventions ORDER BY created_at DESC');

    return rows.map((r) => ({
      id: String(r.id),
      jobId: String(r.job_id),
      applicationId: r.application_id ? String(r.application_id) : null,
      platform: r.platform as PlatformId,
      reason: r.reason as InterventionReason,
      title: String(r.title),
      question: String(r.question),
      fieldSelector: r.field_selector ? String(r.field_selector) : null,
      pageUrl: r.page_url ? String(r.page_url) : null,
      status: r.status as InterventionRecord['status'],
      userAnswer: r.user_answer ? String(r.user_answer) : null,
      saveToMemory: Number(r.save_to_memory) === 1,
      createdAt: String(r.created_at),
      resolvedAt: r.resolved_at ? String(r.resolved_at) : null,
    }));
  }

  resolveIntervention(id: string, answer: string, saveToMemory: boolean): InterventionRecord | null {
    const item = this.listInterventions().find((i) => i.id === id);
    if (!item) return null;
    const now = new Date().toISOString();
    this.db.run(
      `UPDATE interventions SET status = 'resolved', user_answer = ?, save_to_memory = ?, resolved_at = ? WHERE id = ?`,
      [answer, saveToMemory ? 1 : 0, now, id]
    );
    if (saveToMemory && item.reason === 'unknown_question') {
      this.saveQaMemory({
        questionOriginal: item.question,
        answer,
        category: 'form_question',
        platform: item.platform,
      });
    }
    return this.listInterventions().find((i) => i.id === id) ?? null;
  }

  dismissIntervention(id: string): void {
    this.db.run(
      `UPDATE interventions SET status = 'dismissed', resolved_at = ? WHERE id = ?`,
      [new Date().toISOString(), id]
    );
  }

  // ---- Q&A MEMORY ----
  saveQaMemory(input: {
    id?: string;
    questionOriginal: string;
    answer: string;
    category?: string;
    platform?: string | null;
  }): QaMemoryItem {
    const norm = normalizeQuestion(input.questionOriginal);
    const now = new Date().toISOString();
    const existing = this.db.get<{ id: string }>(
      'SELECT id FROM qa_memory WHERE question_normalized = ?',
      [norm]
    );
    const id = input.id ?? existing?.id ?? crypto.randomUUID();
    this.db.run(
      `INSERT INTO qa_memory (id, question_normalized, question_original, answer, category, platform, times_used, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?)
       ON CONFLICT(question_normalized) DO UPDATE SET
         question_original = excluded.question_original,
         answer = excluded.answer,
         category = excluded.category,
         platform = excluded.platform,
         updated_at = excluded.updated_at`,
      [id, norm, input.questionOriginal.trim(), input.answer.trim(), input.category ?? 'general', input.platform ?? null, now]
    );
    return this.listQaMemory().find((q) => q.questionNormalized === norm)!;
  }

  listQaMemory(): QaMemoryItem[] {
    const rows = this.db.all<Record<string, unknown>>(
      'SELECT * FROM qa_memory ORDER BY times_used DESC, updated_at DESC'
    );
    return rows.map((r) => ({
      id: String(r.id),
      questionNormalized: String(r.question_normalized),
      questionOriginal: String(r.question_original),
      answer: String(r.answer),
      category: String(r.category),
      platform: r.platform ? String(r.platform) : null,
      timesUsed: Number(r.times_used),
      updatedAt: String(r.updated_at),
    }));
  }

  findMatchingQaAnswer(question: string): QaMemoryItem | null {
    const norm = normalizeQuestion(question);
    if (!norm) return null;
    const all = this.listQaMemory();
    const exact = all.find((item) => item.questionNormalized === norm);
    if (exact) {
      this.db.run('UPDATE qa_memory SET times_used = times_used + 1 WHERE id = ?', [exact.id]);
      return exact;
    }

    // Stopword-filtered token overlap lookup (>= 75% overlap on meaningful words)
    const STOPWORDS = new Set([
      'qual', 'quais', 'sua', 'seu', 'suas', 'seus', 'para', 'com', 'dos', 'das', 'que',
      'uma', 'por', 'voce', 'tem', 'esta', 'este', 'como', 'sobre', 'nos', 'nas',
      'what', 'your', 'the', 'for', 'are', 'you', 'have', 'with', 'this', 'that', 'from',
    ]);
    const extractTokens = (text: string) =>
      new Set(text.split(' ').filter((w) => w.length >= 3 && !STOPWORDS.has(w)));

    const qTokens = extractTokens(norm);
    if (qTokens.size === 0) return null;
    let best: { item: QaMemoryItem; score: number } | null = null;
    for (const item of all) {
      const mTokens = extractTokens(item.questionNormalized);
      if (mTokens.size === 0) continue;
      let shared = 0;
      for (const t of qTokens) {
        if (mTokens.has(t)) shared++;
      }
      const minSize = Math.min(qTokens.size, mTokens.size);
      const overlap =
        minSize >= 3
          ? shared / minSize
          : shared / Math.max(qTokens.size, mTokens.size);
      if (overlap >= 0.75 && (!best || overlap > best.score)) {
        best = { item, score: overlap };
      }
    }
    if (best) {
      this.db.run('UPDATE qa_memory SET times_used = times_used + 1 WHERE id = ?', [best.item.id]);
      return best.item;
    }
    return null;
  }

  deleteQaMemory(id: string): void {
    this.db.run('DELETE FROM qa_memory WHERE id = ?', [id]);
  }

  // ---- NAVIGATION PATTERNS ----
  saveNavigationPattern(
    platform: PlatformId,
    domain: string,
    stepSignature: string,
    fieldMappings: Record<string, string>
  ): void {
    const now = new Date().toISOString();
    this.db.run(
      `INSERT INTO navigation_patterns (id, platform, domain, step_signature, field_mappings_json, success_count, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?)
       ON CONFLICT(platform, domain, step_signature) DO UPDATE SET
         field_mappings_json = excluded.field_mappings_json,
         success_count = navigation_patterns.success_count + 1,
         updated_at = excluded.updated_at`,
      [crypto.randomUUID(), platform, domain, stepSignature, JSON.stringify(fieldMappings), now]
    );
  }

  getNavigationPattern(
    platform: PlatformId,
    domain: string,
    stepSignature: string
  ): Record<string, string> | null {
    const row = this.db.get<{ field_mappings_json: string }>(
      'SELECT field_mappings_json FROM navigation_patterns WHERE platform = ? AND domain = ? AND step_signature = ?',
      [platform, domain, stepSignature]
    );
    return row ? (JSON.parse(row.field_mappings_json) as Record<string, string>) : null;
  }

  // ---- TASKS ----
  enqueueTask(
    type: TaskType,
    payload: Record<string, unknown>,
    maxAttempts = 3,
    nextRunAt?: string
  ): TaskRecord {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db.run(
      `INSERT INTO tasks (id, type, payload_json, status, attempts, max_attempts, next_run_at, created_at, updated_at)
       VALUES (?, ?, ?, 'pending', 0, ?, ?, ?, ?)`,
      [id, type, JSON.stringify(payload), maxAttempts, nextRunAt ?? now, now, now]
    );
    return this.listTasks(500).find((t) => t.id === id)!;
  }

  listTasks(limit = 200): TaskRecord[] {
    const rows = this.db.all<Record<string, unknown>>(
      'SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?',
      [limit]
    );
    return rows.map((r) => ({
      id: String(r.id),
      type: r.type as TaskType,
      payload: JSON.parse(String(r.payload_json || '{}')) as Record<string, unknown>,
      status: r.status as TaskStatus,
      attempts: Number(r.attempts),
      maxAttempts: Number(r.max_attempts),
      nextRunAt: String(r.next_run_at),
      lastError: r.last_error ? String(r.last_error) : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  claimNextDueTask(allowAutoResumeQuota = true): TaskRecord | null {
    const now = this.nowProvider().toISOString();
    const statusClause = allowAutoResumeQuota
      ? `status IN ('pending', 'deferred_daily_limit', 'paused_quota')`
      : `status IN ('pending', 'deferred_daily_limit')`;
    const row = this.db.get<Record<string, unknown>>(
      `SELECT * FROM tasks
       WHERE ${statusClause} AND next_run_at <= ?
       ORDER BY created_at ASC LIMIT 1`,
      [now]
    );
    if (!row) return null;
    const id = String(row.id);
    // Do NOT increment error attempts here; error attempts are incremented only on real execution errors,
    // keeping quota pauses and daily-limit deferrals completely separate from error retries.
    this.db.run(`UPDATE tasks SET status = 'running', updated_at = ? WHERE id = ?`, [now, id]);
    return this.listTasks(500).find((t) => t.id === id) ?? null;
  }

  resumeQuotaPausedTasks(): number {
    const paused = this.db.all<{ id: string }>(
      `SELECT id FROM tasks WHERE status = 'paused_quota'`
    );
    if (paused.length === 0) return 0;
    const now = new Date().toISOString();
    this.db.run(
      `UPDATE tasks SET status = 'pending', next_run_at = ?, updated_at = ? WHERE status = 'paused_quota'`,
      [now, now]
    );
    return paused.length;
  }

  updateTaskStatus(
    id: string,
    status: TaskStatus,
    options?: { nextRunAt?: string; lastError?: string | null; attempts?: number }
  ): void {
    const now = new Date().toISOString();
    this.db.run(
      `UPDATE tasks SET
        status = ?,
        attempts = COALESCE(?, attempts),
        next_run_at = COALESCE(?, next_run_at),
        last_error = ?,
        updated_at = ?
       WHERE id = ?`,
      [
        status,
        options?.attempts ?? null,
        options?.nextRunAt ?? null,
        options?.lastError !== undefined
          ? options.lastError
            ? redactSecrets(options.lastError)
            : null
          : null,
        now,
        id,
      ]
    );
  }

  recoverInterruptedTasks(): number {
    return this.db.transaction(() => {
      const nowDate = this.nowProvider();
      const now = nowDate.toISOString();
      const todayLocal = getLocalDateKey(nowDate);

      // 1. Any application interrupted mid-submit ('submitting') becomes 'submission_pending_verification'
      //    so the app NEVER auto-resubmits an uncertain crashed submission after restart!
      const midSubmitApps = this.db.all<{
        id: string;
        job_id: string;
        job_title: string;
        platform: string;
        evidence_json: string | null;
      }>(
        `SELECT id, job_id, job_title, platform, evidence_json
         FROM applications WHERE status = 'submitting'`
      );

      const protectedJobIds = new Set<string>();
      for (const app of midSubmitApps) {
        protectedJobIds.add(app.job_id);
        this.db.run(
          `UPDATE applications
           SET status = 'submission_pending_verification',
               approval_token = NULL,
               submitted_at = COALESCE(submitted_at, ?),
               submitted_local_date = COALESCE(submitted_local_date, ?),
               error_message = 'O aplicativo foi encerrado durante o envio desta candidatura. Verifique na plataforma antes de qualquer nova tentativa.',
               updated_at = ?
           WHERE id = ?`,
          [now, todayLocal, now, app.id]
        );
        this.db.run(`UPDATE jobs SET status = 'submission_pending_verification' WHERE id = ?`, [
          app.job_id,
        ]);
        this.db.run(
          `UPDATE daily_apply_reservations
           SET status = 'consumed', updated_at = ?
           WHERE job_id = ? AND status = 'in_flight'`,
          [now, app.job_id]
        );
        const evidence = app.evidence_json
          ? (JSON.parse(app.evidence_json) as ApplicationEvidence)
          : null;
        this.createIntervention({
          jobId: app.job_id,
          applicationId: app.id,
          platform: app.platform as PlatformId,
          reason: 'submission_verification',
          title: 'Verificação manual de envio interrompido',
          question: `O envio para "${app.job_title}" foi interrompido por reinicialização após iniciar a submissão. Confirme se a candidatura foi registrada pela plataforma.`,
          pageUrl: evidence?.finalUrl ?? null,
        });
      }

      // 2. Preserve existing 'submission_pending_verification' applications cleanly on restart
      const pendingVerifyApps = this.db.all<{ job_id: string }>(
        `SELECT job_id FROM applications WHERE status = 'submission_pending_verification'`
      );
      for (const app of pendingVerifyApps) {
        protectedJobIds.add(app.job_id);
        this.db.run(
          `UPDATE jobs SET status = 'submission_pending_verification'
           WHERE id = ? AND status != 'submission_pending_verification'`,
          [app.job_id]
        );
      }

      // 3. Release any remaining orphaned in-flight reservations that were not mid-submit
      this.db.run(
        `UPDATE daily_apply_reservations SET status = 'released', updated_at = ? WHERE status = 'in_flight'`,
        [now]
      );

      // 4. Cancel queued/running submit or autonomous tasks for protected (uncertain) jobs,
      //    and recover all other interrupted running tasks to pending.
      const runningTasks = this.db.all<{ id: string; type: string; payload_json: string }>(
        `SELECT id, type, payload_json FROM tasks WHERE status = 'running'`
      );
      let recovered = 0;
      for (const t of runningTasks) {
        const payload = JSON.parse(t.payload_json || '{}') as Record<string, unknown>;
        const jobId = typeof payload.jobId === 'string' ? payload.jobId : null;
        if (
          jobId &&
          protectedJobIds.has(jobId) &&
          (t.type === 'submit_application' || t.type === 'autonomous_apply')
        ) {
          this.db.run(
            `UPDATE tasks
             SET status = 'cancelled',
                 last_error = 'Cancelada na recuperação pós-reinicialização: envio anterior aguarda verificação humana.',
                 updated_at = ?
             WHERE id = ?`,
            [now, t.id]
          );
        } else {
          this.db.run(
            `UPDATE tasks
             SET status = 'pending',
                 next_run_at = ?,
                 last_error = 'Recuperada após reinicialização do aplicativo',
                 updated_at = ?
             WHERE id = ?`,
            [now, now, t.id]
          );
          recovered++;
        }
      }

      // Also cancel any pending/deferred submit/autonomous tasks for protected jobs
      if (protectedJobIds.size > 0) {
        const queuedSubmitTasks = this.db.all<{ id: string; payload_json: string }>(
          `SELECT id, payload_json FROM tasks
           WHERE type IN ('submit_application', 'autonomous_apply')
             AND status IN ('pending', 'deferred_daily_limit', 'paused_quota')`
        );
        for (const t of queuedSubmitTasks) {
          const payload = JSON.parse(t.payload_json || '{}') as Record<string, unknown>;
          const jobId = typeof payload.jobId === 'string' ? payload.jobId : null;
          if (jobId && protectedJobIds.has(jobId)) {
            this.db.run(
              `UPDATE tasks
               SET status = 'cancelled',
                   last_error = 'Cancelada: envio anterior aguarda verificação humana.',
                   updated_at = ?
               WHERE id = ?`,
              [now, t.id]
            );
          }
        }
      }

      return recovered;
    });
  }

  // ---- ACTIVITY LOGS ----
  addLog(
    level: LogLevel,
    module: string,
    message: string,
    options?: { platform?: PlatformId | null; details?: Record<string, unknown> | null }
  ): ActivityLogRecord {
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const safeMsg = redactSecrets(message);
    const safeDetails = options?.details
      ? JSON.parse(redactSecrets(JSON.stringify(options.details)))
      : null;

    this.db.run(
      `INSERT INTO activity_logs (id, level, module, platform, message, details_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        level,
        module,
        options?.platform ?? null,
        safeMsg,
        safeDetails ? JSON.stringify(safeDetails) : null,
        createdAt,
      ]
    );

    return {
      id,
      level,
      module,
      platform: options?.platform ?? null,
      message: safeMsg,
      details: safeDetails,
      createdAt,
    };
  }

  listLogs(limit = 200): ActivityLogRecord[] {
    const rows = this.db.all<Record<string, unknown>>(
      'SELECT * FROM activity_logs ORDER BY created_at DESC LIMIT ?',
      [limit]
    );
    return rows.map((r) => ({
      id: String(r.id),
      level: r.level as LogLevel,
      module: String(r.module),
      platform: r.platform ? (r.platform as PlatformId) : null,
      message: String(r.message),
      details: r.details_json ? (JSON.parse(String(r.details_json)) as Record<string, unknown>) : null,
      createdAt: String(r.created_at),
    }));
  }

  // ---- DASHBOARD METRICS ----
  getDashboardMetrics(): DashboardMetrics {
    const settings = this.getSettings();
    const jobs = this.listJobs({ limit: 5000 });
    const apps = this.listApplications(5000);
    const pendingInterventions = this.listInterventions('pending').length;

    const analyzed = jobs.filter((j) => j.score !== null);
    const highFit = analyzed.filter((j) => (j.score ?? 0) >= settings.minCompatibilityScore);
    const discarded = jobs.filter((j) => j.status === 'discarded' || j.status === 'filtered_out' || j.status === 'expired');
    const confirmedApps = apps.filter((a) => a.status === 'confirmed').length;
    const awaitingApproval = apps.filter((a) => a.status === 'awaiting_approval').length;
    const pendingVerificationApplications = apps.filter(
      (a) => a.status === 'submission_pending_verification'
    ).length;
    const avgScore =
      analyzed.length > 0
        ? Math.round(analyzed.reduce((acc, j) => acc + (j.score ?? 0), 0) / analyzed.length)
        : 0;

    const platformMap = new Map<PlatformId, { count: number; scoreSum: number; scored: number }>();
    for (const j of jobs) {
      const curr = platformMap.get(j.platform) ?? { count: 0, scoreSum: 0, scored: 0 };
      curr.count++;
      if (j.score !== null) {
        curr.scoreSum += j.score;
        curr.scored++;
      }
      platformMap.set(j.platform, curr);
    }

    const byPlatform = Array.from(platformMap.entries()).map(([platform, v]) => ({
      platform,
      count: v.count,
      avgScore: v.scored > 0 ? Math.round(v.scoreSum / v.scored) : 0,
    }));

    return {
      totalJobs: jobs.length,
      analyzedJobs: analyzed.length,
      highFitJobs: highFit.length,
      discardedJobs: discarded.length,
      confirmedApplications: confirmedApps,
      awaitingApproval,
      pendingVerificationApplications,
      pendingInterventions,
      averageScore: avgScore,
      todayApplications: this.countTodayApplications(),
      maxApplicationsPerDay: settings.maxApplicationsPerDay,
      byPlatform,
      funnel: [
        { stage: 'Encontradas', count: jobs.length },
        { stage: 'Analisadas', count: analyzed.length },
        { stage: 'Compatíveis', count: highFit.length },
        { stage: 'Preparadas', count: apps.length },
        { stage: 'Confirmadas', count: confirmedApps },
      ],
    };
  }

  // ---- PRIVACY (EXPORT & PURGE) ----
  exportAllUserData(): Record<string, unknown> {
    return {
      exportedAt: new Date().toISOString(),
      note: 'Chaves de API criptografadas e tokens não são incluídos em texto puro na exportação.',
      profile: this.getProfile(),
      settings: this.getSettings(),
      qaMemory: this.listQaMemory(),
      jobs: this.listJobs({ limit: 5000 }),
      applications: this.listApplications(5000),
      interventions: this.listInterventions(),
      groqKeysMetadata: this.listGroqKeys(),
      groqQuotas: this.listGroqQuotas(),
      groqModelLimits: this.listGroqModelLimits(),
      groqUsage: this.getGroqUsageSummary(),
      activityLogs: this.listLogs(1000),
    };
  }

  purgeAllUserData(): void {
    this.db.transaction(() => {
      for (const table of [
        'profile',
        'groq_keys',
        'groq_quotas',
        'groq_model_limits',
        'groq_model_catalog',
        'groq_usage',
        'daily_apply_reservations',
        'applications',
        'interventions',
        'jobs',
        'qa_memory',
        'navigation_patterns',
        'tasks',
        'activity_logs',
        'platform_configs',
        'app_settings',
      ]) {
        this.db.run(`DELETE FROM ${table}`);
      }
    });
    this.ensureDefaults();
  }
}
