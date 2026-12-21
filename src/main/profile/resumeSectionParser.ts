import type {
  EducationItem,
  ExperienceItem,
  LanguageItem,
  ProjectItem,
  ResumeSectionId,
} from '../../shared/types';

/**
 * Deterministic, local (zero-token) resume parser organized by section.
 *
 * It splits the extracted resume text into its sections (experience, projects, education,
 * certifications, languages, skills...) and parses each one with layout-tolerant heuristics.
 * The result is used both as the immediate import result and as the reference count used to
 * verify (and complete) the AI structuring, so items omitted by the AI are recovered.
 */

export type ResumeSectionKey =
  | 'header'
  | 'summary'
  | 'skills'
  | 'experiences'
  | 'projects'
  | 'education'
  | 'certifications'
  | 'languages'
  | 'other';

export type ParsedExperience = Omit<ExperienceItem, 'id'>;
export type ParsedEducation = Omit<EducationItem, 'id'>;
export type ParsedProject = Omit<ProjectItem, 'id'>;

export interface ParsedResumeSections {
  sections: Partial<Record<ResumeSectionKey, string[]>>;
  header: {
    fullName: string;
    headline: string;
    email: string;
    phone: string;
    location: string;
    linkedinUrl: string;
    githubUrl: string;
    portfolioUrl: string;
  };
  summary: string;
  skills: string[];
  experiences: ParsedExperience[];
  projects: ParsedProject[];
  education: ParsedEducation[];
  certifications: string[];
  languages: LanguageItem[];
}

const HEADINGS: Record<Exclude<ResumeSectionKey, 'header'>, string[]> = {
  summary: [
    'resumo', 'resumo profissional', 'perfil', 'perfil profissional', 'sobre', 'sobre mim',
    'objetivo', 'objetivo profissional', 'apresentacao', 'summary', 'professional summary',
    'profile', 'about', 'about me', 'objective',
  ],
  skills: [
    'habilidades', 'habilidades tecnicas', 'competencias', 'competencias tecnicas',
    'conhecimentos', 'conhecimentos tecnicos', 'tecnologias', 'stack', 'stack tecnica',
    'hard skills', 'skills', 'technical skills', 'tech stack', 'ferramentas e tecnologias',
  ],
  experiences: [
    'experiencia', 'experiencias', 'experiencia profissional', 'experiencias profissionais',
    'historico profissional', 'trajetoria profissional', 'atuacao profissional',
    'experience', 'work experience', 'professional experience', 'employment history',
    'employment', 'work history',
  ],
  projects: [
    'projetos', 'projetos selecionados', 'projetos pessoais', 'principais projetos',
    'projetos relevantes', 'projetos destacados', 'portfolio de projetos', 'projects',
    'selected projects', 'personal projects', 'side projects', 'key projects',
  ],
  education: [
    'formacao', 'formacao academica', 'educacao', 'escolaridade', 'formacao escolar',
    'graduacao', 'education', 'academic background', 'academic education',
  ],
  certifications: [
    'certificacoes', 'certificacoes e cursos', 'cursos e certificacoes', 'certificados',
    'cursos', 'cursos complementares', 'cursos e certificados', 'formacao complementar',
    'qualificacoes', 'certifications', 'courses', 'certificates', 'licenses and certifications',
    'licenses & certifications', 'certifications and courses',
  ],
  languages: ['idiomas', 'linguas', 'idioma', 'languages', 'language'],
  other: [
    'referencias', 'informacoes adicionais', 'atividades', 'voluntariado', 'premios',
    'publicacoes', 'interesses', 'references', 'additional information', 'awards',
    'volunteering', 'interests', 'publications',
  ],
};

export function normalizeForCompare(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9#+]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function detectHeading(line: string): Exclude<ResumeSectionKey, 'header'> | null {
  const trimmed = line.trim().replace(/[:：]\s*$/, '');
  if (trimmed.length === 0 || trimmed.length > 48) return null;
  if (/[|@]/.test(trimmed) || /\d{4}/.test(trimmed)) return null;
  const norm = normalizeForCompare(trimmed);
  for (const [key, names] of Object.entries(HEADINGS) as Array<
    [Exclude<ResumeSectionKey, 'header'>, string[]]
  >) {
    if (names.includes(norm)) return key;
  }
  return null;
}

