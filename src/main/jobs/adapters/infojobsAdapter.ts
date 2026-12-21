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

/**
 * Public listing adapter for InfoJobs Brasil (https://www.infojobs.com.br/empregos.aspx).
 * Applications remain assisted-only because candidate submission requires an authenticated
 * InfoJobs account and may display platform verification prompts.
 */
export class InfoJobsAdapter implements JobPlatformAdapter {
  readonly id = 'infojobs' as const;
  readonly name = 'InfoJobs Brasil';

  async search(query: JobSearchQuery, ctx: AdapterSearchContext): Promise<AdapterSearchResult> {
    const jobs: DiscoveredJob[] = [];
    const warnings: string[] = [];
    const termsToQuery = query.terms.slice(0, 3);

    for (const term of termsToQuery) {
      if (jobs.length >= query.maxResults) break;
      const cleanTerm = term.trim();
      if (!cleanTerm) continue;

      try {
        const searchUrl = `https://www.infojobs.com.br/empregos.aspx?palabra=${encodeURIComponent(cleanTerm)}`;
        const res = await ctx.fetchImpl(searchUrl, {
          headers: {
            Accept: 'text/html,application/xhtml+xml',
            'Accept-Language': 'pt-BR,pt;q=0.9',
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          },
          signal: ctx.signal,
        });

        if (!res.ok) {
          warnings.push(`InfoJobs (${cleanTerm}): HTTP ${res.status}`);
          continue;
        }

        const html = await res.text();
        const parsed = parseInfoJobsSearchHtml(html);
        for (const item of parsed) {
          if (jobs.length >= query.maxResults) break;
          jobs.push(item);
        }
      } catch (err) {
        warnings.push(`InfoJobs (${cleanTerm}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return { jobs, warnings };
  }
}

export function parseInfoJobsSearchHtml(html: string): DiscoveredJob[] {
  const $ = cheerio.load(html);
  const results: DiscoveredJob[] = [];
  const seen = new Set<string>();

  $('.js_rowCard').each((_, el) => {
    const card = $(el);
    const holder = card.find('.js_cardLink, [data-href], [data-id]').first();
    const titleEl = card.find('.js_vacancyTitle, h2').first();
    const title = titleEl.text().replace(/\s+/g, ' ').trim();
    const linkHref =
      holder.attr('data-href') ||
      card.find('a[href*="/vaga-de-"]').first().attr('href') ||
      titleEl.closest('a').attr('href');
    if (!title || !linkHref) return;

    const externalId =
      holder.attr('data-id') ||
      linkHref.match(/__(\d+)\.aspx/i)?.[1] ||
      linkHref;
    if (seen.has(externalId)) return;
    seen.add(externalId);

    const fullUrl = linkHref.startsWith('http')
      ? linkHref
      : `https://www.infojobs.com.br${linkHref.startsWith('/') ? '' : '/'}${linkHref}`;

    const companyLink = card.find('a[href*="empresa-"]').first();
    const companyClone = companyLink.clone();
    companyClone.find('span[data-bs-toggle], svg, script').remove();
    const company = companyClone.text().replace(/\s+/g, ' ').trim() || 'Empresa confidencial';

    const locBlock = card.find('.mb-8').first().clone();
    locBlock.find('[hidden], .js_divUserVagaDistance').remove();
    const location = locBlock.text().replace(/\s+/g, ' ').trim() || 'Brasil';

    const dateAttr = card.find('.js_date').first().attr('data-value');
    const postedAt = dateAttr ? parseInfoJobsDate(dateAttr) : null;

    const metaBlocks = card
      .find('.d-inline-flex.flex-wrap > div')
      .map((__, node) => $(node).text().replace(/\s+/g, ' ').trim())
      .get()
      .filter(Boolean);

    const summary = card
      .find('.text-medium')
      .last()
      .text()
      .replace(/\s+/g, ' ')
      .trim();

    const metaText = metaBlocks.join(' · ');
    const fullText = `${title} ${location} ${metaText} ${summary}`;
    const salaryText =
      metaBlocks.find((m) => /r\$\s*\d/i.test(m)) ?? extractSalarySnippet(fullText);

    results.push({
      externalId: `infojobs:${externalId}`,
      platform: 'infojobs',
      title,
      company,
      location,
      workMode: inferWorkMode(fullText),
      contractType: inferContractType(fullText),
      salaryText,
      description: [metaText, summary].filter(Boolean).join('\n') || title,
      url: fullUrl,
      applyUrl: fullUrl,
      postedAt,
    });
  });

  return results;
}

function parseInfoJobsDate(raw: string): string | null {
  const normalized = raw.trim().replace(/\//g, '-').replace(' ', 'T');
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}
