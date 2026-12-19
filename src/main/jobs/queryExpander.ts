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

/**
 * Generates varied search terms and equivalent job titles combining deterministic
 * synonym tables with an optional fast/economical Groq call.
 */
export async function expandSearchTerms(
  profile: ProfessionalProfile,
  groq?: GroqManager
): Promise<string[]> {
  const baseTerms = new Set<string>();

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

  return Array.from(baseTerms).slice(0, 10);
}