/** Splits the resume into sections keyed by their detected heading. */
export function splitResumeSections(rawText: string): Partial<Record<ResumeSectionKey, string[]>> {
  const sections: Partial<Record<ResumeSectionKey, string[]>> = { header: [] };
  let current: ResumeSectionKey = 'header';
  for (const rawLine of rawText.replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.replace(/\s+/g, ' ').trim();
    if (!line) continue;
    const heading = detectHeading(line);
    if (heading) {
      current = heading;
      sections[current] = sections[current] ?? [];
      continue;
    }
    (sections[current] = sections[current] ?? []).push(line);
  }
  return sections;
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

const MONTHS: Record<string, string> = {
  jan: '01', janeiro: '01', january: '01',
  fev: '02', fevereiro: '02', feb: '02', february: '02',
  mar: '03', marco: '03', march: '03',
  abr: '04', abril: '04', apr: '04', april: '04',
  mai: '05', maio: '05', may: '05',
  jun: '06', junho: '06', june: '06',
  jul: '07', julho: '07', july: '07',
  ago: '08', agosto: '08', aug: '08', august: '08',
  set: '09', setembro: '09', sep: '09', sept: '09', september: '09',
  out: '10', outubro: '10', oct: '10', october: '10',
  nov: '11', novembro: '11', november: '11',
  dez: '12', dezembro: '12', dec: '12', december: '12',
};

const MONTH_NAMES =
  'janeiro|january|jan|fevereiro|february|fev|feb|mar[cç]o|march|mar|abril|april|abr|apr|maio|may|mai|junho|june|jun|julho|july|jul|agosto|august|ago|aug|setembro|september|sept|set|sep|outubro|october|out|oct|novembro|november|nov|dezembro|december|dez|dec';
const DATE_TOKEN = `(?:\\d{1,2}\\s*/\\s*\\d{4}|\\d{4}\\s*-\\s*\\d{1,2}(?!\\d)|\\b(?:${MONTH_NAMES})\\b\\.?\\s*(?:de\\s*)?/?\\s*\\d{4}|\\b\\d{4}\\b)`;
const CURRENT_TOKEN = '(?:atual(?:mente)?|presente|o momento|hoje|em andamento|current(?:ly)?|present|now|today)';
const DATE_RANGE_RE = new RegExp(
  `(${DATE_TOKEN})\\s*(?:-|–|—|a|até|ate|to|~)\\s*(${DATE_TOKEN}|${CURRENT_TOKEN})`,
  'i'
);
const CURRENT_RE = new RegExp(`^${CURRENT_TOKEN}$`, 'i');

/** Normalizes "03/2024", "mar 2024", "2024-03", "2024" to "YYYY-MM" (or "YYYY"). */
export function normalizeResumeDate(token: string): string {
  const t = token.trim();
  let m = t.match(/^(\d{1,2})\s*\/\s*(\d{4})$/);
  if (m) return `${m[2]}-${m[1].padStart(2, '0')}`;
  m = t.match(/^(\d{4})\s*-\s*(\d{1,2})$/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}`;
  m = t.match(/^([A-Za-zÀ-ÿ]{3,9})\.?\s*(?:de\s*)?\/?\s*(\d{4})$/);
  if (m) {
    const month = MONTHS[normalizeForCompare(m[1])];
    return month ? `${m[2]}-${month}` : m[2];
  }
  m = t.match(/^(\d{4})$/);
  if (m) return m[1];
  return t;
}

function parseDateRange(text: string): { start: string; end: string; current: boolean; match: string } | null {
  const m = text.match(DATE_RANGE_RE);
  if (!m) return null;
  const endRaw = m[2].trim();
  const current = CURRENT_RE.test(endRaw);
  return {
    start: normalizeResumeDate(m[1]),
    end: current ? '' : normalizeResumeDate(endRaw),
    current,
    match: m[0],
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const BULLET_RE = /^(?:[-•●▪◦‣∙·*–—]|\d+[.)])\s+/;

function isBullet(line: string): boolean {
  return BULLET_RE.test(line);
}

function stripBullet(line: string): string {
  return line.replace(BULLET_RE, '').trim();
}

/** Joins a wrapped continuation line, fixing hyphenated line breaks. */
function joinWrapped(previous: string, next: string): string {
  if (/[A-Za-zÀ-ÿ]-$/.test(previous) && /^[a-zà-ÿ]/.test(next)) {
    return previous.slice(0, -1) + next;
  }
  return `${previous} ${next}`;
}

function splitPipes(line: string): string[] {
  return line
    .split(/\s*[|│]\s*/)
    .map((p) => p.trim())
    .filter(Boolean);
}

function splitList(text: string): string[] {
  return text
    .split(/\s*[,;•●|]\s*|\s+e\s+(?=[A-ZÀ-Ý])/)
    .map((s) => s.trim().replace(/\.$/, '').trim())
    .filter((s) => s.length > 0 && s.length <= 80);
}

function uniqueCaseInsensitive(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const key = normalizeForCompare(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function toHttpUrl(value: string): string {
  const v = value.trim().replace(/[.,;]+$/, '');
  if (!v) return '';
  if (/^https?:\/\//i.test(v)) return v;
  if (/^[\w.-]+\.[a-z]{2,}(\/\S*)?$/i.test(v)) return `https://${v}`;
  return '';
}

function looksLikeUrl(value: string): boolean {
  return /^https?:\/\//i.test(value) || /^(www\.)?[\w-]+(\.[\w-]+)+(\/\S*)?$/i.test(value.trim());
}

// ---------------------------------------------------------------------------
// Header & summary
// ---------------------------------------------------------------------------

function parseHeader(lines: string[]): ParsedResumeSections['header'] {
  const text = lines.join('\n');
  const header: ParsedResumeSections['header'] = {
    fullName: '',
    headline: '',
    email: text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/)?.[0] ?? '',
    phone: text.match(/(?:\+?55\s?)?\(?\d{2}\)?\s?9?\d{4}[-.\s]?\d{4}/)?.[0]?.trim() ?? '',
    location: '',
    linkedinUrl: '',
    githubUrl: '',
    portfolioUrl: '',
  };

  const linkedin = text.match(/(?:https?:\/\/)?(?:[a-z]{2,3}\.)?linkedin\.com\/in\/[^\s|,)]+/i)?.[0];
  if (linkedin) header.linkedinUrl = toHttpUrl(linkedin.replace(/\/$/, ''));
  const github = text.match(/(?:https?:\/\/)?(?:www\.)?github\.com\/[A-Za-z0-9_.-]+/i)?.[0];
  if (github) header.githubUrl = toHttpUrl(github);

  for (const line of lines) {
    const portfolio = line.match(/^(?:portf[oó]lio|site|website|web)\s*[:\-]\s*(\S+)/i);
    if (portfolio) header.portfolioUrl = toHttpUrl(portfolio[1]);
    for (const part of splitPipes(line)) {
      if (!header.location && /^[A-Za-zÀ-ÿ' .-]{2,40},\s*[A-Z]{2}(?:\s*[-,]\s*[A-Za-zÀ-ÿ ]+)?$/.test(part)) {
        header.location = part;
      }
    }
  }

  const plain = lines.filter(
    (l) => !/[@|:]/.test(l) && !/\d{4}/.test(l) && !looksLikeUrl(l) && l.length <= 80
  );
  if (plain[0] && plain[0].length >= 4 && plain[0].length <= 64 && !/curr[ií]culo|resume|\bcv\b/i.test(plain[0])) {
    header.fullName = plain[0];
  }
  if (plain[1] && plain[1].length <= 100) header.headline = plain[1];
  return header;
}

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

