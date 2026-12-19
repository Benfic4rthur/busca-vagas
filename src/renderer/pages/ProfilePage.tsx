import React, { useCallback, useEffect, useState } from 'react';
import { FileUp, Plus, Save, Sparkles, Trash2 } from 'lucide-react';
import type {
  ContractType,
  EducationItem,
  ExperienceItem,
  LanguageItem,
  ProfessionalProfile,
  QaMemoryItem,
  WorkMode,
} from '../../shared/types';
import { getApi } from '../lib/api';

type CsvFieldKey =
  | 'skills'
  | 'certifications'
  | 'desiredRoles'
  | 'desiredLocations'
  | 'targetCompanies'
  | 'excludedCompanies'
  | 'mandatoryKeywords'
  | 'excludedKeywords';

const CSV_FIELDS: CsvFieldKey[] = [
  'skills',
  'certifications',
  'desiredRoles',
  'desiredLocations',
  'targetCompanies',
  'excludedCompanies',
  'mandatoryKeywords',
  'excludedKeywords',
];

export function parseCsvList(text: string): string[] {
  return Array.from(
    new Set(
      text
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    )
  );
}

function buildCsvDrafts(profile: ProfessionalProfile): Record<CsvFieldKey, string> {
  return {
    skills: profile.skills.join(', '),
    certifications: profile.certifications.join(', '),
    desiredRoles: profile.desiredRoles.join(', '),
    desiredLocations: profile.desiredLocations.join(', '),
    targetCompanies: profile.targetCompanies.join(', '),
    excludedCompanies: profile.excludedCompanies.join(', '),
    mandatoryKeywords: profile.mandatoryKeywords.join(', '),
    excludedKeywords: profile.excludedKeywords.join(', '),
  };
}

function buildExpSkillDrafts(experiences: ExperienceItem[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const exp of experiences) {
    out[exp.id] = exp.skills.join(', ');
  }
  return out;
}

