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
 * 1. /job-landing -> Multi-step job application (/apply-form -> /confirmed)
 * 2. /captcha-job -> Page with reCAPTCHA widget (must escalate, NEVER bypass)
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
                <h1>Candidatura enviada com sucesso!</h1>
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
    db.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('escalates unknown question, learns answer in Q&A memory, pauses for approval, then confirms submission with evidence', async () => {
    const sampleResumePath = path.join(tmpDir, 'arthur_cv.txt');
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

    // Step 1: First run encounters unknown required question ("visto UE") -> must escalate to user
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

    const pending = repos.listInterventions('pending');
    expect(pending.length).toBeGreaterThanOrEqual(1);
    expect(pending[0].question.toLowerCase()).toContain('visto');

    // Step 2: User answers the intervention and saves to Q&A memory
    repos.resolveIntervention(pending[0].id, 'Não, apenas trabalho remoto do Brasil', true);
    expect(repos.listQaMemory().length).toBeGreaterThanOrEqual(1);

    // Step 3: Assisted mode re-runs, fills ALL fields including remembered answer, attaches resume, and STOPS before submit!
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
    expect(Object.keys(step2.application.filledFields).length).toBeGreaterThanOrEqual(5);

    // Step 4: User approves submission -> Playwright submits & verifies confirmation + screenshot evidence!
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
