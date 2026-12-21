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
  const enFormBodies: string[] = [];
  const docFormPayloads: Array<Record<string, string>> = [];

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

      if (req.url === '/en-form' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`
          <!doctype html>
          <html lang="en">
            <body>
              <h1>Senior Software Engineer</h1>
              <form method="POST" action="/en-confirmed" enctype="multipart/form-data">
                <label for="en_name">Full name</label>
                <input id="en_name" name="full_name" type="text" required />
                <label for="en_email">Email</label>
                <input id="en_email" name="email" type="email" required />
                <label for="en_cpf">Brazilian tax ID (CPF)</label>
                <input id="en_cpf" name="cpf" type="text" required />
                <label for="en_resume">Resume</label>
                <input id="en_resume" name="resume" type="file" />
                <button type="submit">Submit application</button>
              </form>
            </body>
          </html>
        `);
        return;
      }

      if (req.url === '/en-confirmed' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          enFormBodies.push(Buffer.concat(chunks).toString('utf8'));
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<html><body><div role="status">Thank you for applying! Your application has been submitted.</div></body></html>`);
        });
        return;
      }

      if (req.url === '/doc-vault-form' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`
          <!doctype html>
          <html lang="pt-BR">
            <body>
              <h1>Formulário com Documento (Cofre)</h1>
              <form method="POST" action="/doc-confirmed">
                <label for="dv_name">Nome completo</label>
                <input id="dv_name" name="full_name" type="text" required />
                <label for="dv_email">E-mail</label>
                <input id="dv_email" name="email" type="email" required />
                <label for="dv_cpf">CPF</label>
                <input id="dv_cpf" name="cpf" type="text" required />
                <button type="submit">Enviar candidatura</button>
              </form>
            </body>
          </html>
        `);
        return;
      }

      if (req.url === '/doc-onetime-form' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`
          <!doctype html>
          <html lang="pt-BR">
            <body>
              <h1>Formulário com Documento (Uso Único)</h1>
              <form method="POST" action="/doc-confirmed">
                <label for="do_name">Nome completo</label>
                <input id="do_name" name="full_name" type="text" required />
                <label for="do_email">E-mail</label>
                <input id="do_email" name="email" type="email" required />
                <label for="do_rg">RG</label>
                <input id="do_rg" name="rg" type="text" required />
                <label for="do_pcd">Você é PcD (pessoa com deficiência)?</label>
                <input id="do_pcd" name="pcd" type="text" required />
                <button type="submit">Enviar candidatura</button>
              </form>
            </body>
          </html>
        `);
        return;
      }

      if (req.url === '/doc-confirmed' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const rawBody = Buffer.concat(chunks).toString('utf8');
          const params = new URLSearchParams(rawBody);
          const parsed: Record<string, string> = {};
          for (const [k, v] of params.entries()) parsed[k] = v;
          docFormPayloads.push(parsed);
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

  it('attaches the English resume to an English job and types protected documents without storing them in clear', async () => {
    repos.saveSettings({ operationMode: 'assisted' });
    const resumesDir = path.join(tmpDir, 'resumes');
    fs.mkdirSync(resumesDir, { recursive: true });
    const enResumePath = path.join(resumesDir, 'pessoa_teste_cv_en.txt');
    fs.writeFileSync(enResumePath, 'Pessoa Teste - Senior Software Engineer (English resume)', 'utf8');
    repos.saveProfile({ resumeEnFilePath: enResumePath, resumeEnFileName: 'pessoa_teste_cv_en.txt' });
    const fakeCpf = '111.222.333-96';
    repos.savePersonalVault({ cpf: fakeCpf });

    const { record: enJob } = repos.upsertJob({
      externalId: 'local-en-form',
      platform: 'lever',
      title: 'Senior Software Engineer',
      company: 'Empresa Ficticia Global',
      location: 'Remote',
      workMode: 'remote',
      contractType: 'pj',
      salaryText: null,
      description:
        'We are looking for an engineer with experience in TypeScript and Node.js. You will work with our team and you should have strong communication skills for this role.',
      url: `${baseUrl}/en-form`,
      applyUrl: `${baseUrl}/en-form`,
      postedAt: new Date().toISOString(),
      fingerprint: 'e2e-fp-en-form',
      status: 'analyzed',
      discardReason: null,
      score: 90,
      analysis: null,
    });

    const prep = await orch.prepareApplication(enJob.id, { headless: true });
    expect(prep.needsIntervention).toBe(false);
    expect(prep.application.status).toBe('awaiting_approval');
    expect(prep.application.resumeLanguage).toBe('en');
    expect(enFormBodies).toHaveLength(0);

    // The CPF is recorded only as a fingerprint, never in clear
    const stored = JSON.stringify(prep.application.filledFields);
    expect(stored).not.toContain(fakeCpf);
    expect(stored).toMatch(/\[dado protegido #[0-9a-f]{8}\]/);
    expect(JSON.stringify(repos.listLogs(500))).not.toContain(fakeCpf);

    const done = await orch.approveAndSubmitApplication(enJob.id, prep.application.approvalToken!, {
      headless: true,
    });
    expect(done.application.status).toBe('confirmed');
    expect(enFormBodies).toHaveLength(1);
    // The real form received the English file and the real CPF value
    expect(enFormBodies[0]).toContain('pessoa_teste_cv_en.txt');
    expect(enFormBodies[0]).toContain(fakeCpf);
    expect(JSON.stringify(repos.getApplicationByJobId(enJob.id))).not.toContain(fakeCpf);
  }, 45000);

  it('resumes after sensitive document intervention (saveToMemory=true): form receives REAL CPF from DPAPI vault (never [dado protegido]) and never re-prompts', async () => {
    docFormPayloads.length = 0;
    // Start with empty CPF in vault
    repos.savePersonalVault({ cpf: '' });
    repos.saveSettings({ operationMode: 'assisted' });

    const { record: docJob1 } = repos.upsertJob({
      externalId: 'local-doc-vault-1',
      platform: 'greenhouse',
      title: 'Engenheiro Backend Pleno',
      company: 'VaultResume Corp',
      location: 'Remoto',
      workMode: 'remote',
      contractType: 'clt',
      salaryText: null,
      description: 'TypeScript e Node.js',
      url: `${baseUrl}/doc-vault-form`,
      applyUrl: `${baseUrl}/doc-vault-form`,
      postedAt: new Date().toISOString(),
      fingerprint: 'e2e-fp-doc-vault-1',
      status: 'analyzed',
      discardReason: null,
      score: 91,
      analysis: null,
    });

    // 1. First prepare escalates missing CPF
    const p1 = await orch.prepareApplication(docJob1.id, { headless: true });
    expect(p1.needsIntervention).toBe(true);
    const pendingCpf = repos.listInterventions('pending').find((i) => i.jobId === docJob1.id);
    expect(pendingCpf).toBeTruthy();

    // 2. User answers with real CPF and authorizes saving to DPAPI vault (saveToMemory = true)
    const realCpf = '529.982.247-25';
    const resolved = repos.resolveIntervention(pendingCpf!.id, realCpf, true);
    expect(resolved?.userAnswer).toBe('[dado protegido — salvo no cofre local]');
    expect(repos.getPersonalVault().cpf).toBe(realCpf);

    // 3. Resume preparation: must NOT re-escalate and must NOT type '[dado protegido]'
    const p2 = await orch.prepareApplication(docJob1.id, { headless: true });
    expect(p2.needsIntervention).toBe(false);
    expect(p2.application.status).toBe('awaiting_approval');
    expect(repos.listInterventions('pending').filter((i) => i.jobId === docJob1.id)).toHaveLength(0);
    expect(JSON.stringify(p2.application.filledFields)).not.toContain(realCpf);

    // 4. Approve and submit -> server MUST receive the exact real CPF (never '[dado protegido]')
    const done = await orch.approveAndSubmitApplication(docJob1.id, p2.application.approvalToken!, {
      headless: true,
    });
    expect(done.application.status).toBe('confirmed');
    expect(docFormPayloads).toHaveLength(1);
    expect(docFormPayloads[0].cpf).toBe(realCpf);
    expect(docFormPayloads[0].cpf).not.toContain('dado protegido');

    // 5. Second job reuses CPF directly from DPAPI vault with zero intervention
    const { record: docJob2 } = repos.upsertJob({
      externalId: 'local-doc-vault-2',
      platform: 'greenhouse',
      title: 'Engenheiro Backend Pleno II',
      company: 'VaultReuse Corp',
      location: 'Remoto',
      workMode: 'remote',
      contractType: 'clt',
      salaryText: null,
      description: 'TypeScript',
      url: `${baseUrl}/doc-vault-form`,
      applyUrl: `${baseUrl}/doc-vault-form`,
      postedAt: new Date().toISOString(),
      fingerprint: 'e2e-fp-doc-vault-2',
      status: 'analyzed',
      discardReason: null,
      score: 91,
      analysis: null,
    });
    const p3 = await orch.prepareApplication(docJob2.id, { headless: true });
    expect(p3.needsIntervention).toBe(false);
    expect(p3.application.status).toBe('awaiting_approval');
    const done2 = await orch.approveAndSubmitApplication(docJob2.id, p3.application.approvalToken!, {
      headless: true,
    });
    expect(done2.application.status).toBe('confirmed');
    expect(docFormPayloads).toHaveLength(2);
    expect(docFormPayloads[1].cpf).toBe(realCpf);
  }, 60000);

  it('resumes after one-time sensitive intervention (saveToMemory=false) across app restart, submits REAL RG, preserves common pcdInfo, and purges ephemeral secret after completion', async () => {
    docFormPayloads.length = 0;
    repos.savePersonalVault({ rg: '', pcdInfo: 'Não sou PcD' });
    repos.saveSettings({ operationMode: 'assisted' });

    const { record: oneTimeJob } = repos.upsertJob({
      externalId: 'local-doc-onetime-1',
      platform: 'lever',
      title: 'Desenvolvedor Full Stack',
      company: 'OneTimeDoc Corp',
      location: 'Remoto',
      workMode: 'remote',
      contractType: 'clt',
      salaryText: null,
      description: 'Node.js e React',
      url: `${baseUrl}/doc-onetime-form`,
      applyUrl: `${baseUrl}/doc-onetime-form`,
      postedAt: new Date().toISOString(),
      fingerprint: 'e2e-fp-doc-onetime-1',
      status: 'analyzed',
      discardReason: null,
      score: 90,
      analysis: null,
    });

    // 1. Escalates RG (not in vault); pcdInfo ("Não sou PcD") is filled without escalating
    const step1 = await orch.prepareApplication(oneTimeJob.id, { headless: true });
    expect(step1.needsIntervention).toBe(true);
    const pendingRg = repos.listInterventions('pending').find((i) => i.jobId === oneTimeJob.id);
    expect(pendingRg).toBeTruthy();
    expect(pendingRg!.question.toLowerCase()).toContain('rg');

    // 2. User supplies RG with saveToMemory = false (one-time use ONLY)
    const realRg = '44.555.666-7';
    const resolvedRg = repos.resolveIntervention(pendingRg!.id, realRg, false);
    expect(resolvedRg?.userAnswer).toBe('[dado protegido — uso único nesta candidatura]');
    expect(repos.getPersonalVault().rg).toBe('');
    expect(repos.countEphemeralSecretsForJob(oneTimeJob.id)).toBe(1);

    // Raw DB must never hold plaintext RG
    const rawInt = db.get<{ user_answer: string }>('SELECT user_answer FROM interventions WHERE id = ?', [
      pendingRg!.id,
    ]);
    expect(rawInt?.user_answer).not.toContain(realRg);
    const rawEph = db.get<{ encrypted_value: string }>(
      'SELECT encrypted_value FROM intervention_ephemeral_secrets WHERE intervention_id = ?',
      [pendingRg!.id]
    );
    expect(rawEph?.encrypted_value).toBeTruthy();
    expect(rawEph?.encrypted_value).not.toContain(realRg);

    // 3. Simulate FULL APP RESTART during the application (close SQLite & re-instantiate everything)
    await orch.stopAndDrain(3000);
    db.close();
    db = new SqliteDatabase(dbPath);
    await db.open();
    repos = new AppRepositories(db, new SecretStore(tmpDir, false));
    groq = new GroqManager(repos);
    orch = new JobAgentOrchestrator(repos, groq, tmpDir);

    // 4. Resume after restart -> must NOT ask for RG again and must prepare cleanly
    const step2 = await orch.prepareApplication(oneTimeJob.id, { headless: true });
    expect(step2.needsIntervention).toBe(false);
    expect(step2.application.status).toBe('awaiting_approval');
    expect(repos.listInterventions('pending').filter((i) => i.jobId === oneTimeJob.id)).toHaveLength(0);
    // Common pcdInfo ("Não sou PcD") is NOT hidden indiscriminately in filledFields
    const pcdEntry = Object.entries(step2.application.filledFields).find(([k]) =>
      k.toLowerCase().includes('pcd')
    );
    expect(pcdEntry?.[1]).toBe('Não sou PcD');
    // RG remains masked in filledFields
    expect(JSON.stringify(step2.application.filledFields)).not.toContain(realRg);

    // 5. Approve & submit -> HTTP server MUST receive exact REAL RG and real pcdInfo
    const done = await orch.approveAndSubmitApplication(
      oneTimeJob.id,
      step2.application.approvalToken!,
      { headless: true }
    );
    expect(done.application.status).toBe('confirmed');
    expect(docFormPayloads).toHaveLength(1);
    expect(docFormPayloads[0].rg).toBe(realRg);
    expect(docFormPayloads[0].rg).not.toContain('dado protegido');
    expect(docFormPayloads[0].pcd).toBe('Não sou PcD');

    // 6. After completion, one-time encrypted secret is PERMANENTLY DELETED and vault still has no RG
    expect(repos.countEphemeralSecretsForJob(oneTimeJob.id)).toBe(0);
    expect(repos.getPersonalVault().rg).toBe('');
    expect(repos.listQaMemory().some((q) => q.answer.includes(realRg))).toBe(false);
  }, 60000);
});
