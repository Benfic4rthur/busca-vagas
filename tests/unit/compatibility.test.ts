import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createEmptyProfile, AppRepositories } from '../../src/main/db/repositories';
import { SqliteDatabase } from '../../src/main/db/database';
import { SecretStore } from '../../src/main/security/secretStore';
import { GroqClient } from '../../src/main/groq/client';
import { GroqManager } from '../../src/main/groq/manager';
import { ProfileService } from '../../src/main/profile/profileService';
import { evaluateDeterministicCriteria } from '../../src/main/matching/deterministicFilter';
import { CompatibilityAnalyzer } from '../../src/main/matching/compatibilityAnalyzer';
import type { JobRecord } from '../../src/shared/types';

const sampleJob: JobRecord = {
  id: 'job-1',
  externalId: 'ext-1',
  platform: 'greenhouse',
  title: 'Full Stack Engineer (TypeScript/React)',
  company: 'TechCorp',
  location: 'Remoto - Brasil',
  workMode: 'any', // Missing explicit modality
  contractType: 'any', // Missing explicit contract type
  salaryText: null, // Missing salary
  description: 'Buscamos pessoa desenvolvedora com TypeScript, React, Node.js e bancos SQL.',
  url: 'https://boards.greenhouse.io/techcorp/jobs/1',
  applyUrl: 'https://boards.greenhouse.io/techcorp/jobs/1',
  postedAt: new Date().toISOString(),
  discoveredAt: new Date().toISOString(),
  fingerprint: 'fp-1',
  status: 'new',
  discardReason: null,
  score: null,
  analysis: null,
};

describe('Deterministic Filter & Semantic Compatibility Analyzer', () => {
  it('never penalizes missing modality, contract type, or salary information', () => {
    const profile = {
      ...createEmptyProfile(),
      workModes: ['remote' as const],
      contractTypes: ['clt' as const],
      desiredSalaryMin: 12000,
    };

    const res = evaluateDeterministicCriteria(sampleJob, profile);
    expect(res.passed).toBe(true);
  });

  it('filters excluded companies, excluded keywords, mandatory keywords, and explicit modality conflict', () => {
    const profile = {
      ...createEmptyProfile(),
      excludedCompanies: ['BadCorp'],
      excludedKeywords: ['COBOL'],
      mandatoryKeywords: ['TypeScript'],
      workModes: ['remote' as const],
    };

    expect(
      evaluateDeterministicCriteria({ ...sampleJob, company: 'BadCorp Ltda' }, profile).passed
    ).toBe(false);
    expect(
      evaluateDeterministicCriteria({ ...sampleJob, description: 'Sistema legado COBOL' }, profile)
        .passed
    ).toBe(false);
    expect(
      evaluateDeterministicCriteria({ ...sampleJob, workMode: 'onsite' }, profile).passed
    ).toBe(false);
  });

  describe('CompatibilityAnalyzer with Groq', () => {
    let tmpDir: string;
    let db: SqliteDatabase;

    beforeEach(async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-match-'));
      db = new SqliteDatabase(path.join(tmpDir, 'test.sqlite'));
      await db.open();
    });

    afterEach(() => {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('scores compatibility 0-100 and records missingInfoNotPenalized cleanly', async () => {
      const mockFetch: typeof fetch = async (input, init) => {
        if (String(input).endsWith('/models')) {
          return new Response(
            JSON.stringify({
              data: [
                { id: 'openai/gpt-oss-20b', owned_by: 'OpenAI', context_window: 131072, active: true },
                { id: 'openai/gpt-oss-120b', owned_by: 'OpenAI', context_window: 131072, active: true },
              ],
            }),
            { status: 200 }
          );
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
        return new Response(
          JSON.stringify({
            model: body.model ?? 'openai/gpt-oss-20b',
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    score: 88,
                    summary: 'Excelente aderência técnica em TypeScript, React e Node.js.',
                    strengths: ['Experiência sólida com TypeScript e React', 'Domínio de SQL'],
                    gaps: ['Não menciona experiência com GraphQL'],
                    blockers: [],
                    missingInfoNotPenalized: ['Remuneração não informada', 'Regime de contratação ausente'],
                    transferableSkills: ['SQLite transferível para PostgreSQL'],
                    equivalentExperience: ['Experiência full stack equivalente'],
                    recommendation: 'apply',
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 300, completion_tokens: 120, total_tokens: 420 },
          }),
          { status: 200 }
        );
      };

      const repos = new AppRepositories(db, new SecretStore(tmpDir, false));
      const groq = new GroqManager(repos, new GroqClient(mockFetch));
      await groq.addAndValidateKey('Key', 'org1', 'gsk_valid_key_1234567890');
      const profileService = new ProfileService(repos, groq, tmpDir);
      const analyzer = new CompatibilityAnalyzer(repos, groq, profileService);

      const profile = repos.saveProfile({
        fullName: 'Arthur Benfica',
        skills: ['TypeScript', 'React', 'Node.js', 'SQLite'],
        yearsOfExperience: 5,
      });

      const analysis = await analyzer.analyzeJob(sampleJob, profile);
      expect(analysis.score).toBe(88);
      expect(analysis.missingInfoNotPenalized).toContain('Remuneração não informada');
      expect(analysis.recommendation).toBe('apply');
      expect(analysis.modelUsed).toBe('openai/gpt-oss-20b');
    });
  });
});
