import * as cheerio from 'cheerio';
import {
  inferContractType,
  inferWorkMode,
  type AdapterSearchContext,
  type AdapterSearchResult,
  type DiscoveredJob,
  type JobPlatformAdapter,
  type JobSearchQuery,
} from '../adapter';
import { extractSalarySnippet } from './greenhouseAdapter';

function slugifyTerm(term: string): string {
  return term
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Public search adapter for Vagas.com.br using public listing HTML.
 * Applications on Vagas.com.br remain assisted-only to respect user auth/platform rules.
 */
export class VagasAdapter implements JobPlatformAdapter {
  readonly id = 'vagas' as const;
  readonly name = 'Vagas.com.br';

  async search(query: JobSearchQuery, ctx: AdapterSearchContext): Promise<AdapterSearchResult> {
    const jobs: DiscoveredJob[] = [];
    const warnings: string[] = [];
    const termsToQuery = query.terms.slice(0, 3);

    for (const term of termsToQuery) {
      if (jobs.length >= query.maxResults) break;
      const slug = slugifyTerm(term);
      if (!slug) continue;

      try {
        const searchUrl = `https://www.vagas.com.br/vagas-de-${encodeURIComponent(slug)}`;
        const res = await ctx.fetchImpl(searchUrl, {
          headers: {
            Accept: 'text/html',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) BuscaVagas/1.0',
          },
          signal: ctx.signal,
        });

        if (!res.ok) {
          warnings.push(`Vagas.com.br (${term}): HTTP ${res.status}`);
          continue;
        }

        const html = await res.text();
        const parsed = parseVagasSearchHtml(html);
        for (const item of parsed) {
          if (jobs.length >= query.maxResults) break;
          jobs.push(item);
        }
      } catch (err) {
        warnings.push(`Vagas.com.br (${term}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return { jobs, warnings };
  }
}

export function parseVagasSearchHtml(html: string): DiscoveredJob[] {
  const $ = cheerio.load(html);
  const results: DiscoveredJob[] = [];

  $('li.vaga, article.vaga').each((_, el) => {
    const card = $(el);
    const link = card.find('a.link-detalhes-vaga').first();
    const title = (link.attr('title') || link.text() || '').trim();
    const href = link.attr('href');
    if (!title || !href) return;

    const externalId = link.attr('data-id-vaga') || href.replace(/[^0-9]/g, '') || href;
    const company = card.find('.emprVaga').first().text().trim() || 'Empresa confidencial';
    const location = card.find('.vaga-local').first().text().trim() || 'Brasil';
    const summary = card.find('.detalhes p').first().text().replace(/\s+/g, ' ').trim();
    const fullUrl = href.startsWith('http') ? href : `https://www.vagas.com.br${href}`;
    const fullText = `${title} ${location} ${summary}`;

    results.push({
      externalId,
      platform: 'vagas',
      title,
      company,
      location,
      workMode: inferWorkMode(fullText),
      contractType: inferContractType(fullText),
      salaryText: extractSalarySnippet(summary),
      description: summary || title,
      url: fullUrl,
      applyUrl: fullUrl,
      postedAt: null,
    });
  });

  // Fallback anchor extraction if card wrapper class changes
  if (results.length === 0) {
    $('a.link-detalhes-vaga').each((_, el) => {
      const link = $(el);
      const title = (link.attr('title') || link.text() || '').trim();
      const href = link.attr('href');
      if (!title || !href) return;
      const externalId = link.attr('data-id-vaga') || href;
      const fullUrl = href.startsWith('http') ? href : `https://www.vagas.com.br${href}`;
      results.push({
        externalId,
        platform: 'vagas',
        title,
        company: 'Vagas.com.br',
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
