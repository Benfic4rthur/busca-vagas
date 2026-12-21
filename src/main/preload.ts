import { contextBridge, ipcRenderer } from 'electron';
import { IPC_CHANNELS } from '../shared/ipc';
import type {
  ActivityLogRecord,
  AgentChatMessage,
  AgentRule,
  AgentRuntimeStatus,
  ApplicationOutcome,
  ApplicationRecord,
  DashboardFilter,
  EmailMonitorConfig,
  EmailMonitorEvent,
  PersonalVaultData,
  AppSettings,
  BatchGroqKeyItemInput,
  BatchGroqKeyResult,
  DashboardMetrics,
  GroqApiKeyRecord,
  GroqModelInfo,
  GroqModelLimitConfig,
  GroqModelValidationItem,
  GroqOrgSource,
  GroqPlanTier,
  GroqQuotaDashboard,
  GroqQuotaState,
  GroqUsageSummary,
  InterventionRecord,
  JobRecord,
  JobStatus,
  PlatformConfig,
  PlatformId,
  ProfessionalProfile,
  PurgeResult,
  QaMemoryItem,
  ResumeImportReport,
  TaskRecord,
} from '../shared/types';

export interface BuscaVagasBridge {
  getDashboard: (filter?: DashboardFilter) => Promise<DashboardMetrics>;
  getAgentStatus: () => Promise<AgentRuntimeStatus>;
  startAgent: () => Promise<AgentRuntimeStatus>;
  pauseAgent: () => Promise<AgentRuntimeStatus>;
  stopAgent: () => Promise<AgentRuntimeStatus>;
  runSearchNow: () => Promise<{ ok: boolean }>;
  resumeQuotaTasks: () => Promise<{ resumed: number }>;
  analyzeJob: (jobId: string) => Promise<{ ok: boolean }>;
  prepareApply: (jobId: string) => Promise<{ ok: boolean; application?: ApplicationRecord }>;
  approveSubmit: (
    jobId: string,
    approvalToken: string
  ) => Promise<{ ok: boolean; application?: ApplicationRecord }>;
  verifySubmission: (
    applicationId: string,
    verdict: 'confirmed' | 'not_submitted',
    note?: string
  ) => Promise<ApplicationRecord>;
  cancelApplication: (applicationId: string) => Promise<{ ok: boolean }>;

  getProfile: () => Promise<ProfessionalProfile>;
  saveProfile: (patch: Partial<ProfessionalProfile>) => Promise<ProfessionalProfile>;
  importResumeDialog: () => Promise<{
    cancelled: boolean;
    profile?: ProfessionalProfile;
    extractedChars?: number;
    report?: ResumeImportReport;
  }>;
  parseProfileWithAi: () => Promise<{
    profile: ProfessionalProfile;
    modelUsed: string;
    report: ResumeImportReport;
  }>;
  reprocessResume: () => Promise<{
    profile: ProfessionalProfile;
    modelUsed: string;
    report: ResumeImportReport;
  }>;
  importResumeEnDialog: () => Promise<{ cancelled: boolean; profile?: ProfessionalProfile; extractedChars?: number }>;
  removeResumeEn: () => Promise<ProfessionalProfile>;
  saveDetailedProfile: (detailedProfile: string) => Promise<ProfessionalProfile>;
  getPersonalVault: () => Promise<PersonalVaultData>;
  savePersonalVault: (patch: Partial<PersonalVaultData>) => Promise<PersonalVaultData>;

  listChat: () => Promise<AgentChatMessage[]>;
  sendChat: (text: string) => Promise<AgentChatMessage[]>;
  listRules: () => Promise<AgentRule[]>;
  toggleRule: (id: string, active: boolean) => Promise<AgentRule[]>;
  deleteRule: (id: string) => Promise<AgentRule[]>;
  setApplicationOutcome: (applicationId: string, outcome: ApplicationOutcome) => Promise<ApplicationRecord | null>;

  listQaMemory: () => Promise<QaMemoryItem[]>;
  saveQaMemory: (input: {
    id?: string;
    questionOriginal: string;
    answer: string;
    category?: string;
    platform?: string | null;
  }) => Promise<QaMemoryItem>;
  deleteQaMemory: (id: string) => Promise<{ ok: boolean }>;

