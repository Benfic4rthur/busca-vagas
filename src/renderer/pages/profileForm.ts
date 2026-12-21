import type {
  EducationItem,
  ExperienceItem,
  LanguageItem,
  ProfessionalProfile,
  ProjectItem,
  ResumeImportReport,
} from '../../shared/types';

/**
 * Pure helpers of the profile form (no React, no IPC), shared by ProfilePage and the tests.
 * They define exactly how a stored profile becomes editable drafts and how the drafts
 * become the save payload, so the round trip "import -> screen -> save" is testable.
 */

export type CsvFieldKey =
  | 'skills'
  | 'desiredRoles'
  | 'desiredLocations'
  | 'targetCompanies'
  | 'excludedCompanies'
  | 'mandatoryKeywords'
  | 'excludedKeywords';

export const CSV_FIELDS: CsvFieldKey[] = [
  'skills',
  'desiredRoles',
  'desiredLocations',
  'targetCompanies',
  'excludedCompanies',
  'mandatoryKeywords',
  'excludedKeywords',
];

export function parseCsvList(text: string): string[] {
  return Array.from(
    new Set(
      text
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    )
  );
}

/** One item per line (certifications often contain commas, e.g. "React, Node.js | Udemy"). */
export function parseLineList(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const item = raw.trim();
    const key = item.toLowerCase();
    if (!item || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/** "linkedin.com/in/x" -> "https://linkedin.com/in/x" (the save schema requires http/https). */
export function withHttps(value: string): string {
  const v = value.trim();
  if (!v || /^https?:\/\//i.test(v)) return v;
  if (/^[\w.-]+\.[a-z]{2,}(\/\S*)?$/i.test(v)) return `https://${v}`;
  return v;
}

export function buildCsvDrafts(profile: ProfessionalProfile): Record<CsvFieldKey, string> {
  return {
    skills: profile.skills.join(', '),
    desiredRoles: profile.desiredRoles.join(', '),
    desiredLocations: profile.desiredLocations.join(', '),
    targetCompanies: profile.targetCompanies.join(', '),
    excludedCompanies: profile.excludedCompanies.join(', '),
    mandatoryKeywords: profile.mandatoryKeywords.join(', '),
    excludedKeywords: profile.excludedKeywords.join(', '),
  };
}

export function buildExpSkillDrafts(experiences: ExperienceItem[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const exp of experiences) {
    out[exp.id] = exp.skills.join(', ');
  }
  return out;
}

export function buildProjectTechDrafts(projects: ProjectItem[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of projects) {
    out[p.id] = p.technologies.join(', ');
  }
  return out;
}

export interface ProfileFormDrafts {
  csvDrafts: Record<CsvFieldKey, string>;
  expSkillDrafts: Record<string, string>;
  projectTechDrafts: Record<string, string>;
  certDraft: string;
}

/** Stored profile -> what the screen shows (profile + text drafts). */
export function hydrateProfileForm(raw: ProfessionalProfile): {
  profile: ProfessionalProfile;
  drafts: ProfileFormDrafts;
} {
  const profile: ProfessionalProfile = {
    ...raw,
    experiences: raw.experiences ?? [],
    education: raw.education ?? [],
    languages: raw.languages ?? [],
    projects: raw.projects ?? [],
    certifications: raw.certifications ?? [],
  };
  return {
    profile,
    drafts: {
      csvDrafts: buildCsvDrafts(profile),
      expSkillDrafts: buildExpSkillDrafts(profile.experiences),
      projectTechDrafts: buildProjectTechDrafts(profile.projects),
      certDraft: profile.certifications.join('\n'),
    },
  };
}

/** Screen state -> strict allowlist payload for PROFILE_SAVE (never sends resume paths/metadata). */
export function buildProfileSavePayload(profile: ProfessionalProfile, drafts: ProfileFormDrafts) {
  // Flush all pending CSV text drafts on save (never drop typed text)
  const flushedLists: Partial<Record<CsvFieldKey, string[]>> = {};
  for (const key of CSV_FIELDS) {
    flushedLists[key] = parseCsvList(drafts.csvDrafts[key]);
  }

  const experiences: ExperienceItem[] = profile.experiences
    .map((exp) => ({
      ...exp,
      company: exp.company.trim(),
      role: exp.role.trim(),
      startDate: exp.startDate.trim(),
      endDate: exp.current ? '' : exp.endDate.trim(),
      description: exp.description.trim(),
      skills: parseCsvList(drafts.expSkillDrafts[exp.id] ?? exp.skills.join(', ')),
    }))
    .filter((exp) => exp.company || exp.role || exp.description);

  const education: EducationItem[] = profile.education
    .map((ed) => ({
      ...ed,
      institution: ed.institution.trim(),
      degree: ed.degree.trim(),
      field: ed.field.trim(),
      startDate: ed.startDate.trim(),
      endDate: ed.endDate.trim(),
    }))
    .filter((ed) => ed.institution || ed.degree || ed.field);

  const languages: LanguageItem[] = profile.languages
    .map((l) => ({ language: l.language.trim(), level: l.level }))
    .filter((l) => l.language.length > 0);

  const projects: ProjectItem[] = profile.projects
    .map((p) => ({
      ...p,
      name: p.name.trim(),
      subtitle: p.subtitle.trim(),
      description: p.description.trim(),
      url: withHttps(p.url),
      technologies: parseCsvList(drafts.projectTechDrafts[p.id] ?? p.technologies.join(', ')),
    }))
    .filter((p) => p.name || p.description);

  return {
    fullName: profile.fullName.trim(),
    email: profile.email.trim(),
    phone: profile.phone.trim(),
    location: profile.location.trim(),
    linkedinUrl: withHttps(profile.linkedinUrl),
    portfolioUrl: withHttps(profile.portfolioUrl),
    githubUrl: withHttps(profile.githubUrl),
    headline: profile.headline.trim(),
    summary: profile.summary.trim(),
    seniority: profile.seniority,
    yearsOfExperience: Number(profile.yearsOfExperience) || 0,
    skills: flushedLists.skills ?? profile.skills,
    experiences,
    education,
    languages,
    projects,
    certifications: parseLineList(drafts.certDraft),
    desiredRoles: flushedLists.desiredRoles ?? profile.desiredRoles,
    desiredSalaryMin: profile.desiredSalaryMin,
    desiredSalaryCurrency: profile.desiredSalaryCurrency,
    desiredLocations: flushedLists.desiredLocations ?? profile.desiredLocations,
    workModes: profile.workModes,
    contractTypes: profile.contractTypes,
    availability: profile.availability.trim(),
    targetCompanies: flushedLists.targetCompanies ?? profile.targetCompanies,
    excludedCompanies: flushedLists.excludedCompanies ?? profile.excludedCompanies,
    excludedKeywords: flushedLists.excludedKeywords ?? profile.excludedKeywords,
    mandatoryKeywords: flushedLists.mandatoryKeywords ?? profile.mandatoryKeywords,
  };
}

export function describeImportReport(report: ResumeImportReport | undefined): string {
  if (!report) return '';
  const counts = report.sections
    .filter((s) => s.section !== 'skills')
    .map((s) => `${s.label}: ${s.after}`)
    .join(' · ');
  const recovered = report.sections.reduce((acc, s) => acc + s.recoveredByParser, 0);
  const parts = [counts];
  if (recovered > 0) parts.push(`${recovered} item(ns) omitido(s) pela IA foram recuperados do texto do currículo.`);
  if (report.incompleteSections.length > 0) {
    parts.push(`Atenção, seções incompletas: ${report.incompleteSections.join(', ')}. Revise e complete manualmente.`);
  }
  if (report.aiErrors.length > 0 && !report.usedAi) {
    parts.push('IA indisponível no momento; os dados foram extraídos pelo leitor local do currículo.');
  }
  return parts.join(' ');
}
