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

interface AshbyJobRaw {
  id: string;
  title: string;
  location?: string;
  isRemote?: boolean;
  employmentType?: string;
  descriptionPlain?: string;
  descriptionHtml?: string;
  jobUrl?: string;
  applyUrl?: string;
  publishedAt?: string;
}

export class AshbyAdapter implements JobPlatformAdapter {
  readonly id = 'ashby' as const;
  readonly name = 'Ashby (API Oficial Pública)';

  async search(query: JobSearchQuery, ctx: AdapterSearchContext): Promise<AdapterSearchResult> {
    const targets = ctx.config.targets.length > 0 ? ctx.config.targets : ['linear'];
    const jobs: DiscoveredJob[] = [];
    const warnings: string[] = [];

    for (const board of targets) {
      const slug = board.trim().toLowerCase();
      if (!slug) continue;
      if (jobs.length >= query.maxResults) break;

      try {
        const url = `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}`;
        const res = await ctx.fetchImpl(url, {
          headers: { Accept: 'application/json', 'User-Agent': 'BuscaVagas/1.0' },
          signal: ctx.signal,
        });
        if (!res.ok) {
          warnings.push(`Ashby "${slug}": HTTP ${res.status}`);
          continue;
        }
        const data = (await res.json()) as { jobs?: AshbyJobRaw[] };
        for (const item of data.jobs ?? []) {
          if (jobs.length >= query.maxResults) break;
          const desc = item.descriptionPlain || htmlToPlainText(item.descriptionHtml || '');
          const loc = item.location || (item.isRemote ? 'Remoto' : 'Não informada');
          if (!matchesSearchTerms(`${item.title} ${loc} ${desc.slice(0, 1500)}`, query.terms)) {
            continue;
          }
          jobs.push({
            externalId: `${slug}:${item.id}`,
            platform: 'ashby',
            title: item.title,
            company: capitalizeSlug(slug),
            location: loc,
            workMode: item.isRemote ? 'remote' : inferWorkMode(`${loc} ${desc.slice(0, 500)}`),
            contractType: inferContractType(`${item.employmentType || ''} ${desc}`),
            salaryText: extractSalarySnippet(desc),
            description: desc || item.title,
            url: item.jobUrl || `https://jobs.ashbyhq.com/${slug}/${item.id}`,
            applyUrl: item.applyUrl || item.jobUrl || `https://jobs.ashbyhq.com/${slug}/${item.id}/application`,
            postedAt: item.publishedAt ?? null,
          });
        }
      } catch (err) {
        warnings.push(`Ashby "${slug}": ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return { jobs, warnings };
  }
}
