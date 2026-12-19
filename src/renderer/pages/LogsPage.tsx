import React, { useCallback, useEffect, useState } from 'react';
import type { ActivityLogRecord, TaskRecord } from '../../shared/types';
import { getApi } from '../lib/api';

export const LogsPage: React.FC<{ refreshTick: number }> = ({ refreshTick }) => {
  const [logs, setLogs] = useState<ActivityLogRecord[]>([]);
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [levelFilter, setLevelFilter] = useState<string>('all');

  const load = useCallback(async () => {
    const [l, t] = await Promise.all([getApi().listLogs(), getApi().listTasks()]);
    setLogs(l);
    setTasks(t);
  }, []);

  useEffect(() => {
    void load();
    const unsub = getApi().onActivityLog((entry) => {
      setLogs((prev) => [entry, ...prev].slice(0, 300));
    });
    return unsub;
  }, [load, refreshTick]);

  const filteredLogs =
    levelFilter === 'all' ? logs : logs.filter((l) => l.level === levelFilter);

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">Histórico de Atividades e Fila Persistente</h1>
          <p className="page-subtitle">
            Registro estruturado de decisões, falhas e tarefas salvas no SQLite (recuperadas automaticamente ao reiniciar).
          </p>
        </div>
      </div>

      <div className="card">
        <h2 className="card-title">Fila de Tarefas ({tasks.length})</h2>
        {tasks.length === 0 ? (
          <div className="empty-state">Nenhuma tarefa enfileirada ainda.</div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Tipo</th>
                <th>Status</th>
                <th>Tentativas</th>
                <th>Próxima execução</th>
                <th>Último erro</th>
              </tr>
            </thead>
            <tbody>
              {tasks.slice(0, 30).map((t) => (
                <tr key={t.id}>
                  <td className="mono">{t.type}</td>
                  <td>
                    <span
                      className={`tag ${
                        t.status === 'completed'
                          ? 'tag-success'
                          : t.status === 'failed'
                            ? 'tag-danger'
                            : t.status === 'paused_quota' || t.status === 'deferred_daily_limit'
                              ? 'tag-warning'
                              : 'tag-accent'
                      }`}
                    >
                      {t.status}
                    </span>
                  </td>
                  <td>
                    {t.attempts}/{t.maxAttempts}
                  </td>
                  <td className="mono">{new Date(t.nextRunAt).toLocaleTimeString('pt-BR')}</td>
                  <td>{t.lastError ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card stack">
        <div className="space-between">
          <h2 className="card-title" style={{ margin: 0 }}>
            Logs Estruturados ({filteredLogs.length})
          </h2>
          <select
            className="select"
            style={{ maxWidth: 180 }}
            value={levelFilter}
            onChange={(e) => setLevelFilter(e.target.value)}
          >
            <option value="all">Todos os níveis</option>
            <option value="decision">Decisões</option>
            <option value="info">Info</option>
            <option value="warn">Avisos</option>
            <option value="error">Erros</option>
          </select>
        </div>

        {filteredLogs.length === 0 ? (
          <div className="empty-state">Sem eventos para o filtro selecionado.</div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Data/Hora</th>
                <th>Nível</th>
                <th>Módulo</th>
                <th>Mensagem</th>
              </tr>
            </thead>
            <tbody>
              {filteredLogs.map((l) => (
                <tr key={l.id}>
                  <td className="mono" style={{ whiteSpace: 'nowrap' }}>
                    {new Date(l.createdAt).toLocaleString('pt-BR')}
                  </td>
                  <td>
                    <span
                      className={`tag ${
                        l.level === 'error'
                          ? 'tag-danger'
                          : l.level === 'warn'
                            ? 'tag-warning'
                            : l.level === 'decision'
                              ? 'tag-accent'
                              : ''
                      }`}
                    >
                      {l.level}
                    </span>
                  </td>
                  <td>{l.module}</td>
                  <td>{l.message}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
};
