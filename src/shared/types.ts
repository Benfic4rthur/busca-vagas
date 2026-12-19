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
  updatedAt: string;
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

export interface GroqApiKeyRecord {
  id: string;
  label: string;
  orgGroup: string;
  maskedKey: string;
  isActive: boolean;
  isValid: boolean;
  lastValidatedAt: string | null;
  lastError: string | null;
  availableModels: string[];
  createdAt: string;
}

export interface GroqModelInfo {
  id: string;
  ownedBy: string;
  contextWindow: number;
  tier: GroqTaskComplexity;
  active: boolean;
}

export interface GroqModelValidationItem {
  modelId: string;
  available: boolean;
  supportedKeyLabels: string[];
  reason: string | null;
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
  limitTokens: number | null;
  remainingTokens: number | null;
  resetTokensAt: string | null;
  cooldownUntil: string | null;
  updatedAt: string;
}

export interface GroqUsageSummary {
  totalRequests: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalTokens: number;
  todayRequests: number;
  todayTokens: number;
  byModel: Array<{
    modelId: string;
    requests: number;
    tokens: number;
  }>;
}

export type PlatformId =
  | 'greenhouse'
  | 'lever'
  | 'ashby'
  | 'remotive'
  | 'arbeitnow'
  | 'vagas'
  | 'gupy'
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
  createdAt: string;
  updatedAt: string;
  submittedAt: string | null;
}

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
  fallbackModels: string[];
  autoResumeAfterQuota: boolean;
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
  todayApplications: number;
  todayAnalyzed: number;
  lastCycleAt: string | null;
}

export interface DashboardMetrics {
  totalJobs: number;
  analyzedJobs: number;
  highFitJobs: number;
  discardedJobs: number;
  confirmedApplications: number;
  awaitingApproval: number;
  pendingVerificationApplications: number;
  pendingInterventions: number;
  averageScore: number;
  todayApplications: number;
  maxApplicationsPerDay: number;
  byPlatform: Array<{ platform: PlatformId; count: number; avgScore: number }>;
  funnel: Array<{ stage: string; count: number }>;
}
