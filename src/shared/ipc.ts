import { z } from 'zod';

export const IPC_CHANNELS = {
  // Dashboard & Agent control
  DASHBOARD_GET: 'dashboard:get',
  AGENT_STATUS: 'agent:status',
  AGENT_START: 'agent:start',
  AGENT_PAUSE: 'agent:pause',
  AGENT_STOP: 'agent:stop',
  AGENT_RUN_SEARCH_NOW: 'agent:run-search-now',
  AGENT_ANALYZE_JOB: 'agent:analyze-job',
  AGENT_PREPARE_APPLY: 'agent:prepare-apply',
  AGENT_APPROVE_SUBMIT: 'agent:approve-submit',
  AGENT_VERIFY_SUBMISSION: 'agent:verify-submission',
  AGENT_CANCEL_APPLICATION: 'agent:cancel-application',

  // Profile & Resume & Q&A Memory
  PROFILE_GET: 'profile:get',
  PROFILE_SAVE: 'profile:save',
  PROFILE_IMPORT_RESUME_DIALOG: 'profile:import-resume-dialog',
  PROFILE_PARSE_WITH_AI: 'profile:parse-with-ai',
  PROFILE_REPROCESS_RESUME: 'profile:reprocess-resume',
  PROFILE_IMPORT_RESUME_EN_DIALOG: 'profile:import-resume-en-dialog',
  PROFILE_REMOVE_RESUME_EN: 'profile:remove-resume-en',
  PROFILE_SAVE_DETAILED: 'profile:save-detailed',
  VAULT_GET: 'vault:get',
  VAULT_SAVE: 'vault:save',
  QA_LIST: 'qa:list',
  QA_SAVE: 'qa:save',
  QA_DELETE: 'qa:delete',

  // Groq API Manager
  GROQ_LIST_KEYS: 'groq:list-keys',
  GROQ_ADD_KEY: 'groq:add-key',
  GROQ_ADD_KEYS_BATCH: 'groq:add-keys-batch',
  GROQ_UPDATE_KEY_META: 'groq:update-key-meta',
  GROQ_SPLIT_ORGANIZATIONS: 'groq:split-organizations',
  GROQ_VALIDATE_KEY: 'groq:validate-key',
  GROQ_TOGGLE_KEY: 'groq:toggle-key',
  GROQ_DELETE_KEY: 'groq:delete-key',
  GROQ_LIST_MODELS: 'groq:list-models',
  GROQ_REFRESH_MODELS: 'groq:refresh-models',
  GROQ_VALIDATE_MODELS: 'groq:validate-models',
  GROQ_GET_QUOTAS: 'groq:get-quotas',
  GROQ_GET_USAGE: 'groq:get-usage',
  GROQ_GET_DASHBOARD: 'groq:get-dashboard',
  GROQ_LIST_MODEL_LIMITS: 'groq:list-model-limits',
  GROQ_SAVE_MODEL_LIMIT: 'groq:save-model-limit',
  GROQ_DELETE_MODEL_LIMIT: 'groq:delete-model-limit',
  AGENT_RESUME_QUOTA_TASKS: 'agent:resume-quota-tasks',

  // Jobs
  JOBS_LIST: 'jobs:list',
  JOBS_GET: 'jobs:get',
  JOBS_UPDATE_STATUS: 'jobs:update-status',
  JOBS_OPEN_EXTERNAL: 'jobs:open-external',

  // Applications & Interventions
  APPLICATIONS_LIST: 'applications:list',
  INTERVENTIONS_LIST: 'interventions:list',
  INTERVENTIONS_RESOLVE: 'interventions:resolve',
  INTERVENTIONS_DISMISS: 'interventions:dismiss',
  APPLICATIONS_SET_OUTCOME: 'applications:set-outcome',

  // Agent chat & permanent instructions
  CHAT_LIST: 'chat:list',
  CHAT_SEND: 'chat:send',
  RULES_LIST: 'rules:list',
  RULES_TOGGLE: 'rules:toggle',
  RULES_DELETE: 'rules:delete',

  // Settings, Platforms, Logs, Tasks & Privacy
  SETTINGS_GET: 'settings:get',
  SETTINGS_SAVE: 'settings:save',
  PLATFORMS_LIST: 'platforms:list',
  PLATFORMS_SAVE: 'platforms:save',
  EMAIL_CONFIG_GET: 'email:config-get',
  EMAIL_CONFIG_SAVE: 'email:config-save',
  EMAIL_TEST_CONNECTION: 'email:test-connection',
  EMAIL_SYNC_NOW: 'email:sync-now',
  EMAIL_EVENTS_LIST: 'email:events-list',
  LOGS_LIST: 'logs:list',
  TASKS_LIST: 'tasks:list',
  DATA_EXPORT: 'data:export',
  DATA_PURGE_ALL: 'data:purge-all',

  // Main -> Renderer push events
  EVENT_AGENT_STATUS: 'event:agent-status',
  EVENT_ACTIVITY_LOG: 'event:activity-log',
  EVENT_DATA_UPDATED: 'event:data-updated',
  EVENT_NAVIGATE: 'event:navigate',
} as const;

