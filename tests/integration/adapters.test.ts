import { describe, expect, it } from 'vitest';
import { DEFAULT_PLATFORMS } from '../../src/main/db/repositories';
import { GreenhouseAdapter } from '../../src/main/jobs/adapters/greenhouseAdapter';
import { LeverAdapter } from '../../src/main/jobs/adapters/leverAdapter';
import { parseVagasSearchHtml } from '../../src/main/jobs/adapters/vagasAdapter';
import { parseGupyCareerPageHtml } from '../../src/main/jobs/adapters/gupyAdapter';
import { parseInfoJobsSearchHtml } from '../../src/main/jobs/adapters/infojobsAdapter';
import { InHireAdapter, parseInHirePublicPagesPayload } from '../../src/main/jobs/adapters/inhireAdapter';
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

  it('parses InfoJobs public listing HTML cleanly', () => {
    const html = `
      <div class="js_rowCard active">
        <div id="vacancy12321574" data-id="12321574" class="js_cardLink" data-href="/vaga-de-desenvolvedor-full-stack-pleno__12321574.aspx">
          <div hidden class="js_date" data-value="2026/12/19 10:26:00"></div>
          <a href="/vaga-de-desenvolvedor-full-stack-pleno__12321574.aspx">
            <h2 class="js_vacancyTitle">Desenvolvedor Full Stack Pleno</h2>
          </a>
          <a href="https://www.infojobs.com.br/empresa-tech-brasil__99.aspx">Tech Brasil</a>
          <div class="mb-8">São Paulo - SP<span hidden class="js_divUserVagaDistance">, 0 Km</span></div>
          <div class="d-inline-flex flex-wrap">
            <div>R$ 8.500,00</div>
            <div>Remoto</div>
          </div>
          <div class="text-medium">Vaga CLT para atuação com TypeScript e Node.js.</div>
        </div>
      </div>
    `;
    const jobs = parseInfoJobsSearchHtml(html);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].platform).toBe('infojobs');
    expect(jobs[0].externalId).toBe('infojobs:12321574');
    expect(jobs[0].company).toBe('Tech Brasil');
    expect(jobs[0].salaryText).toContain('R$ 8.500,00');
    expect(jobs[0].workMode).toBe('remote');
    expect(jobs[0].contractType).toBe('clt');
  });

  it('parses InHire public career page API response cleanly', async () => {
    const payload = {
      companyName: 'Acme Brasil',
      jobsPage: [
        {
          jobId: 'ih-900',
          displayName: 'Engenheiro Backend Node.js',
          location: { city: 'Curitiba', state: 'PR', country: 'Brasil' },
          workplaceType: 'remote',
          employmentType: 'CLT',
          description: '<p>TypeScript, Node.js e PostgreSQL. R$ 11.000</p>',
          publishedAt: '2026-12-18T12:00:00Z',
        },
      ],
    };
    const direct = parseInHirePublicPagesPayload(payload, 'acmebrasil');
    expect(direct).toHaveLength(1);
    expect(direct[0].url).toBe('https://acmebrasil.inhire.app/vagas/ih-900');

    const mockFetch: typeof fetch = async (_url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      expect(headers['X-Tenant']).toBe('acmebrasil');
      return new Response(JSON.stringify(payload), { status: 200 });
    };
    const adapter = new InHireAdapter();
    const res = await adapter.search(
      { terms: ['Node.js'], locations: ['Brasil'], workModes: ['remote'], maxResults: 10 },
      {
        config: {
          id: 'inhire',
          name: 'InHire',
          enabled: true,
          allowAutonomous: false,
          capabilityStatus: 'assisted_only',
          notes: '',
          targets: ['acmebrasil.inhire.app'],
          maxResultsPerRun: 10,
        },
        authToken: null,
        fetchImpl: mockFetch,
      }
    );
    expect(res.jobs).toHaveLength(1);
    expect(res.jobs[0].company).toBe('Acme Brasil');
    expect(res.jobs[0].salaryText).toContain('R$ 11.000');
  });
});
