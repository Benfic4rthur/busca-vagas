export type OperationMode = 'manual' | 'assisted' | 'autonomous';

export type ApplicationExecutionIntent = 'prepare' | 'submit_approved' | 'autonomous_apply';

export type WorkMode = 'remote' | 'hybrid' | 'onsite' | 'any';
export type ContractType = 'clt' | 'pj' | 'freelance' | 'internship' | 'temporary' | 'any';
export type SeniorityLevel =
  | 'intern'
  | 'junior'
  | 'mid'
  | 'senior'
  | 'staff'
  | 'lead'
  | 'manager'
  | 'director'
  | 'unknown';

export interface ExperienceItem {
  id: string;
  company: string;
  role: string;
  startDate: string;
  endDate: string;
  current: boolean;
  description: string;
  skills: string[];
}

export interface EducationItem {
  id: string;
  institution: string;
  degree: string;
  field: string;
  startDate: string;
  endDate: string;
}

export interface LanguageItem {
  language: string;
  level: 'basic' | 'intermediate' | 'advanced' | 'fluent' | 'native';
}

export interface ProjectItem {
  id: string;
  name: string;
  subtitle: string;
  description: string;
  technologies: string[];
  url: string;
}

export type ResumeSectionId =
  | 'experiences'
  | 'education'
  | 'projects'
  | 'languages'
  | 'certifications'
  | 'skills';

/** Per-section outcome of a resume import / reprocessing (shown to the user). */
export interface ResumeSectionReport {
  section: ResumeSectionId;
  label: string;
  /** Items detected in the resume text for this section. */
  foundInResume: number;
  /** Items present in the profile for this section before the import. */
  before: number;
  /** Items present in the profile for this section after the import. */
  after: number;
  /** Items recovered by the deterministic parser after the AI omitted them. */
  recoveredByParser: number;
  complete: boolean;
  note: string | null;
}

export interface ResumeImportReport {
  sections: ResumeSectionReport[];
  usedAi: boolean;
  modelUsed: string | null;
  aiErrors: string[];
  incompleteSections: string[];
}

export interface ProfessionalProfile {
  id: string;
  fullName: string;
  email: string;
  phone: string;
  location: string;
  linkedinUrl: string;
  portfolioUrl: string;
  githubUrl: string;
  headline: string;
  summary: string;
  seniority: SeniorityLevel;
  yearsOfExperience: number;
  skills: string[];
  experiences: ExperienceItem[];
  education: EducationItem[];
  languages: LanguageItem[];
  certifications: string[];
  projects: ProjectItem[];
  // Preferences & criteria
  desiredRoles: string[];
  desiredSalaryMin: number | null;
  desiredSalaryCurrency: string;
  desiredLocations: string[];
  workModes: WorkMode[];
  contractTypes: ContractType[];
  availability: string;
  targetCompanies: string[];
  excludedCompanies: string[];
  excludedKeywords: string[];
  mandatoryKeywords: string[];
  resumeFilePath: string | null;
  resumeFileName: string | null;
  resumeRawText: string;
  /** English resume kept side by side with the Portuguese one (used for English-language jobs). */
  resumeEnFilePath: string | null;
  resumeEnFileName: string | null;
  resumeEnRawText: string;
  /**
   * Long private knowledge base about the candidate (up to ~30k chars). Never attached as a resume
   * and never sent whole to AI: only the snippets relevant to the current job/question are retrieved.
   */
  detailedProfile: string;
  updatedAt: string;
}

export type ResumeLanguage = 'pt' | 'en';

/** Protected personal data stored encrypted (DPAPI) outside the profile JSON. */
export interface PersonalVaultData {
  cpf: string;
  rg: string;
  birthDate: string;
  nationality: string;
  addressStreet: string;
  addressNumber: string;
  addressComplement: string;
  addressDistrict: string;
  addressCity: string;
  addressState: string;
  addressZip: string;
  secondaryEmail: string;
  secondaryPhone: string;
  pcdInfo: string;
  otherDocuments: string;
}

