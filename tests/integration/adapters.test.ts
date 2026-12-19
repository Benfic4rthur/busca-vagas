import { describe, expect, it } from 'vitest';
import { DEFAULT_PLATFORMS } from '../../src/main/db/repositories';
import { GreenhouseAdapter } from '../../src/main/jobs/adapters/greenhouseAdapter';
import { LeverAdapter } from '../../src/main/jobs/adapters/leverAdapter';
import { parseVagasSearchHtml } from '../../src/main/jobs/adapters/vagasAdapter';
import { parseGupyCareerPageHtml } from '../../src/main/jobs/adapters/gupyAdapter';
import { parseJsonLdJobs } from '../../src/main/jobs/adapters/corporateAdapter';

describe('Job Platform Adapters (Structured Parsing & Official Endpoints)', () => {
  it('parses Greenhouse official API response cleanly', async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          jobs: [
            {
              id: 5511,
              title: 'Senior Backend Engineer',
              absolute_url: 'https://boards.greenhouse.io/acme/jobs/5511',
              updated_at: '2026-12-01T10:00:00Z',
              location: { name: 'Remote - Brazil' },
              content: '&lt;p&gt;TypeScript, Node.js, PostgreSQL. Salário R$ 18.000&lt;/p&gt;',
            },
          ],
        }),
        { status: 200 }
      );

    const adapter = new GreenhouseAdapter();
    const res = await adapter.search(
      { terms: ['Backend Engineer'], locations: ['Brasil'], workModes: ['remote'], maxResults: 10 },
      {
        config: { ...DEFAULT_PLATFORMS[0], targets: ['acme'] },
        authToken: null,
        fetchImpl: mockFetch,
      }
    );

    expect(res.jobs).toHaveLength(1);
    expect(res.jobs[0].workMode).toBe('remote');
    expect(res.jobs[0].salaryText).toContain('R$ 18.000');
    expect(res.jobs[0].description).toContain('PostgreSQL');
  });

  it('parses Lever official Postings API response cleanly', async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify([
          {
            id: 'abc-123',
            text: 'Full Stack Developer',
            hostedUrl: 'https://jobs.lever.co/demo/abc-123',
            applyUrl: 'https://jobs.lever.co/demo/abc-123/apply',
            workplaceType: 'remote',
            descriptionPlain: 'React + TypeScript + Node.js',
            categories: { location: 'Brazil', commitment: 'Full-time' },
          },
        ]),
        { status: 200 }
      );

    const adapter = new LeverAdapter();
    const res = await adapter.search(
      { terms: ['Full Stack'], locations: ['Brazil'], workModes: ['remote'], maxResults: 5 },
      {
        config: { ...DEFAULT_PLATFORMS[1], targets: ['demo'] },
        authToken: null,
        fetchImpl: mockFetch,
      }
    );

    expect(res.jobs).toHaveLength(1);
    expect(res.jobs[0].applyUrl).toBe('https://jobs.lever.co/demo/abc-123/apply');
    expect(res.jobs[0].contractType).toBe('clt');
  });

  it('parses Vagas.com.br public listing HTML', () => {
    const html = `
      <ul>
        <li class="vaga">
          <a class="link-detalhes-vaga" data-id-vaga="2847077" title="Desenvolvedor Full Stack" href="/vagas/v2847077/desenvolvedor-full-stack">Desenvolvedor Full Stack</a>
          <span class="emprVaga">Empresa Exemplo</span>
          <span class="vaga-local">São Paulo - SP (Híbrido)</span>
          <div class="detalhes"><p>Atuação CLT com React e Node.js.</p></div>
        </li>
      </ul>
    `;
    const jobs = parseVagasSearchHtml(html);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].externalId).toBe('2847077');
    expect(jobs[0].company).toBe('Empresa Exemplo');
    expect(jobs[0].workMode).toBe('hybrid');
    expect(jobs[0].contractType).toBe('clt');
  });

  it('parses Gupy corporate __NEXT_DATA__ JSON payload', () => {
    const nextData = {
      props: {
        pageProps: {
          careerPage: { name: 'Empresa Gupy Teste' },
          jobs: [
            {
              id: 777,
              careerPageId: 10,
              name: 'Engenheiro de Dados Pleno',
              city: 'Belo Horizonte',
              state: 'MG',
              isRemoteWork: true,
              type: 'vacancy_type_effective',
              description: '<p>Python, SQL e Spark</p>',
            },
          ],
        },
      },
    };
    const html = `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script></body></html>`;
    const jobs = parseGupyCareerPageHtml(html, 'teste');
    expect(jobs).toHaveLength(1);
    expect(jobs[0].title).toBe('Engenheiro de Dados Pleno');
    expect(jobs[0].company).toBe('Empresa Gupy Teste');
    expect(jobs[0].workMode).toBe('remote');
  });

  it('parses Schema.org JobPosting JSON-LD from corporate career pages', () => {
    const ld = {
      '@context': 'https://schema.org',
      '@type': 'JobPosting',
      title: 'Software Engineer',
      description: '<p>Build resilient distributed systems in TypeScript.</p>',
      jobLocationType: 'TELECOMMUTE',
      employmentType: 'FULL_TIME',
      hiringOrganization: { name: 'CorpBrasil' },
      url: 'https://corpbrasil.com.br/carreiras/software-engineer',
    };
    const html = `<html><head><script type="application/ld+json">${JSON.stringify(ld)}</script></head></html>`;
    const jobs = parseJsonLdJobs(html, 'https://corpbrasil.com.br/carreiras');
    expect(jobs).toHaveLength(1);
    expect(jobs[0].company).toBe('CorpBrasil');
    expect(jobs[0].workMode).toBe('remote');
  });
});
