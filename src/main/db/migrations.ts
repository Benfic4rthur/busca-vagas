export interface Migration {
  version: number;
  name: string;
  sql: string;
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
];
