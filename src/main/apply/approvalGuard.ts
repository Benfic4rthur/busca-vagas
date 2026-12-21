import crypto from 'node:crypto';
import type { ProfessionalProfile } from '../../shared/types';
import type { InspectedField } from './domInspector';

function sha256(payload: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/**
 * Computes a deterministic fingerprint of all profile fields that materially affect
 * a prepared job application (personal data, resume, skills, history, preferences).
 * Changes to any of these fields automatically invalidate pending approvals.
 */
export function computeProfileApprovalHash(profile: ProfessionalProfile): string {
  return sha256({
    fullName: profile.fullName.trim(),
    email: profile.email.trim().toLowerCase(),
    phone: profile.phone.trim(),
    location: profile.location.trim(),
    linkedinUrl: profile.linkedinUrl.trim(),
    portfolioUrl: profile.portfolioUrl.trim(),
    githubUrl: profile.githubUrl.trim(),
    headline: profile.headline.trim(),
    summary: profile.summary.trim(),
    seniority: profile.seniority,
    yearsOfExperience: profile.yearsOfExperience,
    skills: [...profile.skills].map((s) => s.trim()),
    experiences: profile.experiences,
    education: profile.education,
    languages: profile.languages,
    certifications: [...profile.certifications].map((c) => c.trim()),
    desiredSalaryMin: profile.desiredSalaryMin,
    desiredSalaryCurrency: profile.desiredSalaryCurrency,
    availability: profile.availability.trim(),
    resumeFilePath: profile.resumeFilePath,
    resumeFileName: profile.resumeFileName,
    // Only included when present so approvals prepared before the EN resume existed stay valid.
    ...(profile.resumeEnFilePath
      ? { resumeEnFilePath: profile.resumeEnFilePath, resumeEnFileName: profile.resumeEnFileName }
      : {}),
  });
}

/**
 * Computes a deterministic fingerprint of the application form structure and values
 * at preparation time. If the remote form adds/changes fields, options, URL, or values
 * before submission, the pending approval is invalidated.
 */
export function computeFormApprovalHash(input: {
  url: string;
  stepSignature: string;
  fields: InspectedField[];
  filledFields: Record<string, string>;
  coverLetter: string | null;
  tailoredResumePath: string | null;
}): string {
  const normalizedFields = input.fields
    .map((f) => ({
      logicalKey: f.logicalKey,
      tag: f.tag,
      type: f.type,
      name: f.name,
      label: f.label,
      required: f.required,
      isSensitiveLegal: f.isSensitiveLegal,
      options: f.options.map((o) => ({ value: o.value, text: o.text })),
    }))
    .sort((a, b) => a.logicalKey.localeCompare(b.logicalKey));

  const sortedFilled = Object.keys(input.filledFields)
    .sort()
    .map((k) => [k, input.filledFields[k]]);

  return sha256({
    url: input.url,
    stepSignature: input.stepSignature,
    fields: normalizedFields,
    filledFields: sortedFilled,
    coverLetter: input.coverLetter ?? '',
    tailoredResumePath: input.tailoredResumePath ?? '',
  });
}
