import React, { useEffect, useState } from 'react';
import { ArrowRight, CheckCircle2, Clock, Cpu } from 'lucide-react';
import type {
  ActivityLogRecord,
  AgentRuntimeStatus,
  DashboardMetrics,
  GroqUsageSummary,
} from '../../shared/types';
import { getApi } from '../lib/api';

interface Props {
  metrics: DashboardMetrics | null;
  agentStatus: AgentRuntimeStatus;
  refreshTick: number;
  onNavigate: (
    tab: 'jobs' | 'applications' | 'interventions' | 'profile' | 'apis' | 'settings' | 'logs'
  ) => void;
}

export const DashboardPage: React.FC<Props> = ({
  metrics,
  agentStatus,
  refreshTick,
  onNavigate,
}) => {
  const [recentLogs, setRecentLogs] = useState<ActivityLogRecord[]>([]);
  const [usage, setUsage] = useState<GroqUsageSummary | null>(null);
  const [hasKeys, setHasKeys] = useState<boolean>(true);
  const [hasProfile, setHasProfile] = useState<boolean>(true);

  useEffect(() => {
    const api = getApi();
    void Promise.all([
      api.listLogs(),
      api.getGroqUsage(),
      api.listGroqKeys(),
      api.getProfile(),
    ]).then(([logs, u, keys, profile]) => {
      setRecentLogs(logs.slice(0, 8));
      setUsage(u);
      setHasKeys(keys.some((k) => k.isActive && k.isValid));
      setHasProfile(Boolean(profile.fullName || profile.resumeFileName || profile.skills.length));
    });
  }, [refreshTick]);

  const maxFunnel = Math.max(1, ...(metrics?.funnel.map((f) => f.count) ?? [1]));

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">Dashboard Geral</h1>
          <p className="page-subtitle">
            Visão consolidada da busca ativa, compatibilidade, candidaturas e cotas Groq.
          </p>
        </div>
      </div>

      {(!hasKeys || !hasProfile) && (
        <div className="alert alert-warning space-between">
          <div>
            <strong>Primeiros passos pendentes:</strong>{' '}
            {!hasKeys && 'Cadastre e valide uma chave da API Groq. '}
            {!hasProfile && 'Importe seu currículo em PDF/DOCX ou preencha seu perfil profissional.'}
          </div>
          <div className="row">
            {!hasKeys && (
              <button className="btn btn-sm" onClick={() => onNavigate('apis')}>
                Configurar Groq <ArrowRight size={13} />
              </button>
            )}
            {!hasProfile && (
              <button className="btn btn-sm" onClick={() => onNavigate('profile')}>
                Importar Currículo <ArrowRight size={13} />
              </button>
            )}
          </div>
        </div>
      )}

      <div className="grid-4">
        <div className="card">
          <div className="kpi-label">Vagas encontradas</div>
          <div className="kpi-value">{metrics?.totalJobs ?? 0}</div>
          <div className="kpi-meta">
            {metrics?.analyzedJobs ?? 0} analisadas · {metrics?.discardedJobs ?? 0} descartadas
          </div>
        </div>
        <div className="card">
          <div className="kpi-label">Alta compatibilidade</div>
          <div className="kpi-value">{metrics?.highFitJobs ?? 0}</div>
          <div className="kpi-meta">Nota média: {metrics?.averageScore ?? 0}/100</div>
        </div>
        <div className="card">
          <div className="kpi-label">Candidaturas confirmadas</div>
          <div className="kpi-value">{metrics?.confirmedApplications ?? 0}</div>
          <div className="kpi-meta">
            {metrics?.awaitingApproval ?? 0} aprovação ·{' '}
            {metrics?.pendingVerificationApplications ?? 0} verificação
          </div>
        </div>
        <div className="card">
          <div className="kpi-label">Intervenções pendentes</div>
          <div className="kpi-value">{metrics?.pendingInterventions ?? 0}</div>
          <div className="kpi-meta">
            Fila: {agentStatus.pendingTasks} pendentes · {agentStatus.pausedQuotaTasks} cota ·{' '}
            {agentStatus.deferredDailyLimitTasks} adiadas
          </div>
        </div>
      </div>

      <div className="grid-2">
        <div className="card">
          <h2 className="card-title">Funil de Oportunidades</h2>
          {(metrics?.funnel ?? []).map((item) => (
            <div key={item.stage} className="bar-row">
              <span>{item.stage}</span>
              <div className="bar-track">
                <div
                  className="bar-fill"
                  style={{ width: `${Math.round((item.count / maxFunnel) * 100)}%` }}
                />
              </div>
              <strong style={{ textAlign: 'right' }}>{item.count}</strong>
            </div>
          ))}
        </div>

        <div className="card stack">
          <div className="space-between">
            <h2 className="card-title" style={{ margin: 0 }}>
              Consumo de IA (Groq) e Fila
            </h2>
            <button className="btn btn-sm" onClick={() => onNavigate('apis')}>
              <Cpu size={14} /> Ver cotas
            </button>
          </div>
          <div className="grid-2">
            <div>
              <div className="kpi-label">Tokens hoje</div>
              <div style={{ fontSize: 20, fontWeight: 700 }}>
                {(usage?.todayTokens ?? 0).toLocaleString('pt-BR')}
              </div>
              <div className="kpi-meta">{usage?.todayRequests ?? 0} requisições hoje</div>
            </div>
            <div>
              <div className="kpi-label">Acumulado total</div>
              <div style={{ fontSize: 20, fontWeight: 700 }}>
                {(usage?.totalTokens ?? 0).toLocaleString('pt-BR')}
              </div>
              <div className="kpi-meta">{usage?.totalRequests ?? 0} requisições</div>
            </div>
          </div>
          {agentStatus.pausedQuotaTasks > 0 && (
            <div className="alert alert-warning space-between">
              <div>
                <Clock size={14} style={{ verticalAlign: 'middle', marginRight: 6 }} />
                {agentStatus.pausedQuotaTasks} tarefa(s) pausada(s) por cota Groq
                {agentStatus.nextQuotaResumeAt
                  ? ` (renovação prevista: ${new Date(agentStatus.nextQuotaResumeAt).toLocaleTimeString('pt-BR')})`
                  : ''}
                .
              </div>
              <button
                className="btn btn-sm"
                onClick={() => void getApi().resumeQuotaTasks()}
              >
                Retomar agora
              </button>
            </div>
          )}
          {metrics && metrics.byPlatform.length > 0 && (
            <div>
              <div className="kpi-label" style={{ marginBottom: 6 }}>
                Vagas por plataforma
              </div>
              <div className="row">
                {metrics.byPlatform.map((p) => (
                  <span key={p.platform} className="tag">
                    {p.platform}: {p.count} {p.avgScore > 0 ? `(média ${p.avgScore})` : ''}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="card">
        <div className="space-between" style={{ marginBottom: 10 }}>
          <h2 className="card-title" style={{ margin: 0 }}>
            Atividade Recente do Agente
          </h2>
          <button className="btn btn-sm" onClick={() => onNavigate('logs')}>
            Ver histórico completo
          </button>
        </div>
        {recentLogs.length === 0 ? (
          <div className="empty-state">
            Nenhuma atividade registrada ainda. Clique em <strong>Buscar agora</strong> ou{' '}
            <strong>Iniciar</strong> no topo para começar.
          </div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Horário</th>
                <th>Módulo</th>
                <th>Mensagem</th>
              </tr>
            </thead>
            <tbody>
              {recentLogs.map((log) => (
                <tr key={log.id}>
                  <td className="mono" style={{ whiteSpace: 'nowrap' }}>
                    {new Date(log.createdAt).toLocaleTimeString('pt-BR')}
                  </td>
                  <td>
                    <span
                      className={`tag ${
                        log.level === 'error'
                          ? 'tag-danger'
                          : log.level === 'warn'
                            ? 'tag-warning'
                            : log.level === 'decision'
                              ? 'tag-accent'
                              : ''
                      }`}
                    >
                      {log.module}
                    </span>
                  </td>
                  <td>{log.message}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="row" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
        <CheckCircle2 size={14} /> Dados armazenados exclusivamente no seu computador (SQLite local + DPAPI do Windows).
      </div>
    </div>
  );
};
