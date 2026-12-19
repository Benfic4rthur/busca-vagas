import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteDatabase } from '../../src/main/db/database';
import { AppRepositories } from '../../src/main/db/repositories';
import { GroqManager } from '../../src/main/groq/manager';
import { JobAgentOrchestrator } from '../../src/main/orchestrator/orchestrator';
import { DailyApplicationLimitError } from '../../src/main/orchestrator/taskQueue';
import { SecretStore } from '../../src/main/security/secretStore';
import { ApproveSubmitSchema, IPC_CHANNELS, VerifySubmissionSchema } from '../../src/shared/ipc';
import { getLocalDateKey, getNextLocalDayStartIso } from '../../src/shared/date';
import { computeProfileApprovalHash } from '../../src/main/apply/approvalGuard';
import type { JobRecord } from '../../src/shared/types';

const mockIpcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      mockIpcHandlers.set(channel, handler);
    },
  },
  dialog: {
    showOpenDialog: vi.fn(),
    showSaveDialog: vi.fn(),
  },
  shell: {
    openExternal: vi.fn(),
  },
}));

import { registerIpcHandlers } from '../../src/main/ipc/registerHandlers';

function seedJob(repos: AppRepositories, suffix: string, platform: JobRecord['platform'] = 'greenhouse'): JobRecord {
  return repos.upsertJob({
    externalId: `ext-${suffix}`,
    platform,
    title: `Engenheiro Software ${suffix}`,
    company: `Empresa ${suffix}`,
    location: 'Remoto',
    workMode: 'remote',
    contractType: 'clt',
    salaryText: null,
    description: 'TypeScript, Node.js e React',
    url: `https://example.com/jobs/${suffix}`,
    applyUrl: `https://example.com/jobs/${suffix}/apply`,
    postedAt: new Date().toISOString(),
    fingerprint: `fp-${suffix}`,
    status: 'analyzed',
    discardReason: null,
    score: 90,
    analysis: null,
  }).record;
}

