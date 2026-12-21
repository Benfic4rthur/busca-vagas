import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  Clock,
  Cpu,
  Filter,
  MessageSquare,
  Send,
  Shield,
  Sliders,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type {
  ActivityLogRecord,
  AgentChatMessage,
  AgentRule,
  AgentRuntimeStatus,
  ApplicationOutcome,
  DashboardFilter,
  DashboardMetrics,
  GroqQuotaDashboard,
} from '../../shared/types';
import { getApi } from '../lib/api';

export type MainNavTarget =
  | 'home'
  | 'applications'
  | 'applications:pending'
  | 'applications:jobs'
  | 'profile'
  | 'apis'
  | 'settings'
  | 'logs';

interface Props {
  agentStatus: AgentRuntimeStatus;
  refreshTick: number;
  onNavigate: (target: MainNavTarget) => void;
}

const OUTCOME_LABELS: Record<ApplicationOutcome, string> = {
  none: 'Sem retorno ainda',
  in_process: 'Em processo',
  interview: 'Entrevista',
  offer: 'Proposta',
  rejected: 'Recusada',
  no_response: 'Sem resposta',
  closed: 'Encerrada',
};

const QUICK_PROMPTS = [
  'Priorize vagas remotas',
  'Resumo das candidaturas de hoje',
  'Minhas regras',
  'Status',
];

function formatRuleLabel(rule: AgentRule): string {
  const p = rule.payload;
  switch (rule.kind) {
    case 'prioritize_work_mode':
      return `Priorizar vagas ${p.workMode === 'remote' ? 'remotas' : p.workMode === 'hybrid' ? 'híbridas' : 'presenciais'}`;
    case 'prioritize_keyword':
      return `Priorizar "${String(p.keyword ?? '')}"`;
    case 'exclude_keyword':
      return `Não buscar "${String(p.keyword ?? '')}"`;
    case 'exclude_company':
      return `Evitar empresa "${String(p.company ?? '')}"`;
    case 'min_salary': {
      const amount = Number(p.amount ?? 0).toLocaleString('pt-BR');
      const level = p.seniority ? ` (${String(p.seniority)})` : '';
      return `Salário mínimo R$ ${amount}${level}`;
    }
    default:
      return rule.sourceText;
  }
}

