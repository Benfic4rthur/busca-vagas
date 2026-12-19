import React, { useCallback, useEffect, useState } from 'react';
import { Check, ExternalLink, X } from 'lucide-react';
import type { InterventionRecord } from '../../shared/types';
import { getApi } from '../lib/api';

export const InterventionsPage: React.FC<{ refreshTick: number }> = ({ refreshTick }) => {
  const [items, setItems] = useState<InterventionRecord[]>([]);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [saveMem, setSaveMem] = useState<Record<string, boolean>>({});

  const load = useCallback(async () => {
    setItems(await getApi().listInterventions());
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshTick]);

  const pending = items.filter((i) => i.status === 'pending');
  const history = items.filter((i) => i.status !== 'pending');

  const handleResolve = async (item: InterventionRecord) => {
    const answer = (answers[item.id] ?? '').trim();
    if (!answer) return;
    await getApi().resolveIntervention(item.id, answer, saveMem[item.id] ?? true);
    await load();
  };

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">Solicitações de Intervenção</h1>
          <p className="page-subtitle">
            Perguntas sem resposta segura, CAPTCHAs, testes técnicos, avaliações comportamentais e consentimentos legais.
          </p>
        </div>
      </div>

      {pending.length === 0 ? (
        <div className="card empty-state">
          Nenhuma pendência humana no momento. Quando o agente encontrar uma pergunta nova, CAPTCHA
          ou declaração sensível, ela aparecerá aqui.
        </div>
      ) : (
        <div className="stack">
          {pending.map((item) => (
            <div key={item.id} className="card stack">
              <div className="space-between">
                <div>
                  <span className="tag tag-warning">{item.reason}</span>{' '}
                  <span className="tag">{item.platform}</span>
                  <h3 style={{ margin: '6px 0 2px', fontSize: 15.5 }}>{item.title}</h3>
                </div>
                {item.pageUrl && (
                  <button
                    className="btn btn-sm"
                    onClick={() => void getApi().openExternalUrl(item.pageUrl!)}
                  >
                    <ExternalLink size={14} /> Abrir página
                  </button>
                )}
              </div>

              <div className="alert">{item.question}</div>

              <div>
                <label className="field-label">Sua resposta / confirmação</label>
                <textarea
                  className="textarea"
                  placeholder="Digite a resposta exata ou confirme que concluiu a etapa na página..."
                  value={answers[item.id] ?? ''}
                  onChange={(e) => setAnswers({ ...answers, [item.id]: e.target.value })}
                />
              </div>

              <div className="space-between">
                <label className="row" style={{ cursor: 'pointer', fontSize: 13 }}>
                  <input
                    type="checkbox"
                    checked={saveMem[item.id] ?? true}
                    onChange={(e) => setSaveMem({ ...saveMem, [item.id]: e.target.checked })}
                  />
                  Salvar resposta na memória para reutilizar em candidaturas semelhantes
                </label>
                <div className="row">
                  <button
                    className="btn btn-primary btn-sm"
                    disabled={!(answers[item.id] ?? '').trim()}
                    onClick={() => void handleResolve(item)}
                  >
                    <Check size={14} /> Responder e Retomar
                  </button>
                  <button
                    className="btn btn-sm"
                    onClick={() => void getApi().dismissIntervention(item.id).then(load)}
                  >
                    <X size={14} /> Dispensar
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {history.length > 0 && (
        <div className="card">
          <h2 className="card-title">Histórico de Intervenções</h2>
          <table className="table">
            <thead>
              <tr>
                <th>Motivo</th>
                <th>Pergunta</th>
                <th>Resposta</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {history.slice(0, 20).map((item) => (
                <tr key={item.id}>
                  <td>{item.reason}</td>
                  <td>{item.question}</td>
                  <td>{item.userAnswer ?? '—'}</td>
                  <td>
                    <span className="tag">{item.status}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
