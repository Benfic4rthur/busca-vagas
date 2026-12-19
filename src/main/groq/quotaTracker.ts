import crypto from 'node:crypto';
import type {
  GroqMetricSource,
  GroqModelDefaultLimits,
  GroqModelLimitConfig,
  GroqProjectQuotaState,
  GroqQuotaState,
  GroqTaskType,
} from '../../shared/types';
import type { AppRepositories } from '../db/repositories';
import type { GroqRateLimitDimension, GroqRateLimitHeaders } from './client';
import { getDefaultModelLimits, type TokenEstimateBreakdown } from './modelCatalog';

export interface ActiveReservation {
  id: string;
  orgGroup: string;
  projectGroup: string;
  modelId: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  createdAtMs: number;
}

export type QuotaBlockDimension = 'cooldown' | 'rpd' | 'tpm' | 'tpd' | 'rpm' | 'itpm' | 'otpm';

export interface QuotaReservationAttempt {
  reserved: boolean;
  reservationId?: string;
  blockedBy?: QuotaBlockDimension;
  blockedScope?: 'org' | 'project' | 'both';
  blockedDimensions?: string[];
  waitUntilMs: number | null;
}

export interface EffectiveModelLimits extends GroqModelDefaultLimits {
  isPaidModel: boolean;
}

interface DimensionBlock {
  dim: QuotaBlockDimension;
  scope: 'org' | 'project';
  waitMs: number;
}

const ONE_MINUTE_MS = 60_000;
const RESERVATION_STALE_MS = 5 * 60_000;

function getUtcDayStartIso(nowMs: number): string {
  const d = new Date(nowMs);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0)).toISOString();
}

function getNextUtcDayStartMs(nowMs: number): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
}

