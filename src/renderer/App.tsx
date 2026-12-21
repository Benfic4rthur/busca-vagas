import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertCircle,
  Briefcase,
  FileCheck2,
  Home,
  KeyRound,
  Pause,
  Play,
  RefreshCw,
  ScrollText,
  Settings,
  Square,
  UserCheck,
} from 'lucide-react';
import type { AgentRuntimeStatus, AppSettings, DashboardMetrics } from '../shared/types';
import { getApi, isDesktopBridgeAvailable } from './lib/api';
import { ApiManagerPage } from './pages/ApiManagerPage';
import { ApplicationsPage } from './pages/ApplicationsPage';
import { DashboardPage, type MainNavTarget } from './pages/DashboardPage';
import { InterventionsPage } from './pages/InterventionsPage';
import { JobsPage } from './pages/JobsPage';
import { LogsPage } from './pages/LogsPage';
import { ProfilePage } from './pages/ProfilePage';
import { SettingsPage } from './pages/SettingsPage';

type TabId = 'home' | 'applications' | 'profile' | 'apis' | 'settings' | 'logs';
type ApplicationsSubTab = 'pending' | 'applications' | 'jobs';

const DEFAULT_STATUS: AgentRuntimeStatus = {
  state: 'idle',
  currentPlatform: null,
  currentAction: 'Aguardando início',
  pendingTasks: 0,
  runningTasks: 0,
  pausedQuotaTasks: 0,
  deferredDailyLimitTasks: 0,
  nextQuotaResumeAt: null,
  todayApplications: 0,
  todayConfirmedApplications: 0,
  todayPendingVerification: 0,
  todayAnalyzed: 0,
  lastCycleAt: null,
};