function parseSkills(lines: string[]): string[] {
  const groups: string[] = [];
  for (const line of lines) {
    const clean = stripBullet(line);
    const categoryMatch = clean.match(/^([^:,]{2,40}):\s*(.+)$/);
    if (categoryMatch) {
      groups.push(categoryMatch[2]);
    } else if (groups.length > 0 && (/,\s*$/.test(groups[groups.length - 1]) || !isBullet(line))) {
      groups[groups.length - 1] = `${groups[groups.length - 1].replace(/,\s*$/, '')}, ${clean}`;
    } else {
      groups.push(clean);
    }
  }
  return uniqueCaseInsensitive(groups.flatMap((g) => splitList(g)));
}

// ---------------------------------------------------------------------------
// Experiences
// ---------------------------------------------------------------------------

function experienceHeaderFrom(line: string, nextLine?: string): {
  role: string;
  company: string;
  range: NonNullable<ReturnType<typeof parseDateRange>>;
  consumedNext: boolean;
} | null {
  if (isBullet(line)) return null;
  let range = parseDateRange(line);
  let consumedNext = false;
  let base = line;
  if (!range && nextLine && !isBullet(nextLine)) {
    const nextRange = parseDateRange(nextLine);
    // Date on its own line right after "Role | Company" / "Role - Company".
    if (nextRange && nextLine.replace(nextRange.match, '').replace(/[|()\s–—-]/g, '').length <= 3) {
      range = nextRange;
      consumedNext = true;
    }
  }
  if (!range) return null;
  if (!consumedNext) base = line.replace(range.match, ' ');
  base = base.replace(/\(\s*[-–—,]?\s*\)/g, ' ').replace(/\s+/g, ' ').trim();
  // A bullet-like sentence that merely mentions years is not a header.
  if (base.length > 160 || /[.!?]$/.test(base)) return null;

  let parts = splitPipes(base).filter((p) => !/^[-–—,\s]*$/.test(p));
  if (parts.length < 2) {
    const alt = base.split(/\s+[-–—@]\s+|\s+(?:na|no|em|at)\s+(?=[A-ZÀ-Ý])/);
    if (alt.length >= 2) parts = alt.map((p) => p.trim()).filter(Boolean);
  }
  const role = (parts[0] ?? '').replace(/[,\-–—\s]+$/, '');
  const company = parts.slice(1).join(' | ').replace(/[,\-–—\s]+$/, '');
  if (!role && !company) return null;
  return { role, company, range, consumedNext };
}

