/**
 * Validation of the inline "Editar chave" form. Mirrors UpdateGroqKeyMetaSchema so the user sees
 * a clear message and a disabled "Salvar" button instead of an internal validation error.
 */
export const KEY_META_LIMITS = { label: 80, orgGroup: 80, projectGroup: 80 } as const;

export interface KeyMetaDraft {
  label: string;
  orgGroup: string;
  projectGroup: string;
}

/** Returns a user-facing message for the first invalid field, or null when the draft can be saved. */
export function validateKeyMetaDraft(draft: KeyMetaDraft): string | null {
  const label = draft.label.trim();
  if (!label) return 'Informe um nome para a chave.';
  if (label.length > KEY_META_LIMITS.label) return `O nome pode ter no máximo ${KEY_META_LIMITS.label} caracteres.`;
  if (draft.orgGroup.trim().length > KEY_META_LIMITS.orgGroup) {
    return `A organização pode ter no máximo ${KEY_META_LIMITS.orgGroup} caracteres.`;
  }
  if (draft.projectGroup.trim().length > KEY_META_LIMITS.projectGroup) {
    return `O projeto pode ter no máximo ${KEY_META_LIMITS.projectGroup} caracteres.`;
  }
  return null;
}
