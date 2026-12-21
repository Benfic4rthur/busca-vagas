import crypto from 'node:crypto';
import type { ProfessionalProfile } from '../../shared/types';
import type { GroqManager } from '../groq/manager';
import { parseLooseJsonObject } from '../profile/profileService';

const ROLE_EQUIVALENTS: Record<string, string[]> = {
  'desenvolvedor full stack': ['full stack developer', 'fullstack engineer', 'software engineer', 'engenheiro de software'],
  'desenvolvedor backend': ['backend engineer', 'back-end developer', 'engenheiro backend', 'software engineer'],
  'desenvolvedor frontend': ['frontend engineer', 'front-end developer', 'react developer', 'ui engineer'],
  'engenheiro de software': ['software engineer', 'desenvolvedor de software', 'backend developer', 'full stack developer'],
  'cientista de dados': ['data scientist', 'machine learning engineer', 'ai engineer'],
  'analista de dados': ['data analyst', 'analytics engineer', 'bi analyst'],
  'engenheiro de dados': ['data engineer', 'analytics engineer'],
  'devops': ['site reliability engineer', 'sre', 'cloud engineer', 'platform engineer'],
  'product manager': ['gerente de produto', 'product owner', 'apm'],
  'qa': ['quality assurance', 'test automation engineer', 'sdet', 'analista de testes'],
};

export interface SearchTermCache {
  getAiCache<T>(cacheKey: string, scopeHash: string): T | null;
  setAiCache(cacheKey: string, kind: string, scopeHash: string, value: unknown, estimatedTokens?: number): void;
}

export const SEARCH_TERMS_CACHE_KEY = 'search_terms:v1';

/** Hash of the profile fields that influence search terms (cache invalidates when they change). */
export function searchTermsScopeHash(profile: ProfessionalProfile): string {
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        roles: profile.desiredRoles.map((r) => r.trim().toLowerCase()).sort(),
        headline: profile.headline.trim().toLowerCase(),
        firstRole: profile.experiences[0]?.role?.trim().toLowerCase() ?? '',
        skills: profile.skills.slice(0, 8).map((s) => s.trim().toLowerCase()),
      })
    )
    .digest('hex');
}

/**
 * Generates varied search terms and equivalent job titles combining deterministic
 * synonym tables with an optional fast/economical Groq call. The AI expansion is cached
 * persistently (keyed by the relevant profile fields) so it runs once per profile change,
 * not once per search cycle.
 */
export async function expandSearchTerms(
  profile: ProfessionalProfile,
  groq?: GroqManager,
  options?: { cache?: SearchTermCache; excludedTerms?: string[] }
): Promise<string[]> {
  const excluded = (options?.excludedTerms ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean);
  const isExcluded = (term: string) => {
    const lower = term.toLowerCase();
    return excluded.some((ex) => lower.includes(ex));
  };
  const scopeHash = searchTermsScopeHash(profile);
  const cached = options?.cache?.getAiCache<string[]>(SEARCH_TERMS_CACHE_KEY, scopeHash);
  if (cached && Array.isArray(cached) && cached.length > 0) {
    return cached.filter((t) => !isExcluded(t)).slice(0, 10);
  }

  const { terms, usedAi } = await expandSearchTermsUncached(profile, groq);
  // Only AI-expanded results are cached: deterministic terms cost nothing, and caching them after
  // a failed AI call would freeze a poorer list until the profile changes.
  if (usedAi) {
    options?.cache?.setAiCache(SEARCH_TERMS_CACHE_KEY, 'search_terms', scopeHash, terms, 330);
  }
  const filtered = terms.filter((t) => !isExcluded(t));
  return filtered.length > 0 ? filtered : terms.slice(0, 1);
}

async function expandSearchTermsUncached(
  profile: ProfessionalProfile,
  groq?: GroqManager
): Promise<{ terms: string[]; usedAi: boolean }> {
  const baseTerms = new Set<string>();
  let usedAi = false;

  for (const role of profile.desiredRoles) {
    if (role.trim()) baseTerms.add(role.trim());
  }
  if (baseTerms.size === 0 && profile.headline.trim()) {
    baseTerms.add(profile.headline.trim());
  }
  if (baseTerms.size === 0 && profile.experiences[0]?.role) {
    baseTerms.add(profile.experiences[0].role.trim());
  }

  // Deterministic bilingual role equivalents
  for (const term of Array.from(baseTerms)) {
    const lower = term.toLowerCase();
    for (const [key, equivalents] of Object.entries(ROLE_EQUIVALENTS)) {
      if (lower.includes(key) || key.includes(lower)) {
        for (const eq of equivalents) baseTerms.add(eq);
      }
    }
  }

  // Optional fast Groq expansion when a valid key is available
  if (groq && groq.hasAnyConfiguredKey() && baseTerms.size > 0) {
    try {
      const seed = Array.from(baseTerms).slice(0, 4).join(', ');
      const topSkills = profile.skills.slice(0, 8).join(', ');
      const res = await groq.complete({
        taskName: 'expand_search_queries',
        taskType: 'routine',
        complexity: 'simple',
        jsonMode: true,
        temperature: 0.2,
        maxTokens: 250,
        messages: [
          {
            role: 'system',
            content:
              'Gere até 6 títulos equivalentes de vagas (em português e inglês) para busca em portais de emprego. Retorne JSON {"terms": string[]}.',
          },
          {
            role: 'user',
            content: `Cargos desejados: ${seed}\nCompetências principais: ${topSkills}`,
          },
        ],
      });
      const parsed = parseLooseJsonObject(res.content) as { terms?: unknown };
      if (Array.isArray(parsed.terms)) {
        usedAi = true;
        for (const t of parsed.terms) {
          if (typeof t === 'string' && t.trim().length >= 3) {
            baseTerms.add(t.trim());
          }
        }
      }
    } catch {
      // Fall back gracefully to deterministic terms
    }
  }

  if (baseTerms.size === 0) {
    baseTerms.add('desenvolvedor');
    baseTerms.add('software engineer');
  }

  return { terms: Array.from(baseTerms).slice(0, 10), usedAi };
}
