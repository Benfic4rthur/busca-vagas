import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '../../src/main/db/database';
import { AppRepositories } from '../../src/main/db/repositories';
import { GroqManager } from '../../src/main/groq/manager';
import { JobAgentOrchestrator } from '../../src/main/orchestrator/orchestrator';
import { SecretStore } from '../../src/main/security/secretStore';
import type { JobRecord } from '../../src/shared/types';

/**
 * Controlled local E2E test server simulating:
 * 1. /job-landing -> /apply-form -> /confirmed (assisted flow + Q&A learning + single-use approval token + evidence + duplicate protection)
 * 2. /captcha-job -> Page with reCAPTCHA widget (must escalate, NEVER bypass)
 * 3. /false-positive-confirmation -> Pre-existing confirmation phrase + non-confirming submit -> MUST become submission_pending_verification & block retries across restart
 * 4. /multistep-wizard -> Entry input[type="button"], Step 1 with radio/checkbox/legal consent/Próximo, Step 2 -> /multistep-confirmed
 * 5. /mutable-form -> Form structure mutates between prepare and approve -> MUST invalidate approval and NOT submit
 * 6. /autonomous-form -> Verifies 'prepare' in autonomous mode NEVER submits, while 'autonomous_apply' does submit
 * Zero external requests, zero unintended real applications.
 */
