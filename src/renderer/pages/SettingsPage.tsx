import React, { useCallback, useEffect, useState } from 'react';
import { Download, Save, Trash2 } from 'lucide-react';
import type { AppSettings, PlatformConfig } from '../../shared/types';
import { getApi } from '../lib/api';

interface Props {
  onSettingsChanged: (next: AppSettings) => void;
}

export const SettingsPage: React.FC<Props> = ({ onSettingsChanged }) => {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [platforms, setPlatforms] = useState<PlatformConfig[]>([]);
  const [tokensDraft, setTokensDraft] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [s, p] = await Promise.all([getApi().getSettings(), getApi().listPlatforms()]);
    setSettings(s);
    setPlatforms(p);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (!settings) return <div className="empty-state">Carregando configurações...</div>;

  const handleSaveSettings = async () => {
    const saved = await getApi().saveSettings(settings);
    setSettings(saved);
    onSettingsChanged(saved);
    setFeedback('Configurações gerais e de autonomia salvas.');
  };

  const handleSavePlatform = async (p: PlatformConfig) => {
    await getApi().savePlatform({
      id: p.id,
      enabled: p.enabled,
      allowAutonomous: p.allowAutonomous,
      targets: p.targets,
      maxResultsPerRun: p.maxResultsPerRun,
      authToken: tokensDraft[p.id] || undefined,
    });
    setTokensDraft({ ...tokensDraft, [p.id]: '' });
    await load();
    setFeedback(`Configuração da plataforma ${p.name} salva.`);
  };

  const handleExport = async () => {
    const res = await getApi().exportUserData();
    if (!res.cancelled && res.filePath) {
      setFeedback(`Dados exportados com sucesso para: ${res.filePath}`);
    }
  };

  const handlePurge = async () => {
    if (
      !window.confirm(
        'Tem certeza que deseja excluir permanentemente perfil, chaves, vagas, candidaturas e histórico local?'
      )
    ) {
      return;
    }
    await getApi().purgeAllUserData();
    await load();
    setFeedback('Todos os dados locais foram excluídos.');
  };

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">Configurações, Autonomia e Plataformas</h1>
          <p className="page-subtitle">
            Defina o modo de operação, limites diários, integração com Windows e adaptadores ativos.
          </p>
        </div>
        <button className="btn btn-primary" onClick={() => void handleSaveSettings()}>
          <Save size={15} /> Salvar Configurações
        </button>
      </div>

      {feedback && <div className="alert">{feedback}</div>}

      <div className="card stack">
        <h2 className="card-title">Modo de Operação e Limites</h2>
        <div className="grid-3">
          <div>
            <label className="field-label">Modo de operação</label>
            <select
              className="select"
              value={settings.operationMode}
              onChange={(e) =>
                setSettings({
                  ...settings,
                  operationMode: e.target.value as AppSettings['operationMode'],
                })
              }
            >
              <option value="manual">Manual (apenas busca e recomenda)</option>
              <option value="assisted">Assistido (preenche e aguarda aprovação)</option>
              <option value="autonomous">Autônomo (envia nas plataformas autorizadas)</option>
            </select>
          </div>
          <div>
            <label className="field-label">Nota mínima de compatibilidade (0–100)</label>
            <input
              className="input"
              type="number"
              min={0}
              max={100}
              value={settings.minCompatibilityScore}
              onChange={(e) =>
                setSettings({ ...settings, minCompatibilityScore: Number(e.target.value) || 0 })
              }
            />
          </div>
          <div>
            <label className="field-label">Tema da interface</label>
            <select
              className="select"
              value={settings.theme}
              onChange={(e) =>
                setSettings({ ...settings, theme: e.target.value as AppSettings['theme'] })
              }
            >
              <option value="system">Seguir Windows</option>
              <option value="light">Claro</option>
              <option value="dark">Escuro</option>
            </select>
          </div>
          <div>
            <label className="field-label">Frequência de busca (minutos)</label>
            <input
              className="input"
              type="number"
              min={5}
              max={1440}
              value={settings.searchIntervalMinutes}
              onChange={(e) =>
                setSettings({ ...settings, searchIntervalMinutes: Number(e.target.value) || 60 })
              }
            />
          </div>
          <div>
            <label className="field-label">Máx. vagas analisadas por ciclo</label>
            <input
              className="input"
              type="number"
              min={1}
              max={200}
              value={settings.maxJobsAnalyzedPerRun}
              onChange={(e) =>
                setSettings({ ...settings, maxJobsAnalyzedPerRun: Number(e.target.value) || 25 })
              }
            />
          </div>
          <div>
            <label className="field-label">Máx. candidaturas por dia</label>
            <input
              className="input"
              type="number"
              min={1}
              max={100}
              value={settings.maxApplicationsPerDay}
              onChange={(e) =>
                setSettings({ ...settings, maxApplicationsPerDay: Number(e.target.value) || 10 })
              }
            />
          </div>
          <div>
            <label className="field-label">Concorrência máxima de tarefas</label>
            <input
              className="input"
              type="number"
              min={1}
              max={5}
              value={settings.maxConcurrentTasks}
              onChange={(e) =>
                setSettings({ ...settings, maxConcurrentTasks: Number(e.target.value) || 2 })
              }
            />
          </div>
          <div>
            <label className="field-label">Limite de tokens por tarefa Groq</label>
            <input
              className="input"
              type="number"
              min={1000}
              max={50000}
              value={settings.maxTokensPerTask}
              onChange={(e) =>
                setSettings({ ...settings, maxTokensPerTask: Number(e.target.value) || 8000 })
              }
            />
          </div>
        </div>

        <div className="row" style={{ gap: 20 }}>
          <label className="row" style={{ gap: 6, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={settings.minimizeToTray}
              onChange={(e) => setSettings({ ...settings, minimizeToTray: e.target.checked })}
            />
            Minimizar para a bandeja do Windows ao fechar
          </label>
          <label className="row" style={{ gap: 6, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={settings.notificationsEnabled}
              onChange={(e) => setSettings({ ...settings, notificationsEnabled: e.target.checked })}
            />
            Notificações nativas do Windows
          </label>
          <label className="row" style={{ gap: 6, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={settings.headlessBrowser}
              onChange={(e) => setSettings({ ...settings, headlessBrowser: e.target.checked })}
            />
            Executar navegador Playwright em segundo plano (headless)
          </label>
        </div>
      </div>

      <div className="card stack">
        <h2 className="card-title">Adaptadores de Plataformas</h2>
        {platforms.map((p, idx) => (
          <div
            key={p.id}
            style={{
              border: '1px solid var(--border)',
              borderRadius: 8,
              padding: 12,
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            <div className="space-between">
              <div className="row">
                <strong>{p.name}</strong>
                <span
                  className={`tag ${
                    p.capabilityStatus === 'active'
                      ? 'tag-success'
                      : p.capabilityStatus === 'assisted_only'
                        ? 'tag-warning'
                        : 'tag-danger'
                  }`}
                >
                  {p.capabilityStatus === 'active'
                    ? 'Ativo'
                    : p.capabilityStatus === 'assisted_only'
                      ? 'Somente Assistido'
                      : 'Restrito / Pendente'}
                </span>
              </div>
              <button className="btn btn-sm" onClick={() => void handleSavePlatform(p)}>
                Salvar
              </button>
            </div>

            <div className="kpi-meta">{p.notes}</div>

            <div className="row" style={{ gap: 18 }}>
              <label className="row" style={{ gap: 6, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={p.enabled}
                  disabled={p.capabilityStatus === 'restricted'}
                  onChange={(e) => {
                    const next = [...platforms];
                    next[idx] = { ...p, enabled: e.target.checked };
                    setPlatforms(next);
                  }}
                />
                Habilitar busca
              </label>

              <label className="row" style={{ gap: 6, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={p.allowAutonomous}
                  disabled={p.capabilityStatus !== 'active'}
                  onChange={(e) => {
                    const next = [...platforms];
                    next[idx] = { ...p, allowAutonomous: e.target.checked };
                    setPlatforms(next);
                  }}
                />
                Autorizar envio autônomo
              </label>
            </div>

            {['greenhouse', 'lever', 'ashby', 'gupy', 'corporate'].includes(p.id) && (
              <div className="grid-2">
                <div>
                  <label className="field-label">
                    {p.id === 'corporate'
                      ? 'URLs de páginas de carreiras (vírgula)'
                      : 'Slugs / subdomínios de empresas (vírgula)'}
                  </label>
                  <input
                    className="input"
                    value={p.targets.join(', ')}
                    onChange={(e) => {
                      const next = [...platforms];
                      next[idx] = {
                        ...p,
                        targets: e.target.value
                          .split(',')
                          .map((s) => s.trim())
                          .filter(Boolean),
                      };
                      setPlatforms(next);
                    }}
                  />
                </div>
                {p.id === 'gupy' && (
                  <div>
                    <label className="field-label">
                      Token Bearer oficial Gupy v2 (opcional){' '}
                      {p.hasAuthToken ? '· Token salvo' : ''}
                    </label>
                    <input
                      className="input"
                      type="password"
                      placeholder="Deixe vazio para usar páginas públicas *.gupy.io"
                      value={tokensDraft[p.id] ?? ''}
                      onChange={(e) => setTokensDraft({ ...tokensDraft, [p.id]: e.target.value })}
                    />
                  </div>
                )}
              </div>
            )}
          </div>
        ))}
      </div>

      <div className="card stack">
        <h2 className="card-title">Privacidade e Controle dos Seus Dados</h2>
        <p className="kpi-meta" style={{ margin: 0 }}>
          Todos os dados ficam armazenados apenas nesta máquina. Você pode exportar seu histórico em
          JSON ou apagar completamente a base local a qualquer momento.
        </p>
        <div className="row">
          <button className="btn" onClick={() => void handleExport()}>
            <Download size={15} /> Exportar dados locais (JSON)
          </button>
          <button className="btn btn-danger" onClick={() => void handlePurge()}>
            <Trash2 size={15} /> Excluir todos os dados locais
          </button>
        </div>
      </div>
    </div>
  );
};
