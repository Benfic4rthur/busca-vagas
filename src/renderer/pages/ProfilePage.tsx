import React, { useCallback, useEffect, useState } from 'react';
import {
  BookOpen,
  Eye,
  EyeOff,
  FileUp,
  Globe,
  HelpCircle,
  Lock,
  Plus,
  RefreshCw,
  Save,
  Shield,
  Sparkles,
  Trash2,
  UserCheck,
} from 'lucide-react';
import type {
  ContractType,
  EducationItem,
  ExperienceItem,
  LanguageItem,
  PersonalVaultData,
  ProfessionalProfile,
  ProjectItem,
  QaMemoryItem,
  ResumeImportReport,
  WorkMode,
} from '../../shared/types';
import { getApi } from '../lib/api';

import {
  buildProfileSavePayload,
  describeImportReport,
  hydrateProfileForm,
  parseCsvList,
  parseLineList,
  type CsvFieldKey,
} from './profileForm';

function createLocalId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

type ProfileSubTab = 'main' | 'knowledge' | 'vault' | 'qa';

const EMPTY_VAULT: PersonalVaultData = {
  cpf: '',
  rg: '',
  birthDate: '',
  nationality: '',
  addressStreet: '',
  addressNumber: '',
  addressComplement: '',
  addressDistrict: '',
  addressCity: '',
  addressState: '',
  addressZip: '',
  secondaryEmail: '',
  secondaryPhone: '',
  pcdInfo: '',
  otherDocuments: '',
};

