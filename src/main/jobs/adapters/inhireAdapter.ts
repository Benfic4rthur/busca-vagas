import {
  inferContractType,
  inferWorkMode,
  matchesSearchTerms,
  type AdapterSearchContext,
  type AdapterSearchResult,
  type DiscoveredJob,
  type JobPlatformAdapter,
  type JobSearchQuery,
} from '../adapter';
import { capitalizeSlug, extractSalarySnippet, htmlToPlainText } from './greenhouseAdapter';

interface InHirePublicJob {
  jobId?: string;
  id?: string;
  displayName?: string;
  title?: string;
  name?: string;
  location?: string | { city?: string; state?: string; country?: string };
  workplaceType?: string;
  employmentType?: string;
  description?: string;
  about?: string;
  slug?: string;
  careerPageUrl?: string;
  createdAt?: string;
  publishedAt?: string;
}

/**
 * InHire Adapter (https://{tenant}.inhire.app/vagas):
 * Queries InHire's public career-page endpoint (`https://api.inhire.app/job-posts/public/pages`)
 * using the company's public `X-Tenant` slug configured by the user.
 */
export class InHireAdapter implements JobPlatformAdapter {
  readonly id = 'inhire' as const;
  readonly name = 'InHire (Páginas *.inhire.app)';

  async search(query: JobSearchQuery, ctx: AdapterSearchContext): Promise<AdapterSearchResult> {
    const jobs: DiscoveredJob[] = [];
    const warnings: string[] = [];

    if (ctx.config.targets.length === 0) {
      warnings.push(
        'InHire: informe ao menos um subdomínio de empresa (ex.: empresa de empresa.inhire.app) em Plataformas.'
      );
      return { jobs, warnings };
    }

    for (const rawTarget of ctx.config.targets) {
      if (jobs.length >= query.maxResults) break;
      const tenant = rawTarget
        .trim()
        .replace(/^https?:\/\//i, '')
        .replace(/\.inhire\.app.*$/i, '')
        .replace(/\/.*$/, '')
        .toLowerCase();
      if (!tenant) continue;

      try {
        const res = await ctx.fetchImpl('https://api.inhire.app/job-posts/public/pages', {
          headers: {
            Accept: 'application/json',
            'X-Tenant': tenant,
            Origin: `https://${tenant}.inhire.app`,
            'User-Agent': 'BuscaVagas/1.2',
          },
          signal: ctx.signal,
        });

        if (!res.ok) {
          warnings.push(`InHire "${tenant}.inhire.app": HTTP ${res.status}`);
          continue;
        }

        const payload = (await res.json()) as unknown;
        const parsed = parseInHirePublicPagesPayload(payload, tenant);
        for (const item of parsed) {
          if (jobs.length >= query.maxResults) break;
          if (!matchesSearchTerms(`${item.title} ${item.location} ${item.description}`, query.terms)) {
            continue;
          }
          jobs.push(item);
        }
      } catch (err) {
        warnings.push(`InHire "${tenant}": ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return { jobs, warnings };
  }
}

export function parseInHirePublicPagesPayload(payload: unknown, tenant: string): DiscoveredJob[] {
  const rec = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
  const listRaw = Array.isArray(payload)
    ? payload
    : Array.isArray(rec.jobsPage)
      ? rec.jobsPage
      : Array.isArray(rec.jobs)
        ? rec.jobs
        : Array.isArray(rec.data)
          ? rec.data
          : [];

  const companyName =
    (typeof rec.companyName === 'string' && rec.companyName.trim()) ||
    (typeof rec.tenantName === 'string' && rec.tenantName.trim()) ||
    capitalizeSlug(tenant);

  const results: DiscoveredJob[] = [];
  for (const rawItem of listRaw) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const item = rawItem as InHirePublicJob;
    const title = String(item.displayName ?? item.title ?? item.name ?? '').trim();
    const jobId = String(item.jobId ?? item.id ?? '').trim();
    if (!title || !jobId) continue;

    let location = 'Brasil';
    if (typeof item.location === 'string' && item.location.trim()) {
      location = item.location.trim();
    } else if (item.location && typeof item.location === 'object') {
      const parts = [item.location.city, item.location.state, item.location.country].filter(Boolean);
      if (parts.length > 0) location = parts.join(' - ');
    }

    const description = htmlToPlainText(String(item.description ?? item.about ?? title));
    const url =
      typeof item.careerPageUrl === 'string' && item.careerPageUrl.startsWith('http')
        ? item.careerPageUrl
        : `https://${tenant}.inhire.app/vagas/${encodeURIComponent(jobId)}`;
    const fullText = `${title} ${location} ${item.workplaceType ?? ''} ${item.employmentType ?? ''} ${description}`;

    results.push({
      externalId: `inhire:${tenant}:${jobId}`,
      platform: 'inhire',
      title,
      company: companyName,
      location,
      workMode: inferWorkMode(fullText),
      contractType: inferContractType(fullText),
      salaryText: extractSalarySnippet(description),
      description: description || title,
      url,
      applyUrl: url,
      postedAt: item.publishedAt ?? item.createdAt ?? null,
    });
  }

  return results;
}
