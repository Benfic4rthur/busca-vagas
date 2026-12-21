import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppRepositories, createEmptyProfile } from '../../src/main/db/repositories';
import { SqliteDatabase } from '../../src/main/db/database';
import { SecretStore } from '../../src/main/security/secretStore';
import { GroqClient, supportsReasoningEffort } from '../../src/main/groq/client';
import { GroqManager } from '../../src/main/groq/manager';
import { ProfileService } from '../../src/main/profile/profileService';
import { CompatibilityAnalyzer } from '../../src/main/matching/compatibilityAnalyzer';
import { ApplicationContentGenerator, matchVaultField } from '../../src/main/apply/contentGenerator';
import {
  detectJobSeniority,
  evaluateDeterministicCriteria,
  parseMonthlyBrlSalary,
} from '../../src/main/matching/deterministicFilter';
import {
  chunkDetailedProfile,
  redactPersonalIdentifiers,
  selectRelevantProfileSnippets,
} from '../../src/main/profile/knowledgeBase';
import type { AgentRule, JobRecord } from '../../src/shared/types';

const baseJob: JobRecord = {
  id: 'job-te-1',
  externalId: 'ext-te-1',
  platform: 'greenhouse',
  title: 'Desenvolvedor Full Stack',
  company: 'Empresa Ficticia',
  location: 'Remoto - Brasil',
  workMode: 'any',
  contractType: 'any',
  salaryText: null,
  description: 'Vaga para pessoa desenvolvedora com TypeScript, React e Node.js.',
  url: 'https://boards.greenhouse.io/ficticia/jobs/1',
  applyUrl: 'https://boards.greenhouse.io/ficticia/jobs/1',
  postedAt: new Date().toISOString(),
  discoveredAt: new Date().toISOString(),
  fingerprint: 'fp-te-1',
  status: 'new',
  discardReason: null,
  score: null,
  analysis: null,
};

function rule(kind: AgentRule['kind'], payload: Record<string, unknown>): AgentRule {
  const now = new Date().toISOString();
  return {
    id: `r-${kind}-${JSON.stringify(payload)}`,
    kind,
    payload,
    sourceText: kind,
    active: true,
    createdAt: now,
    updatedAt: now,
  };
}

describe('Local rules before any AI call (deterministic filter)', () => {
  it('parses only explicit monthly BRL salaries and never guesses', () => {
    expect(parseMonthlyBrlSalary('R$ 5.000 - R$ 6.500')).toBe(6500);
    expect(parseMonthlyBrlSalary('Até R$ 8 mil')).toBe(8000);
    expect(parseMonthlyBrlSalary('R$ 4.500,00 por mês')).toBe(4500);
    expect(parseMonthlyBrlSalary('USD 5,000')).toBeNull();
    expect(parseMonthlyBrlSalary('R$ 60 por hora')).toBeNull();
    expect(parseMonthlyBrlSalary('R$ 120.000 anual')).toBeNull();
    expect(parseMonthlyBrlSalary(null)).toBeNull();
    expect(parseMonthlyBrlSalary('A combinar')).toBeNull();
  });

  it('detects seniority from the title only when it is explicit', () => {
    expect(detectJobSeniority('Desenvolvedor Pleno React')).toBe('mid');
    expect(detectJobSeniority('Senior Backend Engineer')).toBe('senior');
    expect(detectJobSeniority('Estágio em Desenvolvimento')).toBe('intern');
    expect(detectJobSeniority('Desenvolvedor Full Stack')).toBe('unknown');
  });

  it('applies per-seniority minimum salary rule ("não aceite < R$ 7.000 para pleno")', () => {
    const profile = { ...createEmptyProfile(), seniority: 'mid' as const };
    const rules = [rule('min_salary', { amount: 7000, seniority: 'mid' })];
    const low = evaluateDeterministicCriteria(
      { ...baseJob, title: 'Desenvolvedor Pleno', salaryText: 'R$ 5.000 a R$ 6.000' },
      profile,
      rules
    );
    expect(low.passed).toBe(false);
    expect(low.reason).toMatch(/abaixo do mínimo/);

    const ok = evaluateDeterministicCriteria(
      { ...baseJob, title: 'Desenvolvedor Pleno', salaryText: 'R$ 7.500' },
      profile,
      rules
    );
    expect(ok.passed).toBe(true);

    // Rule targets "pleno" only: a senior job with the same salary is not judged by it.
    const senior = evaluateDeterministicCriteria(
      { ...baseJob, title: 'Desenvolvedor Sênior', salaryText: 'R$ 6.000' },
      profile,
      rules
    );
    expect(senior.passed).toBe(true);

    // Missing salary never discards.
    const missing = evaluateDeterministicCriteria({ ...baseJob, title: 'Desenvolvedor Pleno' }, profile, rules);
    expect(missing.passed).toBe(true);
  });

  it('discards only explicit seniority 2+ levels away; exclude_keyword rule matches the title only', () => {
    const profile = { ...createEmptyProfile(), seniority: 'mid' as const };
    expect(evaluateDeterministicCriteria({ ...baseJob, title: 'Diretor de Engenharia' }, profile).passed).toBe(false);
    expect(evaluateDeterministicCriteria({ ...baseJob, title: 'Estágio em TI' }, profile).passed).toBe(false);
    expect(evaluateDeterministicCriteria({ ...baseJob, title: 'Desenvolvedor Sênior' }, profile).passed).toBe(true);
    expect(evaluateDeterministicCriteria({ ...baseJob, title: 'Desenvolvedor Júnior' }, profile).passed).toBe(true);

    const rules = [rule('exclude_keyword', { keyword: 'suporte' })];
    expect(
      evaluateDeterministicCriteria({ ...baseJob, title: 'Analista de Suporte N2' }, profile, rules).passed
    ).toBe(false);
    expect(
      evaluateDeterministicCriteria(
        { ...baseJob, description: 'Dar suporte ao time de produto com React.' },
        profile,
        rules
      ).passed
    ).toBe(true);
    // Inactive rule is ignored.
    expect(
      evaluateDeterministicCriteria({ ...baseJob, title: 'Analista de Suporte' }, profile, [
        { ...rules[0], active: false },
      ]).passed
    ).toBe(true);
  });
});