  listGroqKeys: () => Promise<GroqApiKeyRecord[]>;
  addGroqKey: (input: {
    label: string;
    orgGroup: string;
    projectGroup?: string;
    orgSource?: GroqOrgSource;
    apiKey: string;
    planTier?: GroqPlanTier;
    allowPaidUsage?: boolean;
  }) => Promise<{
    key: GroqApiKeyRecord;
    models: GroqModelInfo[];
    error: string | null;
  }>;
  addGroqKeysBatch: (items: BatchGroqKeyItemInput[]) => Promise<BatchGroqKeyResult>;
  updateGroqKeyMeta: (input: {
    id: string;
    label?: string;
    orgGroup?: string;
    projectGroup?: string;
    planTier?: GroqPlanTier;
    allowPaidUsage?: boolean;
  }) => Promise<GroqApiKeyRecord | null>;
  splitGroqOrganizations: () => Promise<{ movedCount: number; keys: GroqApiKeyRecord[] }>;
  validateGroqKey: (id: string) => Promise<{ valid: boolean; models: GroqModelInfo[]; error: string | null }>;
  toggleGroqKey: (id: string, isActive: boolean) => Promise<{ ok: boolean }>;
  deleteGroqKey: (id: string) => Promise<{ ok: boolean }>;
  listGroqModels: () => Promise<GroqModelInfo[]>;
  refreshGroqModels: () => Promise<GroqModelInfo[]>;
  validateGroqModels: (input?: { models?: string[]; refreshRemote?: boolean }) => Promise<GroqModelValidationItem[]>;
  getGroqQuotas: () => Promise<GroqQuotaState[]>;
  getGroqUsage: () => Promise<GroqUsageSummary>;
  getGroqDashboard: () => Promise<GroqQuotaDashboard>;
  listGroqModelLimits: () => Promise<GroqModelLimitConfig[]>;
  saveGroqModelLimit: (input: {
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
  }) => Promise<GroqModelLimitConfig>;
  deleteGroqModelLimit: (id: string) => Promise<{ ok: boolean }>;

  listJobs: (filter?: {
    status?: string;
    platform?: string;
    search?: string;
    minScore?: number;
    limit?: number;
  }) => Promise<JobRecord[]>;
  getJob: (id: string) => Promise<JobRecord | null>;
  updateJobStatus: (id: string, status: JobStatus, discardReason?: string | null) => Promise<{ ok: boolean }>;
  openExternalUrl: (url: string) => Promise<{ ok: boolean }>;

  listApplications: () => Promise<ApplicationRecord[]>;
  listInterventions: () => Promise<InterventionRecord[]>;
  resolveIntervention: (id: string, answer: string, saveToMemory: boolean) => Promise<InterventionRecord | null>;
  dismissIntervention: (id: string) => Promise<{ ok: boolean }>;

  getSettings: () => Promise<AppSettings>;
  saveSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>;
  listPlatforms: () => Promise<PlatformConfig[]>;
  savePlatform: (input: {
    id: PlatformId;
    enabled: boolean;
    allowAutonomous: boolean;
    targets: string[];
    maxResultsPerRun: number;
    authToken?: string;
  }) => Promise<PlatformConfig>;
  getEmailConfig: () => Promise<EmailMonitorConfig>;
  saveEmailConfig: (input: {
    enabled: boolean;
    provider: 'gmail' | 'outlook' | 'custom';
    host: string;
    port: number;
    username: string;
    password?: string;
    folder: string;
  }) => Promise<EmailMonitorConfig>;
  testEmailConnection: () => Promise<{ ok: boolean; message: string }>;
  syncEmailsNow: () => Promise<{
    checked: number;
    matched: number;
    updated: number;
    events: EmailMonitorEvent[];
    error: string | null;
  }>;
  listEmailEvents: () => Promise<EmailMonitorEvent[]>;
  listLogs: () => Promise<ActivityLogRecord[]>;
  listTasks: () => Promise<TaskRecord[]>;
  exportUserData: () => Promise<{ cancelled: boolean; filePath?: string }>;
  purgeAllUserData: () => Promise<PurgeResult>;

  onAgentStatus: (cb: (status: AgentRuntimeStatus) => void) => () => void;
  onActivityLog: (cb: (log: ActivityLogRecord) => void) => () => void;
  onDataUpdated: (cb: () => void) => () => void;
  onNavigate: (cb: (tab: string) => void) => () => void;
}