export const DashboardFilterSchema = z
  .object({
    platform: z.string().max(40).optional(),
    company: z.string().max(160).optional(),
    role: z.string().max(160).optional(),
    status: z.string().max(60).optional(),
    periodDays: z.number().int().min(1).max(3650).optional(),
  })
  .strict()
  .optional();

export const SetOutcomeSchema = z
  .object({
    applicationId: z.string().min(1).max(120),
    outcome: z.enum(['none', 'in_process', 'interview', 'offer', 'rejected', 'no_response', 'closed']),
  })
  .strict();

export const ChatSendSchema = z
  .object({
    text: z.string().trim().min(1).max(2000),
  })
  .strict();

export const RuleToggleSchema = z
  .object({
    id: z.string().min(1).max(120),
    active: z.boolean(),
  })
  .strict();

export const SaveDetailedProfileSchema = z
  .object({
    detailedProfile: z.string().max(40_000),
  })
  .strict();

const VaultField = z.string().max(2000).optional();
export const SaveVaultSchema = z
  .object({
    cpf: VaultField,
    rg: VaultField,
    birthDate: VaultField,
    nationality: VaultField,
    addressStreet: VaultField,
    addressNumber: VaultField,
    addressComplement: VaultField,
    addressDistrict: VaultField,
    addressCity: VaultField,
    addressState: VaultField,
    addressZip: VaultField,
    secondaryEmail: VaultField,
    secondaryPhone: VaultField,
    pcdInfo: VaultField,
    otherDocuments: z.string().max(5000).optional(),
  })
  .strict();

export const AddGroqKeySchema = z.object({
  label: z.string().min(1).max(80),
  orgGroup: z.string().max(80).default('default'),
  projectGroup: z.string().max(80).default('default'),
  orgSource: z.enum(['auto', 'manual']).optional(),
  apiKey: z.string().min(10).max(300),
  planTier: z.enum(['free', 'paid']).default('free'),
  allowPaidUsage: z.boolean().default(false),
});

export const AddGroqKeysBatchSchema = z.object({
  items: z.array(AddGroqKeySchema).min(1).max(50),
});

export const UpdateGroqKeyMetaSchema = z.object({
  id: z.string().min(1).max(120),
  label: z.string().min(1).max(80).optional(),
  // Empty organization = "own independent organization" (generated from the key label).
  orgGroup: z.string().max(80).optional(),
  projectGroup: z.string().min(1).max(80).optional(),
  planTier: z.enum(['free', 'paid']).optional(),
  allowPaidUsage: z.boolean().optional(),
});

export const SaveGroqModelLimitSchema = z.object({
  orgGroup: z.string().max(80).nullable().optional(),
  projectGroup: z.string().max(80).nullable().optional(),
  modelId: z.string().min(2).max(120),
  tpm: z.number().int().min(1).max(10_000_000).nullable(),
  tpd: z.number().int().min(1).max(1_000_000_000).nullable(),
  rpm: z.number().int().min(1).max(100_000).nullable(),
  rpd: z.number().int().min(1).max(10_000_000).nullable(),
  itpm: z.number().int().min(1).max(10_000_000).nullable().optional(),
  otpm: z.number().int().min(1).max(10_000_000).nullable().optional(),
  isPaidModel: z.boolean().optional(),
});

export const IdSchema = z.string().min(1).max(120);

export const ApproveSubmitSchema = z
  .object({
    jobId: IdSchema,
    approvalToken: z.string().min(10).max(120),
  })
  .strict();

