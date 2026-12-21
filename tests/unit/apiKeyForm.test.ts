import { describe, expect, it } from 'vitest';
import { validateKeyMetaDraft } from '../../src/renderer/pages/apiKeyForm';
import { UpdateGroqKeyMetaSchema } from '../../src/shared/ipc';

const base = { label: 'Conta pessoal', orgGroup: '', projectGroup: 'default' };

describe('Editar chave — validação do formulário', () => {
  it('bloqueia Salvar quando o nome está vazio ou só com espaços', () => {
    expect(validateKeyMetaDraft({ ...base, label: '' })).toBe('Informe um nome para a chave.');
    expect(validateKeyMetaDraft({ ...base, label: '   ' })).toBe('Informe um nome para a chave.');
  });

  it('bloqueia campos acima do limite aceito pelo app', () => {
    expect(validateKeyMetaDraft({ ...base, label: 'x'.repeat(81) })).toMatch(/máximo 80/);
    expect(validateKeyMetaDraft({ ...base, orgGroup: 'o'.repeat(81) })).toMatch(/organização/);
    expect(validateKeyMetaDraft({ ...base, projectGroup: 'p'.repeat(81) })).toMatch(/projeto/);
  });

  it('o que o formulário libera é sempre aceito pelo app (sem erro interno de validação)', () => {
    const drafts = [
      base,
      { ...base, orgGroup: 'org-time' },
      { label: '  Conta 2  ', orgGroup: '  ', projectGroup: '' },
      { label: 'x'.repeat(80), orgGroup: 'o'.repeat(80), projectGroup: 'p'.repeat(80) },
    ];
    for (const d of drafts) {
      expect(validateKeyMetaDraft(d)).toBeNull();
      // Same payload the page sends in saveEditKey().
      const payload = {
        id: 'key-1',
        label: d.label.trim(),
        orgGroup: d.orgGroup.trim(),
        projectGroup: d.projectGroup.trim() || 'default',
        planTier: 'free' as const,
        allowPaidUsage: false,
      };
      expect(UpdateGroqKeyMetaSchema.safeParse(payload).success).toBe(true);
    }
    // And an empty name would really have failed in the app.
    expect(UpdateGroqKeyMetaSchema.safeParse({ id: 'key-1', label: '' }).success).toBe(false);
  });
});
