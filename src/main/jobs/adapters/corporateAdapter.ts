import * as cheerio from 'cheerio';
import { isSafeHttpUrl } from '../../../shared/security';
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
import { htmlToPlainText } from './greenhouseAdapter';

/**
 * Reads structured Schema.org `JobPosting` JSON-LD blocks from user-supplied corporate career pages.
 */
export class CorporateJsonLdAdapter implements JobPlatformAdapter {
  readonly id = 'corporate' as const;
  readonly name = 'Páginas Corporativas (JSON-LD)';

  async search(query: JobSearchQuery, ctx: AdapterSearchContext): Promise<AdapterSearchResult> {
    const jobs: DiscoveredJob[] = [];
    const warnings: string[] = [];

    for (const targetUrl of ctx.config.targets) {
      if (jobs.length >= query.maxResults) break;
      if (!isSafeHttpUrl(targetUrl)) {
        warnings.push(`URL inválida ignorada: ${targetUrl}`);
        continue;
      }

      try {
        const res = await ctx.fetchImpl(targetUrl, {
          headers: { Accept: 'text/html', 'User-Agent': 'BuscaVagas/1.0' },
          signal: ctx.signal,
        });
        if (!res.ok) {
          warnings.push(`Página corporativa ${targetUrl}: HTTP ${res.status}`);
          continue;
        }
        const html = await res.text();
        const extracted = parseJsonLdJobs(html, targetUrl);
        for (const job of extracted) {
          if (jobs.length >= query.maxResults) break;
          if (!matchesSearchTerms(`${job.title} ${job.description.slice(0, 1200)}`, query.terms)) {
            continue;
          }
          jobs.push(job);
        }
      } catch (err) {
        warnings.push(`${targetUrl}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return { jobs, warnings };
  }
}

export function parseJsonLdJobs(html: string, sourceUrl: string): DiscoveredJob[] {
  const $ = cheerio.load(html);
  const results: DiscoveredJob[] = [];

  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).html();
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as unknown;
      const items = flattenJsonLd(parsed);
      for (const item of items) {
        const typeVal = item['@type'];
        const isJobPosting =
          typeVal === 'JobPosting' || (Array.isArray(typeVal) && typeVal.includes('JobPosting'));
        if (!isJobPosting) continue;

        const title = String(item.title ?? '').trim();
        if (!title) continue;
        const org = item.hiringOrganization as { name?: string } | undefined;
        const company = org?.name || new URL(sourceUrl).hostname;
        const desc = htmlToPlainText(String(item.description ?? title));
        const jobLocType = String(item.jobLocationType ?? '');
        const locObj = item.jobLocation as { address?: { addressLocality?: string; addressRegion?: string; addressCountry?: string } } | undefined;
        const location =
          jobLocType.toUpperCase() === 'TELECOMMUTE'
            ? 'Remoto'
            : [locObj?.address?.addressLocality, locObj?.address?.addressRegion, locObj?.address?.addressCountry]
                .filter(Boolean)
                .join(', ') || 'Não informada';

        const url = typeof item.url === 'string' && isSafeHttpUrl(item.url) ? item.url : sourceUrl;
        results.push({
          externalId: String(item.identifier ?? `${company}:${title}`),
          platform: 'corporate',
          title,
          company,
          location,
          workMode: jobLocType.toUpperCase() === 'TELECOMMUTE' ? 'remote' : inferWorkMode(`${location} ${desc}`),
          contractType: inferContractType(`${String(item.employmentType ?? '')} ${desc}`),
          salaryText: null,
          description: desc,
          url,
          applyUrl: url,
          postedAt: typeof item.datePosted === 'string' ? item.datePosted : null,
        });
      }
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  });

  return results;
}

function flattenJsonLd(input: unknown): Array<Record<string, unknown>> {
  if (!input) return [];
  if (Array.isArray(input)) {
    return input.flatMap((x) => flattenJsonLd(x));
  }
  if (typeof input === 'object') {
    const obj = input as Record<string, unknown>;
    if (Array.isArray(obj['@graph'])) {
      return flattenJsonLd(obj['@graph']);
    }
    return [obj];
  }
  return [];
}
