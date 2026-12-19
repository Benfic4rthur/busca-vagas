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

interface GreenhouseJobRaw {
  id: number;
  title: string;
  absolute_url: string;
  updated_at?: string;
  location?: { name?: string };
  content?: string;
}

export class GreenhouseAdapter implements JobPlatformAdapter {
  readonly id = 'greenhouse' as const;
  readonly name = 'Greenhouse (API Oficial Pública)';

  async search(query: JobSearchQuery, ctx: AdapterSearchContext): Promise<AdapterSearchResult> {
    const targets = ctx.config.targets.length > 0 ? ctx.config.targets : ['gitlab', 'cloudflare'];
    const jobs: DiscoveredJob[] = [];
    const warnings: string[] = [];

    for (const token of targets) {
      const slug = token.trim().toLowerCase();
      if (!slug) continue;
      if (jobs.length >= query.maxResults) break;

      try {
        const url = `https://api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs?content=true`;
        const res = await ctx.fetchImpl(url, {
          headers: { Accept: 'application/json', 'User-Agent': 'BuscaVagas/1.0' },
          signal: ctx.signal,
        });

        if (!res.ok) {
          warnings.push(`Greenhouse "${slug}": HTTP ${res.status}`);
          continue;
        }

        const data = (await res.json()) as { jobs?: GreenhouseJobRaw[] };
        for (const item of data.jobs ?? []) {
          if (jobs.length >= query.maxResults) break;
          const plainDesc = htmlToPlainText(item.content || '');
          const loc = item.location?.name || 'Não informada';
          const haystack = `${item.title} ${loc} ${plainDesc.slice(0, 1500)}`;

          if (!matchesSearchTerms(haystack, query.terms)) continue;

          jobs.push({
            externalId: `${slug}:${item.id}`,
            platform: 'greenhouse',
            title: item.title,
            company: capitalizeSlug(slug),
            location: loc,
            workMode: inferWorkMode(`${item.title} ${loc} ${plainDesc.slice(0, 500)}`),
            contractType: inferContractType(plainDesc),
            salaryText: extractSalarySnippet(plainDesc),
            description: plainDesc || item.title,
            url: item.absolute_url,
            applyUrl: item.absolute_url,
            postedAt: item.updated_at ?? null,
          });
        }
      } catch (err) {
        warnings.push(`Greenhouse "${slug}": ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return { jobs, warnings };
  }
}

export function htmlToPlainText(html: string): string {
  if (!html) return '';
  // Greenhouse often returns HTML-entity-encoded HTML
  const decoded = html
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
  const $ = cheerio.load(decoded);
  $('script, style').remove();
  return $.text().replace(/\s+/g, ' ').trim();
}

export function capitalizeSlug(slug: string): string {
  return slug
    .split(/[-_]+/)
    .map((p) => (p ? p[0].toUpperCase() + p.slice(1) : ''))
    .join(' ');
}

export function extractSalarySnippet(text: string): string | null {
  const match = text.match(/(?:R\$|US\$|\$|€|BRL|USD)\s?\d[\d.,]*(?:\s*(?:-|a|to|–)\s*(?:R\$|US\$|\$|€)?\s?\d[\d.,]*)?/i);
  return match ? match[0].trim() : null;
}
