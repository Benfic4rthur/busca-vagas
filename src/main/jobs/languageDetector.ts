import type { ResumeLanguage } from '../../shared/types';

/**
 * Local, zero-token language detection for job postings (Portuguese vs English).
 * Counts very common function words; ties and short texts default to Portuguese,
 * because the primary resume is the Portuguese one.
 */
const PT_WORDS = new Set([
  'de', 'da', 'do', 'das', 'dos', 'para', 'com', 'em', 'uma', 'um', 'que', 'nao', 'voce', 'vaga',
  'experiencia', 'conhecimento', 'requisitos', 'atividades', 'beneficios', 'empresa', 'trabalho',
  'desenvolvimento', 'pessoa', 'sera', 'nossa', 'nosso', 'sobre', 'como', 'ou', 'e', 'os', 'as', 'no', 'na',
]);
const EN_WORDS = new Set([
  'the', 'and', 'of', 'to', 'for', 'with', 'in', 'you', 'we', 'our', 'your', 'will', 'is', 'are', 'be',
  'experience', 'requirements', 'responsibilities', 'benefits', 'team', 'work', 'about', 'role', 'skills',
  'strong', 'ability', 'what', 'who', 'this', 'that', 'or', 'an', 'on', 'at',
]);

export function detectTextLanguage(text: string): ResumeLanguage {
  const words = text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^a-z]+/)
    .filter(Boolean)
    .slice(0, 600);
  let pt = 0;
  let en = 0;
  for (const w of words) {
    if (PT_WORDS.has(w)) pt += 1;
    if (EN_WORDS.has(w)) en += 1;
  }
  // Require a clear English majority (and some signal) before switching away from Portuguese.
  if (en >= 5 && en > pt * 1.5) return 'en';
  return 'pt';
}

export function detectJobLanguage(job: { title: string; description: string }): ResumeLanguage {
  return detectTextLanguage(`${job.title}\n${job.description}`);
}
