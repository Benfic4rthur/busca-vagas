import fs from 'node:fs';
import { dialog, ipcMain, shell, type BrowserWindow } from 'electron';
import {
  AddGroqKeySchema,
  AddGroqKeysBatchSchema,
  ApproveSubmitSchema,
  ChatSendSchema,
  DashboardFilterSchema,
  RuleToggleSchema,
  SaveDetailedProfileSchema,
  SaveVaultSchema,
  SetOutcomeSchema,
  IdSchema,
  IPC_CHANNELS,
  JobsFilterSchema,
  ResolveInterventionSchema,
  SaveEmailConfigSchema,
  SaveGroqModelLimitSchema,
  SavePlatformSchema,
  SaveProfileSchema,
  SaveQaSchema,
  SaveSettingsSchema,
  ToggleKeySchema,
  UpdateGroqKeyMetaSchema,
  UpdateJobStatusSchema,
  ValidateModelsSchema,
  VerifySubmissionSchema,
} from '../../shared/ipc';
import { isSafeHttpUrl } from '../../shared/security';
import type { AppRepositories } from '../db/repositories';
import type { GroqManager } from '../groq/manager';
import type { JobAgentOrchestrator } from '../orchestrator/orchestrator';

export function registerIpcHandlers(deps: {
  repos: AppRepositories;
  groq: GroqManager;
  orchestrator: JobAgentOrchestrator;
  getWindow: () => BrowserWindow | null;
}): void {
  const { repos, groq, orchestrator, getWindow } = deps;

  // Dashboard & Agent
  ipcMain.handle(IPC_CHANNELS.DASHBOARD_GET, (_, rawFilter: unknown) =>
    repos.getDashboardMetrics(DashboardFilterSchema.parse(rawFilter ?? undefined) ?? {})
  );
  ipcMain.handle(IPC_CHANNELS.AGENT_STATUS, () => orchestrator.getStatus());
  ipcMain.handle(IPC_CHANNELS.AGENT_START, () => orchestrator.start());
  ipcMain.handle(IPC_CHANNELS.AGENT_PAUSE, () => orchestrator.pause());
  ipcMain.handle(IPC_CHANNELS.AGENT_STOP, () => orchestrator.stop());
  ipcMain.handle(IPC_CHANNELS.AGENT_RUN_SEARCH_NOW, () => {
    orchestrator.triggerSearchNow();
    return { ok: true };
  });
  ipcMain.handle(IPC_CHANNELS.AGENT_RESUME_QUOTA_TASKS, () => ({
    resumed: orchestrator.resumeQuotaPausedTasks(),
  }));
  ipcMain.handle(IPC_CHANNELS.AGENT_ANALYZE_JOB, async (_, rawId: unknown) => {
    const jobId = IdSchema.parse(rawId);
    await orchestrator.analyzeSingleJob(jobId);
    return { ok: true };
  });
  ipcMain.handle(IPC_CHANNELS.AGENT_PREPARE_APPLY, async (_, rawId: unknown) => {
    const jobId = IdSchema.parse(rawId);
    const result = await orchestrator.prepareApplication(jobId);
    return { ok: true, application: result.application };
  });
  ipcMain.handle(IPC_CHANNELS.AGENT_APPROVE_SUBMIT, async (_, raw: unknown) => {
    const data = ApproveSubmitSchema.parse(raw);
    const result = await orchestrator.approveAndSubmitApplication(data.jobId, data.approvalToken);
    return { ok: true, application: result.application };
  });
  ipcMain.handle(IPC_CHANNELS.AGENT_VERIFY_SUBMISSION, (_, raw: unknown) => {
    const data = VerifySubmissionSchema.parse(raw);
    return orchestrator.verifySubmission(data.applicationId, data.verdict, data.note);
  });
  ipcMain.handle(IPC_CHANNELS.AGENT_CANCEL_APPLICATION, (_, rawId: unknown) => {
    const appId = IdSchema.parse(rawId);
    const existing = repos.getApplicationById(appId);
    if (!existing) return { ok: true };
    if (existing.status === 'confirmed') {
      throw new Error('Não é possível cancelar uma candidatura já confirmada.');
    }
    if (existing.status === 'submission_pending_verification') {
      throw new Error(
        'Esta candidatura aguarda verificação manual de envio. Confirme se foi recebida ou marque como não enviada.'
      );
    }
    repos.invalidateApplicationApproval(existing.id, 'Candidatura cancelada pelo usuário.');
    return { ok: true };
  });

  // Profile & Resume (strict Zod allowlist — renderer cannot inject file paths or rawText)
  ipcMain.handle(IPC_CHANNELS.PROFILE_GET, () => orchestrator.profileService.getProfile());
  ipcMain.handle(IPC_CHANNELS.PROFILE_SAVE, (_, raw: unknown) => {
    const validatedPatch = SaveProfileSchema.parse(raw);
    return orchestrator.profileService.saveProfile(validatedPatch);
  });
  ipcMain.handle(IPC_CHANNELS.PROFILE_IMPORT_RESUME_DIALOG, async () => {
    const win = getWindow();
    const res = await dialog.showOpenDialog(win ?? undefined!, {
      title: 'Selecionar currículo (PDF ou DOCX)',
      properties: ['openFile'],
      filters: [{ name: 'Currículos', extensions: ['pdf', 'docx', 'txt'] }],
    });
    if (res.canceled || res.filePaths.length === 0) {
      return { cancelled: true };
    }
    const imported = await orchestrator.profileService.importResumeFile(res.filePaths[0]);
    return { cancelled: false, ...imported };
  });
  ipcMain.handle(IPC_CHANNELS.PROFILE_IMPORT_RESUME_EN_DIALOG, async () => {
    const win = getWindow();
    const res = await dialog.showOpenDialog(win ?? undefined!, {
      title: 'Selecionar currículo em inglês (PDF ou DOCX)',
      properties: ['openFile'],
      filters: [{ name: 'Currículos', extensions: ['pdf', 'docx', 'txt'] }],
    });
    if (res.canceled || res.filePaths.length === 0) {
      return { cancelled: true };
    }
    const imported = await orchestrator.profileService.importEnglishResumeFile(res.filePaths[0]);
    return { cancelled: false, ...imported };
  });
  ipcMain.handle(IPC_CHANNELS.PROFILE_REMOVE_RESUME_EN, () => orchestrator.profileService.removeEnglishResume());
  ipcMain.handle(IPC_CHANNELS.PROFILE_SAVE_DETAILED, (_, raw: unknown) => {
    const data = SaveDetailedProfileSchema.parse(raw);
    return orchestrator.profileService.saveDetailedProfile(data.detailedProfile);
  });

  // Protected personal documents (encrypted locally; never sent to the AI)
  ipcMain.handle(IPC_CHANNELS.VAULT_GET, () => repos.getPersonalVault());
  ipcMain.handle(IPC_CHANNELS.VAULT_SAVE, (_, raw: unknown) => {
    const patch = SaveVaultSchema.parse(raw);
    const saved = repos.savePersonalVault(patch);
    repos.addLog('info', 'profile', 'Documentos e endereço protegidos atualizados (valores não registrados no histórico).');
    return saved;
  });

  // Agent chat & permanent rules
  ipcMain.handle(IPC_CHANNELS.CHAT_LIST, () => orchestrator.chat.list());
  ipcMain.handle(IPC_CHANNELS.CHAT_SEND, (_, raw: unknown) => {
    const data = ChatSendSchema.parse(raw);
    return orchestrator.chat.send(data.text);
  });
  ipcMain.handle(IPC_CHANNELS.RULES_LIST, () => repos.listAgentRules());
  ipcMain.handle(IPC_CHANNELS.RULES_TOGGLE, (_, raw: unknown) => {
    const data = RuleToggleSchema.parse(raw);
    repos.setAgentRuleActive(data.id, data.active);
    return repos.listAgentRules();
  });
  ipcMain.handle(IPC_CHANNELS.RULES_DELETE, (_, rawId: unknown) => {
    repos.deleteAgentRule(IdSchema.parse(rawId));
    return repos.listAgentRules();
  });

  ipcMain.handle(IPC_CHANNELS.PROFILE_PARSE_WITH_AI, () =>
    orchestrator.profileService.structureProfileWithAi()
  );
  ipcMain.handle(IPC_CHANNELS.PROFILE_REPROCESS_RESUME, () =>
    orchestrator.profileService.reprocessStoredResume()
  );

  // Q&A Memory
  ipcMain.handle(IPC_CHANNELS.QA_LIST, () => repos.listQaMemory());
  ipcMain.handle(IPC_CHANNELS.QA_SAVE, (_, raw: unknown) => {
    const data = SaveQaSchema.parse(raw);
    return repos.saveQaMemory(data);
  });
  ipcMain.handle(IPC_CHANNELS.QA_DELETE, (_, rawId: unknown) => {
    repos.deleteQaMemory(IdSchema.parse(rawId));
    return { ok: true };
  });

  // Groq API Manager
  ipcMain.handle(IPC_CHANNELS.GROQ_LIST_KEYS, () => groq.listKeys());
  ipcMain.handle(IPC_CHANNELS.GROQ_ADD_KEY, async (_, raw: unknown) => {
    const data = AddGroqKeySchema.parse(raw);
    return groq.addAndValidateKey(data.label, data.orgGroup, data.apiKey, {
      projectGroup: data.projectGroup,
      orgSource: data.orgSource,
      planTier: data.planTier,
      allowPaidUsage: data.allowPaidUsage,
    });
  });
  ipcMain.handle(IPC_CHANNELS.GROQ_ADD_KEYS_BATCH, async (_, raw: unknown) => {
    const data = AddGroqKeysBatchSchema.parse(raw);
    return groq.addKeysBatch(data.items);
  });
  ipcMain.handle(IPC_CHANNELS.GROQ_UPDATE_KEY_META, (_, raw: unknown) => {
    const data = UpdateGroqKeyMetaSchema.parse(raw);
    const { id, ...patch } = data;
    return groq.updateKeyMeta(id, patch);
  });
  ipcMain.handle(IPC_CHANNELS.GROQ_SPLIT_ORGANIZATIONS, () => groq.splitSharedOrganizations());
  ipcMain.handle(IPC_CHANNELS.GROQ_VALIDATE_KEY, (_, rawId: unknown) =>
    groq.validateKey(IdSchema.parse(rawId))
  );
  ipcMain.handle(IPC_CHANNELS.GROQ_TOGGLE_KEY, (_, raw: unknown) => {
    const data = ToggleKeySchema.parse(raw);
    groq.toggleKey(data.id, data.isActive);
    return { ok: true };
  });
  ipcMain.handle(IPC_CHANNELS.GROQ_DELETE_KEY, (_, rawId: unknown) => {
    groq.deleteKey(IdSchema.parse(rawId));
    return { ok: true };
  });
  ipcMain.handle(IPC_CHANNELS.GROQ_LIST_MODELS, () => groq.listAvailableModels());
  ipcMain.handle(IPC_CHANNELS.GROQ_REFRESH_MODELS, () => groq.refreshAllModels(true));
  ipcMain.handle(IPC_CHANNELS.GROQ_VALIDATE_MODELS, (_, raw: unknown) => {
    const parsed = raw ? ValidateModelsSchema.parse(raw) : {};
    return groq.validateConfiguredModels(parsed.models, parsed.refreshRemote ?? true);
  });
  ipcMain.handle(IPC_CHANNELS.GROQ_GET_QUOTAS, () => groq.listQuotas());
  ipcMain.handle(IPC_CHANNELS.GROQ_GET_USAGE, () => groq.getUsageSummary());
  ipcMain.handle(IPC_CHANNELS.GROQ_GET_DASHBOARD, () => groq.getQuotaDashboard());
  ipcMain.handle(IPC_CHANNELS.GROQ_LIST_MODEL_LIMITS, () => groq.listModelLimits());
  ipcMain.handle(IPC_CHANNELS.GROQ_SAVE_MODEL_LIMIT, (_, raw: unknown) => {
    const data = SaveGroqModelLimitSchema.parse(raw);
    return groq.saveModelLimit(data);
  });
  ipcMain.handle(IPC_CHANNELS.GROQ_DELETE_MODEL_LIMIT, (_, rawId: unknown) => {
    groq.deleteModelLimit(IdSchema.parse(rawId));
    return { ok: true };
  });

  // Jobs
  ipcMain.handle(IPC_CHANNELS.JOBS_LIST, (_, rawFilter: unknown) => {
    const filter = JobsFilterSchema.parse(rawFilter);
    return repos.listJobs(filter);
  });
  ipcMain.handle(IPC_CHANNELS.JOBS_GET, (_, rawId: unknown) =>
    repos.getJobById(IdSchema.parse(rawId))
  );
  ipcMain.handle(IPC_CHANNELS.JOBS_UPDATE_STATUS, (_, raw: unknown) => {
    const data = UpdateJobStatusSchema.parse(raw);
    repos.updateJobStatus(data.id, data.status, data.discardReason ?? null);
    return { ok: true };
  });
  ipcMain.handle(IPC_CHANNELS.JOBS_OPEN_EXTERNAL, async (_, rawUrl: unknown) => {
    const url = String(rawUrl ?? '');
    if (!isSafeHttpUrl(url)) {
      throw new Error('URL externa bloqueada por política de segurança.');
    }
    await shell.openExternal(url);
    return { ok: true };
  });

  // Applications & Interventions
  ipcMain.handle(IPC_CHANNELS.APPLICATIONS_LIST, () => repos.listApplications());
  ipcMain.handle(IPC_CHANNELS.APPLICATIONS_SET_OUTCOME, (_, raw: unknown) => {
    const data = SetOutcomeSchema.parse(raw);
    const updated = repos.setApplicationOutcome(data.applicationId, data.outcome);
    if (!updated) throw new Error('Candidatura não encontrada.');
    return updated;
  });
  ipcMain.handle(IPC_CHANNELS.INTERVENTIONS_LIST, () => repos.listInterventions());
  ipcMain.handle(IPC_CHANNELS.INTERVENTIONS_RESOLVE, (_, raw: unknown) => {
    const data = ResolveInterventionSchema.parse(raw);
    const resolved = repos.resolveIntervention(data.id, data.answer, data.saveToMemory);
    if (resolved) {
      if (resolved.reason === 'submission_verification') {
        // Submission verification NEVER auto-re-enqueues an application; it updates verification verdict explicitly.
        const app = resolved.applicationId
          ? repos.getApplicationById(resolved.applicationId)
          : repos.getApplicationByJobId(resolved.jobId);
        if (app && app.status === 'submission_pending_verification') {
          const isConfirmed = /^(sim|s|yes|y|confirmad[ao]|enviad[ao]|recebid[ao])/i.test(
            data.answer.trim()
          );
          const isNotSubmitted = /^(n[ãa]o|n|no|falhou|n[ãa]o enviad[ao]|n[ãa]o registrad[ao])/i.test(
            data.answer.trim()
          );
          if (isConfirmed) {
            orchestrator.verifySubmission(app.id, 'confirmed', data.answer);
          } else if (isNotSubmitted) {
            orchestrator.verifySubmission(app.id, 'not_submitted', data.answer);
          }
        }
      } else {
        // Keeps the job's original authorization (autonomous vs assisted) when resuming.
        orchestrator.resumeAfterIntervention(resolved.jobId, resolved.reason);
      }
    }
    return resolved;
  });
  ipcMain.handle(IPC_CHANNELS.INTERVENTIONS_DISMISS, (_, rawId: unknown) => {
    repos.dismissIntervention(IdSchema.parse(rawId));
    return { ok: true };
  });

  // Settings, Platforms, Logs, Tasks, Privacy
  ipcMain.handle(IPC_CHANNELS.SETTINGS_GET, () => repos.getSettings());
  ipcMain.handle(IPC_CHANNELS.SETTINGS_SAVE, (_, raw: unknown) => {
    const patch = SaveSettingsSchema.parse(raw);
    return repos.saveSettings(patch);
  });
  ipcMain.handle(IPC_CHANNELS.PLATFORMS_LIST, () => repos.listPlatforms());
  ipcMain.handle(IPC_CHANNELS.PLATFORMS_SAVE, (_, raw: unknown) => {
    const data = SavePlatformSchema.parse(raw);
    const { authToken, ...rest } = data;
    return repos.savePlatform(data.id, rest, authToken);
  });

  // Authorized E-mail Monitoring (IMAP)
  ipcMain.handle(IPC_CHANNELS.EMAIL_CONFIG_GET, () => orchestrator.emailMonitor.getConfig());
  ipcMain.handle(IPC_CHANNELS.EMAIL_CONFIG_SAVE, (_, raw: unknown) => {
    const data = SaveEmailConfigSchema.parse(raw);
    const saved = orchestrator.emailMonitor.saveConfig(data);
    repos.addLog(
      'info',
      'email',
      `Monitoramento de e-mails ${saved.enabled ? 'ativado' : 'desativado'} (${saved.provider}: ${saved.host || 'não definido'}).`
    );
    return saved;
  });
  ipcMain.handle(IPC_CHANNELS.EMAIL_TEST_CONNECTION, () => orchestrator.emailMonitor.testConnection());
  ipcMain.handle(IPC_CHANNELS.EMAIL_SYNC_NOW, () => orchestrator.syncEmailsNow());
  ipcMain.handle(IPC_CHANNELS.EMAIL_EVENTS_LIST, () => repos.listEmailMonitorEvents(50));

  ipcMain.handle(IPC_CHANNELS.LOGS_LIST, () => repos.listLogs(300));
  ipcMain.handle(IPC_CHANNELS.TASKS_LIST, () => repos.listTasks(200));

  ipcMain.handle(IPC_CHANNELS.DATA_EXPORT, async () => {
    const win = getWindow();
    const saveRes = await dialog.showSaveDialog(win ?? undefined!, {
      title: 'Exportar dados locais do Busca Vagas',
      defaultPath: `busca-vagas-export-${new Date().toISOString().slice(0, 10)}.json`,
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (saveRes.canceled || !saveRes.filePath) return { cancelled: true };
    const payload = repos.exportAllUserData();
    fs.writeFileSync(saveRes.filePath, JSON.stringify(payload, null, 2), 'utf8');
    repos.addLog('info', 'privacy', 'Dados pessoais exportados localmente pelo usuário.');
    return { cancelled: false, filePath: saveRes.filePath };
  });

  ipcMain.handle(IPC_CHANNELS.DATA_PURGE_ALL, async () => {
    const result = await orchestrator.purgeAllLocalData();
    repos.addLog(
      result.partial ? 'error' : 'warn',
      'privacy',
      result.partial
        ? `Exclusão parcial de dados locais: ${result.failedItems.map((f) => f.target).join(', ')}.`
        : 'Todos os dados locais, credenciais, currículos, evidências e sessões foram excluídos por solicitação do usuário.'
    );
    return result;
  });
}
