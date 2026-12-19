import crypto from 'node:crypto';
import type { DiscoveredJob } from './adapter';

export function normalizeTextKey(value: string): string {
  return (value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function normalizeJobUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    // Strip tracking params
    const tracking = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'ref', 'gh_src', 'lever-source'];
    for (const p of tracking) u.searchParams.delete(p);
    u.hash = '';
    return u.toString().replace(/\/$/, '').toLowerCase();
  } catch {
    return rawUrl.trim().toLowerCase();
  }
}

/**
 * Generates a stable deduplication fingerprint combining normalized company + title + location
 * (or platform + externalId if company/title are missing).
 */
export function computeJobFingerprint(job: Pick<DiscoveredJob, 'company' | 'title' | 'location' | 'platform' | 'externalId' | 'url'>): string {
  const company = normalizeTextKey(job.company);
  const title = normalizeTextKey(job.title);
  const loc = normalizeTextKey(job.location).split(' ').slice(0, 3).join(' ');

  const basis =
    company && title
      ? `${company}|${title}|${loc || 'any'}`
      : `${job.platform}|${job.externalId || normalizeJobUrl(job.url)}`;

  return crypto.createHash('sha256').update(basis).digest('hex').slice(0, 32);
}

const EXPIRED_PHRASES = [
  'vaga encerrada',
  'vaga expirada',
  'não estamos mais aceitando candidaturas',
  'nao estamos mais aceitando candidaturas',
  'no longer accepting applications',
  'this position has been filled',
  'job has expired',
  'this job is no longer available',
  'vaga fechada',
];

/**
 * Detects clearly expired or unavailable job postings.
 */
export function detectExpiredJob(job: Pick<DiscoveredJob, 'title' | 'description' | 'postedAt'>): {
  expired: boolean;
  reason: string | null;
} {
  const combined = `${job.title}\n${job.description}`.toLowerCase();
  for (const phrase of EXPIRED_PHRASES) {
    if (combined.includes(phrase)) {
      return { expired: true, reason: `Vaga expirada/encerrada ("${phrase}").` };
    }
  }

  if (job.postedAt) {
    const postedMs = Date.parse(job.postedAt);
    if (Number.isFinite(postedMs)) {
      const ageDays = (Date.now() - postedMs) / (1000 * 60 * 60 * 24);
      if (ageDays > 120) {
        return { expired: true, reason: `Publicada há ${Math.floor(ageDays)} dias (provavelmente expirada).` };
      }
    }
  }

  return { expired: false, reason: null };
}

export function deduplicateDiscoveredJobs(jobs: DiscoveredJob[]): Array<DiscoveredJob & { fingerprint: string }> {
  const seenFingerprints = new Set<string>();
  const seenUrls = new Set<string>();
  const unique: Array<DiscoveredJob & { fingerprint: string }> = [];

  for (const job of jobs) {
    const fp = computeJobFingerprint(job);
    const normUrl = normalizeJobUrl(job.url);
    if (seenFingerprints.has(fp) || (normUrl && seenUrls.has(normUrl))) {
      continue;
    }
    seenFingerprints.add(fp);
    if (normUrl) seenUrls.add(normUrl);
    unique.push({ ...job, fingerprint: fp });
  }

  return unique;
}
