import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteDatabase } from '../../src/main/db/database';
import { AppRepositories, createEmptyProfile } from '../../src/main/db/repositories';
import type { GroqManager } from '../../src/main/groq/manager';
import { ProfileService } from '../../src/main/profile/profileService';
import { parseResumeSections } from '../../src/main/profile/resumeSectionParser';
import {
  combineExtractions,
  mergeResumeIntoProfile,
  toExtraction,
} from '../../src/main/profile/resumeMerge';
import { SecretStore } from '../../src/main/security/secretStore';
import type { ProfessionalProfile } from '../../src/shared/types';
import { SaveProfileSchema } from '../../src/shared/ipc';
import { buildProfileSavePayload, hydrateProfileForm } from '../../src/renderer/pages/profileForm';

const FIXTURE_PATH = path.join(__dirname, '..', 'fixtures', 'resume-sections-sample.txt');
const RESUME_TEXT = fs.readFileSync(FIXTURE_PATH, 'utf8');

/** Profile state equivalent to the old, truncated import (1 experience, 0 education, 1 language). */
function legacyImportedProfile(): ProfessionalProfile {
  return {
    ...createEmptyProfile(),
    fullName: 'Maria Exemplo da Silva',
    linkedinUrl: 'linkedin.com/in/maria-exemplo',
    headline: 'Minha headline editada à mão',
    skills: ['React', 'TypeScript', 'Kubernetes'],
    experiences: [
      {
        id: 'exp-existing',
        company: 'Produtos Próprios',
        role: 'Desenvolvedora Full Stack Independente',
        startDate: '2020-01',
        endDate: '',
        current: true,
        description: 'Descrição escrita manualmente pelo usuário.',
        skills: ['React', 'Pagamentos'],
      },
    ],
    education: [],
    languages: [{ language: 'Português', level: 'native' }],
    certifications: ['React, TypeScript, Node.js e Next.js | Udemy', 'Inglês para Negócios | Empresa Exemplo'],
    resumeRawText: RESUME_TEXT,
    resumeFileName: 'curriculo.pdf',
  };
}

describe('Resume section parser', () => {
  it('extracts every section of the resume', () => {
    const parsed = parseResumeSections(RESUME_TEXT);

    expect(parsed.experiences).toHaveLength(7);
    expect(parsed.education).toHaveLength(1);
    expect(parsed.projects).toHaveLength(6);
    expect(parsed.certifications).toHaveLength(2);
    expect(parsed.languages).toEqual([
      { language: 'Inglês', level: 'fluent' },
      { language: 'Espanhol', level: 'advanced' },
    ]);

    const [first, second, third] = parsed.experiences;
    expect(first).toMatchObject({
      role: 'Desenvolvedora Full Stack Independente',
      company: 'Produtos Próprios',
      startDate: '2020-01',
      endDate: '',
      current: true,
    });
    expect(first.description.split('\n')).toHaveLength(2);
    expect(second).toMatchObject({ company: 'Consultoria Exemplo', startDate: '2024-03', endDate: '2026-09' });
    expect(second.description).toContain('erros e histórico');
    expect(third.role).toBe('Analista de Sistemas (Java Web)');
    expect(parsed.experiences[6]).toMatchObject({ role: 'Desenvolvedora Web', company: 'Web Exemplo', description: '' });

    expect(parsed.projects.map((p) => p.name)).toEqual(['ALFA', 'BETA', 'GAMA', 'DELTA', 'EPSILON', 'ZETA']);
    expect(parsed.projects[0].technologies).toContain('PostgreSQL');
    expect(parsed.projects[0].description).toContain('auditoria e testes de integração');
    expect(parsed.projects[4].url).toBe('https://github.com/maria-exemplo/epsilon');

    expect(parsed.education[0]).toMatchObject({
      institution: 'Universidade Exemplo Digital',
      field: 'Inteligência Artificial e Machine Learning',
      endDate: 'Cursando (previsão: 2028)',
    });
    expect(parsed.certifications[0]).toBe('React, TypeScript, Node.js e Next.js | Udemy');
    expect(parsed.header).toMatchObject({
      fullName: 'Maria Exemplo da Silva',
      headline: 'Desenvolvedora Full Stack',
      location: 'Campinas, SP',
      linkedinUrl: 'https://linkedin.com/in/maria-exemplo',
      githubUrl: 'https://github.com/maria-exemplo',
      portfolioUrl: 'https://mariaexemplo.dev',
    });
    expect(parsed.skills).toEqual(expect.arrayContaining(['React', 'Firebase', 'Docker']));
  });
});

