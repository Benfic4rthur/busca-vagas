import React, { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Plus, RefreshCw, Shield, Trash2 } from 'lucide-react';
import type {
  AppSettings,
  GroqApiKeyRecord,
  GroqModelInfo,
  GroqQuotaState,
  GroqUsageSummary,
} from '../../shared/types';
import { getApi } from '../lib/api';

export const ApiManagerPage: React.FC<{ refreshTick: number }> = ({ refreshTick }) => {
  const [keys, setKeys] = useState<GroqApiKeyRecord[]>([]);
  const [models, setModels] = useState<GroqModelInfo[]>([]);
  const [quotas, setQuotas] = useState<GroqQuotaState[]>([]);
  const [usage, setUsage] = useState<GroqUsageSummary | null>(null);
  const [settings, setSettings] = useState<AppSettings | null>(null);

  const [label, setLabel] = useState('');
  const [orgGroup, setOrgGroup] = useState('org-principal');
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  const load = useCallback(async () => {
    const api = getApi();
    const [k, m, q, u, s] = await Promise.all([
      api.listGroqKeys(),
      api.listGroqModels(),
      api.getGroqQuotas(),
      api.getGroqUsage(),
      api.getSettings(),
    ]);
    setKeys(k);
    setModels(m);
    setQuotas(q);
    setUsage(u);
    setSettings(s);
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshTick]);

  const handleAddKey = async () => {
    if (!label.trim() || !apiKey.trim()) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await getApi().addGroqKey({
        label: label.trim(),
        orgGroup: orgGroup.trim() || 'default',
        apiKey: apiKey.trim(),
      });
      setLabel('');
      setApiKey('');
      await load();
      setFeedback(
        res.error
          ? `Chave salva, mas falhou na validação: ${res.error}`
          : `Chave validada e protegida via DPAPI do Windows (${res.models.length} modelos disponíveis).`
      );
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleModelChange = async (
    field: 'modelSimple' | 'modelStandard' | 'modelComplex',
    val: string
  ) => {
    const updated = await getApi().saveSettings({ [field]: val });
    setSettings(updated);
    setFeedback('Seleção de modelos atualizada.');
  };

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">Gerenciador de APIs Groq e Cotas</h1>
          <p className="page-subtitle">
            Múltiplas chaves protegidas pelo Windows DPAPI, alternância respeitando limites por organização (TPM/TPD/RPM/RPD) e modelos por complexidade.
          </p>
        </div>
        <button
          className="btn"
          disabled={busy}
          onClick={() =>
            void (async () => {
              setBusy(true);
              await getApi().refreshGroqModels();
              await load();
              setBusy(false);
            })()
          }
        >
          <RefreshCw size={15} /> Atualizar modelos
        </button>
      </div>

      {feedback && <div className="alert">{feedback}</div>}

      <div className="card stack">
        <div className="space-between">
          <h2 className="card-title" style={{ margin: 0 }}>
            Cadastrar Nova Chave Groq
          </h2>
          <span className="kpi-meta">
            <Shield size={13} style={{ verticalAlign: 'middle', marginRight: 4 }} />
            Criptografia DPAPI (safeStorage do Windows)
          </span>
        </div>
        <div className="grid-3">
          <div>
            <label className="field-label">Identificação da chave</label>
            <input
              className="input"
              placeholder="Ex: Conta Principal"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
            />
          </div>
          <div>
            <label className="field-label">Grupo / Organização Groq</label>
            <input
              className="input"
              placeholder="org-principal"
              value={orgGroup}
              onChange={(e) => setOrgGroup(e.target.value)}
            />
          </div>
          <div>
            <label className="field-label">Chave de API (gsk_...)</label>
            <input
              className="input"
              type="password"
              placeholder="gsk_..."
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
            />
          </div>
        </div>
        <div>
          <button
            className="btn btn-primary"
            disabled={busy || !label.trim() || !apiKey.trim()}
            onClick={() => void handleAddKey()}
          >
            <Plus size={15} /> Salvar e Validar Chave
          </button>
        </div>
      </div>

      <div className="card">
        <h2 className="card-title">Chaves Cadastradas</h2>
        {keys.length === 0 ? (
          <div className="empty-state">Nenhuma chave Groq cadastrada ainda.</div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Nome</th>
                <th>Organização</th>
                <th>Chave</th>
                <th>Status</th>
                <th>Modelos</th>
                <th>Ações</th>
              </tr>
            </thead>
            <tbody>
              {keys.map((k) => (
                <tr key={k.id}>
                  <td>
                    <strong>{k.label}</strong>
                    {k.lastError && <div className="kpi-meta" style={{ color: 'var(--danger)' }}>{k.lastError}</div>}
                  </td>
                  <td>{k.orgGroup}</td>
                  <td className="mono">{k.maskedKey}</td>
                  <td>
                    <span className={`tag ${k.isValid ? 'tag-success' : 'tag-danger'}`}>
                      {k.isValid ? 'Válida' : 'Inválida'}
                    </span>{' '}
                    {!k.isActive && <span className="tag">Desativada</span>}
                  </td>
                  <td>{k.availableModels.length}</td>
                  <td className="row">
                    <button
                      className="btn btn-sm"
                      onClick={() => void getApi().validateGroqKey(k.id).then(load)}
                    >
                      <CheckCircle2 size={13} /> Validar
                    </button>
                    <button
                      className="btn btn-sm"
                      onClick={() => void getApi().toggleGroqKey(k.id, !k.isActive).then(load)}
                    >
                      {k.isActive ? 'Desativar' : 'Ativar'}
                    </button>
                    <button
                      className="btn btn-sm"
                      onClick={() => void getApi().deleteGroqKey(k.id).then(load)}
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

      {settings && (
        <div className="card stack">
          <h2 className="card-title">Roteamento de Modelos por Complexidade</h2>
          <div className="grid-3">
            <div>
              <label className="field-label">Tarefas simples (expansão, perguntas curtas)</label>
              <select
                className="select"
                value={settings.modelSimple}
                onChange={(e) => void handleModelChange('modelSimple', e.target.value)}
              >
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.id} ({m.tier})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="field-label">Tarefas padrão (currículo, cartas)</label>
              <select
                className="select"
                value={settings.modelStandard}
                onChange={(e) => void handleModelChange('modelStandard', e.target.value)}
              >
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.id} ({m.tier})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="field-label">Análises complexas (compatibilidade semântica)</label>
              <select
                className="select"
                value={settings.modelComplex}
                onChange={(e) => void handleModelChange('modelComplex', e.target.value)}
              >
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.id} ({m.tier})
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>
      )}

      <div className="grid-2">
        <div className="card">
          <h2 className="card-title">Disponibilidade de Cotas por Organização/Modelo</h2>
          {quotas.length === 0 ? (
            <div className="empty-state">
              Os limites TPM/RPM/RPD aparecem automaticamente após a primeira chamada à API Groq.
            </div>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>Org / Modelo</th>
                  <th>Req. restantes</th>
                  <th>Tokens restantes</th>
                  <th>Renovação</th>
                </tr>
              </thead>
              <tbody>
                {quotas.map((q) => (
                  <tr key={`${q.orgGroup}-${q.modelId}`}>
                    <td>
                      <div>{q.orgGroup}</div>
                      <div className="mono">{q.modelId}</div>
                    </td>
                    <td>
                      {q.remainingRequests ?? '—'} / {q.limitRequests ?? '—'}
                    </td>
                    <td>
                      {q.remainingTokens?.toLocaleString('pt-BR') ?? '—'} /{' '}
                      {q.limitTokens?.toLocaleString('pt-BR') ?? '—'}
                    </td>
                    <td className="mono">
                      {q.cooldownUntil
                        ? `Pausa até ${new Date(q.cooldownUntil).toLocaleTimeString('pt-BR')}`
                        : q.resetTokensAt
                          ? new Date(q.resetTokensAt).toLocaleTimeString('pt-BR')
                          : 'OK'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <div className="card">
          <h2 className="card-title">Consumo Persistido por Modelo</h2>
          {!usage || usage.byModel.length === 0 ? (
            <div className="empty-state">Nenhum consumo registrado ainda.</div>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>Modelo</th>
                  <th>Requisições</th>
                  <th>Tokens</th>
                </tr>
              </thead>
              <tbody>
                {usage.byModel.map((m) => (
                  <tr key={m.modelId}>
                    <td className="mono">{m.modelId}</td>
                    <td>{m.requests}</td>
                    <td>{m.tokens.toLocaleString('pt-BR')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
};