function parseExperiences(lines: string[], knownSkills: string[]): ParsedExperience[] {
  const items: Array<ParsedExperience & { bullets: string[] }> = [];
  for (let i = 0; i < lines.length; i++) {
    const header = experienceHeaderFrom(lines[i], lines[i + 1]);
    if (header) {
      items.push({
        role: header.role,
        company: header.company,
        startDate: header.range.start,
        endDate: header.range.end,
        current: header.range.current,
        description: '',
        skills: [],
        bullets: [],
      });
      if (header.consumedNext) i++;
      continue;
    }
    const current = items[items.length - 1];
    if (!current) continue;
    const line = lines[i];
    if (isBullet(line) || current.bullets.length === 0) {
      current.bullets.push(stripBullet(line));
    } else {
      current.bullets[current.bullets.length - 1] = joinWrapped(
        current.bullets[current.bullets.length - 1],
        line
      );
    }
  }

  return items.map(({ bullets, ...item }) => {
    const description = bullets.map((b) => `- ${b}`).join('\n').slice(0, 4000);
    return {
      ...item,
      description,
      skills: detectSkillsIn(`${item.role} ${description}`, knownSkills).slice(0, 40),
    };
  });
}

function detectSkillsIn(text: string, knownSkills: string[]): string[] {
  const lower = ` ${text.toLowerCase()} `;
  return knownSkills.filter((skill) => {
    const escaped = skill.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i').test(lower);
  });
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

const TECH_LINE_RE = /^(?:tecnologias|tecnologia|stack|tech(?:nologies|nology)?|ferramentas|tools|built with)\s*:\s*(.*)$/i;
const OTHER_PROJECTS_RE = /^(?:outros projetos|other projects|demais projetos|mais projetos)\b/i;

function parseProjects(lines: string[]): ParsedProject[] {
  const items: Array<ParsedProject & { descLines: string[] }> = [];
  let expectHeader = true;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (OTHER_PROJECTS_RE.test(line)) {
      expectHeader = true;
      continue;
    }
    const tech = line.match(TECH_LINE_RE);
    if (tech && items.length > 0) {
      const current = items[items.length - 1];
      current.technologies = uniqueCaseInsensitive([...current.technologies, ...splitList(tech[1])]);
      expectHeader = true;
      continue;
    }
    const pipeParts = splitPipes(stripBullet(line));
    const isPipeHeader =
      pipeParts.length >= 2 && pipeParts[0].length <= 60 && !/[.!?]$/.test(line) && !isBullet(line);
    const isShortHeader =
      expectHeader &&
      pipeParts.length === 1 &&
      line.length <= 60 &&
      !/[.!?,;:]$/.test(line) &&
      !isBullet(line) &&
      /^[A-ZÀ-Ý0-9]/.test(line);
    if (isPipeHeader || isShortHeader) {
      const [name, ...rest] = pipeParts;
      const urlPart = rest.find((p) => looksLikeUrl(p));
      const subtitleParts = rest.filter((p) => p !== urlPart);
      items.push({
        name: name.replace(/[:\-–—\s]+$/, ''),
        subtitle: subtitleParts.join(' | '),
        description: '',
        technologies: [],
        url: urlPart ? toHttpUrl(urlPart) : '',
        descLines: [],
      });
      expectHeader = false;
      continue;
    }
    const current = items[items.length - 1];
    if (!current) continue;
    const clean = stripBullet(line);
    if (isBullet(line) || current.descLines.length === 0) current.descLines.push(clean);
    else current.descLines[current.descLines.length - 1] = joinWrapped(current.descLines[current.descLines.length - 1], clean);
  }
  return items.map(({ descLines, ...p }) => ({
    ...p,
    description: descLines.join('\n').slice(0, 4000),
  }));
}