describe('Resume merge into an existing profile', () => {
  it('fills all sections, keeps manual data and existing languages, and yields a valid save payload', () => {
    const current = legacyImportedProfile();
    const { patch, report } = mergeResumeIntoProfile(current, toExtraction(parseResumeSections(RESUME_TEXT)));

    expect(patch.experiences).toHaveLength(7);
    expect(patch.education).toHaveLength(1);
    expect(patch.projects).toHaveLength(6);
    expect(patch.certifications).toHaveLength(2);
    expect(patch.languages).toEqual([
      { language: 'Português', level: 'native' },
      { language: 'Inglês', level: 'fluent' },
      { language: 'Espanhol', level: 'advanced' },
    ]);

    // Manual data preserved: same id, manual description, manual headline, extra manual skill.
    const existing = patch.experiences!.find((e) => e.id === 'exp-existing');
    expect(existing?.description).toBe('Descrição escrita manualmente pelo usuário.');
    expect(existing?.skills).toEqual(expect.arrayContaining(['React', 'Pagamentos', 'TypeScript']));
    expect(patch.headline).toBe('Minha headline editada à mão');
    expect(patch.skills).toContain('Kubernetes');
    expect(patch.linkedinUrl).toBe('https://linkedin.com/in/maria-exemplo');

    expect(report.incompleteSections).toEqual([]);
    const exp = report.sections.find((s) => s.section === 'experiences')!;
    expect(exp).toMatchObject({ foundInResume: 7, before: 1, after: 7, complete: true });
    const langs = report.sections.find((s) => s.section === 'languages')!;
    expect(langs).toMatchObject({ before: 1, after: 3 });

    // The merged profile must pass the renderer save schema (strict allowlist).
    const { experiences, education, projects, languages, certifications, skills, linkedinUrl, githubUrl, portfolioUrl } = patch;
    expect(() =>
      SaveProfileSchema.parse({ experiences, education, projects, languages, certifications, skills, linkedinUrl, githubUrl, portfolioUrl })
    ).not.toThrow();
  });

  it('re-importing the same resume creates no duplicates', () => {
    const first = mergeResumeIntoProfile(legacyImportedProfile(), toExtraction(parseResumeSections(RESUME_TEXT)));
    const afterFirst = { ...legacyImportedProfile(), ...first.patch } as ProfessionalProfile;
    const second = mergeResumeIntoProfile(afterFirst, toExtraction(parseResumeSections(RESUME_TEXT)));

    expect(second.patch.experiences!.map((e) => e.id)).toEqual(first.patch.experiences!.map((e) => e.id));
    expect(second.patch.education).toHaveLength(1);
    expect(second.patch.projects!.map((p) => p.id)).toEqual(first.patch.projects!.map((p) => p.id));
    expect(second.patch.languages).toHaveLength(3);
    expect(second.patch.certifications).toHaveLength(2);
    expect(second.patch.skills).toEqual(first.patch.skills);
  });

  it('keeps manual items that are not in the resume', () => {
    const current = legacyImportedProfile();
    current.experiences.push({
      id: 'exp-manual',
      company: 'Freela Manual',
      role: 'Consultora',
      startDate: '2018-01',
      endDate: '2018-06',
      current: false,
      description: 'Adicionada manualmente.',
      skills: [],
    });
    const { patch } = mergeResumeIntoProfile(current, toExtraction(parseResumeSections(RESUME_TEXT)));
    expect(patch.experiences).toHaveLength(8);
    expect(patch.experiences!.some((e) => e.id === 'exp-manual')).toBe(true);
  });

  it('recovers items omitted by the AI from the local parse', () => {
    const det = toExtraction(parseResumeSections(RESUME_TEXT));
    const ai = {
      experiences: det.experiences.slice(0, 2).map((e) => ({ ...e, description: 'resumo da IA' })),
      projects: det.projects.slice(0, 1),
      education: [{ institution: 'Universidade Exemplo Digital', degree: 'Pós-graduação', field: 'Inteligência Artificial e Machine Learning', startDate: '', endDate: '' }],
      languages: [{ language: 'English', level: 'fluent' as const }],
    };
    const { combined, recovered } = combineExtractions(det, ai, {
      experiences: true,
      projects: true,
      education: true,
      languages: true,
    });
    expect(combined.experiences).toHaveLength(7);
    expect(combined.projects).toHaveLength(6);
    expect(combined.languages).toHaveLength(2);
    expect(recovered.experiences).toBe(5);
    expect(recovered.projects).toBe(5);
    expect(recovered.languages).toBe(1);
    // Verbatim parser description wins; AI fills empty fields (degree).
    expect(combined.experiences[0].description).not.toBe('resumo da IA');
    expect(combined.education[0].degree).toBe('Pós-graduação');
  });
});

