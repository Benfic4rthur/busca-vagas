import type { ContractType, PlatformConfig, PlatformId, WorkMode } from '../../shared/types';

export interface DiscoveredJob {
  externalId: string;
  platform: PlatformId;
  title: string;
  company: string;
  location: string;
  workMode: WorkMode;
  contractType: ContractType;
  salaryText: string | null;
  description: string;
  url: string;
  applyUrl: string;
  postedAt: string | null;
}

export interface JobSearchQuery {
  terms: string[];
  locations: string[];
  workModes: WorkMode[];
  maxResults: number;
}

export interface AdapterSearchContext {
  config: PlatformConfig;
  authToken: string | null;
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
}

export interface AdapterSearchResult {
  jobs: DiscoveredJob[];
  warnings: string[];
}

export interface JobPlatformAdapter {
  readonly id: PlatformId;
  readonly name: string;
  search(query: JobSearchQuery, ctx: AdapterSearchContext): Promise<AdapterSearchResult>;
}

export class JobAdapterRegistry {
  private readonly adapters = new Map<PlatformId, JobPlatformAdapter>();

  register(adapter: JobPlatformAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  get(id: PlatformId): JobPlatformAdapter | undefined {
    return this.adapters.get(id);
  }

  list(): JobPlatformAdapter[] {
    return Array.from(this.adapters.values());
  }
}

export function inferWorkMode(text: string): WorkMode {
  const lower = (text || '').toLowerCase();
  if (/\b(remoto|remote|home\s*office|anywhere|100%\s*remoto|teletrabalho)\b/.test(lower)) {
    return 'remote';
  }
  if (/\b(h[ií]brido|hybrid)\b/.test(lower)) {
    return 'hybrid';
  }
  if (/\b(presencial|on-?site|onsite|in-?office)\b/.test(lower)) {
    return 'onsite';
  }
  return 'any';
}

export function inferContractType(text: string): ContractType {
  const lower = (text || '').toLowerCase();
  if (/\b(clt|efetivo|full[- ]?time)\b/.test(lower)) return 'clt';
  if (/\b(pj|pessoa\s*jur[ií]dica|contractor|b2b)\b/.test(lower)) return 'pj';
  if (/\b(est[aá]gio|intern(ship)?)\b/.test(lower)) return 'internship';
  if (/\b(freelance|freela)\b/.test(lower)) return 'freelance';
  if (/\b(tempor[aá]ri[oa]|temporary|contract)\b/.test(lower)) return 'temporary';
  return 'any';
}

export function matchesSearchTerms(
  haystack: string,
  terms: string[]
): boolean {
  if (terms.length === 0) return true;
  const normHaystack = haystack
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

  return terms.some((term) => {
    const normTerm = term
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .trim();
    if (!normTerm) return false;
    if (normHaystack.includes(normTerm)) return true;
    const words = normTerm.split(/\s+/).filter((w) => w.length >= 3);
    if (words.length >= 2) {
      const matched = words.filter((w) => normHaystack.includes(w)).length;
      return matched >= Math.ceil(words.length * 0.7);
    }
    return false;
  });
}