// ---------------------------------------------------------------------------
// Education
// ---------------------------------------------------------------------------

const EDU_STATUS_RE =
  /(cursando|em andamento|conclu[ií]d[oa]|incompleto|trancado|previs[aã]o|expected|in progress|completed|graduated|\b\d{4}\b)/i;
const INSTITUTION_RE =
  /\b(universidade|faculdade|centro universit|instituto|escola|col[eé]gio|senai|senac|fatec|etec|puc|uni[a-z]+|ifsul|ifrs|ifsp|usp|ufrgs|ufsc|unicamp|university|college|school|institute|academy|udemy|alura|coursera|fiap)/i;
const DEGREE_RE =
  /^(bacharelado|licenciatura|tecn[oó]logo|t[eé]cnico|mba|p[oó]s[- ]gradua[cç][aã]o|especializa[cç][aã]o|mestrado|doutorado|gradua[cç][aã]o|ensino m[eé]dio|bachelor(?:'s)?|master(?:'s)?|phd|associate(?:'s)?)(?:\s+(?:em|in|de))?\s*/i;

function parseEducation(lines: string[]): ParsedEducation[] {
  const items: ParsedEducation[] = [];
  for (const rawLine of lines) {
    const line = stripBullet(rawLine);
    const parts = splitPipes(line);
    const range = parseDateRange(line);
    const statusParts = parts.filter((p) => EDU_STATUS_RE.test(p) && !INSTITUTION_RE.test(p));
    const textParts = parts.filter((p) => !statusParts.includes(p));

    // A pure date/status line completes the previous entry.
    if (textParts.length === 0 && items.length > 0) {
      const prev = items[items.length - 1];
      if (range) {
        prev.startDate = prev.startDate || range.start;
        prev.endDate = prev.endDate || (range.current ? 'Cursando' : range.end);
      } else if (!prev.endDate) {
        prev.endDate = statusParts.join(' ');
      }
      continue;
    }

    let course = '';
    let institution = '';
    if (textParts.length >= 2) {
      const instIdx = textParts.findIndex((p) => INSTITUTION_RE.test(p));
      const idx = instIdx >= 0 ? instIdx : 1;
      institution = textParts[idx];
      course = textParts.filter((_, i) => i !== idx).join(' - ');
    } else {
      const single = textParts[0] ?? line;
      const split = single.split(/\s+[-–—]\s+|,\s+(?=[A-ZÀ-Ý])/);
      if (split.length >= 2) {
        const instIdx = split.findIndex((p) => INSTITUTION_RE.test(p));
        const idx = instIdx >= 0 ? instIdx : 1;
        institution = split[idx].trim();
        course = split.filter((_, i) => i !== idx).join(' - ').trim();
      } else if (INSTITUTION_RE.test(single) && items.length > 0 && !items[items.length - 1].institution) {
        items[items.length - 1].institution = single;
        continue;
      } else {
        course = single;
      }
    }

    let degree = '';
    let field = course.replace(DATE_RANGE_RE, '').trim();
    const degreeMatch = field.match(DEGREE_RE);
    if (degreeMatch) {
      degree = degreeMatch[1];
      field = field.slice(degreeMatch[0].length).trim() || field;
    }

    let startDate = '';
    let endDate = '';
    if (range) {
      startDate = range.start;
      endDate = range.current ? 'Cursando' : range.end;
    }
    const statusText = statusParts.filter((p) => !range || !p.includes(range.match)).join(' ').trim();
    if (statusText && !endDate) endDate = statusText.slice(0, 40);

    items.push({ institution: institution.slice(0, 200), degree, field: field.slice(0, 160), startDate, endDate });
  }
  return items.filter((e) => normalizeForCompare(`${e.institution} ${e.field}`).length > 0);
}

// ---------------------------------------------------------------------------
// Certifications & languages
// ---------------------------------------------------------------------------

function parseCertifications(lines: string[]): string[] {
  const items: string[] = [];
  for (const line of lines) {
    const clean = stripBullet(line);
    if (!isBullet(line) && items.length > 0 && /^[a-zà-ÿ]/.test(clean)) {
      items[items.length - 1] = joinWrapped(items[items.length - 1], clean);
    } else {
      items.push(clean);
    }
  }
  return uniqueCaseInsensitive(items.map((c) => c.slice(0, 200)));
}

const LEVELS: Array<[LanguageItem['level'], RegExp]> = [
  ['native', /(nativ|materna|native|mother tongue)/i],
  ['fluent', /(fluent|fluente|proficien|bilingu|\bc2\b)/i],
  ['advanced', /(avan[cç]ad|advanced|\bc1\b)/i],
  ['intermediate', /(intermedi|intermediate|\bb1\b|\bb2\b|conversa)/i],
  ['basic', /(b[aá]sic|basic|iniciante|beginner|elementar|\ba1\b|\ba2\b|leitura)/i],
];

const KNOWN_LANGUAGES: Record<string, string> = {
  portugues: 'Português', portuguese: 'Português', ingles: 'Inglês', english: 'Inglês',
  espanhol: 'Espanhol', spanish: 'Espanhol', castelhano: 'Espanhol', frances: 'Francês',
  french: 'Francês', alemao: 'Alemão', german: 'Alemão', italiano: 'Italiano', italian: 'Italiano',
  japones: 'Japonês', japanese: 'Japonês', mandarim: 'Mandarim', chines: 'Chinês',
  chinese: 'Chinês', coreano: 'Coreano', korean: 'Coreano', russo: 'Russo', russian: 'Russo',
  libras: 'Libras', arabe: 'Árabe', arabic: 'Árabe', hebraico: 'Hebraico',
};

export function canonicalLanguageName(name: string): string {
  const norm = normalizeForCompare(name);
  return KNOWN_LANGUAGES[norm] ?? name.trim().replace(/^./, (c) => c.toUpperCase());
}

function parseLanguages(lines: string[]): LanguageItem[] {
  const out: LanguageItem[] = [];
  const seen = new Set<string>();
  const chunks = lines.flatMap((l) => stripBullet(l).split(/\s*[|;•]\s*|,\s*(?=[A-ZÀ-Ý])/));
  for (const chunk of chunks) {
    const m = chunk.match(/^([A-Za-zÀ-ÿ ]{3,30}?)\s*(?:[:\-–—(]\s*(.+?)\)?)?$/);
    if (!m) continue;
    const name = m[1].trim();
    const levelText = m[2] ?? '';
    const norm = normalizeForCompare(name);
    if (!KNOWN_LANGUAGES[norm] && !levelText) continue;
    const level = LEVELS.find(([, re]) => re.test(levelText))?.[0] ?? 'intermediate';
    const language = canonicalLanguageName(name);
    const key = normalizeForCompare(language);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ language, level });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export function parseResumeSections(rawText: string): ParsedResumeSections {
  const sections = splitResumeSections(rawText);
  const skills = parseSkills(sections.skills ?? []);
  return {
    sections,
    header: parseHeader(sections.header ?? []),
    summary: (sections.summary ?? []).reduce((acc, l) => (acc ? joinWrapped(acc, l) : l), '').slice(0, 5000),
    skills,
    experiences: parseExperiences(sections.experiences ?? [], skills),
    projects: parseProjects(sections.projects ?? []),
    education: parseEducation(sections.education ?? []),
    certifications: parseCertifications(sections.certifications ?? []),
    languages: parseLanguages(sections.languages ?? []),
  };
}

export const RESUME_SECTION_LABELS: Record<ResumeSectionId, string> = {
  experiences: 'Experiências profissionais',
  education: 'Formação acadêmica',
  projects: 'Projetos',
  languages: 'Idiomas',
  certifications: 'Certificações e cursos',
  skills: 'Competências',
};