export type AgentRuleKind =
  | 'prioritize_work_mode'
  | 'min_salary'
  | 'exclude_keyword'
  | 'prioritize_keyword'
  | 'exclude_company'
  | 'free_text';

export interface AgentRule {
  id: string;
  kind: AgentRuleKind;
  payload: Record<string, unknown>;
  sourceText: string;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AgentChatMessage {
  id: string;
  role: 'user' | 'agent';
  content: string;
  createdAt: string;
}

export interface QaMemoryItem {
  id: string;
  questionNormalized: string;
  questionOriginal: string;
  answer: string;
  category: string;
  platform: string | null;
  timesUsed: number;
  updatedAt: string;
}

export type GroqTaskComplexity = 'simple' | 'standard' | 'complex';

export type GroqTaskType =
  | 'routine'
  | 'information_extraction'
  | 'job_analysis'
  | 'compatibility_classification'
  | 'resume_processing'
  | 'planning'
  | 'complex_reasoning'
  | 'unknown_form_interpretation'
  | 'problem_solving';

export type GroqPlanTier = 'free' | 'paid';
export type GroqOrgSource = 'auto' | 'manual';
export type GroqMetricSource = 'confirmed' | 'estimated';

export interface GroqApiKeyRecord {
  id: string;
  label: string;
  orgGroup: string;
  projectGroup: string;
  orgSource: GroqOrgSource;
  planTier: GroqPlanTier;
  allowPaidUsage: boolean;
  maskedKey: string;
  isActive: boolean;
  isValid: boolean;
  lastValidatedAt: string | null;
  lastError: string | null;
  availableModels: string[];
  createdAt: string;
}

export interface GroqModelDefaultLimits {
  tpm: number | null;
  tpd: number | null;
  rpm: number | null;
  rpd: number | null;
  itpm: number | null;
  otpm: number | null;
}

export interface GroqModelLimitConfig {
  id: string;
  scopeKey: string;
  orgGroup: string | null;
  projectGroup: string | null;
  modelId: string;
  tpm: number | null;
  tpd: number | null;
  rpm: number | null;
  rpd: number | null;
  itpm: number | null;
  otpm: number | null;
  isPaidModel: boolean;
  updatedAt: string;
}

export interface GroqModelInfo {
  id: string;
  ownedBy: string;
  contextWindow: number;
  tier: GroqTaskComplexity;
  active: boolean;
  isPaid?: boolean;
  defaultLimits?: GroqModelDefaultLimits;
  lastCheckedAt?: string | null;
  unavailableReason?: string | null;
}

export interface GroqModelValidationItem {
  modelId: string;
  available: boolean;
  active: boolean;
  contextWindow: number | null;
  tier: GroqTaskComplexity | null;
  isPaid: boolean;
  supportedKeyLabels: string[];
  supportedOrgGroups: string[];
  reason: string | null;
}

export interface BatchGroqKeyItemInput {
  label: string;
  orgGroup: string;
  projectGroup?: string;
  orgSource?: GroqOrgSource;
  apiKey: string;
  planTier?: GroqPlanTier;
  allowPaidUsage?: boolean;
}

export interface BatchGroqKeyResult {
  addedCount: number;
  validCount: number;
  failedCount: number;
  results: Array<{
    label: string;
    orgGroup: string;
    projectGroup: string;
    key: GroqApiKeyRecord | null;
    valid: boolean;
    modelsCount: number;
    error: string | null;
  }>;
}

export interface PurgeResult {
  ok: boolean;
  partial: boolean;
  removedItems: string[];
  failedItems: Array<{ target: string; error: string }>;
  message: string;
}

export interface GroqQuotaState {
  orgGroup: string;
  modelId: string;
  limitRequests: number | null;
  remainingRequests: number | null;
  resetRequestsAt: string | null;
  rpdSource: GroqMetricSource;
  limitTokens: number | null;
  remainingTokens: number | null;
  resetTokensAt: string | null;
  tpmSource: GroqMetricSource;
  limitTpd: number | null;
  usedTpd: number;
  remainingTpd: number | null;
  resetTpdAt: string | null;
  tpdSource: GroqMetricSource;
  limitRpm: number | null;
  usedRpm: number;
  remainingRpm: number | null;
  resetRpmAt: string | null;
  rpmSource: GroqMetricSource;
  limitItpm: number | null;
  usedItpm: number;
  remainingItpm: number | null;
  itpmSource: GroqMetricSource;
  limitOtpm: number | null;
  usedOtpm: number;
  remainingOtpm: number | null;
  otpmSource: GroqMetricSource;
  reservedRequests: number;
  reservedTokens: number;
  reservedInputTokens: number;
  reservedOutputTokens: number;
  cooldownUntil: string | null;
  lastRateLimitDimension: string | null;
  blockedDimensions: string[];
  recoveryAt: string | null;
  updatedAt: string;
}

export interface GroqProjectQuotaState {
  orgGroup: string;
  projectGroup: string;
  modelId: string;
  hasProjectLimits: boolean;
  // Project-only usage & limits
  limitTpm: number | null;
  usedTpm: number;
  remainingTpm: number | null;
  resetTpmAt: string | null;
  limitTpd: number | null;
  usedTpd: number;
  remainingTpd: number | null;
  resetTpdAt: string | null;
  limitRpm: number | null;
  usedRpm: number;
  remainingRpm: number | null;
  resetRpmAt: string | null;
  limitRpd: number | null;
  usedRpd: number;
  remainingRpd: number | null;
  resetRpdAt: string | null;
  limitItpm: number | null;
  usedItpm: number;
  remainingItpm: number | null;
  limitOtpm: number | null;
  usedOtpm: number;
  remainingOtpm: number | null;
  // Effective remaining (simultaneously bounded by project cap & org shared ceiling)
  effectiveRemainingTpm: number | null;
  effectiveRemainingTpd: number | null;
  effectiveRemainingRpm: number | null;
  effectiveRemainingRpd: number | null;
  effectiveRemainingItpm: number | null;
  effectiveRemainingOtpm: number | null;
  reservedRequests: number;
  reservedTokens: number;
  reservedInputTokens: number;
  reservedOutputTokens: number;
  blockedDimensions: string[];
  recoveryAt: string | null;
}

export interface GroqUsageByScope {
  orgGroup: string;
  projectGroup: string;
  modelId: string;
  requests: number;
  successfulRequests: number;
  failedRequests: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface GroqUsageSummary {
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalTokens: number;
  todayRequests: number;
  todaySuccessfulRequests: number;
  todayFailedRequests: number;
  todayTokens: number;
  byModel: Array<{
    modelId: string;
    requests: number;
    successfulRequests: number;
    failedRequests: number;
    tokens: number;
  }>;
  byOrganization: Array<{
    orgGroup: string;
    requests: number;
    successfulRequests: number;
    failedRequests: number;
    tokens: number;
    todayRequests: number;
    todaySuccessfulRequests: number;
    todayFailedRequests: number;
    todayTokens: number;
  }>;
  byProject: GroqUsageByScope[];
}

export interface GroqOrgCapacitySummary {
  orgGroup: string;
  keyCount: number;
  activeValidKeyCount: number;
  projects: string[];
  planTier: GroqPlanTier;
  orgSource: GroqOrgSource;
  quotas: GroqQuotaState[];
  projectQuotas: GroqProjectQuotaState[];
}

export interface GroqQuotaDashboard {
  totalKeys: number;
  activeValidKeys: number;
  distinctOrganizations: number;
  activeDistinctOrganizations: number;
  paidCallsAllowed: boolean;
  nextRecoveryAt: string | null;
  organizations: GroqOrgCapacitySummary[];
  usage: GroqUsageSummary;
}

export type PlatformId =
  | 'greenhouse'
  | 'lever'
  | 'ashby'
  | 'remotive'
  | 'arbeitnow'
  | 'vagas'
  | 'gupy'
  | 'infojobs'
  | 'inhire'
  | 'corporate'
  | 'linkedin'
  | 'indeed'
  | 'glassdoor';

export type PlatformCapabilityStatus = 'active' | 'assisted_only' | 'restricted';

export interface PlatformConfig {
  id: PlatformId;
  name: string;
  enabled: boolean;
  allowAutonomous: boolean;
  capabilityStatus: PlatformCapabilityStatus;
  notes: string;
  /** Company slugs or career page URLs for board-based adapters */
  targets: string[];
  hasAuthToken?: boolean;
  maxResultsPerRun: number;
}

export type JobStatus =
  | 'new'
  | 'filtered_out'
  | 'analyzed'
  | 'queued_apply'
  | 'applying'
  | 'awaiting_approval'
  | 'awaiting_intervention'
  | 'submission_pending_verification'
  | 'applied'
  | 'discarded'
  | 'expired'
  | 'failed';

export interface JobRecord {
  id: string;
  externalId: string;
  platform: PlatformId;
  title: string;
  company: string;
  location: string;
  workMode: WorkMode;
  contractType: ContractType;
  salaryText: string | null;
  description: string;
  url: string;
  applyUrl: string;
  postedAt: string | null;
  discoveredAt: string;
  fingerprint: string;
  status: JobStatus;
  discardReason: string | null;
  score: number | null;
  analysis: CompatibilityAnalysis | null;
}

export interface CompatibilityAnalysis {
  score: number; // 0-100
  summary: string;
  strengths: string[];
  gaps: string[];
  blockers: string[];
  missingInfoNotPenalized: string[];
  transferableSkills: string[];
  equivalentExperience: string[];
  recommendation: 'apply' | 'review' | 'skip';
  modelUsed: string;
  analyzedAt: string;
}

export type ApplicationStatus =
  | 'preparing'
  | 'awaiting_approval'
  | 'awaiting_intervention'
  | 'submitting'
  | 'submission_pending_verification'
  | 'confirmed'
  | 'failed'
  | 'cancelled';

export interface ApplicationEvidence {
  finalUrl: string;
  confirmationText: string | null;
  screenshotPath: string | null;
  capturedAt: string;
  httpStatus?: number | null;
  filledFieldsCount: number;
}

export interface ApplicationRecord {
  id: string;
  jobId: string;
  jobTitle: string;
  company: string;
  platform: PlatformId;
  mode: OperationMode;
  status: ApplicationStatus;
  coverLetter: string | null;
  tailoredResumePath: string | null;
  filledFields: Record<string, string>;
  evidence: ApplicationEvidence | null;
  errorMessage: string | null;
  approvalToken: string | null;
  approvalProfileHash: string | null;
  approvalFormHash: string | null;
  approvalUsedAt: string | null;
  submittedLocalDate: string | null;
  /** Recruiter-side outcome after submission (updated by the user or by authorized integrations). */
  outcome: ApplicationOutcome;
  outcomeUpdatedAt: string | null;
  resumeLanguage: ResumeLanguage | null;
  createdAt: string;
  updatedAt: string;
  submittedAt: string | null;
}

export type ApplicationOutcome =
  | 'none'
  | 'in_process'
  | 'interview'
  | 'offer'
  | 'rejected'
  | 'no_response'
  | 'closed';

export type InterventionReason =
  | 'unknown_question'
  | 'captcha'
  | 'login_required'
  | 'technical_test'
  | 'behavioral_assessment'
  | 'legal_consent'
  | 'approval_before_submit'
  | 'submission_verification'
  | 'manual_review';

export interface InterventionRecord {
  id: string;
  jobId: string;
  applicationId: string | null;
  platform: PlatformId;
  reason: InterventionReason;
  title: string;
  question: string;
  fieldSelector: string | null;
  pageUrl: string | null;
  status: 'pending' | 'resolved' | 'dismissed';
  userAnswer: string | null;
  saveToMemory: boolean;
  createdAt: string;
  resolvedAt: string | null;
}

export type TaskType =
  | 'search_jobs'
  | 'analyze_job'
  | 'prepare_application'
  | 'submit_application'
  | 'autonomous_apply';
export type TaskStatus =
  | 'pending'
  | 'running'
  | 'paused_quota'
  | 'deferred_daily_limit'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface TaskRecord {
  id: string;
  type: TaskType;
  payload: Record<string, unknown>;
  status: TaskStatus;
  attempts: number;
  maxAttempts: number;
  nextRunAt: string;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export type LogLevel = 'info' | 'warn' | 'error' | 'decision';

export interface ActivityLogRecord {
  id: string;
  level: LogLevel;
  module: string;
  platform: PlatformId | null;
  message: string;
  details: Record<string, unknown> | null;
  createdAt: string;
}

export interface AppSettings {
  theme: 'light' | 'dark' | 'system';
  operationMode: OperationMode;
  minCompatibilityScore: number;
  searchIntervalMinutes: number;
  maxJobsAnalyzedPerRun: number;
  maxApplicationsPerDay: number;
  maxConcurrentTasks: number;
  maxTokensPerTask: number;
  minimizeToTray: boolean;
  notificationsEnabled: boolean;
  headlessBrowser: boolean;
  modelSimple: string;
  modelStandard: string;
  modelComplex: string;
  preferredAlternativeModel: string;
  fallbackModels: string[];
  taskModelOverrides: Partial<Record<GroqTaskType, string>>;
  autoModelSelection: boolean;
  autoFallbackEnabled: boolean;
  autoResumeAfterQuota: boolean;
  allowPaidCalls: boolean;
}

export type AgentRunState = 'idle' | 'running' | 'paused' | 'waiting_quota' | 'stopping';

export interface AgentRuntimeStatus {
  state: AgentRunState;
  currentPlatform: PlatformId | null;
  currentAction: string;
  pendingTasks: number;
  runningTasks: number;
  pausedQuotaTasks: number;
  deferredDailyLimitTasks: number;
  nextQuotaResumeAt: string | null;
  /** Slots used today for the daily limit (confirmed + pending verification + in-flight). */
  todayApplications: number;
  /** Only submissions confirmed by the platform today. */
  todayConfirmedApplications: number;
  /** Submissions sent today still lacking conclusive evidence. */
  todayPendingVerification: number;
  todayAnalyzed: number;
  lastCycleAt: string | null;
}

export interface DashboardFilter {
  platform?: string;
  company?: string;
  role?: string;
  status?: string;
  /** Last N days (by discovery date). Undefined/0 = all time. */
  periodDays?: number;
}

export interface DashboardMetrics {
  totalJobs: number;
  analyzedJobs: number;
  highFitJobs: number;
  discardedJobs: number;
  closedJobs: number;
  inQueueJobs: number;
  pendingEvaluationJobs: number;
  confirmedApplications: number;
  awaitingApproval: number;
  pendingVerificationApplications: number;
  pendingInterventions: number;
  processesStarted: number;
  responseRate: number;
  averageScore: number;
  /** Slots used today for the daily limit (includes unconfirmed sends). */
  todayApplications: number;
  todayConfirmedApplications: number;
  todayPendingVerification: number;
  maxApplicationsPerDay: number;
  byPlatform: Array<{
    platform: PlatformId;
    count: number;
    avgScore: number;
    analyzed: number;
    applied: number;
    conversion: number;
  }>;
  funnel: Array<{ stage: string; count: number }>;
  daily: Array<{ date: string; found: number; analyzed: number; applied: number }>;
  discardReasons: Array<{ reason: string; count: number }>;
  scoreBuckets: Array<{ range: string; count: number }>;
  outcomes: Array<{ outcome: ApplicationOutcome; count: number }>;
  taskHistory: Array<{ type: TaskType; completed: number; failed: number; pending: number }>;
  recentErrors: Array<{ createdAt: string; module: string; message: string }>;
  aiCache: { entries: number; hits: number; estimatedTokensSaved: number };
  filter: DashboardFilter;
}

export interface EmailMonitorConfig {
  enabled: boolean;
  provider: 'gmail' | 'outlook' | 'custom';
  host: string;
  port: number;
  username: string;
  folder: string;
  hasPassword: boolean;
  lastSyncAt: string | null;
  lastError: string | null;
}

export interface EmailMonitorEvent {
  id: string;
  messageId: string;
  applicationId: string;
  sender: string;
  subject: string;
  receivedAt: string;
  classifiedOutcome: ApplicationOutcome;
  summary: string;
  createdAt: string;
}
