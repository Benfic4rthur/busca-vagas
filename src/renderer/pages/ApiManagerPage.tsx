import React, { useCallback, useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, CheckCircle2, Plus, RefreshCw, Save, Shield, Trash2 } from 'lucide-react';
import type {
  AppSettings,
  GroqApiKeyRecord,
  GroqModelInfo,
  GroqModelValidationItem,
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
  const [modelValidation, setModelValidation] = useState<GroqModelValidationItem[]>([]);
  const [newFallbackModel, setNewFallbackModel] = useState('');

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

  const handleSaveAndValidateModels = async (nextSettings: AppSettings) => {
    setBusy(true);
    setFeedback(null);
    try {
      const saved = await getApi().saveSettings({
        modelSimple: nextSettings.modelSimple,
        modelStandard: nextSettings.modelStandard,
        modelComplex: nextSettings.modelComplex,
        fallbackModels: nextSettings.fallbackModels,
      });
      setSettings(saved);

      const allSelected = Array.from(
        new Set([
          saved.modelSimple,
          saved.modelStandard,
          saved.modelComplex,
          ...saved.fallbackModels,
        ])
      );
      const report = await getApi().validateGroqModels({
        models: allSelected,
        refreshRemote: true,
      });
      setModelValidation(report);
      await load();

      const unavailable = report.filter((r) => !r.available);
      if (unavailable.length > 0) {
        setFeedback(
          `Configuração salva, mas ${unavailable.length} modelo(s) não estão disponíveis nas chaves Groq ativas: ${unavailable.map((u) => u.modelId).join(', ')}.`
        );
      } else {
        setFeedback('Todos os modelos principais e alternativos foram validados na API Groq.');
      }
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleAddFallback = () => {
    if (!settings) return;
    const candidate = newFallbackModel.trim();
    if (!candidate) return;
    if (settings.fallbackModels.includes(candidate)) {
      setNewFallbackModel('');
      return;
    }
    setSettings({
      ...settings,
      fallbackModels: [...settings.fallbackModels, candidate],
    });
    setNewFallbackModel('');
  };

  const moveFallback = (index: number, delta: -1 | 1) => {
    if (!settings) return;
    const target = index + delta;
    if (target < 0 || target >= settings.fallbackModels.length) return;
    const copy = [...settings.fallbackModels];
    const [item] = copy.splice(index, 1);
    copy.splice(target, 0, item);
    setSettings({ ...settings, fallbackModels: copy });
  };

  const removeFallback = (modelId: string) => {
    if (!settings) return;
    setSettings({
      ...settings,
      fallbackModels: settings.fallbackModels.filter((m) => m !== modelId),
    });
  };

  const validationByModel = new Map(modelValidation.map((v) => [v.modelId, v]));

  const selectableModelIds = Array.from(
    new Set([
      ...models.map((m) => m.id),
      ...(settings
        ? [
            settings.modelSimple,
            settings.modelStandard,
            settings.modelComplex,
            ...settings.fallbackModels,
          ]
        : []),
    ])
  ).filter(Boolean);

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">Gerenciador de APIs Groq e Cotas</h1>
          <p className="page-subtitle">
            Múltiplas chaves protegidas pelo Windows DPAPI, alternância respeitando limites por organização (TPM/TPD/RPM/RPD) e modelos alternativos validados.
          </p>
        </div>
        <button
          className="btn"
          disabled={busy}
          onClick={() =>
            void (async () => {
              setBusy(true);
              await getApi().refreshGroqModels();
              const report = await getApi().validateGroqModels({ refreshRemote: false });
              setModelValidation(report);
              await load();
              setBusy(false);
            })()
          }
        >
          <RefreshCw size={15} /> Atualizar e Validar Modelos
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
                    {k.lastError && (
                      <div className="kpi-meta" style={{ color: 'var(--danger)' }}>
                        {k.lastError}
                      </div>
                    )}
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
          <div className="space-between">
            <h2 className="card-title" style={{ margin: 0 }}>
              Roteamento de Modelos e Alternativos (Fallback)
            </h2>
            <button
              className="btn btn-primary btn-sm"
              disabled={busy}
              onClick={() => void handleSaveAndValidateModels(settings)}
            >
              <Save size={14} /> Salvar e Validar na API Groq
            </button>
          </div>

          <div className="grid-3">
            <div>
              <label className="field-label">Tarefas simples (expansão, perguntas curtas)</label>
              <select
                className="select"
                value={settings.modelSimple}
                onChange={(e) => setSettings({ ...settings, modelSimple: e.target.value })}
              >
                {selectableModelIds.map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="field-label">Tarefas padrão (currículo, cartas)</label>
              <select
                className="select"
                value={settings.modelStandard}
                onChange={(e) => setSettings({ ...settings, modelStandard: e.target.value })}
              >
                {selectableModelIds.map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="field-label">Análises complexas (compatibilidade semântica)</label>
              <select
                className="select"
                value={settings.modelComplex}
                onChange={(e) => setSettings({ ...settings, modelComplex: e.target.value })}
              >
                {selectableModelIds.map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="stack" style={{ gap: 8 }}>
            <label className="field-label">
              Ordem de modelos alternativos (fallback automático em caso de limite ou indisponibilidade)
            </label>
            <div className="row" style={{ flexWrap: 'nowrap', gap: 8 }}>
              <input
                className="input"
                list="groq-discovered-models"
                placeholder="Selecione ou digite o ID de um modelo alternativo (ex: llama-3.1-8b-instant)"
                value={newFallbackModel}
                onChange={(e) => setNewFallbackModel(e.target.value)}
              />
              <datalist id="groq-discovered-models">
                {models.map((m) => (
                  <option key={m.id} value={m.id} />
                ))}
              </datalist>
              <button className="btn btn-sm" type="button" onClick={handleAddFallback}>
                <Plus size={14} /> Adicionar Fallback
              </button>
            </div>

            {settings.fallbackModels.length === 0 ? (
              <div className="kpi-meta">Nenhum modelo alternativo configurado.</div>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th>Prioridade</th>
                    <th>Modelo alternativo</th>
                    <th>Disponibilidade na API Groq</th>
                    <th>Ações</th>
                  </tr>
                </thead>
                <tbody>
                  {settings.fallbackModels.map((modelId, idx) => {
                    const status = validationByModel.get(modelId);
                    return (
                      <tr key={modelId}>
                        <td>#{idx + 1}</td>
                        <td className="mono">{modelId}</td>
                        <td>
                          {status ? (
                            <span
                              className={`tag ${status.available ? 'tag-success' : 'tag-danger'}`}
                            >
                              {status.available
                                ? `Disponível (${status.supportedKeyLabels.join(', ')})`
                                : status.reason || 'Indisponível'}
                            </span>
                          ) : (
                            <span className="kpi-meta">Clique em Salvar e Validar</span>
                          )}
                        </td>
                        <td className="row">
                          <button
                            className="btn btn-sm"
                            type="button"
                            disabled={idx === 0}
                            onClick={() => moveFallback(idx, -1)}
                          >
                            <ArrowUp size={13} />
                          </button>
                          <button
                            className="btn btn-sm"
                            type="button"
                            disabled={idx === settings.fallbackModels.length - 1}
                            onClick={() => moveFallback(idx, 1)}
                          >
                            <ArrowDown size={13} />
                          </button>
                          <button
                            className="btn btn-sm"
                            type="button"
                            onClick={() => removeFallback(modelId)}
                          >
                            <Trash2 size={13} />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>

          {modelValidation.length > 0 && (
            <div>
              <div className="field-label">Resultado da validação na API Groq</div>
              <div className="row">
                {modelValidation.map((v) => (
                  <span
                    key={v.modelId}
                    className={`tag ${v.available ? 'tag-success' : 'tag-danger'}`}
                    title={v.reason ?? `Chaves: ${v.supportedKeyLabels.join(', ')}`}
                  >
                    {v.modelId}: {v.available ? 'OK' : 'Indisponível'}
                  </span>
                ))}
              </div>
            </div>
          )}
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
