import { describe, expect, it } from 'vitest';
import {
  computeJobFingerprint,
  deduplicateDiscoveredJobs,
  detectExpiredJob,
  normalizeJobUrl,
} from '../../src/main/jobs/deduplicator';
import type { DiscoveredJob } from '../../src/main/jobs/adapter';

const makeJob = (overrides: Partial<DiscoveredJob> = {}): DiscoveredJob => ({
  externalId: '100',
  platform: 'greenhouse',
  title: 'Engenheiro de Software Sênior',
  company: 'Acme Tech',
  location: 'São Paulo, Brasil (Remoto)',
  workMode: 'remote',
  contractType: 'clt',
  salaryText: null,
  description: 'Desenvolvimento com TypeScript, React e Node.js.',
  url: 'https://boards.greenhouse.io/acme/jobs/100?utm_source=linkedin',
  applyUrl: 'https://boards.greenhouse.io/acme/jobs/100',
  postedAt: new Date().toISOString(),
  ...overrides,
});

describe('Job Deduplicator & Expiration Detector', () => {
  it('strips tracking parameters when normalizing URLs', () => {
    const a = normalizeJobUrl('https://jobs.lever.co/acme/123?utm_source=x&ref=abc');
    const b = normalizeJobUrl('https://jobs.lever.co/acme/123/');
    expect(a).toBe(b);
  });

  it('deduplicates same job posted across portals with accents/casing differences', () => {
    const j1 = makeJob();
    const j2 = makeJob({
      platform: 'vagas',
      externalId: '999',
      title: 'engenheiro de software senior',
      url: 'https://www.vagas.com.br/vagas/v999',
    });

    expect(computeJobFingerprint(j1)).toBe(computeJobFingerprint(j2));
    const unique = deduplicateDiscoveredJobs([j1, j2]);
    expect(unique).toHaveLength(1);
  });

  it('detects expired postings by explicit closed phrase or old publication date', () => {
    const closed = detectExpiredJob(
      makeJob({ description: 'Atenção: esta vaga encerrada não recebe mais currículos.' })
    );
    expect(closed.expired).toBe(true);

    const oldDate = new Date(Date.now() - 180 * 86400 * 1000).toISOString();
    const stale = detectExpiredJob(makeJob({ postedAt: oldDate }));
    expect(stale.expired).toBe(true);

    const active = detectExpiredJob(makeJob());
    expect(active.expired).toBe(false);
  });
});
