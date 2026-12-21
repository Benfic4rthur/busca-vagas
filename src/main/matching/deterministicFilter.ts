import type { AgentRule, JobRecord, ProfessionalProfile } from '../../shared/types';
import { detectExpiredJob } from '../jobs/deduplicator';
import { parseMonthlyBrlSalary } from './salaryParser';
import { normalizeText } from './textNormalize';

export { parseMonthlyBrlSalary };

export interface DeterministicFilterResult {
  passed: boolean;
  reason: string | null;
  expired: boolean;
}

export type SeniorityLevel = ProfessionalProfile['seniority'];

const SENIORITY_RANK: Record<SeniorityLevel, number> = {
  intern: 0,
  junior: 1,
  mid: 2,
  senior: 3,
  staff: 4,
  lead: 4,
  manager: 5,
  director: 6,
  unknown: -1,
};

export const SENIORITY_LABELS: Record<SeniorityLevel, string> = {
  intern: 'estágio',
  junior: 'júnior',
  mid: 'pleno',
  senior: 'sênior',
  staff: 'especialista',
  lead: 'liderança técnica',
  manager: 'gestão',
  director: 'diretoria',
  unknown: 'não informada',
};

/** Detects the seniority stated in a job title. Returns 'unknown' when the title does not say. */
export function detectJobSeniority(title: string): SeniorityLevel {
  const t = ` ${normalizeText(title).replace(/[^a-z0-9]+/g, ' ')} `;
  if (/ (diretor|diretora|director|vp|head of) /.test(t)) return 'director';
  if (/ (gerente|manager|coordenador|coordenadora|head) /.test(t)) return 'manager';
  if (/ (tech lead|lider|lead|leader|tl) /.test(t)) return 'lead';
  if (/ (staff|principal|especialista|specialist) /.test(t)) return 'staff';
  if (/ (senior|sr) /.test(t)) return 'senior';
  if (/ (pleno|mid|mid level|pl|intermediate) /.test(t)) return 'mid';
  if (/ (junior|jr|entry level|associate) /.test(t)) return 'junior';
  if (/ (estagio|estagiario|estagiaria|intern|internship|trainee|aprendiz) /.test(t)) return 'intern';
  return 'unknown';
}

/**
 * Evaluates hard user rules BEFORE spending Groq API tokens.
 * Crucial invariant: missing information in a job description is NEVER treated as an incompatibility.
 * `rules` are the permanent instructions given in the agent chat (e.g. minimum salary per seniority).
 */
