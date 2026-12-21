/**
 * Shared text normalization for accent-insensitive and whitespace-insensitive matching
 * across chat commands, deterministic filters, prioritization, and job searches.
 */
export function normalizeText(text: string): string {
  return (text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Collapses repeated whitespace while preserving original casing and diacritics. */
export function collapseWhitespace(text: string): string {
  return (text || '').replace(/\s+/g, ' ').trim();
}