function formatRecoveryShort(iso: string | null): string {
  if (!iso) return 'Disponível';
  const target = Date.parse(iso);
  if (!Number.isFinite(target)) return 'Disponível';
  const diffSec = Math.ceil((target - Date.now()) / 1000);
  if (diffSec <= 0) return 'Disponível';
  if (diffSec < 60) return `em ${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `em ${mins} min`;
  const hrs = Math.floor(mins / 60);
  return `em ${hrs}h ${mins % 60}m`;
}

export const DashboardPage: React.FC<Props> = ({ agentStatus, refreshTick, onNavigate }) => {
  const [filter, setFilter] = useState<DashboardFilter>({});
  const [companyInput, setCompanyInput] = useState('');
  const [roleInput, setRoleInput] = useState('');
  const [metrics, setMetrics] = useState<DashboardMetrics | null>(null);
  const [groqDash, setGroqDash] = useState<GroqQuotaDashboard | null>(null);
  const [recentLogs, setRecentLogs] = useState<ActivityLogRecord[]>([]);
  const [chatMessages, setChatMessages] = useState<AgentChatMessage[]>([]);
  const [chatInput, setChatInput] = useState('');
  const [chatBusy, setChatBusy] = useState(false);
  const [rules, setRules] = useState<AgentRule[]>([]);
  const [hasKeys, setHasKeys] = useState(true);
  const [hasProfile, setHasProfile] = useState(true);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  const load = useCallback(async () => {
    const api = getApi();
    const activeFilter: DashboardFilter = {
      ...(filter.platform ? { platform: filter.platform } : {}),
      ...(filter.status ? { status: filter.status } : {}),
      ...(filter.periodDays ? { periodDays: filter.periodDays } : {}),
      ...(companyInput.trim() ? { company: companyInput.trim() } : {}),
      ...(roleInput.trim() ? { role: roleInput.trim() } : {}),
    };
    const [m, gDash, logs, keys, profile, chat, ruleList] = await Promise.all([
      api.getDashboard(activeFilter),
      api.getGroqDashboard(),
      api.listLogs(),
      api.listGroqKeys(),
      api.getProfile(),
      api.listChat(),
      api.listRules(),
    ]);
    setMetrics(m);
    setGroqDash(gDash);
    setRecentLogs(logs.slice(0, 10));
    setHasKeys(keys.some((k) => k.isActive && k.isValid));
    setHasProfile(Boolean(profile.fullName || profile.resumeFileName || profile.skills.length));
    setChatMessages(chat);
    setRules(ruleList);
  }, [companyInput, filter.periodDays, filter.platform, filter.status, roleInput]);

  useEffect(() => {
    void load();
  }, [load, refreshTick]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [chatMessages.length]);

  const handleSendChat = async (overrideText?: string) => {
    const text = (overrideText ?? chatInput).trim();
    if (!text || chatBusy) return;
    setChatBusy(true);
    try {
      const updated = await getApi().sendChat(text);
      setChatMessages(updated);
      if (!overrideText) setChatInput('');
      setRules(await getApi().listRules());
      await load();
    } finally {
      setChatBusy(false);
    }
  };

  const handleToggleRule = async (id: string, active: boolean) => {
    setRules(await getApi().toggleRule(id, active));
  };

  const handleDeleteRule = async (id: string) => {
    setRules(await getApi().deleteRule(id));
  };

  const hasAnyFilter = Boolean(
    filter.platform || filter.status || filter.periodDays || companyInput.trim() || roleInput.trim()
  );

  const clearFilters = () => {
    setFilter({});
    setCompanyInput('');
    setRoleInput('');
  };

  const pendingActionTotal =
    (metrics?.pendingInterventions ?? 0) +
    (metrics?.awaitingApproval ?? 0) +
    (metrics?.pendingVerificationApplications ?? 0);

  const maxFunnel = Math.max(1, ...(metrics?.funnel.map((f) => f.count) ?? [1]));
  const maxDaily = Math.max(
    1,
    ...(metrics?.daily.map((d) => Math.max(d.found, d.analyzed, d.applied)) ?? [1])
  );
  const maxDiscard = Math.max(1, ...(metrics?.discardReasons.map((d) => d.count) ?? [1]));

  return (
    <div className="stack">
      <div className="page-header" style={{ marginBottom: 4 }}>
        <div>
          <h1 className="page-title">Início — Central do Agente</h1>
          <p className="page-subtitle">
            Indicadores reais da operação, comunicação direta com o agente e consumo centralizado da Groq.
          </p>
        </div>
        {metrics && metrics.aiCache.estimatedTokensSaved > 0 && (
          <span className="tag tag-success" style={{ padding: '6px 12px', fontSize: 12 }}>
            <Sparkles size={13} style={{ marginRight: 5 }} />
            {metrics.aiCache.estimatedTokensSaved.toLocaleString('pt-BR')} tokens economizados ({metrics.aiCache.hits} reuso(s))
          </span>
        )}
      </div>

      {(!hasKeys || !hasProfile) && (
        <div className="alert alert-warning space-between">
          <div>
            <strong>Primeiros passos pendentes:</strong>{' '}
            {!hasProfile && 'Cadastre seu perfil e currículo em Meu perfil. '}
            {!hasKeys && 'Cadastre e valide suas chaves da API Groq em IA & Chaves Groq.'}
          </div>
          <div className="row">
            {!hasProfile && (
              <button className="btn btn-sm" onClick={() => onNavigate('profile')}>
                Meu perfil <ArrowRight size={13} />
              </button>
            )}
            {!hasKeys && (
              <button className="btn btn-sm" onClick={() => onNavigate('apis')}>
                Configurar Groq <ArrowRight size={13} />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Barra de filtros do painel */}
      <div className="card row" style={{ padding: 12, gap: 10 }}>
        <Filter size={15} style={{ color: 'var(--text-muted)' }} />
        <select
          className="select"
          style={{ maxWidth: 150 }}
          value={filter.periodDays ?? ''}
          onChange={(e) =>
            setFilter({ ...filter, periodDays: e.target.value ? Number(e.target.value) : undefined })
          }
        >
          <option value="">Todo o período</option>
          <option value="1">Hoje (24h)</option>
          <option value="7">Últimos 7 dias</option>
          <option value="30">Últimos 30 dias</option>
          <option value="90">Últimos 90 dias</option>
        </select>
        <select
          className="select"
          style={{ maxWidth: 165 }}
          value={filter.platform ?? ''}
          onChange={(e) => setFilter({ ...filter, platform: e.target.value || undefined })}
        >
          <option value="">Todas plataformas</option>
          <option value="greenhouse">Greenhouse</option>
          <option value="lever">Lever</option>
          <option value="ashby">Ashby</option>
          <option value="remotive">Remotive</option>
          <option value="vagas">Vagas.com.br</option>
          <option value="gupy">Gupy</option>
          <option value="infojobs">InfoJobs</option>
          <option value="inhire">InHire</option>
          <option value="arbeitnow">Arbeitnow</option>
          <option value="corporate">Corporativas</option>
          <option value="linkedin">LinkedIn</option>
          <option value="indeed">Indeed</option>
          <option value="glassdoor">Glassdoor</option>
        </select>
        <select
          className="select"
          style={{ maxWidth: 165 }}
          value={filter.status ?? ''}
          onChange={(e) => setFilter({ ...filter, status: e.target.value || undefined })}
        >
          <option value="">Todos os status</option>
          <option value="new">Novas</option>
          <option value="analyzed">Analisadas</option>
          <option value="queued_apply">Na fila</option>
          <option value="awaiting_approval">Aguardando aprovação</option>
          <option value="awaiting_intervention">Intervenção</option>
          <option value="submission_pending_verification">Verificação pendente</option>
          <option value="applied">Candidatadas</option>
          <option value="discarded">Descartadas</option>
          <option value="expired">Encerradas</option>
        </select>
        <input
          className="input"
          style={{ maxWidth: 170 }}
          placeholder="Filtrar empresa..."
          value={companyInput}
          onChange={(e) => setCompanyInput(e.target.value)}
        />
        <input
          className="input"
          style={{ maxWidth: 170 }}
          placeholder="Filtrar cargo..."
          value={roleInput}
          onChange={(e) => setRoleInput(e.target.value)}
        />
        {hasAnyFilter && (
          <button className="btn btn-sm" onClick={clearFilters}>
            <X size={13} /> Limpar
          </button>
        )}
      </div>

      {/* KPIs reais */}
      <div className="grid-3">
        <div className="card">
          <div className="kpi-label">Vagas analisadas</div>
          <div className="kpi-value">{(metrics?.analyzedJobs ?? 0).toLocaleString('pt-BR')}</div>
          <div className="kpi-meta">
            {(metrics?.totalJobs ?? 0).toLocaleString('pt-BR')} encontradas ·{' '}
            {metrics?.inQueueJobs ?? 0} na fila · {metrics?.pendingEvaluationJobs ?? 0} pendentes
          </div>
        </div>

        <div className="card">
          <div className="kpi-label">Candidaturas confirmadas</div>
          <div className="kpi-value">{metrics?.confirmedApplications ?? 0}</div>
          <div className="kpi-meta">
            Hoje: <strong>{metrics?.todayConfirmedApplications ?? 0}</strong> confirmadas (limite{' '}
            {metrics?.maxApplicationsPerDay ?? 10}/dia)
            {(metrics?.pendingVerificationApplications ?? 0) > 0 && (
              <> · {metrics?.pendingVerificationApplications} em verificação</>
            )}
          </div>
        </div>

        <div className="card">
          <div className="kpi-label">Processos seletivos e retorno</div>
          <div className="kpi-value">
            {metrics?.processesStarted ?? 0}{' '}
            <span style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-muted)' }}>
              ({metrics?.responseRate ?? 0}%)
            </span>
          </div>
          <div className="kpi-meta">
            Nota média: {metrics?.averageScore ?? 0}/100 · Alta compatibilidade: {metrics?.highFitJobs ?? 0}
          </div>
        </div>

        <div
          className="card"
          style={{
            cursor: 'pointer',
            borderColor: pendingActionTotal > 0 ? 'var(--warning)' : undefined,
          }}
          onClick={() => onNavigate('applications:pending')}
        >
          <div className="space-between">
            <div className="kpi-label">Precisam da sua ação</div>
            {pendingActionTotal > 0 && <AlertCircle size={15} style={{ color: 'var(--warning)' }} />}
          </div>
          <div className="kpi-value">{pendingActionTotal}</div>
          <div className="kpi-meta">
            {metrics?.pendingInterventions ?? 0} intervenção · {metrics?.awaitingApproval ?? 0}{' '}
            aprovação · {metrics?.pendingVerificationApplications ?? 0} verificação
          </div>
        </div>

        <div className="card">
          <div className="kpi-label">Descartadas e encerradas</div>
          <div className="kpi-value">{(metrics?.discardedJobs ?? 0).toLocaleString('pt-BR')}</div>
          <div className="kpi-meta">
            {metrics?.closedJobs ?? 0} encerradas · Fila ativa: {agentStatus.pendingTasks} pendentes
          </div>
        </div>

        <div className="card">
          <div className="kpi-label">Economia de tokens (Cache IA)</div>
          <div className="kpi-value">
            {(metrics?.aiCache.estimatedTokensSaved ?? 0).toLocaleString('pt-BR')}
          </div>
          <div className="kpi-meta">
            {metrics?.aiCache.hits ?? 0} respostas reaproveitadas · {metrics?.aiCache.entries ?? 0}{' '}
            itens em cache local
          </div>
        </div>
      </div>

      {/* Comunicação direta com o agente + Regras permanentes */}
      <div className="grid-2">
        <div className="card stack" style={{ gap: 12 }}>
          <div className="space-between">
            <h2 className="card-title" style={{ margin: 0 }}>
              <MessageSquare size={15} style={{ verticalAlign: 'middle', marginRight: 6 }} />
              Fale com o Agente
            </h2>
            <span className="kpi-meta">Comandos entendidos localmente (0 tokens)</span>
          </div>

          <div className="chat-box">
            {chatMessages.length === 0 ? (
              <div className="empty-state" style={{ padding: '18px 10px' }}>
                Envie uma instrução em português, como <em>&ldquo;Priorize vagas remotas&rdquo;</em>,{' '}
                <em>&ldquo;Não aceite salários inferiores a R$ 7.000 para vagas pleno&rdquo;</em> ou cole o
                link de uma vaga para se candidatar.
              </div>
            ) : (
              chatMessages.slice(-20).map((msg) => (
                <div key={msg.id} className={`chat-bubble ${msg.role}`}>
                  <div className="chat-bubble-meta">
                    {msg.role === 'user' ? 'Você' : 'Busca Vagas'} ·{' '}
                    {new Date(msg.createdAt).toLocaleTimeString('pt-BR', {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </div>
                  <div style={{ whiteSpace: 'pre-wrap' }}>{msg.content}</div>
                </div>
              ))
            )}
            <div ref={chatEndRef} />
          </div>

          <div className="row" style={{ gap: 6 }}>
            {QUICK_PROMPTS.map((chip) => (
              <button
                key={chip}
                type="button"
                className="btn btn-sm"
                disabled={chatBusy}
                onClick={() => void handleSendChat(chip)}
              >
                {chip}
              </button>
            ))}
          </div>

          <form
            className="row"
            style={{ flexWrap: 'nowrap' }}
            onSubmit={(e) => {
              e.preventDefault();
              void handleSendChat();
            }}
          >
            <input
              className="input"
              placeholder='Ex.: "Pare de buscar vagas de suporte" ou cole o link de uma vaga...'
              value={chatInput}
              disabled={chatBusy}
              onChange={(e) => setChatInput(e.target.value)}
            />
            <button className="btn btn-primary" type="submit" disabled={chatBusy || !chatInput.trim()}>
              <Send size={14} /> Enviar
            </button>
          </form>
        </div>

        <div className="card stack" style={{ gap: 12 }}>
          <div className="space-between">
            <h2 className="card-title" style={{ margin: 0 }}>
              <Sliders size={15} style={{ verticalAlign: 'middle', marginRight: 6 }} />
              Instruções Permanentes ({rules.filter((r) => r.active).length} ativa(s))
            </h2>
          </div>
          {rules.length === 0 ? (
            <div className="empty-state" style={{ padding: '24px 12px' }}>
              Nenhuma regra permanente ainda. Quando você enviar preferências ou restrições pelo chat ao
              lado, elas ficam salvas aqui e valem automaticamente para todas as próximas execuções.
            </div>
          ) : (
            <div className="stack" style={{ gap: 8 }}>
              {rules.map((rule) => (
                <div
                  key={rule.id}
                  className="space-between"
                  style={{
                    border: '1px solid var(--border)',
                    borderRadius: 8,
                    padding: '9px 12px',
                    opacity: rule.active ? 1 : 0.6,
                  }}
                >
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 13 }}>{formatRuleLabel(rule)}</div>
                    <div className="kpi-meta" style={{ marginTop: 2 }}>
                      &ldquo;{rule.sourceText}&rdquo;
                    </div>
                  </div>
                  <div className="row" style={{ flexWrap: 'nowrap' }}>
                    <label className="row" style={{ gap: 5, cursor: 'pointer', fontSize: 12 }}>
                      <input
                        type="checkbox"
                        checked={rule.active}
                        onChange={(e) => void handleToggleRule(rule.id, e.target.checked)}
                      />
                      Ativa
                    </label>
                    <button
                      className="btn btn-sm"
                      title="Remover regra"
                      onClick={() => void handleDeleteRule(rule.id)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Funil de conversão e Estatísticas diárias */}
      <div className="grid-2">
        <div className="card stack">
          <h2 className="card-title" style={{ margin: 0 }}>
            Funil de Conversão
          </h2>
          <div>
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

          {metrics && metrics.outcomes.length > 0 && (
            <div>
              <div className="field-label">Situação das candidaturas enviadas</div>
              <div className="row">
                {metrics.outcomes.map((o) => (
                  <span
                    key={o.outcome}
                    className={`tag ${
                      o.outcome === 'offer' || o.outcome === 'interview'
                        ? 'tag-success'
                        : o.outcome === 'in_process'
                          ? 'tag-accent'
                          : o.outcome === 'rejected'
                            ? 'tag-danger'
                            : ''
                    }`}
                  >
                    {OUTCOME_LABELS[o.outcome]}: {o.count}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="card stack">
          <div className="space-between">
            <h2 className="card-title" style={{ margin: 0 }}>
              Estatísticas Diárias (últimos 14 dias)
            </h2>
            <div className="row" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
              <span>● Encontradas</span>
              <span style={{ color: 'var(--accent)' }}>● Analisadas</span>
              <span style={{ color: 'var(--success)' }}>● Confirmadas</span>
            </div>
          </div>
          {!metrics || metrics.daily.length === 0 ? (
            <div className="empty-state">Sem movimentação diária registrada ainda.</div>
          ) : (
            <div className="daily-chart">
              {metrics.daily.slice(-14).map((d) => (
                <div
                  key={d.date}
                  className="daily-col"
                  title={`${d.date}: ${d.found} encontradas, ${d.analyzed} analisadas, ${d.applied} confirmadas`}
                >
                  <div className="daily-bars">
                    <div
                      className="daily-bar found"
                      style={{ height: `${Math.max(4, Math.round((d.found / maxDaily) * 100))}%` }}
                    />
                    <div
                      className="daily-bar analyzed"
                      style={{
                        height: `${Math.max(d.analyzed > 0 ? 6 : 0, Math.round((d.analyzed / maxDaily) * 100))}%`,
                      }}
                    />
                    <div
                      className="daily-bar applied"
                      style={{
                        height: `${Math.max(d.applied > 0 ? 8 : 0, Math.round((d.applied / maxDaily) * 100))}%`,
                      }}
                    />
                  </div>
                  <div className="daily-label">{d.date.slice(5)}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Plataformas e Motivos de descarte */}
      <div className="grid-2">
        <div className="card stack">
          <h2 className="card-title" style={{ margin: 0 }}>
            Resultados e Conversão por Plataforma
          </h2>
          {!metrics || metrics.byPlatform.length === 0 ? (
            <div className="empty-state">Nenhuma vaga encontrada ainda para comparar plataformas.</div>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>Plataforma</th>
                  <th>Vagas</th>
                  <th>Analisadas</th>
                  <th>Média</th>
                  <th>Confirmadas</th>
                  <th>Conversão</th>
                </tr>
              </thead>
              <tbody>
                {metrics.byPlatform.map((p) => (
                  <tr key={p.platform}>
                    <td>
                      <span className="tag">{p.platform}</span>
                    </td>
                    <td>{p.count}</td>
                    <td>{p.analyzed}</td>
                    <td>{p.avgScore > 0 ? `${p.avgScore}/100` : '—'}</td>
                    <td>{p.applied}</td>
                    <td>{p.conversion}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <div className="card stack">
          <h2 className="card-title" style={{ margin: 0 }}>
            Principais Motivos de Descarte
          </h2>
          {!metrics || metrics.discardReasons.length === 0 ? (
            <div className="empty-state">Nenhuma vaga descartada no período selecionado.</div>
          ) : (
            <div>
              {metrics.discardReasons.slice(0, 6).map((item) => (
                <div key={item.reason} className="bar-row" style={{ gridTemplateColumns: '170px 1fr 42px' }}>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={item.reason}>
                    {item.reason}
                  </span>
                  <div className="bar-track">
                    <div
                      className="bar-fill"
                      style={{
                        width: `${Math.round((item.count / maxDiscard) * 100)}%`,
                        background: 'var(--warning)',
                      }}
                    />
                  </div>
                  <strong style={{ textAlign: 'right' }}>{item.count}</strong>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Painel de consumo da inteligência artificial (Groq) */}
      <div className="card stack">
        <div className="space-between">
          <div>
            <h2 className="card-title" style={{ margin: 0 }}>
              <Cpu size={15} style={{ verticalAlign: 'middle', marginRight: 6 }} />
              Consumo da Inteligência Artificial (Groq)
            </h2>
            <div className="kpi-meta">
              Distribuição automática entre organizações gratuitas · Chamadas pagas:{' '}
              <strong>{groqDash?.paidCallsAllowed ? 'Autorizadas' : 'Bloqueadas (custo zero)'}</strong>
            </div>
          </div>
          <button className="btn btn-sm" onClick={() => onNavigate('apis')}>
            Gerenciar chaves e cotas <ArrowRight size={13} />
          </button>
        </div>

        <div className="grid-4">
          <div style={{ background: 'var(--surface-muted)', padding: 12, borderRadius: 8 }}>
            <div className="kpi-label">Chaves e organizações</div>
            <div style={{ fontSize: 18, fontWeight: 700 }}>
              {groqDash?.activeValidKeys ?? 0} / {groqDash?.totalKeys ?? 0} ativas
            </div>
            <div className="kpi-meta">
              {groqDash?.activeDistinctOrganizations ?? 0} organização(ões) ativa(s)
            </div>
          </div>

          <div style={{ background: 'var(--surface-muted)', padding: 12, borderRadius: 8 }}>
            <div className="kpi-label">Consumo hoje</div>
            <div style={{ fontSize: 18, fontWeight: 700 }}>
              {(groqDash?.usage.todayTokens ?? 0).toLocaleString('pt-BR')} tokens
            </div>
            <div className="kpi-meta">
              {groqDash?.usage.todaySuccessfulRequests ?? 0} ok ·{' '}
              {groqDash?.usage.todayFailedRequests ?? 0} erro(s)
            </div>
          </div>

          <div style={{ background: 'var(--surface-muted)', padding: 12, borderRadius: 8 }}>
            <div className="kpi-label">Entrada / Saída (total)</div>
            <div style={{ fontSize: 18, fontWeight: 700 }}>
              {(groqDash?.usage.totalTokens ?? 0).toLocaleString('pt-BR')}
            </div>
            <div className="kpi-meta">
              In: {(groqDash?.usage.totalPromptTokens ?? 0).toLocaleString('pt-BR')} · Out:{' '}
              {(groqDash?.usage.totalCompletionTokens ?? 0).toLocaleString('pt-BR')}
            </div>
          </div>

          <div style={{ background: 'var(--surface-muted)', padding: 12, borderRadius: 8 }}>
            <div className="kpi-label">Disponibilidade / Recuperação</div>
            <div style={{ fontSize: 18, fontWeight: 700 }}>
              {formatRecoveryShort(groqDash?.nextRecoveryAt ?? agentStatus.nextQuotaResumeAt)}
            </div>
            <div className="kpi-meta">
              {agentStatus.pausedQuotaTasks} tarefa(s) aguardando IA
            </div>
          </div>
        </div>

        {agentStatus.pausedQuotaTasks > 0 && (
          <div className="alert alert-warning space-between">
            <div>
              <Clock size={14} style={{ verticalAlign: 'middle', marginRight: 6 }} />
              {agentStatus.pausedQuotaTasks} tarefa(s) aguardando recuperação de cota Groq. Tarefas locais
              continuam operando normalmente.
            </div>
            <button className="btn btn-sm" onClick={() => void getApi().resumeQuotaTasks()}>
              Retomar agora
            </button>
          </div>
        )}

        {groqDash && (groqDash.usage.byModel.length > 0 || groqDash.organizations.length > 0) && (
          <div className="grid-2">
            <div>
              <div className="field-label">Consumo por modelo</div>
              {groqDash.usage.byModel.length === 0 ? (
                <div className="kpi-meta">Nenhuma chamada registrada ainda.</div>
              ) : (
                <table className="table">
                  <thead>
                    <tr>
                      <th>Modelo</th>
                      <th>Chamadas</th>
                      <th>Tokens</th>
                    </tr>
                  </thead>
                  <tbody>
                    {groqDash.usage.byModel.slice(0, 6).map((m) => (
                      <tr key={m.modelId}>
                        <td className="mono">{m.modelId}</td>
                        <td>
                          {m.successfulRequests}
                          {m.failedRequests > 0 ? ` (+${m.failedRequests} erro)` : ''}
                        </td>
                        <td>{m.tokens.toLocaleString('pt-BR')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>

            <div>
              <div className="field-label">Organizações Groq ({groqDash.organizations.length})</div>
              <table className="table">
                <thead>
                  <tr>
                    <th>Organização</th>
                    <th>Chaves</th>
                    <th>Hoje (tokens)</th>
                  </tr>
                </thead>
                <tbody>
                  {groqDash.organizations.slice(0, 6).map((org) => {
                    const usageOrg = groqDash.usage.byOrganization.find(
                      (u) => u.orgGroup === org.orgGroup
                    );
                    return (
                      <tr key={org.orgGroup}>
                        <td>{org.orgGroup}</td>
                        <td>
                          {org.activeValidKeyCount}/{org.keyCount}
                        </td>
                        <td>{(usageOrg?.todayTokens ?? 0).toLocaleString('pt-BR')}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {/* Atividade recente e Erros/Impedimentos */}
      <div className="grid-2">
        <div className="card stack">
          <div className="space-between">
            <h2 className="card-title" style={{ margin: 0 }}>
              Atividade Recente
            </h2>
            <button className="btn btn-sm" onClick={() => onNavigate('logs')}>
              Histórico completo
            </button>
          </div>
          {recentLogs.length === 0 ? (
            <div className="empty-state">
              Nenhuma atividade registrada ainda. Clique em <strong>Iniciar</strong> no topo para começar.
            </div>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>Hora</th>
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

        <div className="card stack">
          <h2 className="card-title" style={{ margin: 0 }}>
            Erros, Impedimentos e Fila
          </h2>
          {metrics && metrics.taskHistory.length > 0 && (
            <div className="row">
              {metrics.taskHistory.map((t) => (
                <span key={t.type} className="tag">
                  {t.type}: {t.completed} ok · {t.pending} fila
                  {t.failed > 0 ? ` · ${t.failed} erro` : ''}
                </span>
              ))}
            </div>
          )}
          {!metrics || metrics.recentErrors.length === 0 ? (
            <div className="alert alert-success">
              <CheckCircle2 size={14} style={{ verticalAlign: 'middle', marginRight: 6 }} />
              Nenhum erro recente registrado.
            </div>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>Hora</th>
                  <th>Módulo</th>
                  <th>Erro</th>
                </tr>
              </thead>
              <tbody>
                {metrics.recentErrors.slice(0, 6).map((err, i) => (
                  <tr key={`${err.createdAt}-${i}`}>
                    <td className="mono" style={{ whiteSpace: 'nowrap' }}>
                      {new Date(err.createdAt).toLocaleTimeString('pt-BR')}
                    </td>
                    <td>
                      <span className="tag tag-danger">{err.module}</span>
                    </td>
                    <td>{err.message}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      <div className="row" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
        <Shield size={14} /> Dados armazenados exclusivamente no seu computador (SQLite local + DPAPI do Windows).
      </div>
    </div>
  );
};