export function evaluateDeterministicCriteria(
  job: Pick<
    JobRecord,
    'title' | 'company' | 'location' | 'workMode' | 'contractType' | 'description' | 'postedAt'
  > &
    Partial<Pick<JobRecord, 'salaryText'>>,
  profile: ProfessionalProfile,
  rules: AgentRule[] = []
): DeterministicFilterResult {
  const expiredCheck = detectExpiredJob(job);
  if (expiredCheck.expired) {
    return { passed: false, reason: expiredCheck.reason, expired: true };
  }
  const active = rules.filter((r) => r.active);

  const companyNorm = normalizeText(job.company);
  const excludedCompanies = [
    ...profile.excludedCompanies,
    ...active.filter((r) => r.kind === 'exclude_company').map((r) => String(r.payload.company ?? '')),
  ];
  for (const excluded of excludedCompanies) {
    const clean = normalizeText(excluded);
    if (clean && companyNorm.includes(clean)) {
      return {
        passed: false,
        reason: `Empresa "${job.company}" consta na lista de exclusão ("${excluded}").`,
        expired: false,
      };
    }
  }

  const combinedNorm = normalizeText(`${job.title} ${job.description}`);
  for (const kw of profile.excludedKeywords) {
    const clean = normalizeText(kw);
    if (clean && combinedNorm.includes(clean)) {
      return {
        passed: false,
        reason: `Contém termo excludente configurado pelo usuário: "${kw}".`,
        expired: false,
      };
    }
  }
  // Chat rules like "pare de buscar vagas de suporte" target the role itself, so they are matched
  // against the title only (a description saying "suporte ao cliente" must not discard a dev role).
  const titleNorm = normalizeText(job.title);
  for (const rule of active.filter((r) => r.kind === 'exclude_keyword')) {
    const kw = String(rule.payload.keyword ?? '').trim();
    const kwNorm = normalizeText(kw);
    if (kwNorm && titleNorm.includes(kwNorm)) {
      return {
        passed: false,
        reason: `Contém termo excludente configurado pelo usuário: "${kw}".`,
        expired: false,
      };
    }
  }

  if (profile.mandatoryKeywords.length > 0) {
    const missing = profile.mandatoryKeywords.filter((kw) => {
      const clean = normalizeText(kw);
      return clean && !combinedNorm.includes(clean);
    });
    if (missing.length > 0) {
      return {
        passed: false,
        reason: `Não menciona critério obrigatório configurado: ${missing.join(', ')}.`,
        expired: false,
      };
    }
  }

  // Modality check: ONLY reject when the job EXPLICITLY specifies an incompatible work mode
  if (
    profile.workModes.length > 0 &&
    !profile.workModes.includes('any') &&
    job.workMode !== 'any' &&
    !profile.workModes.includes(job.workMode)
  ) {
    return {
      passed: false,
      reason: `Modalidade explícita "${job.workMode}" incompatível com as preferências (${profile.workModes.join(', ')}).`,
      expired: false,
    };
  }

  // Contract type check: ONLY reject when the job EXPLICITLY specifies an incompatible contract type
  if (
    profile.contractTypes.length > 0 &&
    !profile.contractTypes.includes('any') &&
    job.contractType !== 'any' &&
    !profile.contractTypes.includes(job.contractType)
  ) {
    return {
      passed: false,
      reason: `Contrato: regime explícito "${job.contractType}" incompatível com os regimes aceitos (${profile.contractTypes.join(', ')}).`,
      expired: false,
    };
  }

  // Seniority: only an explicit title level far from the profile (2+ levels) is discarded locally.
  const jobLevel = detectJobSeniority(job.title);
  const profileRank = SENIORITY_RANK[profile.seniority] ?? -1;
  const jobRank = SENIORITY_RANK[jobLevel];
  if (profileRank >= 0 && jobRank >= 0 && Math.abs(profileRank - jobRank) >= 2) {
    return {
      passed: false,
      reason: `Senioridade da vaga (${SENIORITY_LABELS[jobLevel]}) distante do seu nível (${SENIORITY_LABELS[profile.seniority]}).`,
      expired: false,
    };
  }

  // Salary: only an explicit monthly BRL salary below the configured minimum is discarded.
  const salary = parseMonthlyBrlSalary(`${job.salaryText ?? ''}`) ?? null;
  if (salary !== null) {
    let minimum: number | null = null;
    let scope = '';
    const salaryRules = active.filter((r) => r.kind === 'min_salary' && Number(r.payload.amount) > 0);
    const specific = salaryRules.find((r) => r.payload.seniority && r.payload.seniority === jobLevel);
    const generic = salaryRules.find((r) => !r.payload.seniority);
    if (specific) {
      minimum = Number(specific.payload.amount);
      scope = ` para vagas ${SENIORITY_LABELS[jobLevel]}`;
    } else if (generic) {
      minimum = Number(generic.payload.amount);
    } else if (profile.desiredSalaryMin && profile.desiredSalaryCurrency === 'BRL') {
      minimum = profile.desiredSalaryMin;
    }
    if (minimum !== null && salary < minimum) {
      return {
        passed: false,
        reason: `Salário informado (até R$ ${salary.toLocaleString('pt-BR')}) abaixo do mínimo de R$ ${minimum.toLocaleString('pt-BR')}${scope}.`,
        expired: false,
      };
    }
  }

  return { passed: true, reason: null, expired: false };
}