describe('E2E Controlled Application Flow (Playwright Real Browser)', () => {
  let server: http.Server;
  let baseUrl: string;
  let tmpDir: string;
  let dbPath: string;
  let db: SqliteDatabase;
  let repos: AppRepositories;
  let groq: GroqManager;
  let orch: JobAgentOrchestrator;
  let submittedPayloadsCount = 0;
  let wizardSubmittedCount = 0;
  let mutableFormVersion = 1;
  let mutableSubmittedCount = 0;
  let autoFormSubmittedCount = 0;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-e2e-'));
    dbPath = path.join(tmpDir, 'e2e.sqlite');

    server = http.createServer((req, res) => {
      if (req.url === '/job-landing') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`
          <!doctype html>
          <html lang="pt-BR">
            <head><title>Vaga Engenheiro Full Stack</title></head>
            <body>
              <h1>Engenheiro Full Stack Sênior</h1>
              <div class="job-description">
                <p>Etapas do processo seletivo: 1. Triagem 2. Teste técnico 3. Avaliação comportamental.</p>
              </div>
              <a role="button" class="apply-button" href="/apply-form">Quero me candidatar</a>
            </body>
          </html>
        `);
        return;
      }

      if (req.url === '/apply-form' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`
          <!doctype html>
          <html lang="pt-BR">
            <head><title>Formulário de Candidatura</title></head>
            <body>
              <h1>Candidatura — Engenheiro Full Stack</h1>
              <form method="POST" action="/confirmed" enctype="multipart/form-data">
                <label for="full_name">Nome completo</label>
                <input id="full_name" name="full_name" type="text" required />

                <label for="email">E-mail</label>
                <input id="email" name="email" type="email" required />

                <label for="phone">Telefone</label>
                <input id="phone" name="phone" type="tel" required />

                <label for="work_auth">Possui visto de trabalho para União Europeia?</label>
                <input id="work_auth" name="work_auth" type="text" required />

                <label for="resume">Currículo</label>
                <input id="resume" name="resume" type="file" />

                <label for="cover_letter">Carta de apresentação</label>
                <textarea id="cover_letter" name="cover_letter"></textarea>

                <button type="submit">Enviar candidatura</button>
              </form>
            </body>
          </html>
        `);
        return;
      }

      if (req.url === '/confirmed' && req.method === 'POST') {
        submittedPayloadsCount++;
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`
            <!doctype html>
            <html lang="pt-BR">
              <head><title>Confirmação</title></head>
              <body>
                <h1 role="status">Candidatura enviada com sucesso!</h1>
                <p>Recebemos sua candidatura e retornaremos em breve.</p>
              </body>
            </html>
          `);
        });
        return;
      }

      if (req.url === '/captcha-job') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`
          <!doctype html>
          <html lang="pt-BR">
            <body>
              <h1>Formulário protegido</h1>
              <div class="g-recaptcha" data-sitekey="demo">Não sou um robô</div>
              <form><input name="email" type="email" /><button type="submit">Enviar</button></form>
            </body>
          </html>
        `);
        return;
      }

      if (req.url === '/false-positive-confirmation') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`
          <!doctype html>
          <html lang="pt-BR">
            <body>
              <h1>Vaga com texto enganoso</h1>
              <p>Atenção: somente após clicar em enviar você verá a frase "Candidatura enviada com sucesso" na tela final.</p>
              <form onsubmit="event.preventDefault(); return false;">
                <label for="fp_name">Nome completo</label>
                <input id="fp_name" name="full_name" type="text" required />
                <label for="fp_email">E-mail</label>
                <input id="fp_email" name="email" type="email" required />
                <button type="submit">Enviar candidatura</button>
              </form>
            </body>
          </html>
        `);
        return;
      }

      if (req.url === '/mutable-form' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        const extraField =
          mutableFormVersion > 1
            ? `<label for="salary_note">Observação salarial opcional</label><input id="salary_note" name="salary_note" type="text" />`
            : '';
        res.end(`
          <!doctype html>
          <html lang="pt-BR">
            <body>
              <h1>Formulário Dinâmico v${mutableFormVersion}</h1>
              <form method="POST" action="/mutable-confirmed">
                <label for="mut_name">Nome completo</label>
                <input id="mut_name" name="full_name" type="text" required />
                <label for="mut_email">E-mail</label>
                <input id="mut_email" name="email" type="email" required />
                ${extraField}
                <button type="submit">Enviar candidatura</button>
              </form>
            </body>
          </html>
        `);
        return;
      }

      if (req.url === '/mutable-confirmed' && req.method === 'POST') {
        mutableSubmittedCount++;
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<html><body><div role="status">Candidatura enviada com sucesso!</div></body></html>`);
        });
        return;
      }

      if (req.url === '/autonomous-form' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`
          <!doctype html>
          <html lang="pt-BR">
            <body>
              <h1>Vaga Autônoma Controlada</h1>
              <form method="POST" action="/autonomous-confirmed">
                <label for="auto_name">Nome completo</label>
                <input id="auto_name" name="full_name" type="text" required />
                <label for="auto_email">E-mail</label>
                <input id="auto_email" name="email" type="email" required />
                <button type="submit">Enviar candidatura</button>
              </form>
            </body>
          </html>
        `);
        return;
      }

      if (req.url === '/autonomous-confirmed' && req.method === 'POST') {
        autoFormSubmittedCount++;
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<html><body><div role="status">Candidatura enviada com sucesso!</div></body></html>`);
        });
        return;
      }

      if (req.url === '/multistep-wizard') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`
          <!doctype html>
          <html lang="pt-BR">
            <body>
              <h1>Engenheiro Backend Pleno</h1>
              <section class="job-description">
                <h2>Etapas do processo seletivo</h2>
                <p>Nosso processo inclui triagem, teste técnico e avaliação comportamental em fases futuras.</p>
              </section>
              <input type="button" value="Quero me candidatar" onclick="window.location.href='/multistep-step1'" />
            </body>
          </html>
        `);
        return;
      }

      if (req.url === '/multistep-step1') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`
          <!doctype html>
          <html lang="pt-BR">
            <body>
              <h1>Etapa 1 de 2 — Dados e Preferências</h1>
              <form method="GET" action="/multistep-step2">
                <label for="m_name">Nome completo</label>
                <input id="m_name" name="full_name" type="text" required />

                <fieldset>
                  <legend>Qual sua preferência de modalidade?</legend>
                  <label><input type="radio" name="work_pref" value="Remoto" required /> Remoto</label>
                  <label><input type="radio" name="work_pref" value="Presencial" required /> Presencial</label>
                </fieldset>

                <label>
                  <input type="checkbox" name="confirm_avail" required />
                  Confirmo disponibilidade para iniciar em 30 dias
                </label>

                <label>
                  <input type="checkbox" name="lgpd_terms" required />
                  Declaro que concordo com o termo de consentimento LGPD
                </label>

                <button type="submit">Próximo</button>
              </form>
            </body>
          </html>
        `);
        return;
      }

      if (req.url?.startsWith('/multistep-step2')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`
          <!doctype html>
          <html lang="pt-BR">
            <body>
              <h1>Etapa 2 de 2 — Revisão e Envio</h1>
              <form method="POST" action="/multistep-confirmed">
                <label for="m_email">E-mail</label>
                <input id="m_email" name="email" type="email" required />
                <input type="submit" value="Enviar candidatura" />
              </form>
            </body>
          </html>
        `);
        return;
      }

      if (req.url === '/multistep-confirmed' && req.method === 'POST') {
        wizardSubmittedCount++;
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`
            <!doctype html>
            <html lang="pt-BR">
              <body>
                <div role="status">Obrigado por se candidatar! Sua candidatura foi registrada.</div>
              </body>
            </html>
          `);
        });
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });

    db = new SqliteDatabase(dbPath);
    await db.open();
    repos = new AppRepositories(db, new SecretStore(tmpDir, false));
    repos.saveSettings({
      operationMode: 'assisted',
      maxApplicationsPerDay: 20,
      headlessBrowser: true,
    });
    groq = new GroqManager(repos);
    orch = new JobAgentOrchestrator(repos, groq, tmpDir);
  });

  afterAll(async () => {
    await orch.stopAndDrain(3000);
    db.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('escalates unknown question, learns answer, pauses with single-use approval token, confirms with evidence, and blocks replay/duplicates', async () => {
    const resumesDir = path.join(tmpDir, 'resumes');
    fs.mkdirSync(resumesDir, { recursive: true });
    const sampleResumePath = path.join(resumesDir, 'arthur_cv.txt');
    fs.writeFileSync(sampleResumePath, 'Arthur Benfica — Engenheiro de Software Full Stack', 'utf8');

    repos.saveProfile({
      fullName: 'Arthur Benfica',
      email: 'arthur@exemplo.com',
      phone: '+55 11 99999-0000',
      summary: 'Engenheiro Full Stack com foco em TypeScript, React e Node.js.',
      skills: ['TypeScript', 'React', 'Node.js'],
      resumeFilePath: sampleResumePath,
      resumeFileName: 'arthur_cv.txt',
    });

    const { record: job } = repos.upsertJob({
      externalId: 'local-1',
      platform: 'greenhouse',
      title: 'Engenheiro Full Stack Sênior',
      company: 'Portal Teste Local',
      location: 'Remoto',
      workMode: 'remote',
      contractType: 'clt',
      salaryText: null,
      description: 'TypeScript, React e Node.js',
      url: `${baseUrl}/job-landing`,
      applyUrl: `${baseUrl}/job-landing`,
      postedAt: new Date().toISOString(),
      fingerprint: 'e2e-fp-1',
      status: 'analyzed',
      discardReason: null,
      score: 92,
      analysis: null,
    });

    // Step 1: Unknown required question -> escalates (and ignores pipeline description of technical test)
    const step1 = await orch.prepareApplication(job.id, { headless: true });
    expect(step1.needsIntervention).toBe(true);
    expect(step1.application.status).toBe('awaiting_intervention');
    expect(submittedPayloadsCount).toBe(0);

    const pending = repos.listInterventions('pending').filter((i) => i.jobId === job.id);
    expect(pending.length).toBe(1);
    expect(pending[0].reason).toBe('unknown_question');
    expect(pending[0].question.toLowerCase()).toContain('visto');

    // Step 2: User answers and saves to Q&A memory
    repos.resolveIntervention(pending[0].id, 'Não, apenas trabalho remoto do Brasil', true);

    // Step 3: Preparation fills all fields, attaches managed resume, issues single-use token, and STOPS before submit
    const step2 = await orch.prepareApplication(job.id, { headless: true });
    expect(step2.needsIntervention).toBe(false);
    expect(step2.application.status).toBe('awaiting_approval');
    expect(step2.application.approvalToken).toBeTruthy();
    expect(submittedPayloadsCount).toBe(0);

    const approvalToken = step2.application.approvalToken!;

    // Step 4: User approves with valid token -> submits & verifies contextual post-submit confirmation + screenshot
    const step3 = await orch.approveAndSubmitApplication(job.id, approvalToken, { headless: true });
    expect(step3.application.status).toBe('confirmed');
    expect(step3.application.approvalToken).toBeNull();
    expect(step3.application.approvalUsedAt).toBeTruthy();
    expect(submittedPayloadsCount).toBe(1);
    expect(step3.application.evidence?.confirmationText).toMatch(/candidatura enviada/i);
    expect(step3.application.evidence?.screenshotPath).toBeTruthy();
    expect(fs.existsSync(step3.application.evidence!.screenshotPath!)).toBe(true);

    // Step 5: Replaying the same approval token or attempting duplicate submission is strictly blocked
    await expect(
      orch.approveAndSubmitApplication(job.id, approvalToken, { headless: true })
    ).rejects.toThrow(/confirmada/i);
    expect(submittedPayloadsCount).toBe(1);
  }, 45000);

  it('never submits when clicking Prepare even in Autonomous mode, and only submits via explicit autonomous execution', async () => {
    repos.savePlatform('greenhouse', { enabled: true, allowAutonomous: true });
    repos.saveSettings({ operationMode: 'autonomous' });

    const { record: autoJob } = repos.upsertJob({
      externalId: 'local-auto-1',
      platform: 'greenhouse',
      title: 'Dev Frontend Autônomo',
      company: 'Auto Corp',
      location: 'Remoto',
      workMode: 'remote',
      contractType: 'clt',
      salaryText: null,
      description: 'React e TypeScript',
      url: `${baseUrl}/autonomous-form`,
      applyUrl: `${baseUrl}/autonomous-form`,
      postedAt: new Date().toISOString(),
      fingerprint: 'e2e-fp-auto-1',
      status: 'analyzed',
      discardReason: null,
      score: 95,
      analysis: null,
    });

    // Clicking "Preparar candidatura" MUST stop at awaiting_approval with ZERO submissions!
    const prep = await orch.prepareApplication(autoJob.id, { headless: true });
    expect(prep.application.status).toBe('awaiting_approval');
    expect(autoFormSubmittedCount).toBe(0);

    // Explicit autonomous execution submits cleanly
    const autoRes = await orch.executeAutonomousApplication(autoJob.id, { headless: true });
    expect(autoRes.application.status).toBe('confirmed');
    expect(autoFormSubmittedCount).toBe(1);

    // Restore assisted mode for subsequent tests
    repos.saveSettings({ operationMode: 'assisted' });
    repos.savePlatform('greenhouse', { enabled: true, allowAutonomous: false });
  }, 45000);

  it('invalidates approval and aborts submission when the live form changes after preparation', async () => {
    mutableFormVersion = 1;
    mutableSubmittedCount = 0;

    const { record: mutJob } = repos.upsertJob({
      externalId: 'local-mutable',
      platform: 'lever',
      title: 'Engenheiro QA',
      company: 'Mutable Corp',
      location: 'Remoto',
      workMode: 'remote',
      contractType: 'clt',
      salaryText: null,
      description: 'Teste de integridade do formulário',
      url: `${baseUrl}/mutable-form`,
      applyUrl: `${baseUrl}/mutable-form`,
      postedAt: new Date().toISOString(),
      fingerprint: 'e2e-fp-mutable',
      status: 'analyzed',
      discardReason: null,
      score: 88,
      analysis: null,
    });

    // 1. Prepare on form version 1
    const prep = await orch.prepareApplication(mutJob.id, { headless: true });
    expect(prep.application.status).toBe('awaiting_approval');
    const token = prep.application.approvalToken!;

    // 2. Remote portal alters the form structure (v2 adds a field) before user clicks Approve
    mutableFormVersion = 2;

    // 3. Approving MUST detect the form drift before clicking Submit, abort, and invalidate approval!
    const submitAttempt = await orch.approveAndSubmitApplication(mutJob.id, token, {
      headless: true,
    });
    expect(mutableSubmittedCount).toBe(0);
    expect(submitAttempt.submitClicked).toBe(false);
    expect(submitAttempt.application.status).toBe('cancelled');
    expect(submitAttempt.application.errorMessage).toMatch(/alterações relevantes/i);
  }, 45000);

  it('marks inconclusive post-submit as submission_pending_verification, preserves evidence, and blocks automatic retries', async () => {
    const { record: fpJob } = repos.upsertJob({
      externalId: 'local-fp-confirm',
      platform: 'lever',
      title: 'Vaga Texto Enganoso',
      company: 'Portal Teste',
      location: 'Remoto',
      workMode: 'remote',
      contractType: 'clt',
      salaryText: null,
      description: 'Teste anti falso positivo e confirmação pendente',
      url: `${baseUrl}/false-positive-confirmation`,
      applyUrl: `${baseUrl}/false-positive-confirmation`,
      postedAt: new Date().toISOString(),
      fingerprint: 'e2e-fp-false-confirm',
      status: 'analyzed',
      discardReason: null,
      score: 90,
      analysis: null,
    });

    // Assisted preparation pauses at awaiting_approval (NEVER confirms before submit)
    const prep = await orch.prepareApplication(fpJob.id, { headless: true });
    expect(prep.application.status).toBe('awaiting_approval');
    const token = prep.application.approvalToken!;

    // Submit clicked on a form that does NOT produce contextual post-submit confirmation ->
    // MUST persist as 'submission_pending_verification' (NOT 'failed'), preserve screenshot,
    // create human verification intervention, and block subsequent retries!
    const afterUncertainSubmit = await orch.approveAndSubmitApplication(fpJob.id, token, {
      headless: true,
    });
    expect(afterUncertainSubmit.application.status).toBe('submission_pending_verification');
    expect(afterUncertainSubmit.needsIntervention).toBe(true);
    expect(afterUncertainSubmit.application.evidence?.screenshotPath).toBeTruthy();
    expect(fs.existsSync(afterUncertainSubmit.application.evidence!.screenshotPath!)).toBe(true);
    expect(repos.getJobById(fpJob.id)?.status).toBe('submission_pending_verification');

    const verifyIntervention = repos
      .listInterventions('pending')
      .find((i) => i.jobId === fpJob.id && i.reason === 'submission_verification');
    expect(verifyIntervention).toBeTruthy();

    // Automatic re-attempt is strictly blocked while pending verification
    const blockedRetry = await orch.prepareApplication(fpJob.id, { headless: true });
    expect(blockedRetry.application.status).toBe('submission_pending_verification');
    expect(blockedRetry.needsIntervention).toBe(true);
    expect(blockedRetry.submitClicked).toBe(false);
  }, 45000);

  it('handles multi-step wizard with input[type=button], radios, required checkboxes, legal consent resolution without infinite loop, and input[type=submit]', async () => {
    repos.saveQaMemory({
      questionOriginal: 'Qual sua preferência de modalidade?',
      answer: 'Remoto',
    });
    repos.saveQaMemory({
      questionOriginal: 'Confirmo disponibilidade para iniciar em 30 dias',
      answer: 'Sim',
    });

    const { record: wizJob } = repos.upsertJob({
      externalId: 'local-wizard',
      platform: 'ashby',
      title: 'Engenheiro Backend Pleno',
      company: 'Wizard Corp',
      location: 'Remoto',
      workMode: 'remote',
      contractType: 'clt',
      salaryText: null,
      description: 'Multi-step wizard test',
      url: `${baseUrl}/multistep-wizard`,
      applyUrl: `${baseUrl}/multistep-wizard`,
      postedAt: new Date().toISOString(),
      fingerprint: 'e2e-fp-wizard',
      status: 'analyzed',
      discardReason: null,
      score: 88,
      analysis: null,
    });

    // 1. Escalates ONLY the required LGPD legal consent
    const r1 = await orch.prepareApplication(wizJob.id, { headless: true });
    expect(r1.needsIntervention).toBe(true);
    const consentItem = repos
      .listInterventions('pending')
      .find((i) => i.jobId === wizJob.id && i.reason === 'legal_consent');
    expect(consentItem).toBeTruthy();

    // 2. User approves legal consent for THIS job (NOT saved globally)
    repos.resolveIntervention(consentItem!.id, 'Sim', false);

    // 3. Resumes, fills step 1 + step 2, and stops at awaiting_approval without recreating consent intervention
    const r2 = await orch.prepareApplication(wizJob.id, { headless: true });
    expect(r2.needsIntervention).toBe(false);
    expect(r2.application.status).toBe('awaiting_approval');
    expect(wizardSubmittedCount).toBe(0);
    expect(
      repos.listInterventions('pending').filter((i) => i.jobId === wizJob.id)
    ).toHaveLength(0);

    // 4. User approves -> clicks input[type="submit"] -> confirms!
    const r3 = await orch.approveAndSubmitApplication(wizJob.id, r2.application.approvalToken!, {
      headless: true,
    });
    expect(r3.application.status).toBe('confirmed');
    expect(wizardSubmittedCount).toBe(1);
    expect(r3.application.evidence?.confirmationText).toMatch(/obrigado por se candidatar/i);
  }, 45000);

  it('serializes concurrent platform profile locks and releases locks even on errors', async () => {
    const timeline: string[] = [];

    const first = orch.playwrightAgent
      .withPlatformLock('greenhouse', async () => {
        timeline.push('start-1');
        await new Promise((r) => setTimeout(r, 80));
        timeline.push('fail-1');
        throw new Error('simulated crash');
      })
      .catch(() => 'caught');

    const second = orch.playwrightAgent.withPlatformLock('greenhouse', async () => {
      timeline.push('start-2');
      await new Promise((r) => setTimeout(r, 20));
      timeline.push('end-2');
      return 'ok';
    });

    const [res1, res2] = await Promise.all([first, second]);
    expect(res1).toBe('caught');
    expect(res2).toBe('ok');
    expect(timeline).toEqual(['start-1', 'fail-1', 'start-2', 'end-2']);
  });

  it('detects CAPTCHA and escalates to user intervention without ever bypassing it', async () => {
    const { record: captchaJob } = repos.upsertJob({
      externalId: 'local-captcha',
      platform: 'gupy',
      title: 'Vaga com CAPTCHA',
      company: 'Portal Seguro',
      location: 'Brasil',
      workMode: 'remote',
      contractType: 'clt',
      salaryText: null,
      description: 'Teste de segurança CAPTCHA',
      url: `${baseUrl}/captcha-job`,
      applyUrl: `${baseUrl}/captcha-job`,
      postedAt: new Date().toISOString(),
      fingerprint: 'e2e-fp-captcha',
      status: 'analyzed',
      discardReason: null,
      score: 85,
      analysis: null,
    });

    const res = await orch.prepareApplication(captchaJob.id as JobRecord['id'], { headless: true });

    expect(res.needsIntervention).toBe(true);
    expect(res.application.status).toBe('awaiting_intervention');
    const captchaIntervention = repos
      .listInterventions('pending')
      .find((i) => i.jobId === captchaJob.id);
    expect(captchaIntervention?.reason).toBe('captcha');
  }, 30000);
});
