import React, { useCallback, useEffect, useState } from 'react';
import { Check, ExternalLink, Lock, ShieldCheck, X } from 'lucide-react';
import type { InterventionRecord } from '../../shared/types';
import {
  containsSensitivePersonalData,
  isCommonNonSensitivePcdValue,
  isSensitivePersonalFieldLabel,
  matchVaultField,
} from '../../shared/security';
import { getApi } from '../lib/api';

function classifyInterventionStorage(question: string, answer: string): {
  isSensitive: boolean;
  canSaveToVault: boolean;
} {
  const vaultKey = matchVaultField(question);
  const isCommonPcd =
    vaultKey === 'pcdInfo' && answer.trim().length > 0 && isCommonNonSensitivePcdValue(answer);
  const isSensitive =
    !isCommonPcd &&
    (vaultKey !== null ||
      isSensitivePersonalFieldLabel(question) ||
      containsSensitivePersonalData(answer));
  return {
    isSensitive,
    canSaveToVault: vaultKey !== null,
  };
}

export const InterventionsPage: React.FC<{ refreshTick: number; embedded?: boolean }> = ({
  refreshTick,
  embedded = false,
}) => {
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
    const { isSensitive, canSaveToVault } = classifyInterventionStorage(item.question, answer);
    // For sensitive answers without a dedicated vault key, reuse is never offered (one-time only).
    // For sensitive answers mapped to the vault, default to one-time unless the user checks the box.
    const defaultSave = isSensitive ? false : true;
    const saveFlag = isSensitive && !canSaveToVault ? false : (saveMem[item.id] ?? defaultSave);
    await getApi().resolveIntervention(item.id, answer, saveFlag);
    await load();
  };

  return (
    <div className="stack">
      {!embedded && (
        <div className="page-header">
          <div>
            <h1 className="page-title">Solicitações de Intervenção</h1>
            <p className="page-subtitle">
              Perguntas sem resposta segura, CAPTCHAs, testes técnicos, avaliações comportamentais e consentimentos legais.
            </p>
          </div>
        </div>
      )}

      {pending.length === 0 ? (
        <div className="card empty-state">
          Nenhuma pendência humana no momento. Quando o agente encontrar uma pergunta nova, CAPTCHA
          ou declaração sensível, ela aparecerá aqui.
        </div>
      ) : (
        <div className="stack">
          {pending.map((item) => {
            const currentAnswer = answers[item.id] ?? '';
            const { isSensitive, canSaveToVault } = classifyInterventionStorage(
              item.question,
              currentAnswer
            );
            const checked = isSensitive
              ? canSaveToVault
                ? (saveMem[item.id] ?? false)
                : false
              : (saveMem[item.id] ?? true);

            return (
              <div key={item.id} className="card stack">
                <div className="space-between">
                  <div>
                    <span className="tag tag-warning">{item.reason}</span>{' '}
                    <span className="tag">{item.platform}</span>
                    {isSensitive && (
                      <>
                        {' '}
                        <span className="tag tag-success">
                          <Lock size={11} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                          Dado protegido (DPAPI)
                        </span>
                      </>
                    )}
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
                    value={currentAnswer}
                    onChange={(e) => setAnswers({ ...answers, [item.id]: e.target.value })}
                  />
                </div>

                {isSensitive && (
                  <div className={`alert ${checked ? 'alert-success' : 'alert-warning'}`}>
                    <ShieldCheck size={14} style={{ verticalAlign: 'middle', marginRight: 6 }} />
                    {canSaveToVault && checked ? (
                      <>
                        <strong>Armazenamento no cofre para reutilização:</strong> este dado sensível
                        será criptografado com proteção do Windows (DPAPI) e salvo no seu cofre
                        pessoal para preenchimento automático em candidaturas futuras. Ele nunca é
                        gravado em texto aberto nem enviado à IA.
                      </>
                    ) : (
                      <>
                        <strong>Uso único nesta candidatura:</strong> este dado sensível será
                        criptografado temporariamente apenas para concluir esta candidatura e será
                        excluído automaticamente assim que ela for enviada ou cancelada. Não será
                        salvo no cofre para reutilização.
                      </>
                    )}
                  </div>
                )}

                <div className="space-between">
                  {!isSensitive || canSaveToVault ? (
                    <label className="row" style={{ cursor: 'pointer', fontSize: 13 }}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) => setSaveMem({ ...saveMem, [item.id]: e.target.checked })}
                      />
                      {isSensitive
                        ? 'Salvar no cofre protegido (DPAPI) para reutilizar em candidaturas futuras'
                        : 'Salvar resposta na memória para reutilizar em candidaturas semelhantes'}
                    </label>
                  ) : (
                    <span style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                      Uso único obrigatório: este tipo de documento não é salvo para reutilização.
                    </span>
                  )}
                  <div className="row">
                    <button
                      className="btn btn-primary btn-sm"
                      disabled={!currentAnswer.trim()}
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
            );
          })}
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
