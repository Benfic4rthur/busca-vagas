import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, ExternalLink, Send, X } from 'lucide-react';
import type {
  ApplicationOutcome,
  ApplicationRecord,
  ApplicationStatus,
  OperationMode,
} from '../../shared/types';
import { getApi } from '../lib/api';

const APP_STATUS_LABELS: Record<ApplicationStatus, string> = {
  preparing: 'Preparando',
  awaiting_approval: 'Aguardando aprovação',
  awaiting_intervention: 'Aguardando intervenção',
  submitting: 'Enviando',
  submission_pending_verification: 'Verificação pendente',
  confirmed: 'Confirmada',
  failed: 'Falhou',
  cancelled: 'Cancelada',
};

const OUTCOME_OPTIONS: Array<{ value: ApplicationOutcome; label: string }> = [
  { value: 'none', label: 'Sem retorno ainda' },
  { value: 'in_process', label: 'Em processo' },
  { value: 'interview', label: 'Entrevista' },
  { value: 'offer', label: 'Proposta recebida' },
  { value: 'rejected', label: 'Recusada' },
  { value: 'no_response', label: 'Sem resposta' },
  { value: 'closed', label: 'Vaga encerrada' },
];

export const ApplicationsPage: React.FC<{
  refreshTick: number;
  embedded?: boolean;
  onlyNeedsAction?: boolean;
}> = ({ refreshTick, embedded = false, onlyNeedsAction = false }) => {
  const [apps, setApps] = useState<ApplicationRecord[]>([]);
  const [operationMode, setOperationMode] = useState<OperationMode>('assisted');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [list, cfg] = await Promise.all([
      getApi().listApplications(),
      getApi().getSettings(),
    ]);
    setApps(list);
    setOperationMode(cfg.operationMode);
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshTick]);

  const handleApprove = async (app: ApplicationRecord) => {
    if (!app.approvalToken) {
      setMessage('Aprovação expirada ou ausente. Prepare a candidatura novamente.');
      return;
    }
    setBusyId(app.id);
    setMessage(null);
    try {
      await getApi().approveSubmit(app.jobId, app.approvalToken);
      await load();
      setMessage(`Envio processado para "${app.jobTitle}". Verifique o status e as evidências.`);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleVerify = async (app: ApplicationRecord, verdict: 'confirmed' | 'not_submitted') => {
    setBusyId(app.id);
    setMessage(null);
    try {
      await getApi().verifySubmission(app.id, verdict);
      await load();
      setMessage(
        verdict === 'confirmed'
          ? `Candidatura para "${app.jobTitle}" marcada como confirmada.`
          : `Candidatura para "${app.jobTitle}" marcada como não registrada. Você já pode preparar novamente se desejar.`
      );
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleCancel = async (appId: string) => {
    setMessage(null);
    try {
      await getApi().cancelApplication(appId);
      await load();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const handleOutcomeChange = async (appId: string, outcome: ApplicationOutcome) => {
    setMessage(null);
    try {
      await getApi().setApplicationOutcome(appId, outcome);
      await load();
      setMessage('Andamento do processo seletivo atualizado.');
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    }
  };

  const visibleApps = onlyNeedsAction
    ? apps.filter(
        (a) =>
          a.status === 'awaiting_approval' ||
          a.status === 'submission_pending_verification' ||
          a.status === 'awaiting_intervention'
      )
    : apps;

  return (
    <div className="stack">
      {!embedded && (
        <div className="page-header">
          <div>
            <h1 className="page-title">Candidaturas e Aprovações</h1>
            <p className="page-subtitle">
              Acompanhe candidaturas preparadas ou enviadas, atualize o retorno dos processos e confira evidências.
            </p>
          </div>
        </div>
      )}

      {message && <div className="alert">{message}</div>}

      {visibleApps.length === 0 ? (
        <div className="card empty-state">
          {onlyNeedsAction
            ? 'Nenhuma candidatura aguardando aprovação ou verificação de envio.'
            : 'Nenhuma candidatura preparada ou enviada ainda. Selecione uma vaga compatível na aba Vagas ou inicie o agente.'}
        </div>
      ) : (
        <div className="stack">
          {visibleApps.map((app) => (
            <div key={app.id} className="card stack">
              <div className="space-between">
                <div>
                  <h3 style={{ margin: 0, fontSize: 16 }}>
                    {app.jobTitle} — {app.company}
                  </h3>
                  <div className="kpi-meta">
                    Plataforma: {app.platform} · Modo: {app.mode}
                    {app.resumeLanguage ? ` · Currículo ${app.resumeLanguage.toUpperCase()}` : ''} ·
                    Atualizado em {new Date(app.updatedAt).toLocaleString('pt-BR')}
                  </div>
                </div>
                <div className="row">
                  {app.status === 'confirmed' && (
                    <select
                      className="select"
                      style={{ width: 'auto', minWidth: 165, padding: '4px 8px', fontSize: 12.5 }}
                      value={app.outcome}
                      onChange={(e) =>
                        void handleOutcomeChange(app.id, e.target.value as ApplicationOutcome)
                      }
                      title="Andamento do processo seletivo"
                    >
                      {OUTCOME_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  )}
                  <span
                    className={`tag ${
                      app.status === 'confirmed'
                        ? 'tag-success'
                        : app.status === 'awaiting_approval' ||
                            app.status === 'awaiting_intervention' ||
                            app.status === 'submission_pending_verification'
                          ? 'tag-warning'
                          : app.status === 'failed'
                            ? 'tag-danger'
                            : ''
                    }`}
                  >
                    {APP_STATUS_LABELS[app.status]}
                  </span>
                </div>
              </div>

              {app.errorMessage && <div className="alert alert-danger">{app.errorMessage}</div>}

              {app.status === 'awaiting_approval' && (
                <div className="alert alert-warning space-between">
                  <span>
                    Formulário preenchido com {Object.keys(app.filledFields).length} campo(s).{' '}
                    {operationMode === 'manual'
                      ? 'Envio automatizado desabilitado no modo Manual.'
                      : 'Revise os dados abaixo e aprove para enviar à plataforma.'}
                  </span>
                  <div className="row">
                    <button
                      className="btn btn-success btn-sm"
                      disabled={
                        busyId === app.id || !app.approvalToken || operationMode === 'manual'
                      }
                      onClick={() => void handleApprove(app)}
                    >
                      <Send size={14} /> Aprovar e Enviar
                    </button>
                    <button
                      className="btn btn-sm"
                      disabled={busyId === app.id}
                      onClick={() => void handleCancel(app.id)}
                    >
                      <X size={14} /> Cancelar
                    </button>
                  </div>
                </div>
              )}

              {app.status === 'submission_pending_verification' && (
                <div className="alert alert-warning space-between">
                  <span>
                    <AlertTriangle size={14} style={{ verticalAlign: 'middle', marginRight: 6 }} />
                    Envio clicado sem confirmação conclusiva. Novas tentativas automáticas estão
                    bloqueadas até sua verificação na plataforma ou e-mail.
                  </span>
                  <div className="row">
                    <button
                      className="btn btn-success btn-sm"
                      disabled={busyId === app.id}
                      onClick={() => void handleVerify(app, 'confirmed')}
                    >
                      <CheckCircle2 size={14} /> Confirmar recebimento
                    </button>
                    <button
                      className="btn btn-sm"
                      disabled={busyId === app.id}
                      onClick={() => void handleVerify(app, 'not_submitted')}
                    >
                      <X size={14} /> Marcar não enviada
                    </button>
                  </div>
                </div>
              )}

              {Object.keys(app.filledFields).length > 0 && (
                <div>
                  <div className="field-label">Campos preenchidos</div>
                  <div className="grid-2">
                    {Object.entries(app.filledFields).map(([k, v]) => (
                      <div key={k} style={{ fontSize: 12.5 }}>
                        <strong>{k}:</strong> {v.slice(0, 140)}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {app.coverLetter && (
                <details>
                  <summary style={{ cursor: 'pointer', fontWeight: 600, fontSize: 13 }}>
                    Carta de apresentação gerada
                  </summary>
                  <pre
                    style={{
                      whiteSpace: 'pre-wrap',
                      fontFamily: 'var(--font)',
                      background: 'var(--surface-muted)',
                      padding: 12,
                      borderRadius: 6,
                      marginTop: 8,
                    }}
                  >
                    {app.coverLetter}
                  </pre>
                </details>
              )}

              {app.evidence && (
                <div className="alert alert-success space-between">
                  <div>
                    <CheckCircle2 size={14} style={{ verticalAlign: 'middle', marginRight: 6 }} />
                    <strong>Evidência registrada:</strong>{' '}
                    {app.evidence.confirmationText ?? 'Captura de pré-envio salva'} ·{' '}
                    <span className="mono">{app.evidence.finalUrl}</span>
                  </div>
                  <button
                    className="btn btn-sm"
                    onClick={() => void getApi().openExternalUrl(app.evidence!.finalUrl)}
                  >
                    <ExternalLink size={13} /> Abrir URL
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
