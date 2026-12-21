import type { Database } from 'sql.js';
import {
  containsSensitivePersonalData,
  isCommonNonSensitivePcdValue,
  isProtectedPlaceholder,
  isSensitivePersonalFieldLabel,
  matchVaultField,
  redactSecrets,
} from '../../shared/security';

export interface Migration {
  version: number;
  name: string;
  sql: string;
  /** Optional data migration executed after `sql`, inside the same transaction. */
  run?: (db: Database) => void;
}

/** Organization names used as shared defaults by older versions of the app. */
export const LEGACY_SHARED_ORG_GROUPS = ['org-principal', 'default', ''];

export function slugifyOrgName(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

/**
 * Picks a unique, readable organization identifier derived from a key label
 * (e.g. "chave 1" -> "org-chave-1"), never colliding with `taken`.
 */
export function buildUniqueOrgName(label: string, fallbackId: string, taken: Set<string>): string {
  const slug = slugifyOrgName(label);
  const base = slug ? `org-${slug}` : `org-${slugifyOrgName(fallbackId).slice(0, 8) || 'conta'}`;
  let candidate = base;
  let suffix = 2;
  while (taken.has(candidate) || LEGACY_SHARED_ORG_GROUPS.includes(candidate)) {
    candidate = `${base}-${suffix++}`;
  }
  taken.add(candidate);
  return candidate;
}

function queryRows(db: Database, sql: string, params: (string | number | null)[] = []) {
  const stmt = db.prepare(sql);
  const rows: Record<string, unknown>[] = [];
  try {
    stmt.bind(params);
    while (stmt.step()) rows.push(stmt.getAsObject());
  } finally {
    stmt.free();
  }
  return rows;
}

function execParams(db: Database, sql: string, params: (string | number | null)[]): void {
  const stmt = db.prepare(sql);
  try {
    stmt.run(params);
  } finally {
    stmt.free();
  }
}

/**
 * Splits keys stored under the legacy shared organization names ("org-principal" / "default")
 * into one independent organization per key. Older versions grouped every key into
 * "org-principal" by default, which made distinct Groq accounts share a single quota ceiling.
 * Encrypted key material is never touched. Usage history is re-attributed per key and the
 * mixed (unreliable) quota snapshots of the legacy group are discarded so that each
 * organization starts tracking its own confirmed limits.
 */
export function splitLegacySharedOrganizations(db: Database, nowIso = new Date().toISOString()): number {
  const placeholders = LEGACY_SHARED_ORG_GROUPS.map(() => '?').join(',');
  const legacyKeys = queryRows(
    db,
    `SELECT id, label, org_group FROM groq_keys WHERE org_group IN (${placeholders}) ORDER BY created_at ASC`,
    LEGACY_SHARED_ORG_GROUPS
  );
  if (legacyKeys.length === 0) return 0;

  const taken = new Set(
    queryRows(db, 'SELECT DISTINCT org_group FROM groq_keys').map((r) => String(r.org_group))
  );
  const legacyGroups = new Set(legacyKeys.map((k) => String(k.org_group)));
  const renamed: Array<{ from: string; to: string }> = [];

  for (const key of legacyKeys) {
    const nextOrg = buildUniqueOrgName(String(key.label ?? ''), String(key.id), taken);
    execParams(db, `UPDATE groq_keys SET org_group = ?, org_source = 'auto' WHERE id = ?`, [
      nextOrg,
      String(key.id),
    ]);
    execParams(db, 'UPDATE groq_usage SET org_group = ? WHERE key_id = ?', [nextOrg, String(key.id)]);
    renamed.push({ from: String(key.org_group), to: nextOrg });
  }

  for (const group of legacyGroups) {
    const stillUsed = queryRows(db, 'SELECT 1 FROM groq_keys WHERE org_group = ? LIMIT 1', [group]);
    if (stillUsed.length > 0) continue;
    execParams(db, 'DELETE FROM groq_quotas WHERE org_group = ?', [group]);

    // Org-scoped custom limits configured for the legacy shared group are replicated per new org.
    const limits = queryRows(db, 'SELECT * FROM groq_model_limits WHERE org_group = ?', [group]);
    for (const lim of limits) {
      for (const r of renamed.filter((x) => x.from === group)) {
        const proj = lim.project_group ? String(lim.project_group) : null;
        const scopeKey = proj ? `org:${r.to}:proj:${proj}` : `org:${r.to}`;
        execParams(
          db,
          `INSERT OR IGNORE INTO groq_model_limits
             (id, scope_key, org_group, project_group, model_id, tpm, tpd, rpm, rpd, itpm, otpm, is_paid_model, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            `${String(lim.id)}-${r.to}`.slice(0, 120),
            scopeKey,
            r.to,
            proj,
            String(lim.model_id),
            (lim.tpm as number | null) ?? null,
            (lim.tpd as number | null) ?? null,
            (lim.rpm as number | null) ?? null,
            (lim.rpd as number | null) ?? null,
            (lim.itpm as number | null) ?? null,
            (lim.otpm as number | null) ?? null,
            Number(lim.is_paid_model ?? 0),
            nowIso,
          ]
        );
      }
    }
    execParams(db, 'DELETE FROM groq_model_limits WHERE org_group = ?', [group]);
  }

  execParams(
    db,
    `INSERT INTO activity_logs (id, level, module, platform, message, details_json, created_at)
     VALUES (?, 'info', 'groq', NULL, ?, ?, ?)`,
    [
      `migration-split-orgs-${nowIso}`,
      `${renamed.length} chave(s) Groq do agrupamento legado foram separadas em organizações independentes (editáveis em APIs & Modelos).`,
      JSON.stringify({ renamed }),
      nowIso,
    ]
  );
  return renamed.length;
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial_schema',
    sql: `
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS profile (
        id TEXT PRIMARY KEY,
        data_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS groq_keys (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        org_group TEXT NOT NULL DEFAULT 'default',
        encrypted_key TEXT NOT NULL,
        masked_key TEXT NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        is_valid INTEGER NOT NULL DEFAULT 0,
        last_validated_at TEXT,
        last_error TEXT,
        available_models_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS groq_quotas (
        org_group TEXT NOT NULL,
        model_id TEXT NOT NULL,
        limit_requests INTEGER,
        remaining_requests INTEGER,
        reset_requests_at TEXT,
        limit_tokens INTEGER,
        remaining_tokens INTEGER,
        reset_tokens_at TEXT,
        cooldown_until TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (org_group, model_id)
      );

      CREATE TABLE IF NOT EXISTS groq_usage (
        id TEXT PRIMARY KEY,
        key_id TEXT NOT NULL,
        org_group TEXT NOT NULL,
        model_id TEXT NOT NULL,
        task_name TEXT NOT NULL,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        status_code INTEGER NOT NULL DEFAULT 200,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        external_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        title TEXT NOT NULL,
        company TEXT NOT NULL,
        location TEXT NOT NULL,
        work_mode TEXT NOT NULL,
        contract_type TEXT NOT NULL,
        salary_text TEXT,
        description TEXT NOT NULL,
        url TEXT NOT NULL,
        apply_url TEXT NOT NULL,
        posted_at TEXT,
        discovered_at TEXT NOT NULL,
        fingerprint TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'new',
        discard_reason TEXT,
        score INTEGER,
        analysis_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
      CREATE INDEX IF NOT EXISTS idx_jobs_platform ON jobs(platform);
      CREATE INDEX IF NOT EXISTS idx_jobs_score ON jobs(score);

      CREATE TABLE IF NOT EXISTS applications (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL UNIQUE,
        job_title TEXT NOT NULL,
        company TEXT NOT NULL,
        platform TEXT NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        cover_letter TEXT,
        tailored_resume_path TEXT,
        filled_fields_json TEXT NOT NULL DEFAULT '{}',
        evidence_json TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        submitted_at TEXT,
        FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_applications_status ON applications(status);

      CREATE TABLE IF NOT EXISTS interventions (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        application_id TEXT,
        platform TEXT NOT NULL,
        reason TEXT NOT NULL,
        title TEXT NOT NULL,
        question TEXT NOT NULL,
        field_selector TEXT,
        page_url TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        user_answer TEXT,
        save_to_memory INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_interventions_status ON interventions(status);

      CREATE TABLE IF NOT EXISTS qa_memory (
        id TEXT PRIMARY KEY,
        question_normalized TEXT NOT NULL UNIQUE,
        question_original TEXT NOT NULL,
        answer TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'general',
        platform TEXT,
        times_used INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS navigation_patterns (
        id TEXT PRIMARY KEY,
        platform TEXT NOT NULL,
        domain TEXT NOT NULL,
        step_signature TEXT NOT NULL,
        field_mappings_json TEXT NOT NULL,
        success_count INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL,
        UNIQUE(platform, domain, step_signature)
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        next_run_at TEXT NOT NULL,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_status_next ON tasks(status, next_run_at);

      CREATE TABLE IF NOT EXISTS platform_configs (
        id TEXT PRIMARY KEY,
        config_json TEXT NOT NULL,
        encrypted_token TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS activity_logs (
        id TEXT PRIMARY KEY,
        level TEXT NOT NULL,
        module TEXT NOT NULL,
        platform TEXT,
        message TEXT NOT NULL,
        details_json TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_logs_created ON activity_logs(created_at DESC);
    `,
  },
  {
    version: 2,
    name: 'application_approval_guards_and_daily_reservations',
    sql: `
      ALTER TABLE applications ADD COLUMN approval_token TEXT;
      ALTER TABLE applications ADD COLUMN approval_profile_hash TEXT;
      ALTER TABLE applications ADD COLUMN approval_form_hash TEXT;
      ALTER TABLE applications ADD COLUMN approval_used_at TEXT;
      ALTER TABLE applications ADD COLUMN submitted_local_date TEXT;

      CREATE TABLE IF NOT EXISTS daily_apply_reservations (
        id TEXT PRIMARY KEY,
        local_date TEXT NOT NULL,
        job_id TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_daily_res_date_status
        ON daily_apply_reservations(local_date, status);
      CREATE INDEX IF NOT EXISTS idx_daily_res_job_status
        ON daily_apply_reservations(job_id, status);
    `,
  },
  {
    version: 3,
    name: 'groq_quota_projects_limits_and_catalog_cache',
    sql: `
      ALTER TABLE groq_keys ADD COLUMN project_group TEXT NOT NULL DEFAULT 'default';
      ALTER TABLE groq_keys ADD COLUMN org_source TEXT NOT NULL DEFAULT 'manual';
      ALTER TABLE groq_keys ADD COLUMN plan_tier TEXT NOT NULL DEFAULT 'free';
      ALTER TABLE groq_keys ADD COLUMN allow_paid_usage INTEGER NOT NULL DEFAULT 0;

      ALTER TABLE groq_usage ADD COLUMN project_group TEXT NOT NULL DEFAULT 'default';
      ALTER TABLE groq_usage ADD COLUMN task_type TEXT NOT NULL DEFAULT 'routine';

      ALTER TABLE groq_quotas ADD COLUMN rpd_source TEXT NOT NULL DEFAULT 'estimated';
      ALTER TABLE groq_quotas ADD COLUMN tpm_source TEXT NOT NULL DEFAULT 'estimated';
      ALTER TABLE groq_quotas ADD COLUMN last_rate_limit_dimension TEXT;

      CREATE INDEX IF NOT EXISTS idx_groq_usage_org_model_created
        ON groq_usage(org_group, model_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_groq_usage_org_proj_model
        ON groq_usage(org_group, project_group, model_id);

      CREATE TABLE IF NOT EXISTS groq_model_limits (
        id TEXT PRIMARY KEY,
        scope_key TEXT NOT NULL,
        org_group TEXT,
        project_group TEXT,
        model_id TEXT NOT NULL,
        tpm INTEGER,
        tpd INTEGER,
        rpm INTEGER,
        rpd INTEGER,
        itpm INTEGER,
        otpm INTEGER,
        is_paid_model INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        UNIQUE(scope_key, model_id)
      );

      CREATE TABLE IF NOT EXISTS groq_model_catalog (
        model_id TEXT PRIMARY KEY,
        owned_by TEXT NOT NULL,
        context_window INTEGER NOT NULL,
        tier TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        is_paid INTEGER NOT NULL DEFAULT 0,
        unavailable_reason TEXT,
        last_checked_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 4,
    name: 'groq_quotas_unreconciled_post_confirm_usage',
    sql: `
      ALTER TABLE groq_quotas ADD COLUMN rpd_unreconciled_requests INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE groq_quotas ADD COLUMN tpm_unreconciled_tokens INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 5,
    name: 'groq_split_legacy_shared_organizations',
    sql: '',
    run: (db) => {
      splitLegacySharedOrganizations(db);
    },
  },
  {
    version: 6,
    name: 'autonomous_agent_cache_rules_chat_vault_outcomes',
    sql: `
      CREATE TABLE IF NOT EXISTS ai_cache (
        cache_key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        scope_hash TEXT NOT NULL,
        value_json TEXT NOT NULL,
        estimated_tokens INTEGER NOT NULL DEFAULT 0,
        hits INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        last_hit_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_ai_cache_kind ON ai_cache(kind);

      CREATE TABLE IF NOT EXISTS agent_rules (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        source_text TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_chat (
        id TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_chat_created ON agent_chat(created_at);

      CREATE TABLE IF NOT EXISTS personal_vault (
        field_key TEXT PRIMARY KEY,
        encrypted_value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      ALTER TABLE applications ADD COLUMN outcome TEXT NOT NULL DEFAULT 'none';
      ALTER TABLE applications ADD COLUMN outcome_updated_at TEXT;
      ALTER TABLE applications ADD COLUMN resume_language TEXT;
      ALTER TABLE jobs ADD COLUMN analyzed_at TEXT;

      CREATE INDEX IF NOT EXISTS idx_jobs_discovered ON jobs(discovered_at);
      CREATE INDEX IF NOT EXISTS idx_jobs_analyzed ON jobs(analyzed_at);
      CREATE INDEX IF NOT EXISTS idx_applications_submitted ON applications(submitted_at);
    `,
    run: (db) => {
      // Backfill analyzed_at from the stored analysis JSON so daily statistics include history.
      const rows = queryRows(
        db,
        'SELECT id, analysis_json FROM jobs WHERE analysis_json IS NOT NULL AND analyzed_at IS NULL'
      );
      for (const row of rows) {
        try {
          const parsed = JSON.parse(String(row.analysis_json)) as { analyzedAt?: string };
          if (parsed?.analyzedAt) {
            execParams(db, 'UPDATE jobs SET analyzed_at = ? WHERE id = ?', [
              parsed.analyzedAt,
              String(row.id),
            ]);
          }
        } catch {
          // Corrupt analysis JSON is left untouched.
        }
      }
    },
  },
  {
    version: 7,
    name: 'email_monitoring_events',
    sql: `
      CREATE TABLE IF NOT EXISTS email_monitoring_events (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL UNIQUE,
        application_id TEXT NOT NULL,
        sender TEXT NOT NULL,
        subject TEXT NOT NULL,
        received_at TEXT NOT NULL,
        classified_outcome TEXT NOT NULL,
        summary TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_email_events_app ON email_monitoring_events(application_id);
      CREATE INDEX IF NOT EXISTS idx_email_events_created ON email_monitoring_events(created_at DESC);
    `,
  },
  {
    version: 8,
    name: 'sanitize_existing_sensitive_personal_records',
    sql: '',
    run: (db) => {
      // NOTE: Plaintext records in `qa_memory` and `interventions.user_answer` are NOT deleted or
      // overwritten here because schema migrations run before SecretStore (DPAPI) is attached.
      // `AppRepositories.sanitizeExistingSensitiveRecords()` migrates those values into
      // DPAPI-encrypted `personal_vault` / `intervention_ephemeral_secrets` FIRST, and only removes
      // the legacy plaintext once encryption succeeds (preserving original data if encryption fails).

      // 1. Scrub applications.filled_fields_json (audit display snapshot — never deletes source vault data)
      const appRows = queryRows(db, 'SELECT id, filled_fields_json FROM applications');
      for (const row of appRows) {
        try {
          const parsed = JSON.parse(String(row.filled_fields_json || '{}')) as Record<string, string>;
          let changed = false;
          for (const [k, v] of Object.entries(parsed)) {
            if (typeof v !== 'string' || isProtectedPlaceholder(v)) continue;
            const vaultKey = matchVaultField(k);
            if (vaultKey === 'pcdInfo' && isCommonNonSensitivePcdValue(v)) continue;
            if (isSensitivePersonalFieldLabel(k) || containsSensitivePersonalData(v)) {
              parsed[k] = isSensitivePersonalFieldLabel(k) ? '[dado protegido]' : redactSecrets(v);
              changed = true;
            }
          }
          if (changed) {
            execParams(db, 'UPDATE applications SET filled_fields_json = ? WHERE id = ?', [
              JSON.stringify(parsed),
              String(row.id),
            ]);
          }
        } catch {
          // leave malformed json untouched
        }
      }

      // 2. Scrub activity_logs and agent_chat
      const logRows = queryRows(db, 'SELECT id, message, details_json FROM activity_logs');
      for (const row of logRows) {
        const msg = String(row.message ?? '');
        const details = row.details_json ? String(row.details_json) : null;
        const nextMsg = redactSecrets(msg);
        const nextDetails = details ? redactSecrets(details) : null;
        if (nextMsg !== msg || nextDetails !== details) {
          execParams(db, 'UPDATE activity_logs SET message = ?, details_json = ? WHERE id = ?', [
            nextMsg,
            nextDetails,
            String(row.id),
          ]);
        }
      }

      const chatRows = queryRows(db, 'SELECT id, content FROM agent_chat');
      for (const row of chatRows) {
        const content = String(row.content ?? '');
        const nextContent = redactSecrets(content);
        if (nextContent !== content) {
          execParams(db, 'UPDATE agent_chat SET content = ? WHERE id = ?', [
            nextContent,
            String(row.id),
          ]);
        }
      }
    },
  },
  {
    version: 9,
    name: 'intervention_ephemeral_secrets',
    sql: `
      CREATE TABLE IF NOT EXISTS intervention_ephemeral_secrets (
        intervention_id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        application_id TEXT,
        encrypted_value TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ephemeral_secrets_job
        ON intervention_ephemeral_secrets(job_id);
      CREATE INDEX IF NOT EXISTS idx_ephemeral_secrets_app
        ON intervention_ephemeral_secrets(application_id);
    `,
  },
];
