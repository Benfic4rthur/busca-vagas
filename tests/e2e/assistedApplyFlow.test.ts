import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '../../src/main/db/database';
import { AppRepositories } from '../../src/main/db/repositories';
import { GroqManager } from '../../src/main/groq/manager';
import { ProfileService } from '../../src/main/profile/profileService';
import { ApplicationContentGenerator } from '../../src/main/apply/contentGenerator';
import { PlaywrightApplicationAgent } from '../../src/main/apply/playwrightAgent';
import { SecretStore } from '../../src/main/security/secretStore';
import type { JobRecord } from '../../src/shared/types';

/**
 * Controlled local E2E test server simulating:
 * 1. /job-landing -> /apply-form -> /confirmed (standard assisted flow + Q&A learning + evidence + duplicate protection)
 * 2. /captcha-job -> Page with reCAPTCHA widget (must escalate, NEVER bypass)
 * 3. /false-positive-confirmation -> Job description containing "Candidatura enviada com sucesso" before submit & non-submitting button (must NEVER falsely confirm)
 * 4. /multistep-wizard -> Entry input[type="button"], Step 1 with pipeline description mentioning "teste técnico" + required radio + required checkbox + legal consent + button[type="submit"] "Próximo", Step 2 with input[type="submit"] -> /multistep-confirmed
 * Zero external requests, zero unintended real applications.
 */
