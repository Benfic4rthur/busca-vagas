import * as cheerio from 'cheerio';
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

/**
 * Gupy Adapter:
 * 1. If an official Gupy Bearer token is configured, queries official `https://api.gupy.io/api/v2/jobs`.
 * 2. Otherwise reads public corporate Gupy career pages (`https://{subdomain}.gupy.io/`)
 *    extracting structured jobs from Next.js `__NEXT_DATA__` or public links.
 * Note: Applications on Gupy remain assisted-only due to candidate auth & reCAPTCHA controls.
 */
export class GupyAdapter implements JobPlatformAdapter {
  readonly id = 'gupy' as const;
  readonly name = 'Gupy (Páginas Corporativas *.gupy.io)';

  async search(query: JobSearchQuery, ctx: AdapterSearchContext): Promise<AdapterSearchResult> {
    const jobs: DiscoveredJob[] = [];
    const warnings: string[] = [];

    // Path A: Official Gupy v2 API when Bearer token is provided
    if (ctx.authToken) {
      try {
        const res = await ctx.fetchImpl('https://api.gupy.io/api/v2/jobs?status=published', {
          headers: {
            Authorization: `Bearer ${ctx.authToken}`,
            Accept: 'application/json',
          },
          signal: ctx.signal,
        });
        if (res.ok) {
          const payload = (await res.json()) as {
            results?: Array<{
              id: number | string;
              name: string;
              description?: string;
              type?: string;
              careerPageUrl?: string;
              city?: string;
              state?: string;
              isRemoteWork?: boolean;
              publishedAt?: string;
            }>;
          };
          for (const item of payload.results ?? []) {
            if (jobs.length >= query.maxResults) break;
            const desc = htmlToPlainText(item.description || '');
            if (!matchesSearchTerms(`${item.name} ${desc.slice(0, 1200)}`, query.terms)) continue;
            const loc = [item.city, item.state].filter(Boolean).join(' - ') || (item.isRemoteWork ? 'Remoto' : 'Brasil');
            const url = item.careerPageUrl || `https://portal.gupy.io/job/${item.id}`;
            jobs.push({
              externalId: `gupy-api:${item.id}`,
              platform: 'gupy',
              title: item.name,
              company: 'Gupy API Oficial',
              location: loc,
              workMode: item.isRemoteWork ? 'remote' : inferWorkMode(`${loc} ${desc}`),
              contractType: inferContractType(`${item.type || ''} ${desc}`),
              salaryText: extractSalarySnippet(desc),
              description: desc || item.name,
              url,
              applyUrl: url,
              postedAt: item.publishedAt ?? null,
            });
          }
          return { jobs, warnings };
        } else {
          warnings.push(`Gupy API oficial: HTTP ${res.status}`);
        }
      } catch (err) {
        warnings.push(`Gupy API oficial: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Path B: Public company career subdomains (*.gupy.io)
    const targets = ctx.config.targets.length > 0 ? ctx.config.targets : ['gupy'];
    for (const rawTarget of targets) {
      if (jobs.length >= query.maxResults) break;
      const subdomain = rawTarget
        .trim()
        .replace(/^https?:\/\//i, '')
        .replace(/\.gupy\.io.*$/i, '')
        .toLowerCase();
      if (!subdomain) continue;

      try {
        const pageUrl = `https://${subdomain}.gupy.io/`;
        const res = await ctx.fetchImpl(pageUrl, {
          headers: {
            Accept: 'text/html',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) BuscaVagas/1.0',
          },
          signal: ctx.signal,
        });
        if (!res.ok) {
          warnings.push(`Gupy "${subdomain}.gupy.io": HTTP ${res.status}`);
          continue;
        }
        const html = await res.text();
        const extracted = parseGupyCareerPageHtml(html, subdomain);
        for (const item of extracted) {
          if (jobs.length >= query.maxResults) break;
          if (!matchesSearchTerms(`${item.title} ${item.location} ${item.description}`, query.terms)) {
            continue;
          }
          jobs.push(item);
        }
      } catch (err) {
        warnings.push(`Gupy "${subdomain}": ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return { jobs, warnings };
  }
}

export function parseGupyCareerPageHtml(html: string, subdomain: string): DiscoveredJob[] {
  const $ = cheerio.load(html);
  const results: DiscoveredJob[] = [];
  const companyFallback = capitalizeSlug(subdomain);

  const nextDataRaw = $('script#__NEXT_DATA__').html();
  if (nextDataRaw) {
    try {
      const nextData = JSON.parse(nextDataRaw) as Record<string, unknown>;
      const pageProps = (nextData.props as Record<string, unknown> | undefined)?.pageProps as
        | Record<string, unknown>
        | undefined;
      const careerPage = pageProps?.careerPage as { name?: string } | undefined;
      const companyName = careerPage?.name?.trim() || companyFallback;

      // Recursively collect objects that resemble Gupy job entries
      const discovered = findGupyJobObjects(pageProps);
      for (const obj of discovered) {
        const id = String(obj.id ?? obj.jobId ?? '');
        const title = String(obj.name ?? obj.title ?? '').trim();
        if (!title) continue;
        const city = typeof obj.city === 'string' ? obj.city : '';
        const state = typeof obj.state === 'string' ? obj.state : '';
        const loc = [city, state].filter(Boolean).join(' - ') || (obj.isRemoteWork ? 'Remoto' : 'Brasil');
        const desc = htmlToPlainText(String(obj.description ?? title));
        const jobUrl =
          typeof obj.jobUrl === 'string'
            ? obj.jobUrl
            : id
              ? `https://${subdomain}.gupy.io/jobs/${id}`
              : `https://${subdomain}.gupy.io/`;

        results.push({
          externalId: `${subdomain}:${id || title}`,
          platform: 'gupy',
          title,
          company: companyName,
          location: loc,
          workMode: obj.isRemoteWork ? 'remote' : inferWorkMode(`${loc} ${String(obj.workplaceType ?? '')}`),
          contractType: inferContractType(`${String(obj.type ?? '')} ${desc}`),
          salaryText: extractSalarySnippet(desc),
          description: desc || title,
          url: jobUrl,
          applyUrl: jobUrl,
          postedAt: typeof obj.publishedDate === 'string' ? obj.publishedDate : null,
        });
      }
    } catch {
      // Fall through to link extraction
    }
  }

  if (results.length === 0) {
    $('a[href*="/jobs/"]').each((_, el) => {
      const a = $(el);
      const href = a.attr('href');
      const title = a.text().replace(/\s+/g, ' ').trim();
      if (!href || title.length < 3) return;
      const fullUrl = href.startsWith('http') ? href : `https://${subdomain}.gupy.io${href}`;
      const idMatch = href.match(/\/jobs\/(\d+)/);
      results.push({
        externalId: `${subdomain}:${idMatch?.[1] ?? href}`,
        platform: 'gupy',
        title,
        company: companyFallback,
        location: 'Brasil',
        workMode: inferWorkMode(title),
        contractType: inferContractType(title),
        salaryText: null,
        description: title,
        url: fullUrl,
        applyUrl: fullUrl,
        postedAt: null,
      });
    });
  }

  return results;
}

function findGupyJobObjects(node: unknown, depth = 0): Array<Record<string, unknown>> {
  if (!node || depth > 6) return [];
  const found: Array<Record<string, unknown>> = [];
  if (Array.isArray(node)) {
    for (const item of node) {
      found.push(...findGupyJobObjects(item, depth + 1));
    }
    return found;
  }
  if (typeof node === 'object') {
    const rec = node as Record<string, unknown>;
    if (
      (typeof rec.name === 'string' || typeof rec.title === 'string') &&
      (rec.id !== undefined || rec.jobUrl !== undefined) &&
      (rec.careerPageId !== undefined || rec.workplaceType !== undefined || rec.type !== undefined || rec.jobUrl !== undefined)
    ) {
      found.push(rec);
    }
    for (const val of Object.values(rec)) {
      if (val && typeof val === 'object') {
        found.push(...findGupyJobObjects(val, depth + 1));
      }
    }
  }
  return found;
}