const api: BuscaVagasBridge = {
  getDashboard: (filter) => ipcRenderer.invoke(IPC_CHANNELS.DASHBOARD_GET, filter),
  getAgentStatus: () => ipcRenderer.invoke(IPC_CHANNELS.AGENT_STATUS),
  startAgent: () => ipcRenderer.invoke(IPC_CHANNELS.AGENT_START),
  pauseAgent: () => ipcRenderer.invoke(IPC_CHANNELS.AGENT_PAUSE),
  stopAgent: () => ipcRenderer.invoke(IPC_CHANNELS.AGENT_STOP),
  runSearchNow: () => ipcRenderer.invoke(IPC_CHANNELS.AGENT_RUN_SEARCH_NOW),
  resumeQuotaTasks: () => ipcRenderer.invoke(IPC_CHANNELS.AGENT_RESUME_QUOTA_TASKS),
  analyzeJob: (jobId) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_ANALYZE_JOB, jobId),
  prepareApply: (jobId) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_PREPARE_APPLY, jobId),
  approveSubmit: (jobId, approvalToken) =>
    ipcRenderer.invoke(IPC_CHANNELS.AGENT_APPROVE_SUBMIT, { jobId, approvalToken }),
  verifySubmission: (applicationId, verdict, note) =>
    ipcRenderer.invoke(IPC_CHANNELS.AGENT_VERIFY_SUBMISSION, { applicationId, verdict, note }),
  cancelApplication: (applicationId) => ipcRenderer.invoke(IPC_CHANNELS.AGENT_CANCEL_APPLICATION, applicationId),

  getProfile: () => ipcRenderer.invoke(IPC_CHANNELS.PROFILE_GET),
  saveProfile: (patch) => ipcRenderer.invoke(IPC_CHANNELS.PROFILE_SAVE, patch),
  importResumeDialog: () => ipcRenderer.invoke(IPC_CHANNELS.PROFILE_IMPORT_RESUME_DIALOG),
  parseProfileWithAi: () => ipcRenderer.invoke(IPC_CHANNELS.PROFILE_PARSE_WITH_AI),
  reprocessResume: () => ipcRenderer.invoke(IPC_CHANNELS.PROFILE_REPROCESS_RESUME),
  importResumeEnDialog: () => ipcRenderer.invoke(IPC_CHANNELS.PROFILE_IMPORT_RESUME_EN_DIALOG),
  removeResumeEn: () => ipcRenderer.invoke(IPC_CHANNELS.PROFILE_REMOVE_RESUME_EN),
  saveDetailedProfile: (detailedProfile) =>
    ipcRenderer.invoke(IPC_CHANNELS.PROFILE_SAVE_DETAILED, { detailedProfile }),
  getPersonalVault: () => ipcRenderer.invoke(IPC_CHANNELS.VAULT_GET),
  savePersonalVault: (patch) => ipcRenderer.invoke(IPC_CHANNELS.VAULT_SAVE, patch),

  listChat: () => ipcRenderer.invoke(IPC_CHANNELS.CHAT_LIST),
  sendChat: (text) => ipcRenderer.invoke(IPC_CHANNELS.CHAT_SEND, { text }),
  listRules: () => ipcRenderer.invoke(IPC_CHANNELS.RULES_LIST),
  toggleRule: (id, active) => ipcRenderer.invoke(IPC_CHANNELS.RULES_TOGGLE, { id, active }),
  deleteRule: (id) => ipcRenderer.invoke(IPC_CHANNELS.RULES_DELETE, id),
  setApplicationOutcome: (applicationId, outcome) =>
    ipcRenderer.invoke(IPC_CHANNELS.APPLICATIONS_SET_OUTCOME, { applicationId, outcome }),

  listQaMemory: () => ipcRenderer.invoke(IPC_CHANNELS.QA_LIST),
  saveQaMemory: (input) => ipcRenderer.invoke(IPC_CHANNELS.QA_SAVE, input),
  deleteQaMemory: (id) => ipcRenderer.invoke(IPC_CHANNELS.QA_DELETE, id),

  listGroqKeys: () => ipcRenderer.invoke(IPC_CHANNELS.GROQ_LIST_KEYS),
  addGroqKey: (input) => ipcRenderer.invoke(IPC_CHANNELS.GROQ_ADD_KEY, input),
  addGroqKeysBatch: (items) => ipcRenderer.invoke(IPC_CHANNELS.GROQ_ADD_KEYS_BATCH, { items }),
  updateGroqKeyMeta: (input) => ipcRenderer.invoke(IPC_CHANNELS.GROQ_UPDATE_KEY_META, input),
  splitGroqOrganizations: () => ipcRenderer.invoke(IPC_CHANNELS.GROQ_SPLIT_ORGANIZATIONS),
  validateGroqKey: (id) => ipcRenderer.invoke(IPC_CHANNELS.GROQ_VALIDATE_KEY, id),
  toggleGroqKey: (id, isActive) => ipcRenderer.invoke(IPC_CHANNELS.GROQ_TOGGLE_KEY, { id, isActive }),
  deleteGroqKey: (id) => ipcRenderer.invoke(IPC_CHANNELS.GROQ_DELETE_KEY, id),
  listGroqModels: () => ipcRenderer.invoke(IPC_CHANNELS.GROQ_LIST_MODELS),
  refreshGroqModels: () => ipcRenderer.invoke(IPC_CHANNELS.GROQ_REFRESH_MODELS),
  validateGroqModels: (input) => ipcRenderer.invoke(IPC_CHANNELS.GROQ_VALIDATE_MODELS, input),
  getGroqQuotas: () => ipcRenderer.invoke(IPC_CHANNELS.GROQ_GET_QUOTAS),
  getGroqUsage: () => ipcRenderer.invoke(IPC_CHANNELS.GROQ_GET_USAGE),
  getGroqDashboard: () => ipcRenderer.invoke(IPC_CHANNELS.GROQ_GET_DASHBOARD),
  listGroqModelLimits: () => ipcRenderer.invoke(IPC_CHANNELS.GROQ_LIST_MODEL_LIMITS),
  saveGroqModelLimit: (input) => ipcRenderer.invoke(IPC_CHANNELS.GROQ_SAVE_MODEL_LIMIT, input),
  deleteGroqModelLimit: (id) => ipcRenderer.invoke(IPC_CHANNELS.GROQ_DELETE_MODEL_LIMIT, id),

  listJobs: (filter) => ipcRenderer.invoke(IPC_CHANNELS.JOBS_LIST, filter),
  getJob: (id) => ipcRenderer.invoke(IPC_CHANNELS.JOBS_GET, id),
  updateJobStatus: (id, status, discardReason) =>
    ipcRenderer.invoke(IPC_CHANNELS.JOBS_UPDATE_STATUS, { id, status, discardReason }),
  openExternalUrl: (url) => ipcRenderer.invoke(IPC_CHANNELS.JOBS_OPEN_EXTERNAL, url),

  listApplications: () => ipcRenderer.invoke(IPC_CHANNELS.APPLICATIONS_LIST),
  listInterventions: () => ipcRenderer.invoke(IPC_CHANNELS.INTERVENTIONS_LIST),
  resolveIntervention: (id, answer, saveToMemory) =>
    ipcRenderer.invoke(IPC_CHANNELS.INTERVENTIONS_RESOLVE, { id, answer, saveToMemory }),
  dismissIntervention: (id) => ipcRenderer.invoke(IPC_CHANNELS.INTERVENTIONS_DISMISS, id),

  getSettings: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_GET),
  saveSettings: (patch) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_SAVE, patch),
  listPlatforms: () => ipcRenderer.invoke(IPC_CHANNELS.PLATFORMS_LIST),
  savePlatform: (input) => ipcRenderer.invoke(IPC_CHANNELS.PLATFORMS_SAVE, input),
  getEmailConfig: () => ipcRenderer.invoke(IPC_CHANNELS.EMAIL_CONFIG_GET),
  saveEmailConfig: (input) => ipcRenderer.invoke(IPC_CHANNELS.EMAIL_CONFIG_SAVE, input),
  testEmailConnection: () => ipcRenderer.invoke(IPC_CHANNELS.EMAIL_TEST_CONNECTION),
  syncEmailsNow: () => ipcRenderer.invoke(IPC_CHANNELS.EMAIL_SYNC_NOW),
  listEmailEvents: () => ipcRenderer.invoke(IPC_CHANNELS.EMAIL_EVENTS_LIST),
  listLogs: () => ipcRenderer.invoke(IPC_CHANNELS.LOGS_LIST),
  listTasks: () => ipcRenderer.invoke(IPC_CHANNELS.TASKS_LIST),
  exportUserData: () => ipcRenderer.invoke(IPC_CHANNELS.DATA_EXPORT),
  purgeAllUserData: () => ipcRenderer.invoke(IPC_CHANNELS.DATA_PURGE_ALL),

  onAgentStatus: (cb) => {
    const listener = (_: unknown, payload: AgentRuntimeStatus) => cb(payload);
    ipcRenderer.on(IPC_CHANNELS.EVENT_AGENT_STATUS, listener);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.EVENT_AGENT_STATUS, listener);
  },
  onActivityLog: (cb) => {
    const listener = (_: unknown, payload: ActivityLogRecord) => cb(payload);
    ipcRenderer.on(IPC_CHANNELS.EVENT_ACTIVITY_LOG, listener);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.EVENT_ACTIVITY_LOG, listener);
  },
  onDataUpdated: (cb) => {
    const listener = () => cb();
    ipcRenderer.on(IPC_CHANNELS.EVENT_DATA_UPDATED, listener);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.EVENT_DATA_UPDATED, listener);
  },
  onNavigate: (cb) => {
    const listener = (_: unknown, tab: string) => cb(String(tab));
    ipcRenderer.on(IPC_CHANNELS.EVENT_NAVIGATE, listener);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.EVENT_NAVIGATE, listener);
  },
};

contextBridge.exposeInMainWorld('buscaVagas', api);