describe('E2E Controlled Application Flow (Playwright Real Browser)', () => {
  let server: http.Server;
  let baseUrl: string;
  let tmpDir: string;
  let db: SqliteDatabase;
  let repos: AppRepositories;
  let agent: PlaywrightApplicationAgent;
  let submittedPayloadsCount = 0;
  let wizardSubmittedCount = 0;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-e2e-'));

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

    db = new SqliteDatabase(path.join(tmpDir, 'e2e.sqlite'));
    await db.open();
    repos = new AppRepositories(db, new SecretStore(tmpDir, false));
    const groq = new GroqManager(repos);
    const profileService = new ProfileService(repos, groq, tmpDir);
    const contentGen = new ApplicationContentGenerator(repos, groq, profileService, tmpDir);
    agent = new PlaywrightApplicationAgent(repos, contentGen, tmpDir);
  });

  afterAll(async () => {
    await agent.closeAllActiveContexts();
    db.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('escalates unknown question, learns answer in Q&A memory, pauses for approval, then confirms submission with evidence', async () => {
    const resumesDir = path.join(tmpDir, 'resumes');
    fs.mkdirSync(resumesDir, { recursive: true });
    const sampleResumePath = path.join(resumesDir, 'arthur_cv.txt');
    fs.writeFileSync(sampleResumePath, 'Arthur Benfica — Engenheiro de Software Full Stack', 'utf8');

    const profile = repos.saveProfile({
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

    // Step 1: Unknown required question -> escalates (and ignores pipeline description of technical test!)
    const step1 = await agent.runApplication({
      job,
      profile,
      mode: 'assisted',
      submitApproved: false,
      headless: true,
    });
    expect(step1.needsIntervention).toBe(true);
    expect(step1.application.status).toBe('awaiting_intervention');
    expect(submittedPayloadsCount).toBe(0);

    const pending = repos.listInterventions('pending').filter((i) => i.jobId === job.id);
    expect(pending.length).toBe(1);
    expect(pending[0].reason).toBe('unknown_question');
    expect(pending[0].question.toLowerCase()).toContain('visto');

    // Step 2: User answers and saves to Q&A memory
    repos.resolveIntervention(pending[0].id, 'Não, apenas trabalho remoto do Brasil', true);

    // Step 3: Assisted mode fills all fields, attaches managed resume, and STOPS before submit
    const step2 = await agent.runApplication({
      job,
      profile,
      mode: 'assisted',
      submitApproved: false,
      headless: true,
    });
    expect(step2.needsIntervention).toBe(false);
    expect(step2.application.status).toBe('awaiting_approval');
    expect(submittedPayloadsCount).toBe(0);

    // Step 4: User approves -> submits & verifies contextual post-submit confirmation + screenshot
    const step3 = await agent.runApplication({
      job,
      profile,
      mode: 'assisted',
      submitApproved: true,
      headless: true,
    });
    expect(step3.application.status).toBe('confirmed');
    expect(submittedPayloadsCount).toBe(1);
    expect(step3.application.evidence?.confirmationText).toMatch(/candidatura enviada/i);
    expect(step3.application.evidence?.screenshotPath).toBeTruthy();
    expect(fs.existsSync(step3.application.evidence!.screenshotPath!)).toBe(true);

    // Step 5: Duplicate protection prevents submitting again
    const step4 = await agent.runApplication({
      job,
      profile,
      mode: 'assisted',
      submitApproved: true,
      headless: true,
    });
    expect(step4.application.status).toBe('confirmed');
    expect(submittedPayloadsCount).toBe(1);
  }, 45000);

  it('rejects false-positive confirmation phrases appearing BEFORE submit or without post-submit state transition', async () => {
    const profile = repos.getProfile();
    const { record: fpJob } = repos.upsertJob({
      externalId: 'local-fp-confirm',
      platform: 'lever',
      title: 'Vaga Texto Enganoso',
      company: 'Portal Teste',
      location: 'Remoto',
      workMode: 'remote',
      contractType: 'clt',
      salaryText: null,
      description: 'Teste anti falso positivo',
      url: `${baseUrl}/false-positive-confirmation`,
      applyUrl: `${baseUrl}/false-positive-confirmation`,
      postedAt: new Date().toISOString(),
      fingerprint: 'e2e-fp-false-confirm',
      status: 'analyzed',
      discardReason: null,
      score: 90,
      analysis: null,
    });

    // Assisted preparation MUST pause at awaiting_approval and NEVER mark confirmed before submit
    const prep = await agent.runApplication({
      job: fpJob,
      profile,
      mode: 'assisted',
      submitApproved: false,
      headless: true,
    });
    expect(prep.application.status).toBe('awaiting_approval');

    // Even after clicking submit on a form that prevents submission and keeps the same page/form,
    // agent MUST reject the pre-existing phrase as a false positive!
    const afterFakeSubmit = await agent.runApplication({
      job: fpJob,
      profile,
      mode: 'assisted',
      submitApproved: true,
      headless: true,
    });
    expect(afterFakeSubmit.application.status).toBe('failed');
    expect(afterFakeSubmit.application.errorMessage).toMatch(/evidência contextual/i);
  }, 35000);

  it('handles multi-step wizard with input[type=button], radios, required checkboxes, legal consent resolution without infinite loop, and input[type=submit]', async () => {
    const profile = repos.getProfile();
    // Pre-populate non-legal answers in Q&A memory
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

    // 1. Navigates via input[type="button"], ignores pipeline description of technical test,
    //    and escalates ONLY the required LGPD legal consent
    const r1 = await agent.runApplication({
      job: wizJob,
      profile,
      mode: 'assisted',
      submitApproved: false,
      headless: true,
    });
    expect(r1.needsIntervention).toBe(true);
    const consentItem = repos
      .listInterventions('pending')
      .find((i) => i.jobId === wizJob.id && i.reason === 'legal_consent');
    expect(consentItem).toBeTruthy();

    // 2. User explicitly approves the legal consent for THIS job (NOT saved globally)
    repos.resolveIntervention(consentItem!.id, 'Sim', false);

    // 3. Agent resumes, checks radio + required checkbox + resolved LGPD consent, clicks "Próximo",
    //    fills step 2, and pauses at awaiting_approval without recreating the consent intervention!
    const r2 = await agent.runApplication({
      job: wizJob,
      profile,
      mode: 'assisted',
      submitApproved: false,
      headless: true,
    });
    expect(r2.needsIntervention).toBe(false);
    expect(r2.application.status).toBe('awaiting_approval');
    expect(wizardSubmittedCount).toBe(0);
    expect(
      repos.listInterventions('pending').filter((i) => i.jobId === wizJob.id)
    ).toHaveLength(0);

    // 4. User approves -> clicks input[type="submit"] -> confirms!
    const r3 = await agent.runApplication({
      job: wizJob,
      profile,
      mode: 'assisted',
      submitApproved: true,
      headless: true,
    });
    expect(r3.application.status).toBe('confirmed');
    expect(wizardSubmittedCount).toBe(1);
    expect(r3.application.evidence?.confirmationText).toMatch(/obrigado por se candidatar/i);
  }, 45000);

  it('serializes concurrent platform profile locks and releases locks even on errors', async () => {
    const timeline: string[] = [];

    const first = agent
      .withPlatformLock('greenhouse', async () => {
        timeline.push('start-1');
        await new Promise((r) => setTimeout(r, 80));
        timeline.push('fail-1');
        throw new Error('simulated crash');
      })
      .catch(() => 'caught');

    const second = agent.withPlatformLock('greenhouse', async () => {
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
    const profile = repos.getProfile();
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

    const res = await agent.runApplication({
      job: captchaJob as JobRecord,
      profile,
      mode: 'assisted',
      submitApproved: false,
      headless: true,
    });

    expect(res.needsIntervention).toBe(true);
    expect(res.application.status).toBe('awaiting_intervention');
    const captchaIntervention = repos
      .listInterventions('pending')
      .find((i) => i.jobId === captchaJob.id);
    expect(captchaIntervention?.reason).toBe('captcha');
  }, 30000);
});