export const VerifySubmissionSchema = z
  .object({
    applicationId: IdSchema,
    verdict: z.enum(['confirmed', 'not_submitted']),
    note: z.string().max(1000).optional(),
  })
  .strict();

export const ToggleKeySchema = z.object({
  id: IdSchema,
  isActive: z.boolean(),
});

export const JobsFilterSchema = z
  .object({
    status: z.string().optional(),
    platform: z.string().optional(),
    search: z.string().max(200).optional(),
    minScore: z.number().min(0).max(100).optional(),
    limit: z.number().int().min(1).max(500).optional(),
  })
  .optional();

export const UpdateJobStatusSchema = z.object({
  id: IdSchema,
  status: z.enum([
    'new',
    'filtered_out',
    'analyzed',
    'queued_apply',
    'applying',
    'awaiting_approval',
    'awaiting_intervention',
    'submission_pending_verification',
    'applied',
    'discarded',
    'expired',
    'failed',
  ]),
  discardReason: z.string().max(500).nullable().optional(),
});

export const ResolveInterventionSchema = z.object({
  id: IdSchema,
  answer: z.string().min(1).max(5000),
  saveToMemory: z.boolean().default(true),
});

export const SaveQaSchema = z.object({
  id: z.string().optional(),
  questionOriginal: z.string().min(2).max(500),
  answer: z.string().min(1).max(5000),
  category: z.string().max(80).default('general'),
  platform: z.string().max(40).nullable().default(null),
});

export const SavePlatformSchema = z.object({
  id: z.enum([
    'greenhouse',
    'lever',
    'ashby',
    'remotive',
    'arbeitnow',
    'vagas',
    'gupy',
    'infojobs',
    'inhire',
    'corporate',
    'linkedin',
    'indeed',
    'glassdoor',
  ]),
  enabled: z.boolean(),
  allowAutonomous: z.boolean(),
  targets: z.array(z.string().max(300)).max(100),
  maxResultsPerRun: z.number().int().min(1).max(200),
  authToken: z.string().max(500).optional(),
});

const OptionalHttpUrlSchema = z
  .string()
  .max(500)
  .refine(
    (val) => {
      const trimmed = val.trim();
      if (!trimmed) return true;
      try {
        const parsed = new URL(trimmed);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
      } catch {
        return false;
      }
    },
    { message: 'URL deve iniciar com http:// ou https://' }
  );

const ExperienceItemSchema = z
  .object({
    id: z.string().min(1).max(120),
    company: z.string().max(160),
    role: z.string().max(160),
    startDate: z.string().max(40),
    endDate: z.string().max(40),
    current: z.boolean(),
    description: z.string().max(4000),
    skills: z.array(z.string().max(80)).max(40),
  })
  .strict();

const EducationItemSchema = z
  .object({
    id: z.string().min(1).max(120),
    institution: z.string().max(200),
    degree: z.string().max(120),
    field: z.string().max(160),
    startDate: z.string().max(40),
    endDate: z.string().max(40),
  })
  .strict();

const LanguageItemSchema = z
  .object({
    language: z.string().min(1).max(80),
    level: z.enum(['basic', 'intermediate', 'advanced', 'fluent', 'native']),
  })
  .strict();

const ProjectItemSchema = z
  .object({
    id: z.string().min(1).max(120),
    name: z.string().max(160),
    subtitle: z.string().max(200),
    description: z.string().max(4000),
    technologies: z.array(z.string().max(80)).max(40),
    url: z.string().max(300),
  })
  .strict();

/**
 * Strict allowlist schema for renderer PROFILE_SAVE IPC.
 * Deliberately excludes server-managed fields (id, updatedAt, resumeFilePath,
 * resumeFileName, resumeRawText) so the renderer can never inject arbitrary file paths.
 */