function createLocalId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export const ProfilePage: React.FC = () => {
  const [profile, setProfile] = useState<ProfessionalProfile | null>(null);
  const [csvDrafts, setCsvDrafts] = useState<Record<CsvFieldKey, string> | null>(null);
  const [expSkillDrafts, setExpSkillDrafts] = useState<Record<string, string>>({});
  const [qaList, setQaList] = useState<QaMemoryItem[]>([]);
  const [newQ, setNewQ] = useState('');
  const [newA, setNewA] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  const hydrateProfile = useCallback((p: ProfessionalProfile) => {
    setProfile(p);
    setCsvDrafts(buildCsvDrafts(p));
    setExpSkillDrafts(buildExpSkillDrafts(p.experiences));
  }, []);

  const load = useCallback(async () => {
    const [p, qa] = await Promise.all([getApi().getProfile(), getApi().listQaMemory()]);
    hydrateProfile(p);
    setQaList(qa);
  }, [hydrateProfile]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!profile || !csvDrafts) return <div className="empty-state">Carregando perfil...</div>;

  const updateField = <K extends keyof ProfessionalProfile>(
    key: K,
    val: ProfessionalProfile[K]
  ) => {
    setProfile((prev) => (prev ? { ...prev, [key]: val } : prev));
  };

  const handleCsvChange = (key: CsvFieldKey, raw: string) => {
    setCsvDrafts((prev) => (prev ? { ...prev, [key]: raw } : prev));
  };

  const commitCsvField = (key: CsvFieldKey) => {
    const parsed = parseCsvList(csvDrafts[key]);
    updateField(key, parsed);
    setCsvDrafts((prev) => (prev ? { ...prev, [key]: parsed.join(', ') } : prev));
  };

  const toggleWorkMode = (wm: WorkMode) => {
    const next = profile.workModes.includes(wm)
      ? profile.workModes.filter((x) => x !== wm)
      : [...profile.workModes, wm];
    updateField('workModes', next);
  };

  const toggleContract = (ct: ContractType) => {
    const next = profile.contractTypes.includes(ct)
      ? profile.contractTypes.filter((x) => x !== ct)
      : [...profile.contractTypes, ct];
    updateField('contractTypes', next);
  };

  const addExperience = () => {
    const newItem: ExperienceItem = {
      id: createLocalId('exp'),
      company: '',
      role: '',
      startDate: '',
      endDate: '',
      current: false,
      description: '',
      skills: [],
    };
    updateField('experiences', [...profile.experiences, newItem]);
    setExpSkillDrafts((prev) => ({ ...prev, [newItem.id]: '' }));
  };

  const updateExperience = (id: string, patch: Partial<ExperienceItem>) => {
    updateField(
      'experiences',
      profile.experiences.map((exp) => (exp.id === id ? { ...exp, ...patch } : exp))
    );
  };

  const removeExperience = (id: string) => {
    updateField(
      'experiences',
      profile.experiences.filter((exp) => exp.id !== id)
    );
    setExpSkillDrafts((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  };

  const addEducation = () => {
    const newItem: EducationItem = {
      id: createLocalId('edu'),
      institution: '',
      degree: '',
      field: '',
      startDate: '',
      endDate: '',
    };
    updateField('education', [...profile.education, newItem]);
  };

  const updateEducation = (id: string, patch: Partial<EducationItem>) => {
    updateField(
      'education',
      profile.education.map((ed) => (ed.id === id ? { ...ed, ...patch } : ed))
    );
  };

  const removeEducation = (id: string) => {
    updateField(
      'education',
      profile.education.filter((ed) => ed.id !== id)
    );
  };

  const addLanguage = () => {
    updateField('languages', [...profile.languages, { language: '', level: 'intermediate' }]);
  };

  const updateLanguage = (index: number, patch: Partial<LanguageItem>) => {
    updateField(
      'languages',
      profile.languages.map((l, idx) => (idx === index ? { ...l, ...patch } : l))
    );
  };

  const removeLanguage = (index: number) => {
    updateField(
      'languages',
      profile.languages.filter((_, idx) => idx !== index)
    );
  };

  const handleImportResume = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await getApi().importResumeDialog();
      if (!res.cancelled && res.profile) {
        hydrateProfile(res.profile);
        setFeedback(
          `Currículo "${res.profile.resumeFileName}" importado localmente (${res.extractedChars} caracteres). Clique em "Estruturar com IA" para preencher todos os campos automaticamente.`
        );
      }
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleStructureAi = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await getApi().parseProfileWithAi();
      hydrateProfile(res.profile);
      setFeedback(`Perfil estruturado com sucesso pelo modelo ${res.modelUsed}. Revise e salve.`);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSave = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      // Flush all pending CSV text drafts on save (never drop typed text)
      const flushedLists: Partial<Record<CsvFieldKey, string[]>> = {};
      for (const key of CSV_FIELDS) {
        flushedLists[key] = parseCsvList(csvDrafts[key]);
      }

      const normalizedExperiences: ExperienceItem[] = profile.experiences
        .map((exp) => ({
          ...exp,
          company: exp.company.trim(),
          role: exp.role.trim(),
          startDate: exp.startDate.trim(),
          endDate: exp.current ? '' : exp.endDate.trim(),
          description: exp.description.trim(),
          skills: parseCsvList(expSkillDrafts[exp.id] ?? exp.skills.join(', ')),
        }))
        .filter((exp) => exp.company || exp.role || exp.description);

      const normalizedEducation: EducationItem[] = profile.education
        .map((ed) => ({
          ...ed,
          institution: ed.institution.trim(),
          degree: ed.degree.trim(),
          field: ed.field.trim(),
          startDate: ed.startDate.trim(),
          endDate: ed.endDate.trim(),
        }))
        .filter((ed) => ed.institution || ed.degree || ed.field);

      const normalizedLanguages: LanguageItem[] = profile.languages
        .map((l) => ({ language: l.language.trim(), level: l.level }))
        .filter((l) => l.language.length > 0);

      // Strict allowlist payload (never sends server-managed resume paths or metadata)
      const payload = {
        fullName: profile.fullName.trim(),
        email: profile.email.trim(),
        phone: profile.phone.trim(),
        location: profile.location.trim(),
        linkedinUrl: profile.linkedinUrl.trim(),
        portfolioUrl: profile.portfolioUrl.trim(),
        githubUrl: profile.githubUrl.trim(),
        headline: profile.headline.trim(),
        summary: profile.summary.trim(),
        seniority: profile.seniority,
        yearsOfExperience: Number(profile.yearsOfExperience) || 0,
        skills: flushedLists.skills ?? profile.skills,
        experiences: normalizedExperiences,
        education: normalizedEducation,
        languages: normalizedLanguages,
        certifications: flushedLists.certifications ?? profile.certifications,
        desiredRoles: flushedLists.desiredRoles ?? profile.desiredRoles,
        desiredSalaryMin: profile.desiredSalaryMin,
        desiredSalaryCurrency: profile.desiredSalaryCurrency,
        desiredLocations: flushedLists.desiredLocations ?? profile.desiredLocations,
        workModes: profile.workModes,
        contractTypes: profile.contractTypes,
        availability: profile.availability.trim(),
        targetCompanies: flushedLists.targetCompanies ?? profile.targetCompanies,
        excludedCompanies: flushedLists.excludedCompanies ?? profile.excludedCompanies,
        excludedKeywords: flushedLists.excludedKeywords ?? profile.excludedKeywords,
        mandatoryKeywords: flushedLists.mandatoryKeywords ?? profile.mandatoryKeywords,
      };

      const saved = await getApi().saveProfile(payload);
      hydrateProfile(saved);
      setFeedback('Perfil profissional, histórico completo e preferências salvos no banco local.');
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleAddQa = async () => {
    if (!newQ.trim() || !newA.trim()) return;
    await getApi().saveQaMemory({ questionOriginal: newQ, answer: newA });
    setNewQ('');
    setNewA('');
    setQaList(await getApi().listQaMemory());
  };

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">Perfil Profissional e Currículo</h1>
          <p className="page-subtitle">
            Base permanente de conhecimento do agente. Importe PDF ou DOCX e edite todos os detalhes do seu perfil.
          </p>
        </div>
        <div className="row">
          <button className="btn" disabled={busy} onClick={() => void handleImportResume()}>
            <FileUp size={15} /> Importar PDF / DOCX
          </button>
          <button
            className="btn"
            disabled={busy || !profile.resumeFileName}
            onClick={() => void handleStructureAi()}
          >
            <Sparkles size={15} /> Estruturar com IA (Groq)
          </button>
          <button className="btn btn-primary" disabled={busy} onClick={() => void handleSave()}>
            <Save size={15} /> Salvar Perfil
          </button>
        </div>
      </div>

      {feedback && <div className="alert">{feedback}</div>}

      {profile.resumeFileName && (
        <div className="alert alert-success">
          Currículo ativo: <strong>{profile.resumeFileName}</strong> ({profile.resumeRawText.length}{' '}
          caracteres extraídos localmente)
        </div>
      )}

      <div className="card stack">
        <h2 className="card-title">Dados Profissionais e Links</h2>
        <div className="grid-3">
          <div>
            <label className="field-label">Nome completo</label>
            <input
              className="input"
              value={profile.fullName}
              onChange={(e) => updateField('fullName', e.target.value)}
            />
          </div>
          <div>
            <label className="field-label">E-mail</label>
            <input
              className="input"
              value={profile.email}
              onChange={(e) => updateField('email', e.target.value)}
            />
          </div>
          <div>
            <label className="field-label">Telefone / WhatsApp</label>
            <input
              className="input"
              value={profile.phone}
              onChange={(e) => updateField('phone', e.target.value)}
            />
          </div>
          <div>
            <label className="field-label">Localização</label>
            <input
              className="input"
              value={profile.location}
              onChange={(e) => updateField('location', e.target.value)}
            />
          </div>
          <div>
            <label className="field-label">LinkedIn (https://...)</label>
            <input
              className="input"
              placeholder="https://linkedin.com/in/..."
              value={profile.linkedinUrl}
              onChange={(e) => updateField('linkedinUrl', e.target.value)}
            />
          </div>
          <div>
            <label className="field-label">GitHub (https://...)</label>
            <input
              className="input"
              placeholder="https://github.com/..."
              value={profile.githubUrl}
              onChange={(e) => updateField('githubUrl', e.target.value)}
            />
          </div>
          <div>
            <label className="field-label">Portfólio / Site Pessoal (https://...)</label>
            <input
              className="input"
              placeholder="https://meuportfolio.dev"
              value={profile.portfolioUrl}
              onChange={(e) => updateField('portfolioUrl', e.target.value)}
            />
          </div>
          <div>
            <label className="field-label">Título profissional</label>
            <input
              className="input"
              placeholder="Ex: Engenheiro de Software Full Stack"
              value={profile.headline}
              onChange={(e) => updateField('headline', e.target.value)}
            />
          </div>
          <div>
            <label className="field-label">Senioridade</label>
            <select
              className="select"
              value={profile.seniority}
              onChange={(e) =>
                updateField('seniority', e.target.value as ProfessionalProfile['seniority'])
              }
            >
              <option value="intern">Estágio</option>
              <option value="junior">Júnior</option>
              <option value="mid">Pleno</option>
              <option value="senior">Sênior</option>
              <option value="staff">Staff / Principal</option>
              <option value="lead">Tech Lead</option>
              <option value="manager">Gerência</option>
              <option value="director">Diretoria</option>
              <option value="unknown">Não definida</option>
            </select>
          </div>
          <div>
            <label className="field-label">Anos de experiência</label>
            <input
              className="input"
              type="number"
              min={0}
              max={60}
              value={profile.yearsOfExperience}
              onChange={(e) => updateField('yearsOfExperience', Number(e.target.value) || 0)}
            />
          </div>
        </div>

        <div>
          <label className="field-label">Resumo profissional</label>
          <textarea
            className="textarea"
            value={profile.summary}
            onChange={(e) => updateField('summary', e.target.value)}
          />
        </div>

        <div className="grid-2">
          <div>
            <label className="field-label">Competências técnicas (separadas por vírgula)</label>
            <input
              className="input"
              placeholder="TypeScript, React, Node.js, SQL"
              value={csvDrafts.skills}
              onChange={(e) => handleCsvChange('skills', e.target.value)}
              onBlur={() => commitCsvField('skills')}
            />
          </div>
          <div>
            <label className="field-label">Certificações (separadas por vírgula)</label>
            <input
              className="input"
              placeholder="AWS Solutions Architect, Scrum Master"
              value={csvDrafts.certifications}
              onChange={(e) => handleCsvChange('certifications', e.target.value)}
              onBlur={() => commitCsvField('certifications')}
            />
          </div>
        </div>
      </div>

      {/* Experiências Profissionais */}
      <div className="card stack">
        <div className="space-between">
          <h2 className="card-title" style={{ margin: 0 }}>
            Experiências Profissionais
          </h2>
          <button className="btn btn-sm" type="button" onClick={addExperience}>
            <Plus size={14} /> Adicionar Experiência
          </button>
        </div>

        {profile.experiences.length === 0 ? (
          <div className="empty-state">
            Nenhuma experiência cadastrada. Importe um currículo ou clique em &ldquo;Adicionar Experiência&rdquo;.
          </div>
        ) : (
          profile.experiences.map((exp) => (
            <div
              key={exp.id}
              style={{
                border: '1px solid var(--border)',
                borderRadius: 8,
                padding: 12,
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
              }}
            >
              <div className="grid-3">
                <div>
                  <label className="field-label">Cargo</label>
                  <input
                    className="input"
                    placeholder="Ex: Desenvolvedor Full Stack"
                    value={exp.role}
                    onChange={(e) => updateExperience(exp.id, { role: e.target.value })}
                  />
                </div>
                <div>
                  <label className="field-label">Empresa</label>
                  <input
                    className="input"
                    placeholder="Ex: Empresa XYZ"
                    value={exp.company}
                    onChange={(e) => updateExperience(exp.id, { company: e.target.value })}
                  />
                </div>
                <div className="row" style={{ alignItems: 'flex-end', justifyContent: 'space-between' }}>
                  <label className="row" style={{ gap: 6, cursor: 'pointer', marginBottom: 6 }}>
                    <input
                      type="checkbox"
                      checked={exp.current}
                      onChange={(e) => updateExperience(exp.id, { current: e.target.checked })}
                    />
                    Emprego atual
                  </label>
                  <button
                    className="btn btn-sm"
                    type="button"
                    onClick={() => removeExperience(exp.id)}
                  >
                    <Trash2 size={13} /> Remover
                  </button>
                </div>
              </div>

              <div className="grid-3">
                <div>
                  <label className="field-label">Início (ex: 2022-03)</label>
                  <input
                    className="input"
                    value={exp.startDate}
                    onChange={(e) => updateExperience(exp.id, { startDate: e.target.value })}
                  />
                </div>
                <div>
                  <label className="field-label">Fim (deixe vazio se atual)</label>
                  <input
                    className="input"
                    disabled={exp.current}
                    value={exp.current ? 'Atual' : exp.endDate}
                    onChange={(e) => updateExperience(exp.id, { endDate: e.target.value })}
                  />
                </div>
                <div>
                  <label className="field-label">Competências usadas (vírgula)</label>
                  <input
                    className="input"
                    value={expSkillDrafts[exp.id] ?? exp.skills.join(', ')}
                    onChange={(e) =>
                      setExpSkillDrafts((prev) => ({ ...prev, [exp.id]: e.target.value }))
                    }
                    onBlur={() => {
                      const parsed = parseCsvList(expSkillDrafts[exp.id] ?? '');
                      updateExperience(exp.id, { skills: parsed });
                      setExpSkillDrafts((prev) => ({ ...prev, [exp.id]: parsed.join(', ') }));
                    }}
                  />
                </div>
              </div>

              <div>
                <label className="field-label">Descrição das atividades e entregas</label>
                <textarea
                  className="textarea"
                  value={exp.description}
                  onChange={(e) => updateExperience(exp.id, { description: e.target.value })}
                />
              </div>
            </div>
          ))
        )}
      </div>

      {/* Formação Acadêmica e Idiomas */}
      <div className="grid-2">
        <div className="card stack">
          <div className="space-between">
            <h2 className="card-title" style={{ margin: 0 }}>
              Formação Acadêmica
            </h2>
            <button className="btn btn-sm" type="button" onClick={addEducation}>
              <Plus size={14} /> Adicionar
            </button>
          </div>
          {profile.education.length === 0 ? (
            <div className="empty-state">Nenhuma formação cadastrada.</div>
          ) : (
            profile.education.map((ed) => (
              <div
                key={ed.id}
                style={{
                  border: '1px solid var(--border)',
                  borderRadius: 8,
                  padding: 10,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <div className="grid-2">
                  <div>
                    <label className="field-label">Instituição</label>
                    <input
                      className="input"
                      value={ed.institution}
                      onChange={(e) => updateEducation(ed.id, { institution: e.target.value })}
                    />
                  </div>
                  <div>
                    <label className="field-label">Grau / Nível</label>
                    <input
                      className="input"
                      placeholder="Ex: Bacharelado, Tecnólogo, Pós"
                      value={ed.degree}
                      onChange={(e) => updateEducation(ed.id, { degree: e.target.value })}
                    />
                  </div>
                  <div>
                    <label className="field-label">Curso / Área</label>
                    <input
                      className="input"
                      placeholder="Ex: Ciência da Computação"
                      value={ed.field}
                      onChange={(e) => updateEducation(ed.id, { field: e.target.value })}
                    />
                  </div>
                  <div className="row" style={{ gap: 6, alignItems: 'flex-end' }}>
                    <div style={{ flex: 1 }}>
                      <label className="field-label">Início</label>
                      <input
                        className="input"
                        placeholder="2019"
                        value={ed.startDate}
                        onChange={(e) => updateEducation(ed.id, { startDate: e.target.value })}
                      />
                    </div>
                    <div style={{ flex: 1 }}>
                      <label className="field-label">Conclusão</label>
                      <input
                        className="input"
                        placeholder="2023"
                        value={ed.endDate}
                        onChange={(e) => updateEducation(ed.id, { endDate: e.target.value })}
                      />
                    </div>
                    <button
                      className="btn btn-sm"
                      type="button"
                      onClick={() => removeEducation(ed.id)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>
              </div>
            ))
          )}
        </div>

        <div className="card stack">
          <div className="space-between">
            <h2 className="card-title" style={{ margin: 0 }}>
              Idiomas
            </h2>
            <button className="btn btn-sm" type="button" onClick={addLanguage}>
              <Plus size={14} /> Adicionar
            </button>
          </div>
          {profile.languages.length === 0 ? (
            <div className="empty-state">Nenhum idioma cadastrado.</div>
          ) : (
            profile.languages.map((lang, idx) => (
              <div key={idx} className="row" style={{ flexWrap: 'nowrap', gap: 8 }}>
                <input
                  className="input"
                  placeholder="Ex: Inglês"
                  value={lang.language}
                  onChange={(e) => updateLanguage(idx, { language: e.target.value })}
                />
                <select
                  className="select"
                  style={{ maxWidth: 160 }}
                  value={lang.level}
                  onChange={(e) =>
                    updateLanguage(idx, { level: e.target.value as LanguageItem['level'] })
                  }
                >
                  <option value="basic">Básico</option>
                  <option value="intermediate">Intermediário</option>
                  <option value="advanced">Avançado</option>
                  <option value="fluent">Fluente</option>
                  <option value="native">Nativo</option>
                </select>
                <button className="btn btn-sm" type="button" onClick={() => removeLanguage(idx)}>
                  <Trash2 size={13} />
                </button>
              </div>
            ))
          )}
        </div>
      </div>

      {/* Preferências e Critérios Eliminatórios */}
      <div className="card stack">
        <h2 className="card-title">Preferências de Busca e Critérios Eliminatórios</h2>
        <div className="grid-2">
          <div>
            <label className="field-label">Cargos desejados (separados por vírgula)</label>
            <input
              className="input"
              placeholder="Desenvolvedor Full Stack, Engenheiro Backend"
              value={csvDrafts.desiredRoles}
              onChange={(e) => handleCsvChange('desiredRoles', e.target.value)}
              onBlur={() => commitCsvField('desiredRoles')}
            />
          </div>
          <div>
            <label className="field-label">Localizações desejadas (separadas por vírgula)</label>
            <input
              className="input"
              value={csvDrafts.desiredLocations}
              onChange={(e) => handleCsvChange('desiredLocations', e.target.value)}
              onBlur={() => commitCsvField('desiredLocations')}
            />
          </div>
          <div className="row" style={{ flexWrap: 'nowrap', gap: 8 }}>
            <div style={{ flex: 1 }}>
              <label className="field-label">Pretensão salarial mínima</label>
              <input
                className="input"
                type="number"
                placeholder="Ex: 12000"
                value={profile.desiredSalaryMin ?? ''}
                onChange={(e) =>
                  updateField('desiredSalaryMin', e.target.value ? Number(e.target.value) : null)
                }
              />
            </div>
            <div style={{ width: 110 }}>
              <label className="field-label">Moeda</label>
              <select
                className="select"
                value={profile.desiredSalaryCurrency}
                onChange={(e) => updateField('desiredSalaryCurrency', e.target.value)}
              >
                <option value="BRL">BRL (R$)</option>
                <option value="USD">USD ($)</option>
                <option value="EUR">EUR (€)</option>
                <option value="GBP">GBP (£)</option>
              </select>
            </div>
          </div>
          <div>
            <label className="field-label">Disponibilidade</label>
            <input
              className="input"
              value={profile.availability}
              onChange={(e) => updateField('availability', e.target.value)}
            />
          </div>
          <div>
            <label className="field-label">Empresas de interesse (vírgula)</label>
            <input
              className="input"
              value={csvDrafts.targetCompanies}
              onChange={(e) => handleCsvChange('targetCompanies', e.target.value)}
              onBlur={() => commitCsvField('targetCompanies')}
            />
          </div>
          <div>
            <label className="field-label">Empresas excluídas (vírgula)</label>
            <input
              className="input"
              value={csvDrafts.excludedCompanies}
              onChange={(e) => handleCsvChange('excludedCompanies', e.target.value)}
              onBlur={() => commitCsvField('excludedCompanies')}
            />
          </div>
          <div>
            <label className="field-label">Palavras-chave obrigatórias (vírgula)</label>
            <input
              className="input"
              value={csvDrafts.mandatoryKeywords}
              onChange={(e) => handleCsvChange('mandatoryKeywords', e.target.value)}
              onBlur={() => commitCsvField('mandatoryKeywords')}
            />
          </div>
          <div>
            <label className="field-label">Critérios de exclusão / palavras bloqueadas (vírgula)</label>
            <input
              className="input"
              placeholder="Ex: estágio, presencial obrigatório, PHP legado"
              value={csvDrafts.excludedKeywords}
              onChange={(e) => handleCsvChange('excludedKeywords', e.target.value)}
              onBlur={() => commitCsvField('excludedKeywords')}
            />
          </div>
        </div>

        <div className="grid-2">
          <div>
            <div className="field-label">Modalidades aceitas</div>
            <div className="row">
              {(['remote', 'hybrid', 'onsite'] as WorkMode[]).map((wm) => (
                <label key={wm} className="row" style={{ gap: 5, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={profile.workModes.includes(wm)}
                    onChange={() => toggleWorkMode(wm)}
                  />
                  {wm === 'remote' ? 'Remoto' : wm === 'hybrid' ? 'Híbrido' : 'Presencial'}
                </label>
              ))}
            </div>
          </div>
          <div>
            <div className="field-label">Regimes de contratação</div>
            <div className="row">
              {(['clt', 'pj', 'freelance', 'internship'] as ContractType[]).map((ct) => (
                <label key={ct} className="row" style={{ gap: 5, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={profile.contractTypes.includes(ct)}
                    onChange={() => toggleContract(ct)}
                  />
                  {ct.toUpperCase()}
                </label>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* Memória Q&A */}
      <div className="card stack">
        <h2 className="card-title">Memória de Perguntas e Respostas Reutilizáveis</h2>
        <div className="grid-2">
          <input
            className="input"
            placeholder="Pergunta recorrente (ex: Possui disponibilidade para viagens?)"
            value={newQ}
            onChange={(e) => setNewQ(e.target.value)}
          />
          <div className="row" style={{ flexWrap: 'nowrap' }}>
            <input
              className="input"
              placeholder="Resposta padrão verificada"
              value={newA}
              onChange={(e) => setNewA(e.target.value)}
            />
            <button className="btn btn-primary btn-sm" onClick={() => void handleAddQa()}>
              <Plus size={14} /> Adicionar
            </button>
          </div>
        </div>

        {qaList.length > 0 && (
          <table className="table">
            <thead>
              <tr>
                <th>Pergunta</th>
                <th>Resposta</th>
                <th>Usos</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {qaList.map((qa) => (
                <tr key={qa.id}>
                  <td>{qa.questionOriginal}</td>
                  <td>{qa.answer}</td>
                  <td>{qa.timesUsed}</td>
                  <td>
                    <button
                      className="btn btn-sm"
                      onClick={() => void getApi().deleteQaMemory(qa.id).then(load)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
};