describe('Detailed profile knowledge base (relevant snippets only)', () => {
  const detailed = [
    'Projetos com React',
    'Construí um painel em React e TypeScript com gráficos e filtros para 2 mil usuários.',
    '',
    'Experiência com Kubernetes',
    'Mantive clusters Kubernetes na AWS com Terraform e pipelines de CI/CD.',
    '',
    'Hobbies',
    'Gosto de culinária e de ciclismo aos finais de semana.',
    '',
    'Dados pessoais',
    'CPF 123.456.789-09, CEP 01234-567, telefone 11987654321.',
  ].join('\n');

  it('chunks headings together with their paragraph', () => {
    const chunks = chunkDetailedProfile(detailed);
    expect(chunks[0]).toContain('Projetos com React');
    expect(chunks[0]).toContain('painel em React');
  });

  it('returns only relevant paragraphs and masks identifiers', () => {
    const snippet = selectRelevantProfileSnippets(detailed, 'Vaga DevOps com Kubernetes e Terraform', 1200);
    expect(snippet).toContain('Kubernetes');
    expect(snippet).not.toContain('culinária');
    expect(snippet).not.toContain('painel em React');
    expect(selectRelevantProfileSnippets(detailed, 'Vaga de contabilidade fiscal', 1200)).toBe('');
    expect(selectRelevantProfileSnippets(detailed, 'React', 50).length).toBeLessThanOrEqual(60);

    const masked = redactPersonalIdentifiers('CPF 123.456.789-09, CEP 01234-567, tel 11987654321');
    expect(masked).not.toMatch(/123\.456|01234-567|11987654321/);
  });
});

describe('Groq reasoning_effort only where documented', () => {
  it('is supported only on gpt-oss 20B/120B', () => {
    expect(supportsReasoningEffort('openai/gpt-oss-20b')).toBe(true);
    expect(supportsReasoningEffort('openai/gpt-oss-120b')).toBe(true);
    expect(supportsReasoningEffort('llama-3.3-70b-versatile')).toBe(false);
    expect(supportsReasoningEffort('qwen/qwen3-32b')).toBe(false);
  });
});