export const App: React.FC = () => {
  const [activeTab, setActiveTab] = useState<TabId>('home');
  const [appSubTab, setAppSubTab] = useState<ApplicationsSubTab>('applications');
  const [agentStatus, setAgentStatus] = useState<AgentRuntimeStatus>(DEFAULT_STATUS);
  const [metrics, setMetrics] = useState<DashboardMetrics | null>(null);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const bridgeReady = isDesktopBridgeAvailable();

  const applyTheme = useCallback((theme: AppSettings['theme']) => {
    const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
    const effective = theme === 'system' ? (prefersDark ? 'dark' : 'light') : theme;
    document.documentElement.setAttribute('data-theme', effective);
  }, []);

  const navigateTo = useCallback((target: MainNavTarget | string) => {
    if (target === 'applications:pending' || target === 'interventions') {
      setActiveTab('applications');
      setAppSubTab('pending');
      return;
    }
    if (target === 'applications:jobs' || target === 'jobs') {
      setActiveTab('applications');
      setAppSubTab('jobs');
      return;
    }
    if (target === 'applications') {
      setActiveTab('applications');
      setAppSubTab('applications');
      return;
    }
    if (target === 'dashboard' || target === 'home') {
      setActiveTab('home');
      return;
    }
    if (target === 'profile' || target === 'apis' || target === 'settings' || target === 'logs') {
      setActiveTab(target);
    }
  }, []);

  const refreshGlobal = useCallback(async () => {
    if (!bridgeReady) return;
    try {
      const api = getApi();
      const [st, m, cfg] = await Promise.all([
        api.getAgentStatus(),
        api.getDashboard(),
        api.getSettings(),
      ]);
      setAgentStatus(st);
      setMetrics(m);
      setSettings(cfg);
      applyTheme(cfg.theme);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  }, [applyTheme, bridgeReady]);

  useEffect(() => {
    void refreshGlobal();
    if (!bridgeReady) return;
    const api = getApi();
    const unsubStatus = api.onAgentStatus((st) => setAgentStatus(st));
    const unsubData = api.onDataUpdated(() => {
      setRefreshTick((t) => t + 1);
      void refreshGlobal();
    });
    const unsubNav = api.onNavigate((target) => {
      navigateTo(target);
    });
    return () => {
      unsubStatus();
      unsubData();
      unsubNav();
    };
  }, [bridgeReady, navigateTo, refreshGlobal]);

  const handleControl = async (action: 'start' | 'pause' | 'stop' | 'search') => {
    try {
      setErrorBanner(null);
      const api = getApi();
      if (action === 'start') setAgentStatus(await api.startAgent());
      if (action === 'pause') setAgentStatus(await api.pauseAgent());
      if (action === 'stop') setAgentStatus(await api.stopAgent());
      if (action === 'search') await api.runSearchNow();
      setRefreshTick((t) => t + 1);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : String(err));
    }
  };

  if (!bridgeReady) {
    return (
      <div style={{ padding: 40, maxWidth: 680, margin: '0 auto' }}>
        <div className="card stack">
          <h1 className="page-title">Busca Vagas — Modo Desktop Electron</h1>
          <p className="page-subtitle">
            A interface foi aberta fora do processo Electron (sem ponte IPC segura). Para usar
            armazenamento DPAPI, SQLite local, Groq e Playwright, execute o aplicativo desktop via{' '}
            <span className="mono">npm start</span> ou pelo instalador Windows.
          </p>
        </div>
      </div>
    );
  }

  const pendingActionCount =
    (metrics?.pendingInterventions ?? 0) +
    (metrics?.awaitingApproval ?? 0) +
    (metrics?.pendingVerificationApplications ?? 0);

  const primaryNav: Array<{ id: TabId; label: string; icon: React.ReactNode; badge?: number }> = [
    { id: 'home', label: 'Início', icon: <Home size={17} /> },
    {
      id: 'applications',
      label: 'Candidaturas',
      icon: <FileCheck2 size={17} />,
      badge: pendingActionCount || undefined,
    },
    { id: 'profile', label: 'Meu perfil', icon: <UserCheck size={17} /> },
  ];

  const advancedNav: Array<{ id: TabId; label: string; icon: React.ReactNode }> = [
    { id: 'apis', label: 'IA & Chaves Groq', icon: <KeyRound size={16} /> },
    { id: 'settings', label: 'Plataformas & E-mail', icon: <Settings size={16} /> },
    { id: 'logs', label: 'Histórico & Fila', icon: <ScrollText size={16} /> },
  ];

  const stateLabels: Record<AgentRuntimeStatus['state'], string> = {
    idle: 'Parado',
    running: 'Em execução',
    paused: 'Pausado',
    waiting_quota: 'Aguardando cota Groq',
    stopping: 'Encerrando',
  };

  const modeLabels: Record<AppSettings['operationMode'], string> = {
    manual: 'Manual',
    assisted: 'Assistido',
    autonomous: 'Autônomo',
  };

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">BV</div>
          <div>
            <div className="brand-title">Busca Vagas</div>
            <div className="brand-sub">Agente Autônomo · Local</div>
          </div>
        </div>

        <nav className="nav-list">
          {primaryNav.map((item) => (
            <button
              key={item.id}
              className={`nav-btn ${activeTab === item.id ? 'active' : ''}`}
              onClick={() => {
                setActiveTab(item.id);
                if (item.id === 'applications' && pendingActionCount > 0) {
                  setAppSubTab('pending');
                }
              }}
            >
              <span className="nav-btn-left">
                {item.icon}
                <span>{item.label}</span>
              </span>
              {item.badge ? <span className="badge-count">{item.badge}</span> : null}
            </button>
          ))}

          <div className="sidebar-section-label">Avançado</div>

          {advancedNav.map((item) => (
            <button
              key={item.id}
              className={`nav-btn ${activeTab === item.id ? 'active' : ''}`}
              onClick={() => setActiveTab(item.id)}
            >
              <span className="nav-btn-left">
                {item.icon}
                <span>{item.label}</span>
              </span>
            </button>
          ))}
        </nav>

        <div className="card" style={{ padding: 12 }}>
          <div className="kpi-label">Modo de operação</div>
          <div style={{ fontWeight: 700, marginTop: 2 }}>
            {settings ? modeLabels[settings.operationMode] : 'Assistido'}
          </div>
          <div className="kpi-meta">
            Hoje: {agentStatus.todayConfirmedApplications}/{settings?.maxApplicationsPerDay ?? 10}{' '}
            confirmadas
            {agentStatus.todayPendingVerification > 0
              ? ` (+${agentStatus.todayPendingVerification} verif.)`
              : ''}
          </div>
        </div>
      </aside>

      <div className="main-area">
        <header className="topbar">
          <div className="status-bar">
            <span className={`status-pill ${agentStatus.state}`}>
              <Activity size={13} />
              {stateLabels[agentStatus.state]}
            </span>
            {agentStatus.currentPlatform && (
              <span className="tag tag-accent">{agentStatus.currentPlatform}</span>
            )}
            <span className="status-action-text">{agentStatus.currentAction}</span>
          </div>

          <div className="topbar-controls">
            <button className="btn btn-sm" onClick={() => void handleControl('search')}>
              <RefreshCw size={14} /> Buscar agora
            </button>
            {agentStatus.state !== 'running' ? (
              <button className="btn btn-primary btn-sm" onClick={() => void handleControl('start')}>
                <Play size={14} /> Iniciar
              </button>
            ) : (
              <button className="btn btn-sm" onClick={() => void handleControl('pause')}>
                <Pause size={14} /> Pausar
              </button>
            )}
            <button
              className="btn btn-sm"
              onClick={() => void handleControl('stop')}
              disabled={agentStatus.state === 'idle'}
            >
              <Square size={14} /> Parar
            </button>
          </div>
        </header>

        <main className="content-scroll">
          {errorBanner && (
            <div className="alert alert-danger" style={{ marginBottom: 16 }}>
              {errorBanner}
            </div>
          )}

          {(agentStatus.state === 'idle' || agentStatus.state === 'paused') &&
            agentStatus.pendingTasks > 0 && (
              <div className="alert alert-warning space-between" style={{ marginBottom: 16 }}>
                <div>
                  <strong>Fila aguardando execução:</strong> há{' '}
                  <strong>{agentStatus.pendingTasks}</strong> tarefa(s) pendente(s) esperando o agente
                  sair do estado <strong>{agentStatus.state === 'paused' ? 'pausado' : 'parado'}</strong>.
                </div>
                <button className="btn btn-primary btn-sm" onClick={() => void handleControl('start')}>
                  <Play size={13} /> {agentStatus.state === 'paused' ? 'Retomar agente' : 'Iniciar agente'}
                </button>
              </div>
            )}

          {activeTab === 'home' && (
            <DashboardPage
              agentStatus={agentStatus}
              refreshTick={refreshTick}
              onNavigate={navigateTo}
            />
          )}

          {activeTab === 'applications' && (
            <div className="stack">
              <div className="page-header" style={{ marginBottom: 4 }}>
                <div>
                  <h1 className="page-title">Candidaturas, Pendências e Vagas</h1>
                  <p className="page-subtitle">
                    Resolva apenas o que precisa da sua decisão, acompanhe retornos e explore todas as vagas analisadas.
                  </p>
                </div>
              </div>

              <div className="subtab-bar">
                <button
                  className={`subtab-btn ${appSubTab === 'pending' ? 'active' : ''}`}
                  onClick={() => setAppSubTab('pending')}
                >
                  <AlertCircle size={14} /> Pendências
                  {pendingActionCount > 0 && <span className="badge-count">{pendingActionCount}</span>}
                </button>
                <button
                  className={`subtab-btn ${appSubTab === 'applications' ? 'active' : ''}`}
                  onClick={() => setAppSubTab('applications')}
                >
                  <FileCheck2 size={14} /> Candidaturas ({metrics?.confirmedApplications ?? 0})
                </button>
                <button
                  className={`subtab-btn ${appSubTab === 'jobs' ? 'active' : ''}`}
                  onClick={() => setAppSubTab('jobs')}
                >
                  <Briefcase size={14} /> Vagas ({metrics?.totalJobs ?? 0})
                </button>
              </div>

              {appSubTab === 'pending' && (
                <div className="stack">
                  <InterventionsPage refreshTick={refreshTick} embedded />
                  <ApplicationsPage refreshTick={refreshTick} embedded onlyNeedsAction />
                </div>
              )}
              {appSubTab === 'applications' && (
                <ApplicationsPage refreshTick={refreshTick} embedded />
              )}
              {appSubTab === 'jobs' && <JobsPage refreshTick={refreshTick} embedded />}
            </div>
          )}

          {activeTab === 'profile' && <ProfilePage />}
          {activeTab === 'apis' && <ApiManagerPage refreshTick={refreshTick} />}
          {activeTab === 'settings' && (
            <SettingsPage
              onSettingsChanged={(next) => {
                setSettings(next);
                applyTheme(next.theme);
              }}
            />
          )}
          {activeTab === 'logs' && <LogsPage refreshTick={refreshTick} />}
        </main>
      </div>
    </div>
  );
};
