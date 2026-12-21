import crypto from 'node:crypto';
import type {
  EducationItem,
  ExperienceItem,
  LanguageItem,
  ProfessionalProfile,
  ProjectItem,
  ResumeImportReport,
  ResumeSectionId,
  ResumeSectionReport,
} from '../../shared/types';
import {
  canonicalLanguageName,
  normalizeForCompare,
  RESUME_SECTION_LABELS,
  toHttpUrl,
  type ParsedEducation,
  type ParsedExperience,
  type ParsedProject,
  type ParsedResumeSections,
} from './resumeSectionParser';

/**
 * Merges structured resume data into the saved profile WITHOUT losing manual edits:
 * - list items are matched (company+role, institution+course, project name, language...)
 *   and only empty fields are filled; nothing typed by the user is overwritten;
 * - unmatched manual items are kept (appended after the resume-ordered items);
 * - re-running the import is idempotent (no duplicates).
 */

export const PROFILE_LIMITS = {
  skills: 100,
  certifications: 50,
  experiences: 50,
  education: 30,
  projects: 50,
  languages: 30,
  experienceSkills: 40,
  projectTechnologies: 40,
} as const;

export type ResumeExtraction = Omit<ParsedResumeSections, 'sections'> & {
  seniority?: ProfessionalProfile['seniority'];
  yearsOfExperience?: number;
  desiredRoles?: string[];
};

// ---------------------------------------------------------------------------
// Similarity helpers
// ---------------------------------------------------------------------------

function norm(text: string | undefined | null): string {
  return normalizeForCompare(text ?? '');
}

function tokenSet(text: string): Set<string> {
  return new Set(norm(text).split(' ').filter((t) => t.length > 1));
}

export function similarText(a: string, b: string): boolean {
  const na = norm(a);
  const nb = norm(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.length >= 4 && nb.length >= 4 && (na.includes(nb) || nb.includes(na))) return true;
  const ta = tokenSet(a);
  const tb = tokenSet(b);
  if (ta.size === 0 || tb.size === 0) return false;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / Math.min(ta.size, tb.size) >= 0.75 && inter >= Math.min(2, Math.min(ta.size, tb.size));
}

function sameMonth(a: string, b: string): boolean {
  const na = (a ?? '').trim().slice(0, 7);
  const nb = (b ?? '').trim().slice(0, 7);
  return Boolean(na) && na === nb;
}

export function sameExperience(
  a: Pick<ExperienceItem, 'company' | 'role' | 'startDate'>,
  b: Pick<ExperienceItem, 'company' | 'role' | 'startDate'>
): boolean {
  const hasCompanyA = Boolean(norm(a.company));
  const hasCompanyB = Boolean(norm(b.company));
  const roleMatch = similarText(a.role, b.role);
  if (hasCompanyA && hasCompanyB) {
    if (!similarText(a.company, b.company)) return false;
    return roleMatch || !norm(a.role) || !norm(b.role) || sameMonth(a.startDate, b.startDate);
  }
  if (!roleMatch) return false;
  return sameMonth(a.startDate, b.startDate) || !a.startDate || !b.startDate;
}

export function sameEducation(
  a: Pick<EducationItem, 'institution' | 'field' | 'degree'>,
  b: Pick<EducationItem, 'institution' | 'field' | 'degree'>
): boolean {
  const courseA = `${a.degree} ${a.field}`;
  const courseB = `${b.degree} ${b.field}`;
  const instMatch = similarText(a.institution, b.institution);
  const courseMatch = similarText(a.field, b.field) || similarText(courseA, courseB);
  if (norm(a.institution) && norm(b.institution)) {
    return instMatch && (courseMatch || !norm(courseA) || !norm(courseB));
  }
  return courseMatch;
}

export function sameProject(a: Pick<ProjectItem, 'name'>, b: Pick<ProjectItem, 'name'>): boolean {
  const na = norm(a.name);
  const nb = norm(b.name);
  return Boolean(na) && na === nb;
}

