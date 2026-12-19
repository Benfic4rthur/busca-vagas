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
  AGENT_CANCEL_APPLICATION: 'agent:cancel-application',

  // Profile & Resume & Q&A Memory
  PROFILE_GET: 'profile:get',
  PROFILE_SAVE: 'profile:save',
  PROFILE_IMPORT_RESUME_DIALOG: 'profile:import-resume-dialog',
  PROFILE_IMPORT_RESUME_PATH: 'profile:import-resume-path',
  PROFILE_PARSE_WITH_AI: 'profile:parse-with-ai',
  QA_LIST: 'qa:list',
  QA_SAVE: 'qa:save',
  QA_DELETE: 'qa:delete',

  // Groq API Manager
  GROQ_LIST_KEYS: 'groq:list-keys',
  GROQ_ADD_KEY: 'groq:add-key',
  GROQ_VALIDATE_KEY: 'groq:validate-key',
  GROQ_TOGGLE_KEY: 'groq:toggle-key',
  GROQ_DELETE_KEY: 'groq:delete-key',
  GROQ_LIST_MODELS: 'groq:list-models',
  GROQ_REFRESH_MODELS: 'groq:refresh-models',
  GROQ_GET_QUOTAS: 'groq:get-quotas',
  GROQ_GET_USAGE: 'groq:get-usage',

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

  // Settings, Platforms, Logs, Tasks & Privacy
  SETTINGS_GET: 'settings:get',
  SETTINGS_SAVE: 'settings:save',
  PLATFORMS_LIST: 'platforms:list',
  PLATFORMS_SAVE: 'platforms:save',
  LOGS_LIST: 'logs:list',
  TASKS_LIST: 'tasks:list',
  DATA_EXPORT: 'data:export',
  DATA_PURGE_ALL: 'data:purge-all',

  // Main -> Renderer push events
  EVENT_AGENT_STATUS: 'event:agent-status',
  EVENT_ACTIVITY_LOG: 'event:activity-log',
  EVENT_DATA_UPDATED: 'event:data-updated',
} as const;

export const AddGroqKeySchema = z.object({
  label: z.string().min(1).max(80),
  orgGroup: z.string().min(1).max(80).default('default'),
  apiKey: z.string().min(10).max(300),
});

export const IdSchema = z.string().min(1).max(120);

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
  fallbackModels: z.array(z.string().min(2).max(120)).max(10).optional(),
  autoResumeAfterQuota: z.boolean().optional(),
});
