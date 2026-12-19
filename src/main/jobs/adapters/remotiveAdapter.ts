import {
  inferContractType,
  matchesSearchTerms,
  type AdapterSearchContext,
  type AdapterSearchResult,
  type DiscoveredJob,
  type JobPlatformAdapter,
  type JobSearchQuery,
} from '../adapter';
import { htmlToPlainText } from './greenhouseAdapter';

interface RemotiveJobRaw {
  id: number;
  url: string;
  title: string;
  company_name: string;
  job_type?: string;
  publication_date?: string;
  candidate_required_location?: string;
  salary?: string;
  description?: string;
}

export class RemotiveAdapter implements JobPlatformAdapter {
  readonly id = 'remotive' as const;
  readonly name = 'Remotive (Vagas Remotas)';

  async search(query: JobSearchQuery, ctx: AdapterSearchContext): Promise<AdapterSearchResult> {
    const jobs: DiscoveredJob[] = [];
    const warnings: string[] = [];
    const searchSeed = query.terms[0] ?? 'software';

    try {
      const url = `https://remotive.com/api/remote-jobs?search=${encodeURIComponent(searchSeed)}&limit=${Math.min(50, query.maxResults * 2)}`;
      const res = await ctx.fetchImpl(url, {
        headers: { Accept: 'application/json', 'User-Agent': 'BuscaVagas/1.0' },
        signal: ctx.signal,
      });

      if (!res.ok) {
        warnings.push(`Remotive: HTTP ${res.status}`);
        return { jobs, warnings };
      }

      const data = (await res.json()) as { jobs?: RemotiveJobRaw[] };
      for (const item of data.jobs ?? []) {
        if (jobs.length >= query.maxResults) break;
        const desc = htmlToPlainText(item.description || '');
        if (!matchesSearchTerms(`${item.title} ${desc.slice(0, 1200)}`, query.terms)) continue;

        jobs.push({
          externalId: String(item.id),
          platform: 'remotive',
          title: item.title,
          company: item.company_name || 'Empresa não informada',
          location: item.candidate_required_location || 'Remoto',
          workMode: 'remote',
          contractType: inferContractType(`${item.job_type || ''} ${desc}`),
          salaryText: item.salary?.trim() || null,
          description: desc || item.title,
          url: item.url,
          applyUrl: item.url,
          postedAt: item.publication_date ?? null,
        });
      }
    } catch (err) {
      warnings.push(`Remotive: ${err instanceof Error ? err.message : String(err)}`);
    }

    return { jobs, warnings };
  }
}

interface ArbeitnowJobRaw {
  slug: string;
  company_name: string;
  title: string;
  description: string;
  remote: boolean;
  url: string;
  location: string;
  created_at?: number;
  job_types?: string[];
}

export class ArbeitnowAdapter implements JobPlatformAdapter {
  readonly id = 'arbeitnow' as const;
  readonly name = 'Arbeitnow (API Pública)';

  async search(query: JobSearchQuery, ctx: AdapterSearchContext): Promise<AdapterSearchResult> {
    const jobs: DiscoveredJob[] = [];
    const warnings: string[] = [];

    try {
      const res = await ctx.fetchImpl('https://www.arbeitnow.com/api/job-board-api', {
        headers: { Accept: 'application/json', 'User-Agent': 'BuscaVagas/1.0' },
        signal: ctx.signal,
      });
      if (!res.ok) {
        warnings.push(`Arbeitnow: HTTP ${res.status}`);
        return { jobs, warnings };
      }
      const json = (await res.json()) as { data?: ArbeitnowJobRaw[] };
      for (const item of json.data ?? []) {
        if (jobs.length >= query.maxResults) break;
        const desc = htmlToPlainText(item.description || '');
        if (!matchesSearchTerms(`${item.title} ${desc.slice(0, 1200)}`, query.terms)) continue;

        jobs.push({
          externalId: item.slug,
          platform: 'arbeitnow',
          title: item.title,
          company: item.company_name || 'Empresa não informada',
          location: item.location || (item.remote ? 'Remoto' : 'Não informada'),
          workMode: item.remote ? 'remote' : 'onsite',
          contractType: inferContractType((item.job_types ?? []).join(' ')),
          salaryText: null,
          description: desc || item.title,
          url: item.url,
          applyUrl: item.url,
          postedAt: item.created_at ? new Date(item.created_at * 1000).toISOString() : null,
        });
      }
    } catch (err) {
      warnings.push(`Arbeitnow: ${err instanceof Error ? err.message : String(err)}`);
    }

    return { jobs, warnings };
  }
}