function sameNormalized(a: string, b: string): boolean {
  const na = norm(a);
  return Boolean(na) && na === norm(b);
}

function isEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return value.trim() === '';
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

function uniqueStrings(items: string[], limit: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const item = (raw ?? '').trim();
    const key = norm(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

/** Keeps every non-empty field of `base`; fills only empty ones from `incoming`. */
function fillEmpty<T extends object>(base: T, incoming: Partial<T>): T {
  const out = { ...base } as Record<string, unknown>;
  for (const [key, value] of Object.entries(incoming)) {
    if (key === 'id') continue;
    if (isEmptyValue(out[key]) && !isEmptyValue(value)) out[key] = value;
  }
  return out as T;
}

function mergeExperienceFields<T extends ParsedExperience>(base: T, incoming: ParsedExperience): T {
  const filled = fillEmpty<T>(base, incoming as Partial<T>);
  return {
    ...filled,
    current: base.current || (incoming.current && !base.endDate),
    skills: uniqueStrings([...base.skills, ...incoming.skills], PROFILE_LIMITS.experienceSkills),
  };
}

function mergeProjectFields<T extends ParsedProject>(base: T, incoming: ParsedProject): T {
  const filled = fillEmpty<T>(base, incoming as Partial<T>);
  return {
    ...filled,
    technologies: uniqueStrings(
      [...base.technologies, ...incoming.technologies],
      PROFILE_LIMITS.projectTechnologies
    ),
  };
}

/**
 * Generic ordered list merge. Returns items in `incoming` order (matched items keep the
 * existing record with gaps filled), followed by unmatched `existing` items.
 */
function mergeList<E extends I, I>(
  existing: E[],
  incoming: I[],
  same: (a: I, b: I) => boolean,
  merge: (base: E, inc: I) => E,
  create: (inc: I) => E,
  limit: number
): { items: E[]; matched: number; added: number } {
  const used = new Set<number>();
  const out: E[] = [];
  let matched = 0;
  let added = 0;
  for (const inc of incoming) {
    const dupIdx = out.findIndex((o) => same(o, inc));
    if (dupIdx >= 0) {
      out[dupIdx] = merge(out[dupIdx], inc);
      continue;
    }
    const idx = existing.findIndex((e, i) => !used.has(i) && same(e, inc));
    if (idx >= 0) {
      used.add(idx);
      out.push(merge(existing[idx], inc));
      matched++;
    } else {
      out.push(create(inc));
      added++;
    }
  }
  existing.forEach((e, i) => {
    if (!used.has(i)) out.push(e);
  });
  return { items: out.slice(0, limit), matched, added };
}

// ---------------------------------------------------------------------------
// Combine deterministic parse with AI output (recovering omitted items)
// ---------------------------------------------------------------------------

export interface CombineResult {
  combined: ResumeExtraction;
  /** Items found by the local parser that the AI omitted, per section. */
  recovered: Record<ResumeSectionId, number>;
}

function emptyCounts(): Record<ResumeSectionId, number> {
  return { experiences: 0, education: 0, projects: 0, languages: 0, certifications: 0, skills: 0 };
}

/**
 * Deterministic items are the backbone (verbatim, in resume order). AI items fill empty
 * fields of matched items and add anything the parser missed. Items the AI omitted are
 * kept from the parser and counted as "recovered".
 */
export function combineExtractions(
  det: ResumeExtraction,
  ai: Partial<ResumeExtraction> | null,
  aiSections: Partial<Record<ResumeSectionId, boolean>> = {}
): CombineResult {
  const recovered = emptyCounts();
  if (!ai) return { combined: det, recovered };

  const countRecovered = <T>(section: ResumeSectionId, detItems: T[], aiItems: T[], same: (a: T, b: T) => boolean) => {
    if (!aiSections[section]) return;
    recovered[section] = detItems.filter((d) => !aiItems.some((a) => same(d, a))).length;
  };

  const aiExperiences = ai.experiences ?? [];
  const aiEducation = ai.education ?? [];
  const aiProjects = ai.projects ?? [];
  const aiLanguages = ai.languages ?? [];
  const aiCerts = ai.certifications ?? [];
  const aiSkills = ai.skills ?? [];

  countRecovered('experiences', det.experiences, aiExperiences, sameExperience);
  countRecovered('education', det.education, aiEducation, sameEducation);
  countRecovered('projects', det.projects, aiProjects, sameProject);
  countRecovered('languages', det.languages, aiLanguages, (a, b) =>
    sameNormalized(canonicalLanguageName(a.language), canonicalLanguageName(b.language))
  );
  countRecovered('certifications', det.certifications, aiCerts, sameNormalized);

  const experiences = mergeList<ParsedExperience, ParsedExperience>(
    det.experiences,
    aiExperiences,
    sameExperience,
    mergeExperienceFields,
    (x) => x,
    PROFILE_LIMITS.experiences
  ).items;
  // mergeList puts AI order first; restore resume (parser) order when the parser found items.
  const orderedExperiences = det.experiences.length > 0 ? reorderLike(experiences, det.experiences, sameExperience) : experiences;

  const education = reorderLike(
    mergeList<ParsedEducation, ParsedEducation>(det.education, aiEducation, sameEducation, (b, i) => fillEmpty(b, i), (x) => x, PROFILE_LIMITS.education).items,
    det.education,
    sameEducation
  );
  const projects = reorderLike(
    mergeList<ParsedProject, ParsedProject>(det.projects, aiProjects, sameProject, mergeProjectFields, (x) => x, PROFILE_LIMITS.projects).items,
    det.projects,
    sameProject
  );

  const languages = mergeLanguages(det.languages, aiLanguages, false);

  const combined: ResumeExtraction = {
    header: {
      fullName: ai.header?.fullName || det.header.fullName,
      headline: ai.header?.headline || det.header.headline,
      email: det.header.email || ai.header?.email || '',
      phone: det.header.phone || ai.header?.phone || '',
      location: ai.header?.location || det.header.location,
      linkedinUrl: det.header.linkedinUrl || toHttpUrl(ai.header?.linkedinUrl ?? ''),
      githubUrl: det.header.githubUrl || toHttpUrl(ai.header?.githubUrl ?? ''),
      portfolioUrl: det.header.portfolioUrl || toHttpUrl(ai.header?.portfolioUrl ?? ''),
    },
    summary: det.summary || ai.summary || '',
    skills: uniqueStrings([...det.skills, ...aiSkills], PROFILE_LIMITS.skills),
    experiences: orderedExperiences,
    projects,
    education,
    certifications: uniqueStrings([...det.certifications, ...aiCerts], PROFILE_LIMITS.certifications),
    languages,
    seniority: ai.seniority,
    yearsOfExperience: ai.yearsOfExperience,
    desiredRoles: ai.desiredRoles,
  };
  return { combined, recovered };
}

/** Orders `items` following `reference` order; items not in the reference go last. */
function reorderLike<T>(items: T[], reference: T[], same: (a: T, b: T) => boolean): T[] {
  const rest = [...items];
  const out: T[] = [];
  for (const ref of reference) {
    const idx = rest.findIndex((i) => same(i, ref));
    if (idx >= 0) out.push(...rest.splice(idx, 1));
  }
  return [...out, ...rest];
}

function mergeLanguages(existing: LanguageItem[], incoming: LanguageItem[], keepExistingLevel: boolean): LanguageItem[] {
  const out: LanguageItem[] = existing.map((l) => ({ ...l }));
  for (const inc of incoming) {
    const name = canonicalLanguageName(inc.language);
    if (!name.trim()) continue;
    const idx = out.findIndex((l) => sameNormalized(canonicalLanguageName(l.language), name));
    if (idx >= 0) {
      if (!keepExistingLevel && !out[idx].level) out[idx].level = inc.level;
      continue;
    }
    out.push({ language: name, level: inc.level });
  }
  return out.slice(0, PROFILE_LIMITS.languages);
}

// ---------------------------------------------------------------------------
// Merge into the saved profile
// ---------------------------------------------------------------------------

export interface MergeOptions {
  recovered?: Partial<Record<ResumeSectionId, number>>;
  /** Raw lines found under each detected resume heading (to flag unrecognized sections). */
  sectionLines?: Partial<Record<ResumeSectionId, number>>;
  /** Sections whose AI structuring failed (parser result used alone). */
  aiFailedSections?: ResumeSectionId[];
  usedAi?: boolean;
  modelUsed?: string;
  aiErrors?: string[];
  idFactory?: (prefix: string) => string;
}

export interface MergeResult {
  patch: Partial<ProfessionalProfile>;
  report: ResumeImportReport;
}

function normalizeStoredUrl(value: string): string {
  if (!value) return value;
  return toHttpUrl(value) || value;
}

export function mergeResumeIntoProfile(
  current: ProfessionalProfile,
  extraction: ResumeExtraction,
  options: MergeOptions = {}
): MergeResult {
  const makeId = options.idFactory ?? ((prefix: string) => `${prefix}-${crypto.randomUUID()}`);
  const currentProjects = current.projects ?? [];

  const experiences = mergeList<ExperienceItem, ParsedExperience>(
    current.experiences,
    extraction.experiences,
    sameExperience,
    (base, inc) => mergeExperienceFields(base, inc),
    (inc) => ({ id: makeId('exp'), ...inc, skills: inc.skills.slice(0, PROFILE_LIMITS.experienceSkills) }),
    PROFILE_LIMITS.experiences
  );
  const education = mergeList<EducationItem, ParsedEducation>(
    current.education,
    extraction.education,
    sameEducation,
    (base, inc) => fillEmpty(base, inc),
    (inc) => ({ id: makeId('edu'), ...inc }),
    PROFILE_LIMITS.education
  );
  const projects = mergeList<ProjectItem, ParsedProject>(
    currentProjects,
    extraction.projects,
    sameProject,
    (base, inc) => mergeProjectFields(base, inc),
    (inc) => ({ id: makeId('proj'), ...inc, technologies: inc.technologies.slice(0, PROFILE_LIMITS.projectTechnologies) }),
    PROFILE_LIMITS.projects
  );
  const languages = mergeLanguages(current.languages, extraction.languages, true);
  const certifications = uniqueStrings([...current.certifications, ...extraction.certifications], PROFILE_LIMITS.certifications);
  const skills = uniqueStrings([...current.skills, ...extraction.skills], PROFILE_LIMITS.skills);

  const h = extraction.header;
  const patch: Partial<ProfessionalProfile> = {
    fullName: current.fullName || h.fullName,
    email: current.email || h.email,
    phone: current.phone || h.phone,
    location: current.location || h.location,
    linkedinUrl: normalizeStoredUrl(current.linkedinUrl) || h.linkedinUrl,
    githubUrl: normalizeStoredUrl(current.githubUrl) || h.githubUrl,
    portfolioUrl: normalizeStoredUrl(current.portfolioUrl) || h.portfolioUrl,
    headline: current.headline || h.headline,
    summary: current.summary || extraction.summary,
    // AI seniority replaces only "unknown" or the untouched default ("mid" with 0 years).
    seniority:
      extraction.seniority &&
      extraction.seniority !== 'unknown' &&
      (current.seniority === 'unknown' || (current.seniority === 'mid' && !current.yearsOfExperience))
        ? extraction.seniority
        : current.seniority,
    yearsOfExperience: current.yearsOfExperience || extraction.yearsOfExperience || 0,
    desiredRoles:
      current.desiredRoles.length > 0
        ? current.desiredRoles
        : uniqueStrings(extraction.desiredRoles ?? [], 50),
    skills,
    certifications,
    languages,
    experiences: experiences.items,
    education: education.items,
    projects: projects.items,
  };

  const sectionData: Array<{
    section: ResumeSectionId;
    found: number;
    before: number;
    after: number;
    missing: number;
  }> = [
    {
      section: 'experiences',
      found: extraction.experiences.length,
      before: current.experiences.length,
      after: experiences.items.length,
      missing: extraction.experiences.filter((e) => !experiences.items.some((x) => sameExperience(x, e))).length,
    },
    {
      section: 'education',
      found: extraction.education.length,
      before: current.education.length,
      after: education.items.length,
      missing: extraction.education.filter((e) => !education.items.some((x) => sameEducation(x, e))).length,
    },
    {
      section: 'projects',
      found: extraction.projects.length,
      before: currentProjects.length,
      after: projects.items.length,
      missing: extraction.projects.filter((p) => !projects.items.some((x) => sameProject(x, p))).length,
    },
    {
      section: 'languages',
      found: extraction.languages.length,
      before: current.languages.length,
      after: languages.length,
      missing: extraction.languages.filter(
        (l) => !languages.some((x) => sameNormalized(canonicalLanguageName(x.language), canonicalLanguageName(l.language)))
      ).length,
    },
    {
      section: 'certifications',
      found: extraction.certifications.length,
      before: current.certifications.length,
      after: certifications.length,
      missing: extraction.certifications.filter((c) => !certifications.some((x) => sameNormalized(x, c))).length,
    },
    {
      section: 'skills',
      found: extraction.skills.length,
      before: current.skills.length,
      after: skills.length,
      missing: extraction.skills.filter((s) => !skills.some((x) => sameNormalized(x, s))).length,
    },
  ];

  const aiFailed = new Set(options.aiFailedSections ?? []);
  const sections: ResumeSectionReport[] = sectionData.map((d) => {
    const recoveredByParser = options.recovered?.[d.section] ?? 0;
    const lines = options.sectionLines?.[d.section] ?? 0;
    const notes: string[] = [];
    let complete = d.missing === 0;
    if (d.missing > 0) {
      notes.push(`${d.missing} item(ns) não couberam no limite do perfil.`);
    }
    if (d.found === 0 && lines > 0) {
      complete = false;
      notes.push('Seção encontrada no currículo, mas nenhum item foi reconhecido. Revise e preencha manualmente.');
    }
    if (recoveredByParser > 0) {
      notes.push(`${recoveredByParser} item(ns) omitido(s) pela IA foram recuperados do texto do currículo.`);
    }
    if (aiFailed.has(d.section) && d.found > 0) {
      notes.push('IA indisponível para esta seção; itens extraídos pelo leitor local.');
    }
    return {
      section: d.section,
      label: RESUME_SECTION_LABELS[d.section],
      foundInResume: d.found,
      before: d.before,
      after: d.after,
      recoveredByParser,
      complete,
      note: notes.join(' '),
    };
  });

  return {
    patch,
    report: {
      sections,
      usedAi: Boolean(options.usedAi),
      modelUsed: options.modelUsed ?? '',
      aiErrors: options.aiErrors ?? [],
      incompleteSections: sections.filter((s) => !s.complete).map((s) => s.label),
    },
  };
}

/** Counts raw lines under each list-section heading (used to detect unrecognized sections). */
export function sectionLineCounts(parsed: ParsedResumeSections): Partial<Record<ResumeSectionId, number>> {
  return {
    experiences: parsed.sections.experiences?.length ?? 0,
    education: parsed.sections.education?.length ?? 0,
    projects: parsed.sections.projects?.length ?? 0,
    languages: parsed.sections.languages?.length ?? 0,
    certifications: parsed.sections.certifications?.length ?? 0,
    skills: parsed.sections.skills?.length ?? 0,
  };
}

export function toExtraction(parsed: ParsedResumeSections): ResumeExtraction {
  const { sections: _sections, ...rest } = parsed;
  return rest;
}