function minNullable(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

function isConfirmedHeaderActive(params: {
  source: GroqMetricSource;
  resetAt: string | null;
  updatedAt: string;
  nowMs: number;
  kind: 'rpd' | 'tpm';
}): boolean {
  if (params.source !== 'confirmed') return false;
  if (params.resetAt) {
    const resetMs = Date.parse(params.resetAt);
    return Number.isFinite(resetMs) && resetMs > params.nowMs;
  }
  const updatedMs = Date.parse(params.updatedAt);
  if (!Number.isFinite(updatedMs)) return false;
  if (params.kind === 'rpd') {
    return params.updatedAt >= getUtcDayStartIso(params.nowMs);
  }
  return updatedMs + ONE_MINUTE_MS > params.nowMs;
}

/**
 * Independent, reusable Groq quota tracker shared by all application agents.
 *
 * Responsibilities:
 * - Enforces organization-level shared ceilings (TPM, TPD, RPM, RPD, ITPM, OTPM) per (orgGroup, modelId)
 * - Enforces independent project-level consumption, reservations, and limits per (orgGroup, projectGroup, modelId)
 *   simultaneously with the shared organization ceiling
 * - Performs pre-flight token/request reservations and reconciles them with actual usage + HTTP headers
 * - Preserves confirmed HTTP header metrics when subsequent responses omit headers, and expires them accurately
 * - Computes recovery times using ONLY blocked dimensions (max per alternative across all blocked dimensions)
 * - Persists all counters across restarts via SQLite
 */
export class GroqQuotaTracker {
  private readonly reservations = new Map<string, ActiveReservation>();

  constructor(private readonly repos: AppRepositories) {}

  private nowMs(): number {
    return this.repos.now().getTime();
  }

  private pruneStaleReservations(nowMs: number): void {
    for (const [id, res] of this.reservations.entries()) {
      if (nowMs - res.createdAtMs > RESERVATION_STALE_MS) {
        this.reservations.delete(id);
      }
    }
  }

  private sumReservations(
    orgGroup: string,
    modelId: string,
    projectGroup?: string | null
  ): {
    requests: number;
    tokens: number;
    inputTokens: number;
    outputTokens: number;
  } {
    let requests = 0;
    let tokens = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    for (const res of this.reservations.values()) {
      if (res.orgGroup !== orgGroup || res.modelId !== modelId) continue;
      if (projectGroup !== undefined && projectGroup !== null && res.projectGroup !== projectGroup) {
        continue;
      }
      requests += 1;
      tokens += res.totalTokens;
      inputTokens += res.promptTokens;
      outputTokens += res.completionTokens;
    }
    return { requests, tokens, inputTokens, outputTokens };
  }

  /**
   * Resolves organization-level ceiling limits:
   * org override -> global override -> catalog free-tier default.
   */
  resolveOrgLimits(orgGroup: string, modelId: string): EffectiveModelLimits {
    const defaults = getDefaultModelLimits(modelId);
    const allConfigs: GroqModelLimitConfig[] = this.repos.listGroqModelLimits();
    const orgScope = orgGroup ? `org:${orgGroup}` : null;

    const match =
      (orgScope ? allConfigs.find((c) => c.scopeKey === orgScope && c.modelId === modelId) : undefined) ??
      allConfigs.find((c) => c.scopeKey === 'global' && c.modelId === modelId);

    if (!match) {
      return {
        ...defaults,
        isPaidModel: false,
      };
    }

    return {
      tpm: match.tpm ?? defaults.tpm,
      tpd: match.tpd ?? defaults.tpd,
      rpm: match.rpm ?? defaults.rpm,
      rpd: match.rpd ?? defaults.rpd,
      itpm: match.itpm ?? defaults.itpm,
      otpm: match.otpm ?? defaults.otpm,
      isPaidModel: match.isPaidModel,
    };
  }

  /**
   * Returns an explicit project-level limit override if configured for (orgGroup, projectGroup, modelId).
   */
  resolveProjectLimitConfig(
    orgGroup: string,
    projectGroup: string | null | undefined,
    modelId: string
  ): GroqModelLimitConfig | null {
    if (!orgGroup || !projectGroup) return null;
    const projScope = `org:${orgGroup}:proj:${projectGroup}`;
    return (
      this.repos
        .listGroqModelLimits()
        .find((c) => c.scopeKey === projScope && c.modelId === modelId) ?? null
    );
  }

  /**
   * Resolves effective limits for a model in priority order:
   * org+project override -> org override -> global override -> catalog free-tier default.
   */
  resolveLimits(
    orgGroup: string,
    modelId: string,
    projectGroup?: string | null
  ): EffectiveModelLimits {
    const orgLimits = this.resolveOrgLimits(orgGroup, modelId);
    const projMatch = this.resolveProjectLimitConfig(orgGroup, projectGroup, modelId);
    if (!projMatch) return orgLimits;

    return {
      tpm: projMatch.tpm ?? orgLimits.tpm,
      tpd: projMatch.tpd ?? orgLimits.tpd,
      rpm: projMatch.rpm ?? orgLimits.rpm,
      rpd: projMatch.rpd ?? orgLimits.rpd,
      itpm: projMatch.itpm ?? orgLimits.itpm,
      otpm: projMatch.otpm ?? orgLimits.otpm,
      isPaidModel: projMatch.isPaidModel || orgLimits.isPaidModel,
    };
  }

  private collectOrgBlocks(
    q: {
      cooldownUntil: string | null;
      remainingRequests: number | null;
      resetRequestsAt: string | null;
      remainingTokens: number | null;
      resetTokensAt: string | null;
      remainingTpd: number | null;
      resetTpdAt: string | null;
      remainingRpm: number | null;
      resetRpmAt: string | null;
      remainingItpm: number | null;
      remainingOtpm: number | null;
    },
    nowMs: number,
    needed: { requests: number; totalTokens: number; promptTokens: number; completionTokens: number }
  ): DimensionBlock[] {
    const blocks: DimensionBlock[] = [];

    if (q.cooldownUntil) {
      const cdMs = Date.parse(q.cooldownUntil);
      if (Number.isFinite(cdMs) && cdMs > nowMs) {
        blocks.push({ dim: 'cooldown', scope: 'org', waitMs: cdMs });
      }
    }

    if (q.remainingRequests !== null && q.remainingRequests < needed.requests) {
      const resetMs = q.resetRequestsAt ? Date.parse(q.resetRequestsAt) : getNextUtcDayStartMs(nowMs);
      blocks.push({
        dim: 'rpd',
        scope: 'org',
        waitMs: Number.isFinite(resetMs) ? Math.max(nowMs + 1000, resetMs) : getNextUtcDayStartMs(nowMs),
      });
    }

    if (q.remainingTokens !== null && q.remainingTokens < needed.totalTokens) {
      const resetMs = q.resetTokensAt ? Date.parse(q.resetTokensAt) : nowMs + ONE_MINUTE_MS;
      blocks.push({
        dim: 'tpm',
        scope: 'org',
        waitMs: Number.isFinite(resetMs) ? Math.max(nowMs + 1000, resetMs) : nowMs + ONE_MINUTE_MS,
      });
    }

    if (q.remainingTpd !== null && q.remainingTpd < needed.totalTokens) {
      const resetMs = q.resetTpdAt ? Date.parse(q.resetTpdAt) : getNextUtcDayStartMs(nowMs);
      blocks.push({
        dim: 'tpd',
        scope: 'org',
        waitMs: Number.isFinite(resetMs) ? Math.max(nowMs + 1000, resetMs) : getNextUtcDayStartMs(nowMs),
      });
    }

    if (q.remainingRpm !== null && q.remainingRpm < needed.requests) {
      const resetMs = q.resetRpmAt ? Date.parse(q.resetRpmAt) : nowMs + ONE_MINUTE_MS;
      blocks.push({
        dim: 'rpm',
        scope: 'org',
        waitMs: Number.isFinite(resetMs) ? Math.max(nowMs + 1000, resetMs) : nowMs + ONE_MINUTE_MS,
      });
    }

    if (q.remainingItpm !== null && q.remainingItpm < needed.promptTokens) {
      const resetMs = q.resetRpmAt ? Date.parse(q.resetRpmAt) : nowMs + ONE_MINUTE_MS;
      blocks.push({
        dim: 'itpm',
        scope: 'org',
        waitMs: Number.isFinite(resetMs) ? Math.max(nowMs + 1000, resetMs) : nowMs + ONE_MINUTE_MS,
      });
    }

    if (q.remainingOtpm !== null && q.remainingOtpm < needed.completionTokens) {
      const resetMs = q.resetRpmAt ? Date.parse(q.resetRpmAt) : nowMs + ONE_MINUTE_MS;
      blocks.push({
        dim: 'otpm',
        scope: 'org',
        waitMs: Number.isFinite(resetMs) ? Math.max(nowMs + 1000, resetMs) : nowMs + ONE_MINUTE_MS,
      });
    }

    return blocks;
  }

  private collectProjectBlocks(
    p: {
      remainingRpd: number | null;
      resetRpdAt: string | null;
      remainingTpm: number | null;
      resetTpmAt: string | null;
      remainingTpd: number | null;
      resetTpdAt: string | null;
      remainingRpm: number | null;
      resetRpmAt: string | null;
      remainingItpm: number | null;
      remainingOtpm: number | null;
    },
    nowMs: number,
    needed: { requests: number; totalTokens: number; promptTokens: number; completionTokens: number }
  ): DimensionBlock[] {
    const blocks: DimensionBlock[] = [];

    if (p.remainingRpd !== null && p.remainingRpd < needed.requests) {
      const resetMs = p.resetRpdAt ? Date.parse(p.resetRpdAt) : getNextUtcDayStartMs(nowMs);
      blocks.push({
        dim: 'rpd',
        scope: 'project',
        waitMs: Number.isFinite(resetMs) ? Math.max(nowMs + 1000, resetMs) : getNextUtcDayStartMs(nowMs),
      });
    }

    if (p.remainingTpm !== null && p.remainingTpm < needed.totalTokens) {
      const resetMs = p.resetTpmAt ? Date.parse(p.resetTpmAt) : nowMs + ONE_MINUTE_MS;
      blocks.push({
        dim: 'tpm',
        scope: 'project',
        waitMs: Number.isFinite(resetMs) ? Math.max(nowMs + 1000, resetMs) : nowMs + ONE_MINUTE_MS,
      });
    }

    if (p.remainingTpd !== null && p.remainingTpd < needed.totalTokens) {
      const resetMs = p.resetTpdAt ? Date.parse(p.resetTpdAt) : getNextUtcDayStartMs(nowMs);
      blocks.push({
        dim: 'tpd',
        scope: 'project',
        waitMs: Number.isFinite(resetMs) ? Math.max(nowMs + 1000, resetMs) : getNextUtcDayStartMs(nowMs),
      });
    }

    if (p.remainingRpm !== null && p.remainingRpm < needed.requests) {
      const resetMs = p.resetRpmAt ? Date.parse(p.resetRpmAt) : nowMs + ONE_MINUTE_MS;
      blocks.push({
        dim: 'rpm',
        scope: 'project',
        waitMs: Number.isFinite(resetMs) ? Math.max(nowMs + 1000, resetMs) : nowMs + ONE_MINUTE_MS,
      });
    }

    if (p.remainingItpm !== null && p.remainingItpm < needed.promptTokens) {
      const resetMs = p.resetRpmAt ? Date.parse(p.resetRpmAt) : nowMs + ONE_MINUTE_MS;
      blocks.push({
        dim: 'itpm',
        scope: 'project',
        waitMs: Number.isFinite(resetMs) ? Math.max(nowMs + 1000, resetMs) : nowMs + ONE_MINUTE_MS,
      });
    }

    if (p.remainingOtpm !== null && p.remainingOtpm < needed.completionTokens) {
      const resetMs = p.resetRpmAt ? Date.parse(p.resetRpmAt) : nowMs + ONE_MINUTE_MS;
      blocks.push({
        dim: 'otpm',
        scope: 'project',
        waitMs: Number.isFinite(resetMs) ? Math.max(nowMs + 1000, resetMs) : nowMs + ONE_MINUTE_MS,
      });
    }

    return blocks;
  }

  /**
   * Computes complete real-time ORGANIZATION-LEVEL quota state for (orgGroup, modelId), combining:
   * - Confirmed Groq HTTP headers (x-ratelimit-*-requests for RPD, x-ratelimit-*-tokens for TPM)
   * - Persisted rolling 1-minute and UTC-day usage windows across ALL projects in the organization
   * - In-flight pre-reserved tokens/requests across ALL projects in the organization
   */
  getEffectiveQuotaState(orgGroup: string, modelId: string): GroqQuotaState {
    const nowMs = this.nowMs();
    this.pruneStaleReservations(nowMs);

    const limits = this.resolveOrgLimits(orgGroup, modelId);
    const raw = this.repos.getRawGroqQuota(orgGroup, modelId);

    const minuteSinceIso = new Date(nowMs - ONE_MINUTE_MS).toISOString();
    const daySinceIso = getUtcDayStartIso(nowMs);

    const minuteUsage = this.repos.getGroqWindowUsage(orgGroup, modelId, minuteSinceIso);
    const dayUsage = this.repos.getGroqWindowUsage(orgGroup, modelId, daySinceIso);
    const reserved = this.sumReservations(orgGroup, modelId);

    const minuteResetMs = minuteUsage.oldestCreatedAt
      ? Math.max(nowMs + 1000, Date.parse(minuteUsage.oldestCreatedAt) + ONE_MINUTE_MS)
      : nowMs + ONE_MINUTE_MS;
    const dayResetMs = getNextUtcDayStartMs(nowMs);

    // Check if confirmed RPD header window is still valid (not expired)
    const rpdHeaderValid =
      raw !== null &&
      isConfirmedHeaderActive({
        source: raw.rpdSource,
        resetAt: raw.resetRequestsAt,
        updatedAt: raw.updatedAt,
        nowMs,
        kind: 'rpd',
      });

    const limitRequests = rpdHeaderValid
      ? raw.limitRequests ?? limits.rpd
      : limits.rpd ?? null;
    const remainingRequests =
      rpdHeaderValid && raw.remainingRequests !== null
        ? Math.max(0, raw.remainingRequests - raw.rpdUnreconciledRequests - reserved.requests)
        : limitRequests !== null
          ? Math.max(0, limitRequests - dayUsage.requests - reserved.requests)
          : null;
    const resetRequestsAt =
      rpdHeaderValid && raw.resetRequestsAt
        ? raw.resetRequestsAt
        : new Date(dayResetMs).toISOString();
    const rpdSource: GroqMetricSource =
      rpdHeaderValid && raw.remainingRequests !== null && raw.rpdUnreconciledRequests === 0
        ? 'confirmed'
        : 'estimated';

    // Check if confirmed TPM header window is still valid (not expired)
    const tpmHeaderValid =
      raw !== null &&
      isConfirmedHeaderActive({
        source: raw.tpmSource,
        resetAt: raw.resetTokensAt,
        updatedAt: raw.updatedAt,
        nowMs,
        kind: 'tpm',
      });

    const limitTokens = tpmHeaderValid
      ? raw.limitTokens ?? limits.tpm
      : limits.tpm ?? null;
    const remainingTokens =
      tpmHeaderValid && raw.remainingTokens !== null
        ? Math.max(0, raw.remainingTokens - raw.tpmUnreconciledTokens - reserved.tokens)
        : limitTokens !== null
          ? Math.max(0, limitTokens - minuteUsage.totalTokens - reserved.tokens)
          : null;
    const resetTokensAt =
      tpmHeaderValid && raw.resetTokensAt
        ? raw.resetTokensAt
        : new Date(minuteResetMs).toISOString();
    const tpmSource: GroqMetricSource =
      tpmHeaderValid && raw.remainingTokens !== null && raw.tpmUnreconciledTokens === 0
        ? 'confirmed'
        : 'estimated';

    // Local tracked TPD
    const limitTpd = limits.tpd;
    const usedTpd = dayUsage.totalTokens;
    const remainingTpd =
      limitTpd !== null ? Math.max(0, limitTpd - usedTpd - reserved.tokens) : null;
    const resetTpdAt = new Date(dayResetMs).toISOString();

    // Local tracked RPM
    const limitRpm = limits.rpm;
    const usedRpm = minuteUsage.requests;
    const remainingRpm =
      limitRpm !== null ? Math.max(0, limitRpm - usedRpm - reserved.requests) : null;
    const resetRpmAt = new Date(minuteResetMs).toISOString();

    // Local tracked ITPM / OTPM (when applicable)
    const limitItpm = limits.itpm;
    const usedItpm = minuteUsage.promptTokens;
    const remainingItpm =
      limitItpm !== null ? Math.max(0, limitItpm - usedItpm - reserved.inputTokens) : null;

    const limitOtpm = limits.otpm;
    const usedOtpm = minuteUsage.completionTokens;
    const remainingOtpm =
      limitOtpm !== null ? Math.max(0, limitOtpm - usedOtpm - reserved.outputTokens) : null;

    // Active cooldown
    let cooldownUntil: string | null = null;
    if (raw?.cooldownUntil) {
      const cdMs = Date.parse(raw.cooldownUntil);
      if (Number.isFinite(cdMs) && cdMs > nowMs) {
        cooldownUntil = raw.cooldownUntil;
      }
    }

    // Compute currently blocked dimensions & max recovery across ONLY blocked dimensions
    const blocks = this.collectOrgBlocks(
      {
        cooldownUntil,
        remainingRequests,
        resetRequestsAt,
        remainingTokens,
        resetTokensAt,
        remainingTpd,
        resetTpdAt,
        remainingRpm,
        resetRpmAt,
        remainingItpm,
        remainingOtpm,
      },
      nowMs,
      { requests: 1, totalTokens: 1, promptTokens: 1, completionTokens: 1 }
    );
    const blockedDimensions = Array.from(new Set(blocks.map((b) => b.dim)));
    const recoveryMs =
      blocks.length > 0 ? blocks.reduce((acc, cur) => Math.max(acc, cur.waitMs), 0) : null;

    return {
      orgGroup,
      modelId,
      limitRequests,
      remainingRequests,
      resetRequestsAt,
      rpdSource,
      limitTokens,
      remainingTokens,
      resetTokensAt,
      tpmSource,
      limitTpd,
      usedTpd,
      remainingTpd,
      resetTpdAt,
      tpdSource: 'estimated',
      limitRpm,
      usedRpm,
      remainingRpm,
      resetRpmAt,
      rpmSource: 'estimated',
      limitItpm,
      usedItpm,
      remainingItpm,
      itpmSource: 'estimated',
      limitOtpm,
      usedOtpm,
      remainingOtpm,
      otpmSource: 'estimated',
      reservedRequests: reserved.requests,
      reservedTokens: reserved.tokens,
      reservedInputTokens: reserved.inputTokens,
      reservedOutputTokens: reserved.outputTokens,
      cooldownUntil,
      lastRateLimitDimension: raw?.lastRateLimitDimension ?? null,
      blockedDimensions,
      recoveryAt: recoveryMs !== null ? new Date(recoveryMs).toISOString() : null,
      updatedAt: raw?.updatedAt ?? new Date(nowMs).toISOString(),
    };
  }

  /**
   * Computes real-time PROJECT-LEVEL quota state for (orgGroup, projectGroup, modelId),
   * tracking project usage & reservations separately while simultaneously respecting the
   * shared organization ceiling.
   */
  getProjectQuotaState(
    orgGroup: string,
    projectGroup: string,
    modelId: string
  ): GroqProjectQuotaState {
    const nowMs = this.nowMs();
    this.pruneStaleReservations(nowMs);

    const orgState = this.getEffectiveQuotaState(orgGroup, modelId);
    const projConfig = this.resolveProjectLimitConfig(orgGroup, projectGroup, modelId);

    const minuteSinceIso = new Date(nowMs - ONE_MINUTE_MS).toISOString();
    const daySinceIso = getUtcDayStartIso(nowMs);

    const projMinute = this.repos.getGroqWindowUsage(orgGroup, modelId, minuteSinceIso, projectGroup);
    const projDay = this.repos.getGroqWindowUsage(orgGroup, modelId, daySinceIso, projectGroup);
    const projReserved = this.sumReservations(orgGroup, modelId, projectGroup);

    const projMinuteResetMs = projMinute.oldestCreatedAt
      ? Math.max(nowMs + 1000, Date.parse(projMinute.oldestCreatedAt) + ONE_MINUTE_MS)
      : nowMs + ONE_MINUTE_MS;
    const dayResetMs = getNextUtcDayStartMs(nowMs);

    const limitTpm = projConfig?.tpm ?? null;
    const usedTpm = projMinute.totalTokens;
    const remainingTpm =
      limitTpm !== null ? Math.max(0, limitTpm - usedTpm - projReserved.tokens) : null;
    const resetTpmAt = new Date(projMinuteResetMs).toISOString();

    const limitTpd = projConfig?.tpd ?? null;
    const usedTpd = projDay.totalTokens;
    const remainingTpd =
      limitTpd !== null ? Math.max(0, limitTpd - usedTpd - projReserved.tokens) : null;
    const resetTpdAt = new Date(dayResetMs).toISOString();

    const limitRpm = projConfig?.rpm ?? null;
    const usedRpm = projMinute.requests;
    const remainingRpm =
      limitRpm !== null ? Math.max(0, limitRpm - usedRpm - projReserved.requests) : null;
    const resetRpmAt = new Date(projMinuteResetMs).toISOString();

    const limitRpd = projConfig?.rpd ?? null;
    const usedRpd = projDay.requests;
    const remainingRpd =
      limitRpd !== null ? Math.max(0, limitRpd - usedRpd - projReserved.requests) : null;
    const resetRpdAt = new Date(dayResetMs).toISOString();

    const limitItpm = projConfig?.itpm ?? null;
    const usedItpm = projMinute.promptTokens;
    const remainingItpm =
      limitItpm !== null ? Math.max(0, limitItpm - usedItpm - projReserved.inputTokens) : null;

    const limitOtpm = projConfig?.otpm ?? null;
    const usedOtpm = projMinute.completionTokens;
    const remainingOtpm =
      limitOtpm !== null ? Math.max(0, limitOtpm - usedOtpm - projReserved.outputTokens) : null;

    const needed = { requests: 1, totalTokens: 1, promptTokens: 1, completionTokens: 1 };
    const orgBlocks = this.collectOrgBlocks(orgState, nowMs, needed);
    const projBlocks = this.collectProjectBlocks(
      {
        remainingRpd,
        resetRpdAt,
        remainingTpm,
        resetTpmAt,
        remainingTpd,
        resetTpdAt,
        remainingRpm,
        resetRpmAt,
        remainingItpm,
        remainingOtpm,
      },
      nowMs,
      needed
    );

    const allBlocks = [...orgBlocks, ...projBlocks];
    const blockedDimensions = Array.from(
      new Set(allBlocks.map((b) => (b.scope === 'project' ? `project:${b.dim}` : b.dim)))
    );
    const recoveryMs =
      allBlocks.length > 0 ? allBlocks.reduce((acc, cur) => Math.max(acc, cur.waitMs), 0) : null;

    return {
      orgGroup,
      projectGroup,
      modelId,
      hasProjectLimits: projConfig !== null,
      limitTpm,
      usedTpm,
      remainingTpm,
      resetTpmAt,
      limitTpd,
      usedTpd,
      remainingTpd,
      resetTpdAt,
      limitRpm,
      usedRpm,
      remainingRpm,
      resetRpmAt,
      limitRpd,
      usedRpd,
      remainingRpd,
      resetRpdAt,
      limitItpm,
      usedItpm,
      remainingItpm,
      limitOtpm,
      usedOtpm,
      remainingOtpm,
      effectiveRemainingTpm: minNullable(remainingTpm, orgState.remainingTokens),
      effectiveRemainingTpd: minNullable(remainingTpd, orgState.remainingTpd),
      effectiveRemainingRpm: minNullable(remainingRpm, orgState.remainingRpm),
      effectiveRemainingRpd: minNullable(remainingRpd, orgState.remainingRequests),
      effectiveRemainingItpm: minNullable(remainingItpm, orgState.remainingItpm),
      effectiveRemainingOtpm: minNullable(remainingOtpm, orgState.remainingOtpm),
      reservedRequests: projReserved.requests,
      reservedTokens: projReserved.tokens,
      reservedInputTokens: projReserved.inputTokens,
      reservedOutputTokens: projReserved.outputTokens,
      blockedDimensions,
      recoveryAt: recoveryMs !== null ? new Date(recoveryMs).toISOString() : null,
    };
  }

  /**
   * Lists consolidated effective organization-level quota states for all known (orgGroup, modelId) pairs
   * without duplicating shared organization quotas across multiple keys in the same org.
   */
  listAllEffectiveQuotas(modelsToEnsure?: string[]): GroqQuotaState[] {
    const keys = this.repos.listGroqKeys();
    const rawQuotas = this.repos.listRawGroqQuotas();
    const pairs = new Map<string, { orgGroup: string; modelId: string }>();

    for (const q of rawQuotas) {
      pairs.set(`${q.orgGroup}::${q.modelId}`, { orgGroup: q.orgGroup, modelId: q.modelId });
    }

    if (modelsToEnsure && modelsToEnsure.length > 0) {
      const distinctOrgs = Array.from(new Set(keys.filter((k) => k.isActive).map((k) => k.orgGroup)));
      for (const orgGroup of distinctOrgs) {
        for (const modelId of modelsToEnsure) {
          pairs.set(`${orgGroup}::${modelId}`, { orgGroup, modelId });
        }
      }
    }

    return Array.from(pairs.values())
      .map((p) => this.getEffectiveQuotaState(p.orgGroup, p.modelId))
      .sort((a, b) =>
        a.orgGroup === b.orgGroup
          ? a.modelId.localeCompare(b.modelId)
          : a.orgGroup.localeCompare(b.orgGroup)
      );
  }

  /**
   * Lists project-level quota states for all known (orgGroup, projectGroup, modelId) tuples.
   */
  listProjectQuotas(orgGroup: string, modelsToEnsure?: string[]): GroqProjectQuotaState[] {
    const keys = this.repos.listGroqKeys().filter((k) => k.orgGroup === orgGroup);
    const usage = this.repos
      .getGroqUsageSummary()
      .byProject.filter((u) => u.orgGroup === orgGroup);
    const projectLimits = this.repos
      .listGroqModelLimits()
      .filter((l) => l.orgGroup === orgGroup && l.projectGroup);

    const tuples = new Map<string, { projectGroup: string; modelId: string }>();
    for (const u of usage) {
      tuples.set(`${u.projectGroup}::${u.modelId}`, {
        projectGroup: u.projectGroup,
        modelId: u.modelId,
      });
    }
    for (const l of projectLimits) {
      if (l.projectGroup) {
        tuples.set(`${l.projectGroup}::${l.modelId}`, {
          projectGroup: l.projectGroup,
          modelId: l.modelId,
        });
      }
    }
    for (const res of this.reservations.values()) {
      if (res.orgGroup === orgGroup) {
        tuples.set(`${res.projectGroup}::${res.modelId}`, {
          projectGroup: res.projectGroup,
          modelId: res.modelId,
        });
      }
    }

    const activeProjects = Array.from(
      new Set(keys.filter((k) => k.isActive).map((k) => k.projectGroup || 'default'))
    );
    if (modelsToEnsure && modelsToEnsure.length > 0) {
      for (const proj of activeProjects) {
        for (const modelId of modelsToEnsure) {
          tuples.set(`${proj}::${modelId}`, { projectGroup: proj, modelId });
        }
      }
    }

    return Array.from(tuples.values())
      .map((t) => this.getProjectQuotaState(orgGroup, t.projectGroup, t.modelId))
      .sort((a, b) =>
        a.projectGroup === b.projectGroup
          ? a.modelId.localeCompare(b.modelId)
          : a.projectGroup.localeCompare(b.projectGroup)
      );
  }

  /**
   * Atomically verifies capacity simultaneously across BOTH organization-level shared ceilings
   * AND project-level limits/reservations (cooldown, RPD, TPM, TPD, RPM, ITPM, OTPM),
   * and creates an in-flight token/request reservation before dispatching the HTTP call.
   *
   * When blocked, computes waitUntilMs as the MAXIMUM wait across ONLY the blocked dimensions.
   */
  tryReserve(params: {
    orgGroup: string;
    projectGroup: string;
    modelId: string;
    estimate: TokenEstimateBreakdown;
  }): QuotaReservationAttempt {
    const nowMs = this.nowMs();
    const orgState = this.getEffectiveQuotaState(params.orgGroup, params.modelId);
    const projState = this.getProjectQuotaState(
      params.orgGroup,
      params.projectGroup,
      params.modelId
    );

    const needed = {
      requests: 1,
      totalTokens: params.estimate.totalTokens,
      promptTokens: params.estimate.promptTokens,
      completionTokens: params.estimate.completionTokens,
    };

    const orgBlocks = this.collectOrgBlocks(orgState, nowMs, needed);
    const projBlocks = this.collectProjectBlocks(projState, nowMs, needed);
    const allBlocks = [...orgBlocks, ...projBlocks];

    if (allBlocks.length > 0) {
      // Must satisfy ALL blocked dimensions before this candidate (org, project, model) is ready again
      const maxBlock = allBlocks.reduce((acc, cur) => (cur.waitMs > acc.waitMs ? cur : acc));
      const blockedScope: 'org' | 'project' | 'both' =
        orgBlocks.length > 0 && projBlocks.length > 0
          ? 'both'
          : orgBlocks.length > 0
            ? 'org'
            : 'project';

      return {
        reserved: false,
        blockedBy: maxBlock.dim,
        blockedScope,
        blockedDimensions: Array.from(
          new Set(allBlocks.map((b) => (b.scope === 'project' ? `project:${b.dim}` : b.dim)))
        ),
        waitUntilMs: maxBlock.waitMs,
      };
    }

    const reservationId = crypto.randomUUID();
    this.reservations.set(reservationId, {
      id: reservationId,
      orgGroup: params.orgGroup,
      projectGroup: params.projectGroup,
      modelId: params.modelId,
      promptTokens: params.estimate.promptTokens,
      completionTokens: params.estimate.completionTokens,
      totalTokens: params.estimate.totalTokens,
      createdAtMs: nowMs,
    });

    return {
      reserved: true,
      reservationId,
      waitUntilMs: null,
    };
  }

  /**
   * Releases an in-flight reservation without recording successful usage (e.g. network/auth error).
   */
  releaseReservation(reservationId: string): void {
    this.reservations.delete(reservationId);
  }

  /**
   * Reconciles a completed call: removes the pre-flight reservation, persists actual token usage,
   * and updates confirmed HTTP rate limit headers while preserving omitted unexpired headers.
   */
  reconcileSuccess(params: {
    reservationId: string;
    keyId: string;
    orgGroup: string;
    projectGroup: string;
    modelId: string;
    taskName: string;
    taskType: GroqTaskType;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    statusCode: number;
    headers: GroqRateLimitHeaders;
  }): void {
    this.reservations.delete(params.reservationId);

    this.repos.recordGroqUsage({
      keyId: params.keyId,
      orgGroup: params.orgGroup,
      projectGroup: params.projectGroup,
      modelId: params.modelId,
      taskName: params.taskName,
      taskType: params.taskType,
      promptTokens: params.promptTokens,
      completionTokens: params.completionTokens,
      totalTokens: params.totalTokens,
      statusCode: params.statusCode,
    });

    this.persistRateLimitHeaders(
      params.orgGroup,
      params.modelId,
      params.headers,
      false,
      'unknown',
      {
        consumedRequests: 1,
        consumedTokens: Math.max(0, params.totalTokens),
      }
    );
  }

  /**
   * Reconciles a 429 rate-limit error: releases the reservation, logs the failed attempt,
   * persists exact Groq headers + cooldown window, and returns the exact recovery ISO timestamp
   * (max across ALL currently blocked dimensions for this org+project+model).
   */
  reconcileRateLimitError(params: {
    reservationId: string;
    keyId: string;
    orgGroup: string;
    projectGroup: string;
    modelId: string;
    taskName: string;
    taskType: GroqTaskType;
    statusCode: number;
    headers: GroqRateLimitHeaders;
    dimension: GroqRateLimitDimension;
  }): string {
    this.reservations.delete(params.reservationId);

    this.repos.recordGroqUsage({
      keyId: params.keyId,
      orgGroup: params.orgGroup,
      projectGroup: params.projectGroup,
      modelId: params.modelId,
      taskName: params.taskName,
      taskType: params.taskType,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      statusCode: params.statusCode,
    });

    const cooldownIso = this.persistRateLimitHeaders(
      params.orgGroup,
      params.modelId,
      params.headers,
      true,
      params.dimension
    );

    const projState = this.getProjectQuotaState(
      params.orgGroup,
      params.projectGroup,
      params.modelId
    );
    return (
      projState.recoveryAt ??
      cooldownIso ??
      new Date(this.nowMs() + ONE_MINUTE_MS).toISOString()
    );
  }

  /**
   * Persists HTTP rate limit headers, preserving unexpired confirmed metrics separately
   * and accumulating post-confirmation unreconciled consumption when a response omits headers,
   * while expiring stale confirmed values cleanly.
   */
  persistRateLimitHeaders(
    orgGroup: string,
    modelId: string,
    headers: GroqRateLimitHeaders,
    isRateLimitError: boolean,
    dimension: GroqRateLimitDimension = 'unknown',
    unreconciledDelta?: { consumedRequests: number; consumedTokens: number }
  ): string | null {
    const now = this.nowMs();
    const existing = this.repos.getRawGroqQuota(orgGroup, modelId);

    const existingRpdValid =
      existing !== null &&
      isConfirmedHeaderActive({
        source: existing.rpdSource,
        resetAt: existing.resetRequestsAt,
        updatedAt: existing.updatedAt,
        nowMs: now,
        kind: 'rpd',
      });

    const existingTpmValid =
      existing !== null &&
      isConfirmedHeaderActive({
        source: existing.tpmSource,
        resetAt: existing.resetTokensAt,
        updatedAt: existing.updatedAt,
        nowMs: now,
        kind: 'tpm',
      });

    const isRpd429 =
      isRateLimitError && (dimension === 'requests' || dimension === 'rpd' || dimension === 'both');
    const isTpm429 =
      isRateLimitError && (dimension === 'tokens' || dimension === 'tpm' || dimension === 'both');

    const incomingHasRpd =
      headers.limitRequests !== null ||
      headers.remainingRequests !== null ||
      headers.resetRequestsSeconds !== null ||
      isRpd429;

    const incomingHasTpm =
      headers.limitTokens !== null ||
      headers.remainingTokens !== null ||
      headers.resetTokensSeconds !== null ||
      isTpm429;

    let limitRequests: number | null;
    let remainingRequests: number | null;
    let resetRequestsAt: string | null;
    let rpdSource: GroqMetricSource;
    let rpdUnreconciledRequests = 0;

    if (incomingHasRpd) {
      limitRequests = headers.limitRequests ?? (existingRpdValid ? existing.limitRequests : null);
      if (headers.remainingRequests !== null) {
        remainingRequests = headers.remainingRequests;
        rpdUnreconciledRequests = 0;
      } else if (isRpd429) {
        remainingRequests = 0;
        rpdUnreconciledRequests = 0;
      } else if (existingRpdValid) {
        remainingRequests = existing.remainingRequests;
        rpdUnreconciledRequests =
          existing.rpdUnreconciledRequests + (unreconciledDelta?.consumedRequests ?? 0);
      } else {
        remainingRequests = null;
        rpdUnreconciledRequests = 0;
      }
      resetRequestsAt =
        headers.resetRequestsSeconds !== null
          ? new Date(now + headers.resetRequestsSeconds * 1000).toISOString()
          : existingRpdValid && existing.resetRequestsAt
            ? existing.resetRequestsAt
            : new Date(getNextUtcDayStartMs(now)).toISOString();
      rpdSource =
        limitRequests !== null || remainingRequests !== null ? 'confirmed' : 'estimated';
    } else if (existingRpdValid) {
      limitRequests = existing.limitRequests;
      remainingRequests = existing.remainingRequests;
      resetRequestsAt = existing.resetRequestsAt;
      rpdSource = 'confirmed';
      rpdUnreconciledRequests =
        existing.rpdUnreconciledRequests + (unreconciledDelta?.consumedRequests ?? 0);
    } else {
      limitRequests = null;
      remainingRequests = null;
      resetRequestsAt = null;
      rpdSource = 'estimated';
      rpdUnreconciledRequests = 0;
    }

    let limitTokens: number | null;
    let remainingTokens: number | null;
    let resetTokensAt: string | null;
    let tpmSource: GroqMetricSource;
    let tpmUnreconciledTokens = 0;

    if (incomingHasTpm) {
      limitTokens = headers.limitTokens ?? (existingTpmValid ? existing.limitTokens : null);
      if (headers.remainingTokens !== null) {
        remainingTokens = headers.remainingTokens;
        tpmUnreconciledTokens = 0;
      } else if (isTpm429) {
        remainingTokens = 0;
        tpmUnreconciledTokens = 0;
      } else if (existingTpmValid) {
        remainingTokens = existing.remainingTokens;
        tpmUnreconciledTokens =
          existing.tpmUnreconciledTokens + (unreconciledDelta?.consumedTokens ?? 0);
      } else {
        remainingTokens = null;
        tpmUnreconciledTokens = 0;
      }
      resetTokensAt =
        headers.resetTokensSeconds !== null
          ? new Date(now + headers.resetTokensSeconds * 1000).toISOString()
          : existingTpmValid && existing.resetTokensAt
            ? existing.resetTokensAt
            : new Date(now + ONE_MINUTE_MS).toISOString();
      tpmSource =
        limitTokens !== null || remainingTokens !== null ? 'confirmed' : 'estimated';
    } else if (existingTpmValid) {
      limitTokens = existing.limitTokens;
      remainingTokens = existing.remainingTokens;
      resetTokensAt = existing.resetTokensAt;
      tpmSource = 'confirmed';
      tpmUnreconciledTokens =
        existing.tpmUnreconciledTokens + (unreconciledDelta?.consumedTokens ?? 0);
    } else {
      limitTokens = null;
      remainingTokens = null;
      resetTokensAt = null;
      tpmSource = 'estimated';
      tpmUnreconciledTokens = 0;
    }

    let cooldownUntil: string | null = null;
    let lastRateLimitDimension: string | null = null;
    if (isRateLimitError) {
      let waitSec: number | null = headers.retryAfterSeconds;
      if (waitSec === null) {
        if (dimension === 'tokens' || dimension === 'tpm' || dimension === 'itpm' || dimension === 'otpm') {
          waitSec = headers.resetTokensSeconds ?? headers.resetRequestsSeconds;
        } else if (dimension === 'requests' || dimension === 'rpd' || dimension === 'rpm') {
          waitSec = headers.resetRequestsSeconds ?? headers.resetTokensSeconds;
        } else if (dimension === 'tpd') {
          const untilTomorrowSec = Math.ceil((getNextUtcDayStartMs(now) - now) / 1000);
          waitSec = headers.resetRequestsSeconds ?? untilTomorrowSec;
        } else {
          waitSec = headers.resetTokensSeconds ?? headers.resetRequestsSeconds;
        }
      }
      const nextCdMs = now + Math.max(5, waitSec ?? 60) * 1000;
      const existingCdMs = existing?.cooldownUntil ? Date.parse(existing.cooldownUntil) : 0;
      cooldownUntil = new Date(
        Number.isFinite(existingCdMs) && existingCdMs > nextCdMs ? existingCdMs : nextCdMs
      ).toISOString();
      lastRateLimitDimension = dimension;
    }

    this.repos.upsertGroqQuota({
      orgGroup,
      modelId,
      limitRequests,
      remainingRequests,
      resetRequestsAt,
      rpdSource,
      rpdUnreconciledRequests,
      limitTokens,
      remainingTokens,
      resetTokensAt,
      tpmSource,
      tpmUnreconciledTokens,
      cooldownUntil,
      lastRateLimitDimension,
      updatedAt: new Date(now).toISOString(),
      replaceExact: true,
    });

    return cooldownUntil;
  }

  /**
   * Computes a normalized [0..1] headroom score for balancing traffic across distinct organizations
   * and projects, taking into account BOTH organization ceilings and project caps.
   */
  computeHeadroomScore(orgGroup: string, modelId: string, projectGroup?: string | null): number {
    const q = this.getEffectiveQuotaState(orgGroup, modelId);
    const nowMs = this.nowMs();
    if (q.cooldownUntil && Date.parse(q.cooldownUntil) > nowMs) return -1;

    const ratios: number[] = [];
    if (q.limitTokens && q.remainingTokens !== null) {
      ratios.push(q.remainingTokens / Math.max(1, q.limitTokens));
    }
    if (q.limitTpd && q.remainingTpd !== null) {
      ratios.push(q.remainingTpd / Math.max(1, q.limitTpd));
    }
    if (q.limitRpm && q.remainingRpm !== null) {
      ratios.push(q.remainingRpm / Math.max(1, q.limitRpm));
    }
    if (q.limitRequests && q.remainingRequests !== null) {
      ratios.push(q.remainingRequests / Math.max(1, q.limitRequests));
    }
    if (q.limitItpm && q.remainingItpm !== null) {
      ratios.push(q.remainingItpm / Math.max(1, q.limitItpm));
    }
    if (q.limitOtpm && q.remainingOtpm !== null) {
      ratios.push(q.remainingOtpm / Math.max(1, q.limitOtpm));
    }

    if (projectGroup) {
      const p = this.getProjectQuotaState(orgGroup, projectGroup, modelId);
      if (p.limitTpm && p.remainingTpm !== null) {
        ratios.push(p.remainingTpm / Math.max(1, p.limitTpm));
      }
      if (p.limitTpd && p.remainingTpd !== null) {
        ratios.push(p.remainingTpd / Math.max(1, p.limitTpd));
      }
      if (p.limitRpm && p.remainingRpm !== null) {
        ratios.push(p.remainingRpm / Math.max(1, p.limitRpm));
      }
      if (p.limitRpd && p.remainingRpd !== null) {
        ratios.push(p.remainingRpd / Math.max(1, p.limitRpd));
      }
      if (p.limitItpm && p.remainingItpm !== null) {
        ratios.push(p.remainingItpm / Math.max(1, p.limitItpm));
      }
      if (p.limitOtpm && p.remainingOtpm !== null) {
        ratios.push(p.remainingOtpm / Math.max(1, p.limitOtpm));
      }
    }

    if (ratios.length === 0) return 1;
    const minRatio = Math.min(...ratios);
    const avgRatio = ratios.reduce((a, b) => a + b, 0) / ratios.length;
    return minRatio * 0.7 + avgRatio * 0.3;
  }
}
