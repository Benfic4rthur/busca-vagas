import fs from 'node:fs';
import path from 'node:path';
import mammoth from 'mammoth';

export interface ParsedResumeFile {
  filePath: string;
  fileName: string;
  format: 'pdf' | 'docx' | 'txt';
  rawText: string;
  charCount: number;
}

/**
 * Extracts raw text locally from PDF or DOCX resumes without transmitting files to third parties.
 */
export async function extractResumeText(filePath: string): Promise<ParsedResumeFile> {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Arquivo de currículo não encontrado: ${filePath}`);
  }

  const ext = path.extname(filePath).toLowerCase();
  const fileName = path.basename(filePath);
  const buffer = fs.readFileSync(filePath);

  if (ext === '.pdf') {
    // Import internal module directly to avoid pdf-parse's debug fixture side effect
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const pdfParse = require('pdf-parse/lib/pdf-parse.js') as (
      data: Buffer
    ) => Promise<{ text: string }>;
    const parsed = await pdfParse(buffer);
    const cleaned = normalizeExtractedText(parsed.text || '');
    return {
      filePath,
      fileName,
      format: 'pdf',
      rawText: cleaned,
      charCount: cleaned.length,
    };
  }

  if (ext === '.docx') {
    const result = await mammoth.extractRawText({ buffer });
    const cleaned = normalizeExtractedText(result.value || '');
    return {
      filePath,
      fileName,
      format: 'docx',
      rawText: cleaned,
      charCount: cleaned.length,
    };
  }

  if (ext === '.txt' || ext === '.md') {
    const cleaned = normalizeExtractedText(buffer.toString('utf8'));
    return {
      filePath,
      fileName,
      format: 'txt',
      rawText: cleaned,
      charCount: cleaned.length,
    };
  }

  throw new Error('Formato não suportado. Selecione um currículo em PDF ou DOCX.');
}

function normalizeExtractedText(text: string): string {
  return text
    .replace(/\u0000/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Fast local deterministic pre-extraction for immediate contact/skill fields
 * before (or without) consuming Groq tokens.
 */
export function extractDeterministicProfileHints(rawText: string): {
  fullName?: string;
  email?: string;
  phone?: string;
  linkedinUrl?: string;
  githubUrl?: string;
  skills: string[];
} {
  const emailMatch = rawText.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  const phoneMatch = rawText.match(/(?:\+55\s?)?(?:\(?\d{2}\)?\s?)?(?:9?\d{4}[-.\s]?\d{4})/);
  const linkedinMatch = rawText.match(/https?:\/\/(?:www\.)?linkedin\.com\/in\/[^\s|,)]+/i);
  const githubMatch = rawText.match(/https?:\/\/(?:www\.)?github\.com\/[A-Za-z0-9_-]+/i);

  const lines = rawText
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  let fullName: string | undefined;
  if (lines.length > 0) {
    const candidate = lines[0];
    if (
      candidate.length >= 4 &&
      candidate.length <= 64 &&
      !candidate.includes('@') &&
      !/curriculo|currículo|resume|cv/i.test(candidate)
    ) {
      fullName = candidate;
    }
  }

  const knownSkills = [
    'TypeScript', 'JavaScript', 'React', 'Node.js', 'Python', 'Java', 'C#', '.NET', 'Go', 'Rust',
    'SQL', 'PostgreSQL', 'MySQL', 'MongoDB', 'Redis', 'Docker', 'Kubernetes', 'AWS', 'Azure', 'GCP',
    'Git', 'Linux', 'FastAPI', 'Django', 'Spring Boot', 'Next.js', 'Vue', 'Angular', 'Tailwind',
    'GraphQL', 'REST', 'Playwright', 'Cypress', 'Jest', 'Vitest', 'Electron', 'SQLite', 'Terraform',
    'CI/CD', 'Scrum', 'Kanban', 'Power BI', 'Excel', 'Machine Learning', 'LLM', 'SAP', 'Salesforce',
  ];

  const lower = rawText.toLowerCase();
  const detectedSkills = knownSkills.filter((skill) => {
    const escaped = skill.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i').test(lower);
  });

  return {
    fullName,
    email: emailMatch?.[0],
    phone: phoneMatch?.[0]?.trim(),
    linkedinUrl: linkedinMatch?.[0],
    githubUrl: githubMatch?.[0],
    skills: detectedSkills,
  };
}