export const SaveProfileSchema = z
  .object({
    fullName: z.string().max(160).optional(),
    email: z.string().max(200).optional(),
    phone: z.string().max(60).optional(),
    location: z.string().max(160).optional(),
    linkedinUrl: OptionalHttpUrlSchema.optional(),
    portfolioUrl: OptionalHttpUrlSchema.optional(),
    githubUrl: OptionalHttpUrlSchema.optional(),
    headline: z.string().max(200).optional(),
    summary: z.string().max(5000).optional(),
    seniority: z
      .enum(['intern', 'junior', 'mid', 'senior', 'staff', 'lead', 'manager', 'director', 'unknown'])
      .optional(),
    yearsOfExperience: z.number().min(0).max(60).optional(),
    skills: z.array(z.string().max(100)).max(100).optional(),
    experiences: z.array(ExperienceItemSchema).max(50).optional(),
    education: z.array(EducationItemSchema).max(30).optional(),
    languages: z.array(LanguageItemSchema).max(30).optional(),
    certifications: z.array(z.string().max(200)).max(50).optional(),
    projects: z.array(ProjectItemSchema).max(50).optional(),
    desiredRoles: z.array(z.string().max(120)).max(50).optional(),
    desiredSalaryMin: z.number().min(0).max(10_000_000).nullable().optional(),
    desiredSalaryCurrency: z.enum(['BRL', 'USD', 'EUR', 'GBP']).optional(),
    desiredLocations: z.array(z.string().max(120)).max(50).optional(),
    workModes: z.array(z.enum(['remote', 'hybrid', 'onsite', 'any'])).max(4).optional(),
    contractTypes: z
      .array(z.enum(['clt', 'pj', 'freelance', 'internship', 'temporary', 'any']))
      .max(6)
      .optional(),
    availability: z.string().max(160).optional(),
    targetCompanies: z.array(z.string().max(160)).max(100).optional(),
    excludedCompanies: z.array(z.string().max(160)).max(100).optional(),
    excludedKeywords: z.array(z.string().max(120)).max(100).optional(),
    mandatoryKeywords: z.array(z.string().max(120)).max(100).optional(),
  })
  .strict();

export const ValidateModelsSchema = z.object({
  models: z.array(z.string().min(2).max(120)).max(20).optional(),
  refreshRemote: z.boolean().optional(),
});

const GroqTaskTypeEnum = z.enum([
  'routine',
  'information_extraction',
  'job_analysis',
  'compatibility_classification',
  'resume_processing',
  'planning',
  'complex_reasoning',
  'unknown_form_interpretation',
  'problem_solving',
]);

const noControlChars = (minLen: number, maxLen: number) =>
  z
    .string()
    .min(minLen)
    .max(maxLen)
    .refine((v) => !/[\x00-\x1f\x7f]/.test(v), {
      message: 'Caracteres de controle não são permitidos.',
    });

export const SaveEmailConfigSchema = z
  .object({
    enabled: z.boolean(),
    provider: z.enum(['gmail', 'outlook', 'custom']),
    host: noControlChars(0, 160).refine((v) => !/\s/.test(v.trim()), {
      message: 'Host IMAP não pode conter espaços.',
    }),
    port: z.number().int().min(1).max(65535).default(993),
    username: noControlChars(0, 200),
    password: noControlChars(0, 300).optional(),
    folder: noControlChars(1, 120).default('INBOX'),
  })
  .strict();

export const SaveSettingsSchema = z.object({
  theme: z.enum(['light', 'dark', 'system']).optional(),
  operationMode: z.enum(['manual', 'assisted', 'autonomous']).optional(),
  minCompatibilityScore: z.number().int().min(0).max(100).optional(),
  searchIntervalMinutes: z.number().int().min(5).max(1440).optional(),
  maxJobsAnalyzedPerRun: z.number().int().min(1).max(200).optional(),
  maxApplicationsPerDay: z.number().int().min(1).max(100).optional(),
  maxConcurrentTasks: z.number().int().min(1).max(5).optional(),
  maxTokensPerTask: z.number().int().min(500).max(50000).optional(),
  minimizeToTray: z.boolean().optional(),
  notificationsEnabled: z.boolean().optional(),
  headlessBrowser: z.boolean().optional(),
  modelSimple: z.string().min(2).max(120).optional(),
  modelStandard: z.string().min(2).max(120).optional(),
  modelComplex: z.string().min(2).max(120).optional(),
  preferredAlternativeModel: z.string().max(120).optional(),
  fallbackModels: z.array(z.string().min(2).max(120)).max(15).optional(),
  taskModelOverrides: z.record(GroqTaskTypeEnum, z.string().max(120)).optional(),
  autoModelSelection: z.boolean().optional(),
  autoFallbackEnabled: z.boolean().optional(),
  autoResumeAfterQuota: z.boolean().optional(),
  allowPaidCalls: z.boolean().optional(),
});
