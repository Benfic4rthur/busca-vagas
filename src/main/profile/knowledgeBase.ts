/**
 * Private knowledge base built from the user's detailed professional profile (free text, ~20k chars).
 * It is NEVER attached as a resume and NEVER sent whole to the AI: only the few paragraphs that are
 * relevant to the current task (job analysis, cover letter, form question) are retrieved locally,
 * with zero tokens spent on the retrieval itself.
 */

const STOPWORDS = new Set([
  'a', 'o', 'e', 'de', 'da', 'do', 'das', 'dos', 'em', 'no', 'na', 'nos', 'nas', 'um', 'uma', 'para',
  'por', 'com', 'sem', 'que', 'se', 'ao', 'aos', 'as', 'os', 'ou', 'mais', 'muito', 'como', 'sua', 'seu',
  'suas', 'seus', 'voce', 'nossa', 'nosso', 'ser', 'ter', 'sao', 'esta', 'este', 'isso', 'pela', 'pelo',
  'sobre', 'entre', 'tambem', 'ja', 'nao', 'sim', 'ate', 'apos', 'onde', 'qual', 'quais', 'vaga', 'vagas',
  'empresa', 'time', 'equipe', 'buscamos', 'procuramos', 'requisitos', 'desejavel', 'diferencial',
  'experiencia', 'conhecimento', 'conhecimentos', 'atividades', 'responsabilidades', 'beneficios',
  'the', 'and', 'or', 'of', 'to', 'in', 'for', 'with', 'on', 'at', 'by', 'an', 'is', 'are', 'be', 'you',
  'your', 'our', 'we', 'will', 'as', 'from', 'this', 'that', 'it', 'have', 'has', 'experience', 'work',
  'team', 'job', 'role', 'years', 'year', 'anos', 'ano', 'skills', 'strong', 'ability', 'etc',
]);

function normalize(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9+#.\s]/g, ' ');
}

export function tokenize(text: string): string[] {
  return normalize(text)
    .split(/\s+/)
    .map((t) => t.replace(/^\.+|\.+$/g, ''))
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t) && !/^\d+$/.test(t));
}

import { redactPersonalDocuments } from '../../shared/security';

/** Masks personal identifiers that must never leave the machine (CPF, RG, CEP, long digit runs). */
export function redactPersonalIdentifiers(text: string): string {
  return redactPersonalDocuments(text)
    .replace(/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g, '[documento protegido]')
    .replace(/\b\d{2}\.?\d{3}\.?\d{3}-?[\dxX]\b/g, '[documento protegido]')
    .replace(/\b\d{5}-\d{3}\b/g, '[CEP protegido]')
    .replace(/\b\d{9,}\b/g, '[número protegido]');
}

/** Splits the detailed profile into paragraphs of at most ~700 chars (headings stay with their text). */
export function chunkDetailedProfile(text: string, maxChunk = 700): string[] {
  const clean = text.replace(/\r\n/g, '\n').trim();
  if (!clean) return [];
  const blocks = clean.split(/\n\s*\n+/).map((b) => b.trim()).filter(Boolean);
  const chunks: string[] = [];
  let pendingHeading = '';
  for (const block of blocks) {
    // A short single line is probably a heading: glue it to the following block.
    if (block.length < 80 && !block.includes('\n') && !/[.!?]$/.test(block)) {
      pendingHeading = pendingHeading ? `${pendingHeading} / ${block}` : block;
      continue;
    }
    const full = pendingHeading ? `${pendingHeading}\n${block}` : block;
    pendingHeading = '';
    if (full.length <= maxChunk) {
      chunks.push(full);
      continue;
    }
    // Long block: split by lines, then sentences.
    const parts = full.split(/\n|(?<=[.!?])\s+/);
    let current = '';
    for (const part of parts) {
      if ((current + ' ' + part).trim().length > maxChunk && current) {
        chunks.push(current.trim());
        current = part;
      } else {
        current = current ? `${current} ${part}` : part;
      }
    }
    if (current.trim()) chunks.push(current.trim());
  }
  if (pendingHeading) chunks.push(pendingHeading);
  return chunks;
}

/**
 * Returns only the paragraphs of the detailed profile relevant to `query`, in their original order,
 * capped at `maxChars`. Scoring: TF-IDF-like weight of query terms found in each chunk.
 * Returns '' when nothing is relevant (no tokens are spent on unrelated text).
 */
export function selectRelevantProfileSnippets(
  detailedProfile: string | null | undefined,
  query: string,
  maxChars = 1200
): string {
  if (!detailedProfile || !detailedProfile.trim() || maxChars <= 0) return '';
  const chunks = chunkDetailedProfile(detailedProfile);
  if (chunks.length === 0) return '';
  const queryTerms = Array.from(new Set(tokenize(query)));
  if (queryTerms.length === 0) return '';

  const chunkTokens = chunks.map((c) => tokenize(c));
  const df = new Map<string, number>();
  for (const toks of chunkTokens) {
    for (const t of new Set(toks)) df.set(t, (df.get(t) ?? 0) + 1);
  }
  const n = chunks.length;
  const scored = chunks.map((chunk, idx) => {
    const toks = chunkTokens[idx];
    const tf = new Map<string, number>();
    for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
    let score = 0;
    for (const q of queryTerms) {
      const f = tf.get(q);
      if (!f) continue;
      const idf = Math.log(1 + n / (df.get(q) ?? 1));
      score += (1 + Math.log(f)) * idf;
    }
    // Mild length normalization so huge paragraphs do not always win.
    return { idx, chunk, score: score / Math.sqrt(Math.max(20, toks.length) / 20) };
  });

  const picked: Array<{ idx: number; chunk: string }> = [];
  let used = 0;
  for (const s of scored.filter((x) => x.score > 0).sort((a, b) => b.score - a.score)) {
    const piece = s.chunk.length > maxChars ? s.chunk.slice(0, maxChars) : s.chunk;
    if (used + piece.length > maxChars) {
      if (picked.length > 0) continue;
    }
    picked.push({ idx: s.idx, chunk: piece });
    used += piece.length + 2;
    if (used >= maxChars) break;
  }
  return redactPersonalIdentifiers(
    picked
      .sort((a, b) => a.idx - b.idx)
      .map((p) => p.chunk)
      .join('\n\n')
  );
}

/** Rough token estimate (≈4 chars per token for PT/EN) used for budgeting and savings metrics. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