describe('Application Controls — Intent Separation, Approval Auth, Atomic Daily Limit & Inconclusive Recovery', () => {
  let tmpDir: string;
  let dbPath: string;
  let db: SqliteDatabase;
  let repos: AppRepositories;
  let groq: GroqManager;
  let orch: JobAgentOrchestrator;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-controls-'));
    dbPath = path.join(tmpDir, 'controls.sqlite');
    db = new SqliteDatabase(dbPath);
    await db.open();
    repos = new AppRepositories(db, new SecretStore(tmpDir, false));
    repos.saveProfile({
      fullName: 'Arthur Benfica',
      email: 'arthur@exemplo.com',
      phone: '+55 11 99999-0000',
      skills: ['TypeScript', 'Node.js'],
    });
    groq = new GroqManager(repos);
    orch = new JobAgentOrchestrator(repos, groq, tmpDir);
  });

  afterEach(async () => {
    await orch.stopAndDrain(2000);
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('1. separates preparation from autonomous execution and blocks automated filling in Manual mode', async () => {
    const job = seedJob(repos, 'intent-1', 'greenhouse');
    repos.savePlatform('greenhouse', { enabled: true, allowAutonomous: true });

    // A) Manual mode: both prepareApplication and approveAndSubmitApplication MUST reject without launching Playwright
    repos.saveSettings({ operationMode: 'manual' });
    const runSpy = vi.spyOn(orch.playwrightAgent, 'runApplication');

    await expect(orch.prepareApplication(job.id)).rejects.toThrow(/modo Manual/i);
    await expect(orch.approveAndSubmitApplication(job.id, 'tok-1234567890')).rejects.toThrow(/modo Manual/i);
    await expect(orch.executeAutonomousApplication(job.id)).rejects.toThrow(/modo Manual/i);
    expect(runSpy).not.toHaveBeenCalled();

    // B) Autonomous mode: clicking "Preparar candidatura" MUST pass intent='prepare' (NEVER submits!)
    repos.saveSettings({ operationMode: 'autonomous' });
    runSpy.mockResolvedValueOnce({
      application: repos.createOrUpdateApplication({
        job,
        mode: 'autonomous',
        status: 'awaiting_approval',
        approvalToken: 'tok-prep-1234567890',
        approvalProfileHash: computeProfileApprovalHash(repos.getProfile()),
        approvalFormHash: 'form-hash-1',
      }),
      needsIntervention: false,
      submitClicked: false,
    });

    const prepResult = await orch.prepareApplication(job.id);
    expect(prepResult.application.status).toBe('awaiting_approval');
    expect(runSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        intent: 'prepare',
        mode: 'autonomous',
      })
    );

    // C) Queued autonomous_apply when user switches to 'assisted' downgrades cleanly to 'prepare'
    repos.saveSettings({ operationMode: 'assisted' });
    runSpy.mockClear();
    runSpy.mockResolvedValueOnce({
      application: repos.createOrUpdateApplication({
        job,
        mode: 'assisted',
        status: 'awaiting_approval',
        approvalToken: 'tok-downgraded-12345',
        approvalProfileHash: computeProfileApprovalHash(repos.getProfile()),
        approvalFormHash: 'form-hash-1',
      }),
      needsIntervention: false,
      submitClicked: false,
    });

    await orch.executeAutonomousApplication(job.id);
    expect(runSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        intent: 'prepare',
        mode: 'assisted',
      })
    );

    // D) Queued prepare_application / autonomous_apply when switched to 'manual' skips safely without calling Playwright
    repos.saveSettings({ operationMode: 'manual' });
    runSpy.mockClear();
    orch.taskQueue.enqueue('autonomous_apply', { jobId: job.id });
    await orch.taskQueue.processNextOnce();
    expect(runSpy).not.toHaveBeenCalled();
  });

  it('2. validates main-process approval token, prevents replay/concurrent reuse, and invalidates on profile change', async () => {
    // Schema validation requires both jobId and approvalToken
    expect(() => ApproveSubmitSchema.parse('just-a-job-id')).toThrow();
    expect(() => ApproveSubmitSchema.parse({ jobId: 'j1' })).toThrow();
    expect(
      ApproveSubmitSchema.parse({ jobId: 'j1', approvalToken: 'token-valid-123456' })
    ).toEqual({ jobId: 'j1', approvalToken: 'token-valid-123456' });
    expect(
      VerifySubmissionSchema.parse({ applicationId: 'a1', verdict: 'confirmed' })
    ).toEqual({ applicationId: 'a1', verdict: 'confirmed' });

    const job = seedJob(repos, 'auth-1');
    repos.saveSettings({ operationMode: 'assisted', maxApplicationsPerDay: 5 });

    // Rejects when no prepared application exists
    await expect(
      orch.approveAndSubmitApplication(job.id, 'tok-nonexistent-1234')
    ).rejects.toThrow(/nenhuma candidatura preparada/i);

    // Rejects when application is NOT in awaiting_approval
    repos.createOrUpdateApplication({ job, mode: 'assisted', status: 'preparing' });
    await expect(
      orch.approveAndSubmitApplication(job.id, 'tok-not-ready-12345')
    ).rejects.toThrow(/awaiting_approval/i);

    // Prepare with valid approval token & profile hash
    const token1 = 'approval-token-single-use-1111';
    const profileHash1 = computeProfileApprovalHash(repos.getProfile());
    repos.createOrUpdateApplication({
      job,
      mode: 'assisted',
      status: 'awaiting_approval',
      approvalToken: token1,
      approvalProfileHash: profileHash1,
      approvalFormHash: 'form-hash-v1',
      approvalUsedAt: null,
    });

    // Rejects tampered token
    await expect(
      orch.approveAndSubmitApplication(job.id, 'wrong-token-99999999')
    ).rejects.toThrow(/inválida|expirada/i);

    // Editing profile automatically invalidates pending approval!
    repos.saveProfile({ phone: '+55 11 88888-7777' });
    const afterProfileEdit = repos.getApplicationByJobId(job.id)!;
    expect(afterProfileEdit.status).toBe('cancelled');
    expect(afterProfileEdit.approvalToken).toBeNull();
    await expect(orch.approveAndSubmitApplication(job.id, token1)).rejects.toThrow(
      /awaiting_approval|perfil/i
    );

    // Re-prepare with updated profile hash and verify single-use under concurrent calls
    const token2 = 'approval-token-single-use-2222';
    const profileHash2 = computeProfileApprovalHash(repos.getProfile());
    repos.createOrUpdateApplication({
      job,
      mode: 'assisted',
      status: 'awaiting_approval',
      approvalToken: token2,
      approvalProfileHash: profileHash2,
      approvalFormHash: 'form-hash-v2',
      approvalUsedAt: null,
    });

    let runCalls = 0;
    vi.spyOn(orch.playwrightAgent, 'runApplication').mockImplementation(async () => {
      runCalls++;
      await new Promise((r) => setTimeout(r, 60));
      const confirmed = repos.createOrUpdateApplication({
        job,
        mode: 'assisted',
        status: 'confirmed',
        submittedAt: new Date().toISOString(),
      });
      return { application: confirmed, needsIntervention: false, submitClicked: true };
    });

    // Fire two concurrent approvals with the exact same token -> strictly ONE succeeds
    const [r1, r2] = await Promise.allSettled([
      orch.approveAndSubmitApplication(job.id, token2),
      orch.approveAndSubmitApplication(job.id, token2),
    ]);

    const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
    const rejected = [r1, r2].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(runCalls).toBe(1);

    // Subsequent replay attempt MUST also fail
    await expect(orch.approveAndSubmitApplication(job.id, token2)).rejects.toThrow();
  });

  it('3. enforces atomic daily limit under concurrency, uses local calendar day, and defers tasks without marking completed', async () => {
    const job1 = seedJob(repos, 'limit-1', 'greenhouse');
    const job2 = seedJob(repos, 'limit-2', 'lever');
    const job3 = seedJob(repos, 'limit-3', 'ashby');

    repos.savePlatform('greenhouse', { enabled: true, allowAutonomous: true });
    repos.savePlatform('lever', { enabled: true, allowAutonomous: true });
    repos.savePlatform('ashby', { enabled: true, allowAutonomous: true });
    repos.saveSettings({
      operationMode: 'autonomous',
      maxApplicationsPerDay: 1,
      maxConcurrentTasks: 3,
    });

    let playwrightInvocations = 0;
    vi.spyOn(orch.playwrightAgent, 'runApplication').mockImplementation(async ({ job }) => {
      playwrightInvocations++;
      // Simulate slow network/browser submission so concurrency collides in-flight
      await new Promise((r) => setTimeout(r, 120));
      const confirmed = repos.createOrUpdateApplication({
        job,
        mode: 'autonomous',
        status: 'confirmed',
        submittedAt: repos.now().toISOString(),
      });
      return { application: confirmed, needsIntervention: false, submitClicked: true };
    });

    // A) Two concurrent autonomous submissions with maxApplicationsPerDay=1:
    //    only ONE reserves the slot; the second is immediately deferred with DailyApplicationLimitError
    const [resA, resB] = await Promise.allSettled([
      orch.executeAutonomousApplication(job1.id),
      orch.executeAutonomousApplication(job2.id),
    ]);

    expect(playwrightInvocations).toBe(1);
    const okCount = [resA, resB].filter((r) => r.status === 'fulfilled').length;
    const limitErrors = [resA, resB].filter(
      (r) => r.status === 'rejected' && r.reason instanceof DailyApplicationLimitError
    );
    expect(okCount).toBe(1);
    expect(limitErrors).toHaveLength(1);
    expect(repos.countTodayApplications()).toBe(1);

    // B) Queue deferral: enqueuing job3 when daily limit is full MUST NOT mark task 'completed'
    const deferredTask = orch.taskQueue.enqueue('autonomous_apply', { jobId: job3.id });
    const processed = await orch.taskQueue.processNextOnce();
    expect(processed).toBe(true);

    const storedTask = repos.listTasks(100).find((t) => t.id === deferredTask.id)!;
    expect(storedTask.status).toBe('deferred_daily_limit');
    expect(storedTask.attempts).toBe(0);
    expect(new Date(storedTask.nextRunAt).getTime()).toBeGreaterThan(Date.now());
    expect(storedTask.lastError).toMatch(/limite diário/i);

    // C) Local calendar day vs UTC boundary check:
    //    Simulate a local clock at 23:30 local time and verify countTodayApplications keys by local day
    let fakeNow = new Date(2026, 5, 15, 23, 30, 0); // 2026-06-15 23:30 LOCAL
    const clockDb = new SqliteDatabase(path.join(tmpDir, 'clock.sqlite'));
    await clockDb.open();
    const clockRepos = new AppRepositories(clockDb, new SecretStore(tmpDir, false), () => fakeNow);
    const localJob = seedJob(clockRepos, 'tz-job', 'greenhouse');

    const slotDay1 = clockRepos.tryReserveDailyApplicationSlot(localJob.id, 1);
    expect(slotDay1.reserved).toBe(true);
    expect(clockRepos.countTodayApplications()).toBe(1);

    // Confirm on local day 2026-06-15
    clockRepos.createOrUpdateApplication({
      job: localJob,
      mode: 'autonomous',
      status: 'confirmed',
      submittedAt: fakeNow.toISOString(),
    });
    clockRepos.finalizeDailyApplicationSlot(slotDay1.reservationId!, 'consumed');

    expect(clockRepos.getApplicationByJobId(localJob.id)?.submittedLocalDate).toBe(
      getLocalDateKey(fakeNow)
    );
    expect(slotDay1.nextAvailableAt).toBe(getNextLocalDayStartIso(fakeNow));

    // Still same local day (23:59) -> count is 1
    fakeNow = new Date(2026, 5, 15, 23, 59, 0);
    expect(clockRepos.countTodayApplications()).toBe(1);

    // Cross local midnight into 2026-06-16 00:01 -> count resets to 0!
    fakeNow = new Date(2026, 5, 16, 0, 1, 0);
    expect(clockRepos.countTodayApplications()).toBe(0);

    clockDb.close();
  });

  it('4. preserves submission_pending_verification across restarts, recovers mid-submit crashes safely, and requires human verdict', async () => {
    const jobInconclusive = seedJob(repos, 'uncertain-1', 'greenhouse');
    const jobCrashed = seedJob(repos, 'crashed-1', 'lever');

    // A) Existing inconclusive submission
    const uncertainApp = repos.createOrUpdateApplication({
      job: jobInconclusive,
      mode: 'assisted',
      status: 'submission_pending_verification',
      filledFields: { Nome: 'Arthur Benfica' },
      evidence: {
        finalUrl: 'https://example.com/jobs/uncertain-1/apply',
        confirmationText: null,
        screenshotPath: null,
        capturedAt: new Date().toISOString(),
        filledFieldsCount: 1,
      },
      errorMessage: 'Sem confirmação conclusiva pós-envio.',
    });
    repos.updateJobStatus(jobInconclusive.id, 'submission_pending_verification');

    // Hard guard prevents overwriting submission_pending_verification via createOrUpdateApplication
    const overwriteAttempt = repos.createOrUpdateApplication({
      job: jobInconclusive,
      mode: 'autonomous',
      status: 'preparing',
    });
    expect(overwriteAttempt.status).toBe('submission_pending_verification');

    // B) Simulate crash mid-submit ('submitting' + 'running' submit_application task + in_flight reservation)
    repos.createOrUpdateApplication({
      job: jobCrashed,
      mode: 'autonomous',
      status: 'submitting',
      filledFields: { Email: 'arthur@exemplo.com' },
    });
    repos.tryReserveDailyApplicationSlot(jobCrashed.id, 10);
    const crashedTask = repos.enqueueTask('autonomous_apply', { jobId: jobCrashed.id });
    repos.updateTaskStatus(crashedTask.id, 'running');

    // Close DB to simulate process restart
    await orch.stopAndDrain(1000);
    db.close();

    // Reopen fresh DB & orchestrator (runs recoverOnStartup automatically)
    const db2 = new SqliteDatabase(dbPath);
    await db2.open();
    const repos2 = new AppRepositories(db2, new SecretStore(tmpDir, false));
    const groq2 = new GroqManager(repos2);
    const orch2 = new JobAgentOrchestrator(repos2, groq2, tmpDir);

    try {
      // Inconclusive state MUST persist across restart
      expect(repos2.getApplicationByJobId(jobInconclusive.id)?.status).toBe(
        'submission_pending_verification'
      );
      expect(repos2.getJobById(jobInconclusive.id)?.status).toBe(
        'submission_pending_verification'
      );

      // Crashed mid-submit MUST recover into submission_pending_verification (NOT failed/preparing)
      // and cancel its queued submit task so it is NEVER auto-resubmitted!
      expect(repos2.getApplicationByJobId(jobCrashed.id)?.status).toBe(
        'submission_pending_verification'
      );
      expect(repos2.getJobById(jobCrashed.id)?.status).toBe('submission_pending_verification');
      const taskAfterRestart = repos2.listTasks(100).find((t) => t.id === crashedTask.id)!;
      expect(taskAfterRestart.status).toBe('cancelled');

      const crashIntervention = repos2
        .listInterventions('pending')
        .find((i) => i.jobId === jobCrashed.id && i.reason === 'submission_verification');
      expect(crashIntervention).toBeTruthy();

      // Daily count includes both uncertain submissions today (cannot bypass daily limit)
      expect(repos2.countTodayApplications()).toBe(2);

      // Human verifies jobInconclusive as 'confirmed'
      const verifiedConfirmed = orch2.verifySubmission(
        uncertainApp.id,
        'confirmed',
        'Recebi e-mail de confirmação'
      );
      expect(verifiedConfirmed.status).toBe('confirmed');
      expect(repos2.getJobById(jobInconclusive.id)?.status).toBe('applied');

      // Human verifies jobCrashed as 'not_submitted' -> unlocks manual re-preparation and releases daily count
      const crashedAppId = repos2.getApplicationByJobId(jobCrashed.id)!.id;
      const verifiedNotSubmitted = orch2.verifySubmission(
        crashedAppId,
        'not_submitted',
        'Não consta no portal'
      );
      expect(verifiedNotSubmitted.status).toBe('failed');
      expect(repos2.getJobById(jobCrashed.id)?.status).toBe('analyzed');
      expect(repos2.countTodayApplications()).toBe(1);
    } finally {
      await orch2.stopAndDrain(1000);
      db2.close();
      // Reopen fresh db & orchestrator so afterEach teardown runs against an open DB
      db = new SqliteDatabase(dbPath);
      await db.open();
      repos = new AppRepositories(db, new SecretStore(tmpDir, false));
      groq = new GroqManager(repos);
      orch = new JobAgentOrchestrator(repos, groq, tmpDir);
    }
  });

  it('5. enforces IPC handler validation on AGENT_PREPARE_APPLY, AGENT_APPROVE_SUBMIT, and AGENT_VERIFY_SUBMISSION', async () => {
    mockIpcHandlers.clear();
    registerIpcHandlers({
      repos,
      groq,
      orchestrator: orch,
      getWindow: () => null,
    });

    const prepareHandler = mockIpcHandlers.get(IPC_CHANNELS.AGENT_PREPARE_APPLY)!;
    const approveHandler = mockIpcHandlers.get(IPC_CHANNELS.AGENT_APPROVE_SUBMIT)!;
    const verifyHandler = mockIpcHandlers.get(IPC_CHANNELS.AGENT_VERIFY_SUBMISSION)!;
    const cancelHandler = mockIpcHandlers.get(IPC_CHANNELS.AGENT_CANCEL_APPLICATION)!;

    const job = seedJob(repos, 'ipc-1', 'greenhouse');

    // Manual mode blocks AGENT_PREPARE_APPLY
    repos.saveSettings({ operationMode: 'manual' });
    await expect(prepareHandler({}, job.id)).rejects.toThrow(/modo Manual/i);

    // AGENT_APPROVE_SUBMIT rejects raw jobId without approvalToken
    repos.saveSettings({ operationMode: 'assisted' });
    await expect(approveHandler({}, job.id)).rejects.toThrow();

    // Prepare awaiting_approval application with token
    const token = 'ipc-approval-token-123456';
    repos.createOrUpdateApplication({
      job,
      mode: 'assisted',
      status: 'awaiting_approval',
      approvalToken: token,
      approvalProfileHash: computeProfileApprovalHash(repos.getProfile()),
      approvalFormHash: 'ipc-form-hash',
      approvalUsedAt: null,
    });

    // Simulate inconclusive submission via Playwright spy (executed only after approval is consumed)
    vi.spyOn(orch.playwrightAgent, 'runApplication').mockImplementationOnce(async () => ({
      application: repos.createOrUpdateApplication({
        job,
        mode: 'assisted',
        status: 'submission_pending_verification',
        submittedAt: new Date().toISOString(),
      }),
      needsIntervention: true,
      interventionTitle: 'Verificação manual de envio necessária',
      submitClicked: true,
    }));

    const approveRes = (await approveHandler({}, { jobId: job.id, approvalToken: token })) as {
      ok: boolean;
      application: { id: string; status: string };
    };
    expect(approveRes.ok).toBe(true);
    expect(approveRes.application.status).toBe('submission_pending_verification');

    // Replay with same token MUST fail
    await expect(approveHandler({}, { jobId: job.id, approvalToken: token })).rejects.toThrow();

    // Cancelling a submission_pending_verification application MUST be blocked (requires explicit verification)
    expect(() => cancelHandler({}, approveRes.application.id)).toThrow(/verificação manual/i);

    // Human verification via IPC transitions cleanly to confirmed
    const verified = (await verifyHandler(
      {},
      { applicationId: approveRes.application.id, verdict: 'confirmed', note: 'Confirmado no e-mail' }
    )) as { status: string };
    expect(verified.status).toBe('confirmed');
  });
});
