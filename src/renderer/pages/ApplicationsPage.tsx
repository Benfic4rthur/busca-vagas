import React, { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, ExternalLink, Send, X } from 'lucide-react';
import type { ApplicationRecord, ApplicationStatus } from '../../shared/types';
import { getApi } from '../lib/api';

const APP_STATUS_LABELS: Record<ApplicationStatus, string> = {
  preparing: 'Preparando',
  awaiting_approval: 'Aguardando aprovação',
  awaiting_intervention: 'Aguardando intervenção',
  submitting: 'Enviando',
  confirmed: 'Confirmada',
  failed: 'Falhou',
  cancelled: 'Cancelada',
};

export const ApplicationsPage: React.FC<{ refreshTick: number }> = ({ refreshTick }) => {
  const [apps, setApps] = useState<ApplicationRecord[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    setApps(await getApi().listApplications());
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshTick]);

  const handleApprove = async (app: ApplicationRecord) => {
    setBusyId(app.id);
    setMessage(null);
    try {
      await getApi().approveSubmit(app.jobId);
      await load();
      setMessage(`Envio processado para "${app.jobTitle}". Verifique o status e as evidências.`);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleCancel = async (appId: string) => {
    await getApi().cancelApplication(appId);
    await load();
  };

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">Candidaturas e Aprovações</h1>
          <p className="page-subtitle">
            Acompanhe candidaturas preparadas no modo assistido, aprove envios e confira evidências registradas.
          </p>
        </div>
      </div>

      {message && <div className="alert">{message}</div>}

      {apps.length === 0 ? (
        <div className="card empty-state">
          Nenhuma candidatura preparada ou enviada ainda. Selecione uma vaga compatível em{' '}
          <strong>Vagas</strong> e clique em <strong>Preparar candidatura</strong>.
        </div>
      ) : (
        <div className="stack">
          {apps.map((app) => (
            <div key={app.id} className="card stack">
              <div className="space-between">
                <div>
                  <h3 style={{ margin: 0, fontSize: 16 }}>
                    {app.jobTitle} — {app.company}
                  </h3>
                  <div className="kpi-meta">
                    Plataforma: {app.platform} · Modo: {app.mode} · Atualizado em{' '}
                    {new Date(app.updatedAt).toLocaleString('pt-BR')}
                  </div>
                </div>
                <span
                  className={`tag ${
                    app.status === 'confirmed'
                      ? 'tag-success'
                      : app.status === 'awaiting_approval' || app.status === 'awaiting_intervention'
                        ? 'tag-warning'
                        : app.status === 'failed'
                          ? 'tag-danger'
                          : ''
                  }`}
                >
                  {APP_STATUS_LABELS[app.status]}
                </span>
              </div>

              {app.errorMessage && <div className="alert alert-danger">{app.errorMessage}</div>}

              {app.status === 'awaiting_approval' && (
                <div className="alert alert-warning space-between">
                  <span>
                    Formulário preenchido com {Object.keys(app.filledFields).length} campo(s). Revise
                    os dados abaixo e aprove para enviar à plataforma.
                  </span>
                  <div className="row">
                    <button
                      className="btn btn-success btn-sm"
                      disabled={busyId === app.id}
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