describe('AI cache, vault answers and escalation (mocked Groq)', () => {
  let tmpDir: string;
  let db: SqliteDatabase;
  let chatBodies: Array<Record<string, unknown>>;
  let nextContent: () => string;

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
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    chatBodies.push(body);
    return new Response(
      JSON.stringify({
        model: body.model ?? 'openai/gpt-oss-20b',
        choices: [{ message: { content: nextContent() } }],
        usage: { prompt_tokens: 300, completion_tokens: 100, total_tokens: 400 },
      }),
      { status: 200 }
    );
  };

  async function setup() {
    const repos = new AppRepositories(db, new SecretStore(tmpDir, false));
    const groq = new GroqManager(repos, new GroqClient(mockFetch));
    await groq.addAndValidateKey('Key', 'org-te', 'gsk_test_key_abcdefghijklmnop');
    const profileService = new ProfileService(repos, groq, tmpDir);
    const profile = repos.saveProfile({
      fullName: 'Pessoa Teste',
      skills: ['TypeScript', 'React', 'Node.js'],
      yearsOfExperience: 4,
      detailedProfile: 'Projetos\nConstruí APIs em Node.js e TypeScript para pagamentos com alta disponibilidade.',
    });
    return { repos, groq, profileService, profile };
  }

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-tokens-'));
    db = new SqliteDatabase(path.join(tmpDir, 'test.sqlite'));
    await db.open();
    chatBodies = [];
    nextContent = () => '{}';
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reuses a cached compatibility analysis (0 extra tokens) and invalidates it when the profile changes', async () => {
    const { repos, groq, profileService, profile } = await setup();
    nextContent = () =>
      JSON.stringify({
        score: 81,
        summary: 'Boa aderência em TypeScript e Node.js.',
        strengths: ['TypeScript'],
        gaps: [],
        blockers: [],
        missingInfoNotPenalized: [],
        transferableSkills: [],
        equivalentExperience: [],
        recommendation: 'apply',
      });
    const analyzer = new CompatibilityAnalyzer(repos, groq, profileService);
    const first = await analyzer.analyzeJob(baseJob, profile);
    expect(first.score).toBe(81);
    expect(chatBodies).toHaveLength(1);
    // Relevant detailed-profile snippet goes into the prompt; the whole profile is never attached.
    const prompt = JSON.stringify(chatBodies[0].messages);
    expect(prompt).toContain('pagamentos');

    const second = await analyzer.analyzeJob(baseJob, profile);
    expect(second.score).toBe(81);
    expect(chatBodies).toHaveLength(1);
    expect(repos.getAiCacheStats().hits).toBe(1);
    expect(repos.getAiCacheStats().estimatedTokensSaved).toBeGreaterThan(0);

    const changed = repos.saveProfile({ skills: ['TypeScript', 'React', 'Node.js', 'Go'] });
    await analyzer.analyzeJob(baseJob, changed);
    expect(chatBodies).toHaveLength(2);
  });

  it('escalates to the stronger model once when the routine model returns invalid JSON', async () => {
    const { repos, groq, profileService, profile } = await setup();
    let call = 0;
    nextContent = () => {
      call += 1;
      if (call === 1) return 'not json at all';
      return JSON.stringify({
        score: 70,
        summary: 'Aderência razoável.',
        strengths: [],
        gaps: [],
        blockers: [],
        missingInfoNotPenalized: [],
        transferableSkills: [],
        equivalentExperience: [],
        recommendation: 'review',
      });
    };
    const analyzer = new CompatibilityAnalyzer(repos, groq, profileService);
    const res = await analyzer.analyzeJob(baseJob, profile);
    expect(res.score).toBe(70);
    expect(chatBodies).toHaveLength(2);
    expect(chatBodies[1].model).toBe('openai/gpt-oss-120b');
  });

  it('answers protected-document questions from the local vault and never sends them to the AI', async () => {
    const { repos, groq, profileService, profile } = await setup();
    const gen = new ApplicationContentGenerator(repos, groq, profileService, tmpDir);

    // Empty vault: CPF question returns null without any AI call.
    expect(await gen.answerCustomQuestion('Informe seu CPF', profile, baseJob)).toBeNull();
    expect(chatBodies).toHaveLength(0);

    repos.savePersonalVault({ cpf: '000.000.000-00', addressCity: 'Cidade Ficticia' });
    expect(await gen.answerCustomQuestion('CPF', profile, baseJob)).toEqual({
      answer: '000.000.000-00',
      source: 'vault',
    });
    expect(await gen.answerCustomQuestion('Cidade (endereço residencial)', profile, baseJob)).toEqual({
      answer: 'Cidade Ficticia',
      source: 'vault',
    });
    expect(chatBodies).toHaveLength(0);
  });

  it('caches confident AI answers and sends reasoning_effort=low on simple tasks', async () => {
    const { repos, groq, profileService, profile } = await setup();
    const gen = new ApplicationContentGenerator(repos, groq, profileService, tmpDir);
    nextContent = () => JSON.stringify({ confident: true, answer: 'Sim, com Node.js.', reason: 'perfil' });
    const q = 'Você já trabalhou com APIs de pagamentos?';
    expect(await gen.answerCustomQuestion(q, profile, baseJob)).toEqual({ answer: 'Sim, com Node.js.', source: 'ai' });
    expect(chatBodies).toHaveLength(1);
    expect(chatBodies[0].reasoning_effort).toBe('low');
    expect(await gen.answerCustomQuestion(q, profile, baseJob)).toEqual({ answer: 'Sim, com Node.js.', source: 'ai' });
    expect(chatBodies).toHaveLength(1);
  });

  it('maps vault labels without catching e-mail, phone or civil status', () => {
    expect(matchVaultField('CPF')).toBe('cpf');
    expect(matchVaultField('Data de nascimento')).toBe('birthDate');
    expect(matchVaultField('Nacionalidade')).toBe('nationality');
    expect(matchVaultField('E-mail')).toBeNull();
    expect(matchVaultField('Telefone')).toBeNull();
    expect(matchVaultField('Estado civil')).toBeNull();
  });
});
