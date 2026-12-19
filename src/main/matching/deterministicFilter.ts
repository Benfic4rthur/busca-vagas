import type { JobRecord, ProfessionalProfile } from '../../shared/types';
import { detectExpiredJob } from '../jobs/deduplicator';

export interface DeterministicFilterResult {
  passed: boolean;
  reason: string | null;
  expired: boolean;
}

/**
 * Evaluates hard user rules BEFORE spending Groq API tokens.
 * Crucial invariant: missing information in a job description is NEVER treated as an incompatibility.
 */
export function evaluateDeterministicCriteria(
  job: Pick<
    JobRecord,
    'title' | 'company' | 'location' | 'workMode' | 'contractType' | 'description' | 'postedAt'
  >,
  profile: ProfessionalProfile
): DeterministicFilterResult {
  const expiredCheck = detectExpiredJob(job);
  if (expiredCheck.expired) {
    return { passed: false, reason: expiredCheck.reason, expired: true };
  }

  const companyLower = job.company.toLowerCase();
  for (const excluded of profile.excludedCompanies) {
    const clean = excluded.trim().toLowerCase();
    if (clean && companyLower.includes(clean)) {
      return {
        passed: false,
        reason: `Empresa "${job.company}" consta na lista de exclusão ("${excluded}").`,
        expired: false,
      };
    }
  }

  const combinedLower = `${job.title}\n${job.description}`.toLowerCase();
  for (const kw of profile.excludedKeywords) {
    const clean = kw.trim().toLowerCase();
    if (clean && combinedLower.includes(clean)) {
      return {
        passed: false,
        reason: `Contém termo excludente configurado pelo usuário: "${kw}".`,
        expired: false,
      };
    }
  }

  if (profile.mandatoryKeywords.length > 0) {
    const missing = profile.mandatoryKeywords.filter((kw) => {
      const clean = kw.trim().toLowerCase();
      return clean && !combinedLower.includes(clean);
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
      reason: `Regime explícito "${job.contractType}" incompatível com os regimes aceitos (${profile.contractTypes.join(', ')}).`,
      expired: false,
    };
  }

  return { passed: true, reason: null, expired: false };
}
