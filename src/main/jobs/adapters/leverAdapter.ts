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

interface LeverPostingRaw {
  id: string;
  text: string;
  hostedUrl: string;
  applyUrl?: string;
  createdAt?: number;
  workplaceType?: string;
  descriptionPlain?: string;
  description?: string;
  additionalPlain?: string;
  categories?: {
    location?: string;
    commitment?: string;
    team?: string;
  };
  lists?: Array<{ text?: string; content?: string }>;
}

export class LeverAdapter implements JobPlatformAdapter {
  readonly id = 'lever' as const;
  readonly name = 'Lever (API Oficial Pública)';

  async search(query: JobSearchQuery, ctx: AdapterSearchContext): Promise<AdapterSearchResult> {
    const targets = ctx.config.targets.length > 0 ? ctx.config.targets : ['palantir'];
    const jobs: DiscoveredJob[] = [];
    const warnings: string[] = [];

    for (const company of targets) {
      const slug = company.trim().toLowerCase();
      if (!slug) continue;
      if (jobs.length >= query.maxResults) break;

      try {
        const url = `https://api.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json`;
        const res = await ctx.fetchImpl(url, {
          headers: { Accept: 'application/json', 'User-Agent': 'BuscaVagas/1.0' },
          signal: ctx.signal,
        });

        if (!res.ok) {
          warnings.push(`Lever "${slug}": HTTP ${res.status}`);
          continue;
        }

        const postings = (await res.json()) as LeverPostingRaw[];
        for (const item of postings) {
          if (jobs.length >= query.maxResults) break;
          const listsText = (item.lists ?? [])
            .map((l) => `${l.text || ''}: ${htmlToPlainText(l.content || '')}`)
            .join('\n');
          const desc = [item.descriptionPlain || htmlToPlainText(item.description || ''), listsText, item.additionalPlain || '']
            .filter(Boolean)
            .join('\n');
          const loc = item.categories?.location || 'Não informada';
          const haystack = `${item.text} ${loc} ${desc.slice(0, 1500)}`;

          if (!matchesSearchTerms(haystack, query.terms)) continue;

          jobs.push({
            externalId: `${slug}:${item.id}`,
            platform: 'lever',
            title: item.text,
            company: capitalizeSlug(slug),
            location: loc,
            workMode: inferWorkMode(`${item.workplaceType || ''} ${loc} ${item.text}`),
            contractType: inferContractType(`${item.categories?.commitment || ''} ${desc}`),
            salaryText: extractSalarySnippet(desc),
            description: desc || item.text,
            url: item.hostedUrl,
            applyUrl: item.applyUrl || `${item.hostedUrl.replace(/\/$/, '')}/apply`,
            postedAt: item.createdAt ? new Date(item.createdAt).toISOString() : null,
          });
        }
      } catch (err) {
        warnings.push(`Lever "${slug}": ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return { jobs, warnings };
  }
}