export const ProfilePage: React.FC = () => {
  const [subTab, setSubTab] = useState<ProfileSubTab>('main');
  const [profile, setProfile] = useState<ProfessionalProfile | null>(null);
  const [csvDrafts, setCsvDrafts] = useState<Record<CsvFieldKey, string> | null>(null);
  const [expSkillDrafts, setExpSkillDrafts] = useState<Record<string, string>>({});
  const [projectTechDrafts, setProjectTechDrafts] = useState<Record<string, string>>({});
  const [certDraft, setCertDraft] = useState('');
  const [detailedDraft, setDetailedDraft] = useState('');
  const [vault, setVault] = useState<PersonalVaultData>(EMPTY_VAULT);
  const [showSensitiveDocs, setShowSensitiveDocs] = useState(false);
  const [qaList, setQaList] = useState<QaMemoryItem[]>([]);
  const [newQ, setNewQ] = useState('');
  const [newA, setNewA] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [lastReport, setLastReport] = useState<ResumeImportReport | null>(null);

  const hydrateProfile = useCallback((raw: ProfessionalProfile) => {
    const { profile: p, drafts } = hydrateProfileForm(raw);
    setProfile(p);
    setCsvDrafts(drafts.csvDrafts);
    setExpSkillDrafts(drafts.expSkillDrafts);
    setProjectTechDrafts(drafts.projectTechDrafts);
    setCertDraft(drafts.certDraft);
    setDetailedDraft(p.detailedProfile ?? '');
  }, []);

  const load = useCallback(async () => {
    const [p, qa, v] = await Promise.all([
      getApi().getProfile(),
      getApi().listQaMemory(),
      getApi().getPersonalVault(),
    ]);
    hydrateProfile(p);
    setQaList(qa);
    setVault({ ...EMPTY_VAULT, ...v });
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

  const addProject = () => {
    const newItem: ProjectItem = {
      id: createLocalId('proj'),
      name: '',
      subtitle: '',
      description: '',
      technologies: [],
      url: '',
    };
    updateField('projects', [...profile.projects, newItem]);
    setProjectTechDrafts((prev) => ({ ...prev, [newItem.id]: '' }));
  };

  const updateProject = (id: string, patch: Partial<ProjectItem>) => {
    updateField(
      'projects',
      profile.projects.map((p) => (p.id === id ? { ...p, ...patch } : p))
    );
  };

  const removeProject = (id: string) => {
    updateField(
      'projects',
      profile.projects.filter((p) => p.id !== id)
    );
    setProjectTechDrafts((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  };

  const handleImportResume = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await getApi().importResumeDialog();
      if (!res.cancelled && res.profile) {
        hydrateProfile(res.profile);
        setLastReport(res.report ?? null);
        setFeedback(
          `Currículo "${res.profile.resumeFileName}" importado localmente (${res.extractedChars} caracteres). ${describeImportReport(res.report)} Use "Estruturar com IA" para refinar os campos.`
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
      setLastReport(res.report);
      setFeedback(
        `${res.modelUsed ? `Perfil estruturado com IA (${res.modelUsed}).` : 'Perfil estruturado pelo leitor local.'} ${describeImportReport(res.report)} Revise e salve.`
      );
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleReprocess = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await getApi().reprocessResume();
      hydrateProfile(res.profile);
      setLastReport(res.report);
      setFeedback(
        `Currículo reprocessado localmente, sem consumir tokens. Dados digitados por você foram mantidos. ${describeImportReport(res.report)}`
      );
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
      // Same pure builder used by the tests: flushes every text draft (never drops typed text)
      const payload = buildProfileSavePayload(profile, {
        csvDrafts,
        expSkillDrafts,
        projectTechDrafts,
        certDraft,
      });

      const saved = await getApi().saveProfile(payload);
      hydrateProfile(saved);
      setFeedback('Perfil profissional, histórico completo e preferências salvos no banco local.');
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleImportResumeEn = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await getApi().importResumeEnDialog();
      if (!res.cancelled && res.profile) {
        hydrateProfile(res.profile);
        setFeedback(
          `Currículo em inglês "${res.profile.resumeEnFileName}" importado (${res.extractedChars ?? 0} caracteres). Ele será anexado automaticamente em vagas em inglês.`
        );
      }
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveResumeEn = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const updated = await getApi().removeResumeEn();
      hydrateProfile(updated);
      setFeedback('Currículo em inglês removido.');
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveDetailedProfile = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const saved = await getApi().saveDetailedProfile(detailedDraft);
      hydrateProfile(saved);
      setFeedback(
        `Base de conhecimento privada salva (${saved.detailedProfile.length.toLocaleString('pt-BR')} caracteres). Apenas trechos relevantes serão recuperados para cada tarefa.`
      );
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveVault = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const saved = await getApi().savePersonalVault(vault);
      setVault({ ...EMPTY_VAULT, ...saved });
      setFeedback(
        'Documentos e endereço protegidos salvos com criptografia local (DPAPI). Nenhum valor sensível é enviado à IA.'
      );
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

  const vaultFilledCount = Object.values(vault).filter((v) => v.trim().length > 0).length;
  const detailedBlocksCount = detailedDraft
    .trim()
    .split(/\n\s*\n+/)
    .filter((b) => b.trim().length > 0).length;

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">Meu Perfil</h1>
          <p className="page-subtitle">
            Centralize seus currículos (PT e EN), perfil detalhado privado, documentos protegidos e memória de respostas.
          </p>
        </div>
        {subTab === 'main' && (
          <div className="row">
            <button className="btn btn-primary" disabled={busy} onClick={() => void handleSave()}>
              <Save size={15} /> Salvar Perfil
            </button>
          </div>
        )}
        {subTab === 'knowledge' && (
          <button
            className="btn btn-primary"
            disabled={busy}
            onClick={() => void handleSaveDetailedProfile()}
          >
            <Save size={15} /> Salvar Base Privada
          </button>
        )}
        {subTab === 'vault' && (
          <button className="btn btn-primary" disabled={busy} onClick={() => void handleSaveVault()}>
            <Save size={15} /> Salvar Documentos Protegidos
          </button>
        )}
      </div>

      <div className="subtab-bar">
        <button
          className={`subtab-btn ${subTab === 'main' ? 'active' : ''}`}
          onClick={() => setSubTab('main')}
        >
          <UserCheck size={14} /> Currículos e Perfil
        </button>
        <button
          className={`subtab-btn ${subTab === 'knowledge' ? 'active' : ''}`}
          onClick={() => setSubTab('knowledge')}
        >
          <BookOpen size={14} /> Base Privada
          {detailedDraft.trim().length > 0 && (
            <span className="tag tag-accent">{Math.round(detailedDraft.length / 1000)}k</span>
          )}
        </button>
        <button
          className={`subtab-btn ${subTab === 'vault' ? 'active' : ''}`}
          onClick={() => setSubTab('vault')}
        >
          <Lock size={14} /> Documentos (DPAPI)
          {vaultFilledCount > 0 && <span className="tag tag-success">{vaultFilledCount}</span>}
        </button>
        <button
          className={`subtab-btn ${subTab === 'qa' ? 'active' : ''}`}
          onClick={() => setSubTab('qa')}
        >
          <HelpCircle size={14} /> Respostas Salvas ({qaList.length})
        </button>
      </div>

      {feedback && <div className="alert">{feedback}</div>}

      {subTab === 'main' && (
        <>
          <div className="grid-2">
            <div className="card stack" style={{ gap: 10 }}>
              <div className="space-between">
                <h2 className="card-title" style={{ margin: 0 }}>
                  Currículo em Português (PT-BR)
                </h2>
                <span className={`tag ${profile.resumeFileName ? 'tag-success' : ''}`}>
                  {profile.resumeFileName ? 'Cadastrado' : 'Pendente'}
                </span>
              </div>
              <div className="kpi-meta">
                {profile.resumeFileName ? (
                  <>
                    <strong>{profile.resumeFileName}</strong> ({profile.resumeRawText.length.toLocaleString('pt-BR')} caracteres extraídos)
                  </>
                ) : (
                  'Usado para vagas em português e para preencher seu perfil automaticamente.'
                )}
              </div>
              <div className="row">
                <button className="btn btn-sm" disabled={busy} onClick={() => void handleImportResume()}>
                  <FileUp size={14} /> {profile.resumeFileName ? 'Trocar PDF / DOCX' : 'Importar PDF / DOCX'}
                </button>
                <button
                  className="btn btn-sm"
                  disabled={busy || !profile.resumeRawText}
                  title="Lê novamente o currículo já importado (sem gastar tokens) e completa as seções que faltam, sem apagar o que você digitou."
                  onClick={() => void handleReprocess()}
                >
                  <RefreshCw size={14} /> Reprocessar local
                </button>
                <button
                  className="btn btn-sm"
                  disabled={busy || !profile.resumeFileName}
                  onClick={() => void handleStructureAi()}
                >
                  <Sparkles size={14} /> Estruturar com IA
                </button>
              </div>
            </div>

            <div className="card stack" style={{ gap: 10 }}>
              <div className="space-between">
                <h2 className="card-title" style={{ margin: 0 }}>
                  <Globe size={15} style={{ verticalAlign: 'middle', marginRight: 6 }} />
                  Currículo em Inglês (EN)
                </h2>
                <span className={`tag ${profile.resumeEnFileName ? 'tag-success' : ''}`}>
                  {profile.resumeEnFileName ? 'Cadastrado' : 'Opcional'}
                </span>
              </div>
              <div className="kpi-meta">
                {profile.resumeEnFileName ? (
                  <>
                    <strong>{profile.resumeEnFileName}</strong> ({profile.resumeEnRawText.length.toLocaleString('pt-BR')} caracteres) — selecionado automaticamente em vagas em inglês.
                  </>
                ) : (
                  'Quando cadastrado, o agente escolhe automaticamente este arquivo em candidaturas para vagas em inglês.'
                )}
              </div>
              <div className="row">
                <button className="btn btn-sm" disabled={busy} onClick={() => void handleImportResumeEn()}>
                  <FileUp size={14} /> {profile.resumeEnFileName ? 'Trocar currículo EN' : 'Importar PDF / DOCX (EN)'}
                </button>
                {profile.resumeEnFileName && (
                  <button
                    className="btn btn-sm"
                    disabled={busy}
                    onClick={() => void handleRemoveResumeEn()}
                  >
                    <Trash2 size={14} /> Remover
                  </button>
                )}
              </div>
            </div>
          </div>

          {lastReport && (
            <div className={`alert ${lastReport.incompleteSections.length > 0 ? 'alert-warning' : 'alert-success'}`}>
              <strong>Resultado da leitura do currículo</strong>
              <table className="table" style={{ marginTop: 8 }}>
                <thead>
                  <tr>
                    <th>Seção</th>
                    <th>No currículo</th>
                    <th>Antes</th>
                    <th>Agora</th>
                    <th>Situação</th>
                  </tr>
                </thead>
                <tbody>
                  {lastReport.sections.map((s) => (
                    <tr key={s.section}>
                      <td>{s.label}</td>
                      <td>{s.foundInResume}</td>
                      <td>{s.before}</td>
                      <td>{s.after}</td>
                      <td>
                        {s.complete ? 'Completa' : 'Incompleta'}
                        {s.note ? ` — ${s.note}` : ''}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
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
            <label className="field-label">Certificações e cursos (uma por linha)</label>
            <textarea
              className="textarea"
              rows={Math.min(8, Math.max(3, profile.certifications.length + 1))}
              placeholder={'AWS Solutions Architect | Amazon\nScrum Master | Scrum.org'}
              value={certDraft}
              onChange={(e) => setCertDraft(e.target.value)}
              onBlur={() => updateField('certifications', parseLineList(certDraft))}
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

      {/* Projetos */}
      <div className="card stack">
        <div className="space-between">
          <h2 className="card-title" style={{ margin: 0 }}>
            Projetos
          </h2>
          <button className="btn btn-sm" type="button" onClick={addProject}>
            <Plus size={14} /> Adicionar Projeto
          </button>
        </div>

        {profile.projects.length === 0 ? (
          <div className="empty-state">
            Nenhum projeto cadastrado. Importe um currículo ou clique em &ldquo;Adicionar Projeto&rdquo;.
          </div>
        ) : (
          profile.projects.map((proj) => (
            <div
              key={proj.id}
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
                  <label className="field-label">Nome do projeto</label>
                  <input
                    className="input"
                    placeholder="Ex: Sistema de gestão"
                    value={proj.name}
                    onChange={(e) => updateProject(proj.id, { name: e.target.value })}
                  />
                </div>
                <div>
                  <label className="field-label">Subtítulo / tipo</label>
                  <input
                    className="input"
                    placeholder="Ex: Backend de pagamentos"
                    value={proj.subtitle}
                    onChange={(e) => updateProject(proj.id, { subtitle: e.target.value })}
                  />
                </div>
                <div className="row" style={{ alignItems: 'flex-end', justifyContent: 'flex-end' }}>
                  <button className="btn btn-sm" type="button" onClick={() => removeProject(proj.id)}>
                    <Trash2 size={13} /> Remover
                  </button>
                </div>
              </div>
              <div className="grid-2">
                <div>
                  <label className="field-label">Tecnologias (vírgula)</label>
                  <input
                    className="input"
                    value={projectTechDrafts[proj.id] ?? proj.technologies.join(', ')}
                    onChange={(e) =>
                      setProjectTechDrafts((prev) => ({ ...prev, [proj.id]: e.target.value }))
                    }
                    onBlur={() => {
                      const parsed = parseCsvList(projectTechDrafts[proj.id] ?? '');
                      updateProject(proj.id, { technologies: parsed });
                      setProjectTechDrafts((prev) => ({ ...prev, [proj.id]: parsed.join(', ') }));
                    }}
                  />
                </div>
                <div>
                  <label className="field-label">Link (opcional)</label>
                  <input
                    className="input"
                    placeholder="https://github.com/..."
                    value={proj.url}
                    onChange={(e) => updateProject(proj.id, { url: e.target.value })}
                  />
                </div>
              </div>
              <div>
                <label className="field-label">Descrição</label>
                <textarea
                  className="textarea"
                  value={proj.description}
                  onChange={(e) => updateProject(proj.id, { description: e.target.value })}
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
        </>
      )}

      {subTab === 'knowledge' && (
        <div className="card stack">
          <div className="space-between">
            <div>
              <h2 className="card-title" style={{ margin: 0 }}>
                Base de Conhecimento Profissional Privada
              </h2>
              <p className="kpi-meta" style={{ margin: '4px 0 0' }}>
                Cole aqui seu perfil detalhado (histórico estendido, projetos, métricas, contextos técnicos, preferências).
              </p>
            </div>
            <span className="tag tag-accent">
              {detailedDraft.length.toLocaleString('pt-BR')} / 40.000 caracteres · {detailedBlocksCount} bloco(s)
            </span>
          </div>

          <div className="alert alert-success">
            <Shield size={14} style={{ verticalAlign: 'middle', marginRight: 6 }} />
            <strong>Privacidade e economia de tokens:</strong> este texto <strong>nunca é anexado como currículo</strong> e{' '}
            <strong>nunca é enviado inteiro à IA</strong>. Para cada vaga ou pergunta, o aplicativo recupera localmente
            apenas os parágrafos relevantes (mascarando CPF/RG/CEP automaticamente).
          </div>

          <textarea
            className="textarea"
            rows={18}
            maxLength={40000}
            placeholder="Separe os assuntos por linhas em branco com títulos curtos (ex.: Projetos em Node.js, Experiência com Cloud/AWS, Preferências de carreira) para melhorar a recuperação local de trechos..."
            value={detailedDraft}
            onChange={(e) => setDetailedDraft(e.target.value)}
          />

          <div className="space-between">
            <span className="kpi-meta">
              Dica: parágrafos curtos com títulos facilitam encontrar a informação exata sem desperdiçar tokens.
            </span>
            <button
              className="btn btn-primary"
              disabled={busy}
              onClick={() => void handleSaveDetailedProfile()}
            >
              <Save size={15} /> Salvar Base Privada
            </button>
          </div>
        </div>
      )}

      {subTab === 'vault' && (
        <div className="card stack">
          <div className="space-between">
            <div>
              <h2 className="card-title" style={{ margin: 0 }}>
                Documentos Pessoais e Endereço Protegidos
              </h2>
              <p className="kpi-meta" style={{ margin: '4px 0 0' }}>
                Preenchidos localmente nos formulários de candidatura quando solicitados, sem depender da IA.
              </p>
            </div>
            <button
              className="btn btn-sm"
              type="button"
              onClick={() => setShowSensitiveDocs((s) => !s)}
            >
              {showSensitiveDocs ? <EyeOff size={14} /> : <Eye size={14} />}
              {showSensitiveDocs ? 'Ocultar documentos' : 'Mostrar documentos'}
            </button>
          </div>

          <div className="alert alert-success">
            <Lock size={14} style={{ verticalAlign: 'middle', marginRight: 6 }} />
            <strong>Proteção Windows DPAPI:</strong> armazenados criptografados fora do perfil JSON,{' '}
            <strong>nunca enviados para a Groq</strong> e mascarados automaticamente nos registros e logs.
          </div>

          <div className="grid-3">
            <div>
              <label className="field-label">CPF</label>
              <input
                className="input"
                type={showSensitiveDocs ? 'text' : 'password'}
                placeholder="000.000.000-00"
                value={vault.cpf}
                onChange={(e) => setVault({ ...vault, cpf: e.target.value })}
              />
            </div>
            <div>
              <label className="field-label">RG</label>
              <input
                className="input"
                type={showSensitiveDocs ? 'text' : 'password'}
                value={vault.rg}
                onChange={(e) => setVault({ ...vault, rg: e.target.value })}
              />
            </div>
            <div>
              <label className="field-label">Data de nascimento</label>
              <input
                className="input"
                placeholder="DD/MM/AAAA"
                value={vault.birthDate}
                onChange={(e) => setVault({ ...vault, birthDate: e.target.value })}
              />
            </div>
            <div>
              <label className="field-label">Nacionalidade</label>
              <input
                className="input"
                placeholder="Brasileira"
                value={vault.nationality}
                onChange={(e) => setVault({ ...vault, nationality: e.target.value })}
              />
            </div>
            <div>
              <label className="field-label">E-mail secundário</label>
              <input
                className="input"
                value={vault.secondaryEmail}
                onChange={(e) => setVault({ ...vault, secondaryEmail: e.target.value })}
              />
            </div>
            <div>
              <label className="field-label">Telefone secundário</label>
              <input
                className="input"
                value={vault.secondaryPhone}
                onChange={(e) => setVault({ ...vault, secondaryPhone: e.target.value })}
              />
            </div>
          </div>

          <h3 style={{ margin: '6px 0 0', fontSize: 14 }}>Endereço Residencial</h3>
          <div className="grid-3">
            <div>
              <label className="field-label">CEP</label>
              <input
                className="input"
                placeholder="00000-000"
                value={vault.addressZip}
                onChange={(e) => setVault({ ...vault, addressZip: e.target.value })}
              />
            </div>
            <div>
              <label className="field-label">Rua / Logradouro</label>
              <input
                className="input"
                value={vault.addressStreet}
                onChange={(e) => setVault({ ...vault, addressStreet: e.target.value })}
              />
            </div>
            <div>
              <label className="field-label">Número</label>
              <input
                className="input"
                value={vault.addressNumber}
                onChange={(e) => setVault({ ...vault, addressNumber: e.target.value })}
              />
            </div>
            <div>
              <label className="field-label">Complemento</label>
              <input
                className="input"
                value={vault.addressComplement}
                onChange={(e) => setVault({ ...vault, addressComplement: e.target.value })}
              />
            </div>
            <div>
              <label className="field-label">Bairro</label>
              <input
                className="input"
                value={vault.addressDistrict}
                onChange={(e) => setVault({ ...vault, addressDistrict: e.target.value })}
              />
            </div>
            <div className="row" style={{ flexWrap: 'nowrap', gap: 8 }}>
              <div style={{ flex: 2 }}>
                <label className="field-label">Cidade</label>
                <input
                  className="input"
                  value={vault.addressCity}
                  onChange={(e) => setVault({ ...vault, addressCity: e.target.value })}
                />
              </div>
              <div style={{ flex: 1 }}>
                <label className="field-label">UF</label>
                <input
                  className="input"
                  placeholder="SP"
                  value={vault.addressState}
                  onChange={(e) => setVault({ ...vault, addressState: e.target.value })}
                />
              </div>
            </div>
          </div>

          <div className="grid-2">
            <div>
              <label className="field-label">Informações PcD (opcional)</label>
              <input
                className="input"
                placeholder="Ex: Não se aplica"
                value={vault.pcdInfo}
                onChange={(e) => setVault({ ...vault, pcdInfo: e.target.value })}
              />
            </div>
            <div>
              <label className="field-label">Outros documentos (CNH, registro profissional, etc.)</label>
              <input
                className="input"
                value={vault.otherDocuments}
                onChange={(e) => setVault({ ...vault, otherDocuments: e.target.value })}
              />
            </div>
          </div>

          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button className="btn btn-primary" disabled={busy} onClick={() => void handleSaveVault()}>
              <Save size={15} /> Salvar Documentos Protegidos
            </button>
          </div>
        </div>
      )}

      {subTab === 'qa' && (
        <div className="card stack">
          <h2 className="card-title">Memória de Perguntas e Respostas Reutilizáveis</h2>
          <p className="kpi-meta" style={{ margin: '-6px 0 0' }}>
            Respostas salvas aqui são reutilizadas automaticamente em formulários com a mesma pergunta, evitando chamar a IA.
          </p>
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

          {qaList.length === 0 ? (
            <div className="empty-state">Nenhuma resposta salva ainda.</div>
          ) : (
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
      )}
    </div>
  );
};
