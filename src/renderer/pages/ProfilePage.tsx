import React, { useCallback, useEffect, useState } from 'react';
import { FileUp, Plus, Save, Sparkles, Trash2 } from 'lucide-react';
import type { ContractType, ProfessionalProfile, QaMemoryItem, WorkMode } from '../../shared/types';
import { getApi } from '../lib/api';

function csvToList(text: string): string[] {
  return text
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export const ProfilePage: React.FC = () => {
  const [profile, setProfile] = useState<ProfessionalProfile | null>(null);
  const [qaList, setQaList] = useState<QaMemoryItem[]>([]);
  const [newQ, setNewQ] = useState('');
  const [newA, setNewA] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [p, qa] = await Promise.all([getApi().getProfile(), getApi().listQaMemory()]);
    setProfile(p);
    setQaList(qa);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (!profile) return <div className="empty-state">Carregando perfil...</div>;

  const updateField = <K extends keyof ProfessionalProfile>(
    key: K,
    val: ProfessionalProfile[K]
  ) => {
    setProfile({ ...profile, [key]: val });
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

  const handleImportResume = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await getApi().importResumeDialog();
      if (!res.cancelled && res.profile) {
        setProfile(res.profile);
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
      setProfile(res.profile);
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
      const saved = await getApi().saveProfile(profile);
      setProfile(saved);
      setFeedback('Perfil profissional e preferências salvos no banco local.');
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
            Base permanente de conhecimento do agente. Importe PDF ou DOCX e configure preferências e critérios.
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
        <h2 className="card-title">Dados Profissionais</h2>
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
            <label className="field-label">LinkedIn</label>
            <input
              className="input"
              value={profile.linkedinUrl}
              onChange={(e) => updateField('linkedinUrl', e.target.value)}
            />
          </div>
          <div>
            <label className="field-label">GitHub / Portfólio</label>
            <input
              className="input"
              value={profile.githubUrl}
              onChange={(e) => updateField('githubUrl', e.target.value)}
            />
          </div>
        </div>

        <div className="grid-3">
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
            </select>
          </div>
          <div>
            <label className="field-label">Anos de experiência</label>
            <input
              className="input"
              type="number"
              min={0}
              max={50}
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

        <div>
          <label className="field-label">Competências técnicas (separadas por vírgula)</label>
          <input
            className="input"
            value={profile.skills.join(', ')}
            onChange={(e) => updateField('skills', csvToList(e.target.value))}
          />
        </div>
      </div>

      <div className="card stack">
        <h2 className="card-title">Preferências de Busca e Critérios Eliminatórios</h2>
        <div className="grid-2">
          <div>
            <label className="field-label">Cargos desejados (vírgula)</label>
            <input
              className="input"
              placeholder="Desenvolvedor Full Stack, Engenheiro Backend"
              value={profile.desiredRoles.join(', ')}
              onChange={(e) => updateField('desiredRoles', csvToList(e.target.value))}
            />
          </div>
          <div>
            <label className="field-label">Localizações desejadas (vírgula)</label>
            <input
              className="input"
              value={profile.desiredLocations.join(', ')}
              onChange={(e) => updateField('desiredLocations', csvToList(e.target.value))}
            />
          </div>
          <div>
            <label className="field-label">Pretensão salarial mínima ({profile.desiredSalaryCurrency})</label>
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
              value={profile.targetCompanies.join(', ')}
              onChange={(e) => updateField('targetCompanies', csvToList(e.target.value))}
            />
          </div>
          <div>
            <label className="field-label">Empresas excluídas (vírgula)</label>
            <input
              className="input"
              value={profile.excludedCompanies.join(', ')}
              onChange={(e) => updateField('excludedCompanies', csvToList(e.target.value))}
            />
          </div>
          <div>
            <label className="field-label">Palavras-chave obrigatórias (vírgula)</label>
            <input
              className="input"
              value={profile.mandatoryKeywords.join(', ')}
              onChange={(e) => updateField('mandatoryKeywords', csvToList(e.target.value))}
            />
          </div>
          <div>
            <label className="field-label">Critérios de exclusão / palavras bloqueadas (vírgula)</label>
            <input
              className="input"
              placeholder="Ex: estágio, presencial obrigatório, PHP legado"
              value={profile.excludedKeywords.join(', ')}
              onChange={(e) => updateField('excludedKeywords', csvToList(e.target.value))}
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
