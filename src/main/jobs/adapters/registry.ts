import type { PlatformId } from '../../../shared/types';
import { JobAdapterRegistry, type AdapterSearchResult, type JobPlatformAdapter } from '../adapter';
import { AshbyAdapter } from './ashbyAdapter';
import { CorporateJsonLdAdapter } from './corporateAdapter';
import { GreenhouseAdapter } from './greenhouseAdapter';
import { GupyAdapter } from './gupyAdapter';
import { InfoJobsAdapter } from './infojobsAdapter';
import { InHireAdapter } from './inhireAdapter';
import { LeverAdapter } from './leverAdapter';
import { ArbeitnowAdapter, RemotiveAdapter } from './remotiveAdapter';
import { VagasAdapter } from './vagasAdapter';

/**
 * Transparent adapters for platforms that enforce anti-bot protections, CAPTCHAs,
 * or restrictive Terms of Service. We never bypass security controls or scrape unauthorized APIs.
 */
class RestrictedPlatformAdapter implements JobPlatformAdapter {
  constructor(
    public readonly id: PlatformId,
    public readonly name: string,
    private readonly reason: string
  ) {}

  async search(): Promise<AdapterSearchResult> {
    return {
      jobs: [],
      warnings: [`${this.name}: busca automatizada indisponível (${this.reason}).`],
    };
  }
}

export function createDefaultAdapterRegistry(): JobAdapterRegistry {
  const registry = new JobAdapterRegistry();
  registry.register(new GreenhouseAdapter());
  registry.register(new LeverAdapter());
  registry.register(new AshbyAdapter());
  registry.register(new RemotiveAdapter());
  registry.register(new ArbeitnowAdapter());
  registry.register(new VagasAdapter());
  registry.register(new GupyAdapter());
  registry.register(new InfoJobsAdapter());
  registry.register(new InHireAdapter());
  registry.register(new CorporateJsonLdAdapter());
  registry.register(
    new RestrictedPlatformAdapter(
      'linkedin',
      'LinkedIn',
      'restrições de termos de uso e controles anti-automação — use acompanhamento manual/assistido'
    )
  );
  registry.register(
    new RestrictedPlatformAdapter(
      'indeed',
      'Indeed',
      'API pública restrita a parceiros e proteção Cloudflare ativa'
    )
  );
  registry.register(
    new RestrictedPlatformAdapter(
      'glassdoor',
      'Glassdoor',
      'acesso autenticado obrigatório e proteção anti-bot ativa'
    )
  );
  return registry;
}
