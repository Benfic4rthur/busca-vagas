import React, { useCallback, useEffect, useState } from 'react';
import { ExternalLink, PlayCircle, Sparkles, XCircle } from 'lucide-react';
import type { JobRecord, JobStatus, OperationMode } from '../../shared/types';
import { getApi } from '../lib/api';

const STATUS_LABELS: Record<JobStatus, string> = {
  new: 'Nova',
  filtered_out: 'Filtrada',
  analyzed: 'Analisada',
  queued_apply: 'Na fila',
  applying: 'Preenchendo',
  awaiting_approval: 'Aguard. aprovação',
  awaiting_intervention: 'Intervenção',
  submission_pending_verification: 'Verificação pendente',
  applied: 'Candidatada',
  discarded: 'Descartada',
  expired: 'Expirada',
  failed: 'Falhou',
};

export const JobsPage: React.FC<{ refreshTick: number; embedded?: boolean }> = ({
  refreshTick,
  embedded = false,
}) => {
  const [jobs, setJobs] = useState<JobRecord[]>([]);
  const [operationMode, setOperationMode] = useState<OperationMode>('assisted');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [platformFilter, setPlatformFilter] = useState('all');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const loadJobs = useCallback(async () => {
    const [list, cfg] = await Promise.all([
      getApi().listJobs({
        status: statusFilter,
        platform: platformFilter,
        search,
        limit: 300,
      }),
      getApi().getSettings(),
    ]);
    setJobs(list);
    setOperationMode(cfg.operationMode);
    if (!selectedId && list.length > 0) setSelectedId(list[0].id);
  }, [platformFilter, search, selectedId, statusFilter]);

  useEffect(() => {
    void loadJobs();
  }, [loadJobs, refreshTick]);

  const selected = jobs.find((j) => j.id === selectedId) ?? jobs[0] ?? null;

  const handleAnalyze = async (jobId: string) => {
    setBusyId(jobId);
    setFeedback(null);
    try {
      await getApi().analyzeJob(jobId);
      await loadJobs();
      setFeedback('Análise de compatibilidade concluída.');
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handlePrepare = async (jobId: string) => {
    setBusyId(jobId);
    setFeedback(null);
    try {
      await getApi().prepareApply(jobId);
      await loadJobs();
      setFeedback('Preparação da candidatura concluída. Verifique Candidaturas ou Pendências.');
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleDiscard = async (jobId: string) => {
    await getApi().updateJobStatus(jobId, 'discarded', 'Descartada manualmente pelo usuário.');
    await loadJobs();
  };

  return (
    <div className="stack">
      {!embedded && (
        <div className="page-header">
          <div>
            <h1 className="page-title">Vagas Encontradas</h1>
            <p className="page-subtitle">
              Oportunidades deduplicadas com pontuação de compatibilidade (0 a 100) e motivos de descarte.
            </p>
          </div>
        </div>
      )}

      <div className="card row">
        <input
          className="input"
          style={{ maxWidth: 280 }}
          placeholder="Filtrar por cargo, empresa ou cidade..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <select
          className="select"
          style={{ maxWidth: 190 }}
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
        >
          <option value="all">Todos os status</option>
          <option value="new">Novas</option>
          <option value="analyzed">Analisadas</option>
          <option value="awaiting_approval">Aguardando aprovação</option>
          <option value="submission_pending_verification">Verificação pendente</option>
          <option value="applied">Candidatadas</option>
          <option value="filtered_out">Filtradas por critério</option>
          <option value="discarded">Descartadas</option>
          <option value="expired">Expiradas</option>
        </select>
        <select
          className="select"
          style={{ maxWidth: 180 }}
          value={platformFilter}
          onChange={(e) => setPlatformFilter(e.target.value)}
        >
          <option value="all">Todas as plataformas</option>
          <option value="greenhouse">Greenhouse</option>
          <option value="lever">Lever</option>
          <option value="ashby">Ashby</option>
          <option value="vagas">Vagas.com.br</option>
          <option value="remotive">Remotive</option>
          <option value="gupy">Gupy</option>
          <option value="infojobs">InfoJobs</option>
          <option value="inhire">InHire</option>
          <option value="arbeitnow">Arbeitnow</option>
          <option value="corporate">Corporativas</option>
          <option value="linkedin">LinkedIn</option>
          <option value="indeed">Indeed</option>
          <option value="glassdoor">Glassdoor</option>
        </select>
        <span className="kpi-meta">{jobs.length} vaga(s) exibida(s)</span>
      </div>

      {feedback && <div className="alert">{feedback}</div>}

      <div className="split-jobs">
        <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
          {jobs.length === 0 ? (
            <div className="empty-state">
              Nenhuma vaga corresponde aos filtros atuais. Execute uma busca no topo da tela.
            </div>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>Vaga / Empresa</th>
                  <th>Plataforma</th>
                  <th>Nota</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {jobs.map((job) => (
                  <tr
                    key={job.id}
                    className={`job-row ${selected?.id === job.id ? 'selected' : ''}`}
                    onClick={() => setSelectedId(job.id)}
                  >
                    <td>
                      <div style={{ fontWeight: 600 }}>{job.title}</div>
                      <div className="kpi-meta">
                        {job.company} · {job.location}
                      </div>
                    </td>
                    <td>
                      <span className="tag">{job.platform}</span>
                    </td>
                    <td>
                      {job.score !== null ? (
                        <span
                          className={`tag ${
                            job.score >= 75
                              ? 'tag-success'
                              : job.score >= 55
                                ? 'tag-warning'
                                : 'tag-danger'
                          }`}
                        >
                          {job.score}/100
                        </span>
                      ) : (
                        <span className="kpi-meta">—</span>
                      )}
                    </td>
                    <td>
                      <span className="tag">{STATUS_LABELS[job.status]}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <div className="card stack">
          {!selected ? (
            <div className="empty-state">Selecione uma vaga para ver os detalhes da análise.</div>
          ) : (
            <>
              <div>
                <div className="space-between">
                  <span className="tag tag-accent">{selected.platform}</span>
                  <span className="tag">{STATUS_LABELS[selected.status]}</span>
                </div>
                <h2 style={{ margin: '8px 0 2px', fontSize: 17 }}>{selected.title}</h2>
                <div className="kpi-meta">
                  {selected.company} · {selected.location} · Modalidade: {selected.workMode}
                  {selected.salaryText ? ` · ${selected.salaryText}` : ''}
                </div>
              </div>

              <div className="row">
                <button
                  className="btn btn-primary btn-sm"
                  disabled={busyId === selected.id}
                  onClick={() => void handleAnalyze(selected.id)}
                >
                  <Sparkles size={14} /> {selected.analysis ? 'Reanalisar' : 'Analisar com IA'}
                </button>
                <button
                  className="btn btn-success btn-sm"
                  disabled={
                    busyId === selected.id ||
                    operationMode === 'manual' ||
                    selected.status === 'applied' ||
                    selected.status === 'submission_pending_verification'
                  }
                  title={
                    operationMode === 'manual'
                      ? 'Preenchimento automatizado desabilitado no modo Manual'
                      : selected.status === 'submission_pending_verification'
                        ? 'Envio anterior aguarda verificação humana em Candidaturas'
                        : 'Preenche o formulário sem enviar automaticamente'
                  }
                  onClick={() => void handlePrepare(selected.id)}
                >
                  <PlayCircle size={14} /> Preparar candidatura
                </button>
                <button
                  className="btn btn-sm"
                  onClick={() => void getApi().openExternalUrl(selected.url)}
                >
                  <ExternalLink size={14} /> Abrir
                </button>
                {selected.status !== 'discarded' && (
                  <button className="btn btn-sm" onClick={() => void handleDiscard(selected.id)}>
                    <XCircle size={14} /> Descartar
                  </button>
                )}
              </div>

              {selected.discardReason && (
                <div className="alert alert-warning">
                  <strong>Motivo do filtro/descarte:</strong> {selected.discardReason}
                </div>
              )}

              {selected.analysis && (
                <div className="stack" style={{ gap: 10 }}>
                  <div className="space-between">
                    <strong>Compatibilidade: {selected.analysis.score}/100</strong>
                    <span className="kpi-meta">Modelo: {selected.analysis.modelUsed}</span>
                  </div>
                  <p style={{ margin: 0 }}>{selected.analysis.summary}</p>

                  {selected.analysis.strengths.length > 0 && (
                    <div>
                      <div className="field-label">Pontos fortes</div>
                      <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>
                        {selected.analysis.strengths.map((s, i) => (
                          <li key={i}>{s}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {selected.analysis.transferableSkills.length > 0 && (
                    <div>
                      <div className="field-label">Competências transferíveis</div>
                      <div className="row">
                        {selected.analysis.transferableSkills.map((t, i) => (
                          <span key={i} className="tag tag-accent">
                            {t}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  {selected.analysis.gaps.length > 0 && (
                    <div>
                      <div className="field-label">Requisitos não atendidos / lacunas</div>
                      <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>
                        {selected.analysis.gaps.map((g, i) => (
                          <li key={i}>{g}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {selected.analysis.blockers.length > 0 && (
                    <div className="alert alert-danger">
                      <strong>Possíveis impedimentos:</strong>{' '}
                      {selected.analysis.blockers.join('; ')}
                    </div>
                  )}

                  {selected.analysis.missingInfoNotPenalized.length > 0 && (
                    <div className="kpi-meta">
                      <strong>Ausentes na vaga (não penalizados):</strong>{' '}
                      {selected.analysis.missingInfoNotPenalized.join(', ')}
                    </div>
                  )}
                </div>
              )}

              <div>
                <div className="field-label">Descrição da vaga</div>
                <div
                  style={{
                    maxHeight: 240,
                    overflowY: 'auto',
                    fontSize: 13,
                    color: 'var(--text-secondary)',
                    whiteSpace: 'pre-wrap',
                    background: 'var(--surface-muted)',
                    padding: 10,
                    borderRadius: 6,
                  }}
                >
                  {selected.description}
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