describe('ProfileService resume processing', () => {
  let tmpDir: string;
  let dbPath: string;
  let db: SqliteDatabase;
  let repos: AppRepositories;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bv-resume-'));
    dbPath = path.join(tmpDir, 'test.sqlite');
    db = new SqliteDatabase(dbPath);
    await db.open();
    repos = new AppRepositories(db, new SecretStore(tmpDir, false));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function fakeGroq(handler: (taskName: string) => string): GroqManager {
    return {
      complete: async (params: { taskName: string; maxTokens?: number }) => ({
        content: handler(params.taskName),
        modelUsed: 'fake-model',
        totalTokens: 100,
        maxTokens: params.maxTokens,
      }),
    } as unknown as GroqManager;
  }

  it('AI structuring recovers sections the AI truncated and uses higher token limits', async () => {
    repos.saveProfile(legacyImportedProfile());
    const maxTokensSeen: Record<string, number> = {};
    const groq = {
      complete: async (params: { taskName: string; maxTokens?: number }) => {
        maxTokensSeen[params.taskName] = params.maxTokens ?? 0;
        const content =
          params.taskName === 'structure_resume_experiences'
            ? JSON.stringify({ experiences: [{ company: 'Produtos Próprios', role: 'Desenvolvedora Full Stack Independente', startDate: '01/2020', current: true }] })
            : params.taskName === 'structure_resume_projects_education'
              ? JSON.stringify({ projects: [], education: [] })
              : JSON.stringify({ fullName: 'Maria Exemplo da Silva', seniority: 'senior', yearsOfExperience: 17, languages: [{ language: 'Inglês', level: 'fluente' }] });
        return { content, modelUsed: 'fake-model', totalTokens: 100 };
      },
    } as unknown as GroqManager;

    const service = new ProfileService(repos, groq, tmpDir);
    const res = await service.structureProfileWithAi();

    expect(res.profile.experiences).toHaveLength(7);
    expect(res.profile.education).toHaveLength(1);
    expect(res.profile.projects).toHaveLength(6);
    expect(res.profile.languages).toHaveLength(3);
    expect(res.profile.seniority).toBe('senior');
    expect(res.report.usedAi).toBe(true);
    const exp = res.report.sections.find((s) => s.section === 'experiences')!;
    expect(exp.recoveredByParser).toBe(6);
    expect(exp.note).toContain('recuperados');
    expect(maxTokensSeen.structure_resume_experiences).toBeGreaterThan(2000);
    expect(Object.keys(maxTokensSeen).sort()).toEqual([
      'structure_resume_experiences',
      'structure_resume_overview',
      'structure_resume_projects_education',
    ]);

    // Persisted in the DB.
    expect(repos.getProfile().projects).toHaveLength(6);
  });

  it('falls back to the local parser when every AI call fails', async () => {
    repos.saveProfile(legacyImportedProfile());
    const groq = {
      complete: async () => {
        throw new Error('Cota esgotada em todas as organizações');
      },
    } as unknown as GroqManager;
    const res = await new ProfileService(repos, groq, tmpDir).structureProfileWithAi();
    expect(res.report.usedAi).toBe(false);
    expect(res.report.aiErrors.length).toBe(3);
    expect(res.profile.experiences).toHaveLength(7);
    expect(res.profile.education).toHaveLength(1);
    expect(res.profile.projects).toHaveLength(6);
    expect(res.report.incompleteSections).toEqual([]);
  });

  it('importing a resume file fills every section without AI', async () => {
    const service = new ProfileService(repos, fakeGroq(() => '{}'), tmpDir);
    const res = await service.importResumeFile(FIXTURE_PATH);
    expect(res.profile.experiences).toHaveLength(7);
    expect(res.profile.projects).toHaveLength(6);
    expect(res.profile.education).toHaveLength(1);
    expect(res.report.incompleteSections).toEqual([]);

    // Importing again does not duplicate anything.
    const again = await service.importResumeFile(FIXTURE_PATH);
    expect(again.profile.experiences).toHaveLength(7);
    expect(again.profile.projects).toHaveLength(6);
    // Default "Português (nativo)" + Inglês + Espanhol.
    expect(again.profile.languages.map((l) => l.language)).toEqual(['Português', 'Inglês', 'Espanhol']);
  });

  it('reprocesses the already-imported resume once on upgrade and survives a restart', async () => {
    repos.saveProfile(legacyImportedProfile());
    const service = new ProfileService(repos, fakeGroq(() => '{}'), tmpDir);
    const report = service.reprocessStoredResumeOnce();
    expect(report?.sections.find((s) => s.section === 'experiences')?.after).toBe(7);

    // Simulate the user deleting an item afterwards; the one-time upgrade must not re-add it.
    const p = repos.getProfile();
    repos.saveProfile({ projects: p.projects.slice(1) });

    db.close();
    db = new SqliteDatabase(dbPath);
    await db.open();
    repos = new AppRepositories(db, new SecretStore(tmpDir, false));
    const again = new ProfileService(repos, fakeGroq(() => '{}'), tmpDir).reprocessStoredResumeOnce();
    expect(again).toBeNull();
    const reloaded = repos.getProfile();
    expect(reloaded.experiences).toHaveLength(7);
    expect(reloaded.projects).toHaveLength(5);
    expect(reloaded.languages.map((l) => l.language)).toEqual(['Português', 'Inglês', 'Espanhol']);
  });

  it('recovered data reaches the profile screen intact, survives "Salvar" and an app restart', async () => {
    const service = new ProfileService(repos, fakeGroq(() => '{}'), tmpDir);
    const imported = (await service.importResumeFile(FIXTURE_PATH)).profile;

    // Restart #1: the screen loads the profile from a freshly opened DB (PROFILE_GET).
    db.close();
    db = new SqliteDatabase(dbPath);
    await db.open();
    repos = new AppRepositories(db, new SecretStore(tmpDir, false));
    const onScreen = hydrateProfileForm(new ProfileService(repos, fakeGroq(() => '{}'), tmpDir).getProfile());
    expect(onScreen.profile.experiences).toHaveLength(7);
    expect(onScreen.profile.education).toHaveLength(1);
    expect(onScreen.profile.projects).toHaveLength(6);
    expect(onScreen.profile.languages).toHaveLength(3);
    expect(onScreen.drafts.certDraft.split('\n')).toHaveLength(2);
    for (const p of onScreen.profile.projects) {
      expect(onScreen.drafts.projectTechDrafts[p.id]).toBe(p.technologies.join(', '));
    }

    // The user clicks "Salvar" without changing anything: same payload path as PROFILE_SAVE.
    const payload = SaveProfileSchema.parse(buildProfileSavePayload(onScreen.profile, onScreen.drafts));
    new ProfileService(repos, fakeGroq(() => '{}'), tmpDir).saveProfile(payload);

    // Restart #2: everything is still there, unchanged.
    db.close();
    db = new SqliteDatabase(dbPath);
    await db.open();
    repos = new AppRepositories(db, new SecretStore(tmpDir, false));
    const after = repos.getProfile();
    const pick = (p: ProfessionalProfile) => ({
      experiences: p.experiences.map(({ company, role, startDate, endDate, current, description }) => ({ company, role, startDate, endDate, current, description })),
      education: p.education.map(({ institution, degree, field }) => ({ institution, degree, field })),
      projects: p.projects.map(({ name, subtitle, description, technologies }) => ({ name, subtitle, description, technologies })),
      languages: p.languages,
      certifications: p.certifications,
      skills: p.skills,
    });
    expect(pick(after)).toEqual(pick(imported));
    expect(after.experiences.map((e) => e.id)).toEqual(imported.experiences.map((e) => e.id));
  });

  it('report notes are written with correct Portuguese accents', () => {
    const parsed = parseResumeSections(RESUME_TEXT);
    const { report } = mergeResumeIntoProfile(createEmptyProfile(), toExtraction(parsed), {
      recovered: { experiences: 2 },
      aiFailedSections: ['projects'],
    });
    const notes = report.sections.map((s) => s.note).join(' ');
    expect(notes).toContain('recuperados do texto do currículo');
    expect(notes).toContain('IA indisponível para esta seção; itens extraídos pelo leitor local.');
    expect(notes).not.toMatch(/Ã|Â|â€/);
  });

  it('no source file contains broken (mojibake) accents', () => {
    const root = path.resolve(__dirname, '..', '..', 'src');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(entry.name)) {
          const text = fs.readFileSync(full, 'utf8');
          if (/Ã[\u0080-\u00BF]|â€|\uFFFD/.test(text) || text.charCodeAt(0) === 0xfeff) offenders.push(path.relative(root, full));
        }
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });

  it('reports a section as incomplete when it exists in the resume but nothing was recognized', () => {
    const text = `${RESUME_TEXT}\n`.replace(
      /FORMAÇÃO ACADÊMICA\n[^\n]+\n/,
      'FORMAÇÃO ACADÊMICA\n????\n'
    );
    const parsed = parseResumeSections(text);
    const { report } = mergeResumeIntoProfile(createEmptyProfile(), toExtraction(parsed), {
      sectionLines: { education: parsed.sections.education?.length ?? 0 },
    });
    // "????" is not recognized as a course/institution.
    expect(parsed.education).toHaveLength(0);
    expect(report.incompleteSections).toEqual(['Formação acadêmica']);
    expect(report.sections.find((s) => s.section === 'education')?.note).toContain('Revise');
  });
});
