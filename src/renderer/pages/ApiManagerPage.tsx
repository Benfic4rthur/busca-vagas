import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Edit3,
  Layers,
  Lock,
  Plus,
  RefreshCw,
  Save,
  Shield,
  Sliders,
  Trash2,
  X,
} from 'lucide-react';
import type {
  AppSettings,
  BatchGroqKeyItemInput,
  GroqApiKeyRecord,
  GroqModelInfo,
  GroqModelLimitConfig,
  GroqModelValidationItem,
  GroqPlanTier,
  GroqQuotaDashboard,
  GroqTaskType,
} from '../../shared/types';
import { getApi } from '../lib/api';
import { validateKeyMetaDraft } from './apiKeyForm';

const TASK_TYPE_META: Array<{
  type: GroqTaskType;
  label: string;
  defaultSlot: 'Simples' | 'Intermediárias' | 'Complexas';
}> = [
  { type: 'routine', label: 'Tarefas rotineiras', defaultSlot: 'Simples' },
  { type: 'information_extraction', label: 'Extração de informações', defaultSlot: 'Simples' },
  { type: 'job_analysis', label: 'Análise de vagas', defaultSlot: 'Intermediárias' },
  { type: 'compatibility_classification', label: 'Classificação de compatibilidade', defaultSlot: 'Intermediárias' },
  { type: 'resume_processing', label: 'Processamento de currículos', defaultSlot: 'Intermediárias' },
  { type: 'planning', label: 'Planejamento', defaultSlot: 'Complexas' },
  { type: 'complex_reasoning', label: 'Raciocínio complexo', defaultSlot: 'Complexas' },
  { type: 'unknown_form_interpretation', label: 'Interpretação de formulários desconhecidos', defaultSlot: 'Complexas' },
  { type: 'problem_solving', label: 'Resolução de problemas', defaultSlot: 'Complexas' },
];

function formatRelativeRecovery(iso: string | null): string {
  if (!iso) return 'Disponível';
  const target = Date.parse(iso);
  if (!Number.isFinite(target)) return 'Disponível';
  const diffSec = Math.ceil((target - Date.now()) / 1000);
  if (diffSec <= 0) return 'Disponível';
  if (diffSec < 60) return `em ${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  if (mins < 60) return `em ${mins}m ${secs}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `em ${hrs}h ${remMins}m (${new Date(target).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })})`;
}

function parseBatchLines(
  rawText: string,
  options: {
    groupingMode: 'shared' | 'manual' | 'independent';
    labelPrefix: string;
    sharedOrg: string;
    sharedProject: string;
    planTier: GroqPlanTier;
    existingCount: number;
  }
): BatchGroqKeyItemInput[] {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));

  // Each key comes from a different Groq account: without an explicit shared organization name,
  // the backend gives every key its own organization (derived from the key label).
  const sharedOrgTrimmed = options.sharedOrg.trim();
  const useSharedOrg = options.groupingMode === 'shared' && sharedOrgTrimmed.length > 0;
  const conservativeOrg = useSharedOrg ? sharedOrgTrimmed : '';
  const conservativeSource = useSharedOrg ? 'manual' : 'auto';

  const items: BatchGroqKeyItemInput[] = [];
  lines.forEach((line, idx) => {
    const seq = options.existingCount + idx + 1;
    const parts = line
      .split(/[|;,]/)
      .map((p) => p.trim())
      .filter(Boolean);

    if (parts.length >= 4) {
      items.push({
        label: parts[0],
        orgGroup: parts[1],
        projectGroup: parts[2],
        orgSource: 'manual',
        apiKey: parts[3],
        planTier: options.planTier,
        allowPaidUsage: false,
      });
    } else if (parts.length === 3) {
      items.push({
        label: parts[0],
        orgGroup: parts[1],
        projectGroup: options.sharedProject.trim() || 'default',
        orgSource: 'manual',
        apiKey: parts[2],
        planTier: options.planTier,
        allowPaidUsage: false,
      });
    } else if (parts.length === 2) {
      items.push({
        label: parts[0],
        orgGroup: conservativeOrg,
        projectGroup: options.sharedProject.trim() || 'default',
        orgSource: conservativeSource,
        apiKey: parts[1],
        planTier: options.planTier,
        allowPaidUsage: false,
      });
    } else {
      items.push({
        label: `${options.labelPrefix.trim() || 'Conta Groq'} ${seq}`,
        orgGroup: conservativeOrg,
        projectGroup: options.sharedProject.trim() || 'default',
        orgSource: conservativeSource,
        apiKey: line,
        planTier: options.planTier,
        allowPaidUsage: false,
      });
    }
  });

  return items;
}

export const ApiManagerPage: React.FC<{ refreshTick: number }> = ({ refreshTick }) => {
  const [keys, setKeys] = useState<GroqApiKeyRecord[]>([]);
  const [models, setModels] = useState<GroqModelInfo[]>([]);
  const [dashboard, setDashboard] = useState<GroqQuotaDashboard | null>(null);
  const [modelLimits, setModelLimits] = useState<GroqModelLimitConfig[]>([]);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [modelValidation, setModelValidation] = useState<GroqModelValidationItem[]>([]);
  const [newFallbackModel, setNewFallbackModel] = useState('');

  // Key registration state (batch vs single)
  const [registerMode, setRegisterMode] = useState<'batch' | 'single'>('batch');
  const [batchRaw, setBatchRaw] = useState('');
  const [batchGroupingMode, setBatchGroupingMode] = useState<'shared' | 'manual' | 'independent'>('independent');
  const [batchPrefix, setBatchPrefix] = useState('Conta Teste');
  const [batchSharedOrg, setBatchSharedOrg] = useState('');
  const [batchSharedProject, setBatchSharedProject] = useState('busca-vagas');
  const [batchPlanTier, setBatchPlanTier] = useState<GroqPlanTier>('free');

  const [label, setLabel] = useState('');
  const [orgGroup, setOrgGroup] = useState('');
  const [projectGroup, setProjectGroup] = useState('busca-vagas');
  const [planTier, setPlanTier] = useState<GroqPlanTier>('free');
  const [apiKey, setApiKey] = useState('');

  // Inline key metadata editor
  const [editingKeyId, setEditingKeyId] = useState<string | null>(null);
  const [editLabel, setEditLabel] = useState('');
  const [editOrg, setEditOrg] = useState('');
  const [editProj, setEditProj] = useState('');
  const [editPlan, setEditPlan] = useState<GroqPlanTier>('free');
  const [editAllowPaid, setEditAllowPaid] = useState(false);

  // Configurable model limit editor
  const [limitModelId, setLimitModelId] = useState('openai/gpt-oss-20b');
  const [limitOrgScope, setLimitOrgScope] = useState('');
  const [limitProjScope, setLimitProjScope] = useState('');
  const [limitTpm, setLimitTpm] = useState('8000');
  const [limitTpd, setLimitTpd] = useState('200000');
  const [limitRpm, setLimitRpm] = useState('10');
  const [limitRpd, setLimitRpd] = useState('100');
  const [limitItpm, setLimitItpm] = useState('');
  const [limitOtpm, setLimitOtpm] = useState('');
  const [limitIsPaid, setLimitIsPaid] = useState(false);

  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'info' | 'success' | 'warning'; text: string } | null>(
    null
  );

  const load = useCallback(async () => {
    const api = getApi();
    const [k, m, d, l, s] = await Promise.all([
      api.listGroqKeys(),
      api.listGroqModels(),
      api.getGroqDashboard(),
      api.listGroqModelLimits(),
      api.getSettings(),
    ]);
    setKeys(k);
    setModels(m);
    setDashboard(d);
    setModelLimits(l);
    setSettings(s);
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshTick]);

  const parsedBatchPreview = useMemo(
    () =>
      parseBatchLines(batchRaw, {
        groupingMode: batchGroupingMode,
        labelPrefix: batchPrefix,
        sharedOrg: batchSharedOrg,
        sharedProject: batchSharedProject,
        planTier: batchPlanTier,
        existingCount: keys.length,
      }),
    [
      batchRaw,
      batchGroupingMode,
      batchPrefix,
      batchSharedOrg,
      batchSharedProject,
      batchPlanTier,
      keys.length,
    ]
  );

  const handleAddKey = async () => {
    if (!label.trim() || !apiKey.trim()) return;
    setBusy(true);
    setFeedback(null);
    try {
      const trimmedOrg = orgGroup.trim();
      const res = await getApi().addGroqKey({
        label: label.trim(),
        // Empty = own independent organization generated by the backend.
        orgGroup: trimmedOrg,
        projectGroup: projectGroup.trim() || 'default',
        orgSource: trimmedOrg ? 'manual' : 'auto',
        apiKey: apiKey.trim(),
        planTier,
        allowPaidUsage: false,
      });
      setLabel('');
      setApiKey('');
      await load();
      setFeedback({
        type: res.error ? 'warning' : 'success',
        text: res.error
          ? `Chave salva, mas falhou na validação: ${res.error}`
          : `Chave validada e protegida via DPAPI do Windows (${res.models.length} modelos disponíveis).`,
      });
    } catch (err) {
      setFeedback({ type: 'warning', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleAddBatch = async () => {
    if (parsedBatchPreview.length === 0) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await getApi().addGroqKeysBatch(parsedBatchPreview);
      setBatchRaw('');
      await load();
      const report = await getApi().validateGroqModels({ refreshRemote: false });
      setModelValidation(report);
      setFeedback({
        type: res.failedCount > 0 ? 'warning' : 'success',
        text: `Cadastro em lote concluído: ${res.addedCount} chave(s) salva(s) com criptografia DPAPI, ${res.validCount} válida(s)${res.failedCount > 0 ? `, ${res.failedCount} com falha na validação` : ''}.`,
      });
    } catch (err) {
      setFeedback({ type: 'warning', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const sharedOrgCount = useMemo(() => {
    const counts = new Map<string, number>();
    for (const k of keys) counts.set(k.orgGroup, (counts.get(k.orgGroup) ?? 0) + 1);
    return Array.from(counts.entries()).filter(
      ([org, n]) => n > 1 || org === 'default' || org === 'org-principal'
    ).length;
  }, [keys]);

  const handleSplitOrganizations = async () => {
    const confirmed = window.confirm(
      'Colocar cada chave em uma organização própria? As chaves criptografadas são mantidas e você pode editar os nomes depois.'
    );
    if (!confirmed) return;
    setBusy(true);
    try {
      const res = await getApi().splitGroqOrganizations();
      await load();
      setFeedback({
        type: 'success',
        text: `${res.movedCount} chave(s) movida(s) para organizações independentes. As cotas agora são controladas por organização.`,
      });
    } catch (err) {
      setFeedback({ type: 'warning', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const startEditKey = (k: GroqApiKeyRecord) => {
    setEditingKeyId(k.id);
    setEditLabel(k.label);
    setEditOrg(k.orgGroup);
    setEditProj(k.projectGroup);
    setEditPlan(k.planTier);
    setEditAllowPaid(k.allowPaidUsage);
  };

  const editValidationError = editingKeyId
    ? validateKeyMetaDraft({ label: editLabel, orgGroup: editOrg, projectGroup: editProj })
    : null;

  const saveEditKey = async () => {
    if (!editingKeyId || editValidationError) return;
    if (editPlan === 'paid' && editAllowPaid) {
      const current = keys.find((k) => k.id === editingKeyId);
      if (current && !current.allowPaidUsage) {
        const confirmed = window.confirm(
          `Autorizar chamadas pagas individualmente para a chave "${editLabel.trim() || current.label}"? Ela ainda dependerá da autorização global de chamadas pagas.`
        );
        if (!confirmed) return;
      }
    }
    setBusy(true);
    try {
      await getApi().updateGroqKeyMeta({
        id: editingKeyId,
        label: editLabel.trim(),
        orgGroup: editOrg.trim(),
        projectGroup: editProj.trim() || 'default',
        planTier: editPlan,
        allowPaidUsage: editPlan === 'paid' ? editAllowPaid : false,
      });
      setEditingKeyId(null);
      await load();
      setFeedback({
        type: 'success',
        text: 'Chave atualizada (nome, organização, projeto e plano). A chave criptografada foi mantida.',
      });
    } catch (err) {
      setFeedback({ type: 'warning', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleToggleKeyPaidUsage = async (k: GroqApiKeyRecord, nextAllow: boolean) => {
    if (nextAllow) {
      const confirmed = window.confirm(
        `Autorizar uso pago individual para a chave "${k.label}"? A execução paga só ocorrerá se a autorização global de chamadas pagas também estiver ativada.`
      );
      if (!confirmed) return;
    }
    setBusy(true);
    try {
      await getApi().updateGroqKeyMeta({
        id: k.id,
        allowPaidUsage: nextAllow,
      });
      await load();
      setFeedback({
        type: 'info',
        text: nextAllow
          ? `Autorização individual de chamadas pagas ativada para "${k.label}".`
          : `Chamadas pagas bloqueadas individualmente para "${k.label}".`,
      });
    } catch (err) {
      setFeedback({ type: 'warning', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleToggleAllowPaid = (checked: boolean) => {
    if (!settings) return;
    if (checked) {
      const confirmed = window.confirm(
        'Atenção: habilitar chamadas pagas autoriza o uso de chaves/modelos pagos caso configurados. Deseja realmente autorizar chamadas pagas?'
      );
      if (!confirmed) return;
    }
    setSettings({ ...settings, allowPaidCalls: checked });
  };

  const handleSaveAndValidateModels = async (nextSettings: AppSettings) => {
    setBusy(true);
    setFeedback(null);
    try {
      const cleanedOverrides: Partial<Record<GroqTaskType, string>> = {};
      for (const [k, v] of Object.entries(nextSettings.taskModelOverrides ?? {})) {
        if (v && v.trim()) {
          cleanedOverrides[k as GroqTaskType] = v.trim();
        }
      }

      const saved = await getApi().saveSettings({
        modelSimple: nextSettings.modelSimple,
        modelStandard: nextSettings.modelStandard,
        modelComplex: nextSettings.modelComplex,
        preferredAlternativeModel: nextSettings.preferredAlternativeModel,
        fallbackModels: nextSettings.fallbackModels,
        taskModelOverrides: cleanedOverrides,
        autoModelSelection: nextSettings.autoModelSelection,
        autoFallbackEnabled: nextSettings.autoFallbackEnabled,
        autoResumeAfterQuota: nextSettings.autoResumeAfterQuota,
        allowPaidCalls: nextSettings.allowPaidCalls,
      });
      setSettings(saved);

      const allSelected = Array.from(
        new Set([
          saved.modelSimple,
          saved.modelStandard,
          saved.modelComplex,
          saved.preferredAlternativeModel,
          ...saved.fallbackModels,
          ...Object.values(saved.taskModelOverrides ?? {}),
        ])
      ).filter(Boolean);

      const report = await getApi().validateGroqModels({
        models: allSelected,
        refreshRemote: true,
      });
      setModelValidation(report);
      await load();

      const unavailable = report.filter((r) => !r.available);
      if (unavailable.length > 0) {
        setFeedback({
          type: 'warning',
          text: `Configurações salvas. ${unavailable.length} modelo(s) não foram confirmados nas chaves ativas e não serão selecionados automaticamente: ${unavailable.map((u) => u.modelId).join(', ')}.`,
        });
      } else {
        setFeedback({
          type: 'success',
          text: 'Configurações de seleção inteligente salvas e todos os modelos validados na API Groq.',
        });
      }
    } catch (err) {
      setFeedback({ type: 'warning', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveModelLimit = async () => {
    if (!limitModelId.trim()) return;
    setBusy(true);
    setFeedback(null);
    try {
      const toOptInt = (v: string) => {
        const trimmed = v.trim();
        if (!trimmed) return null;
        const n = Number(trimmed);
        return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
      };
      await getApi().saveGroqModelLimit({
        modelId: limitModelId.trim(),
        orgGroup: limitOrgScope.trim() || null,
        projectGroup: limitOrgScope.trim() && limitProjScope.trim() ? limitProjScope.trim() : null,
        tpm: toOptInt(limitTpm),
        tpd: toOptInt(limitTpd),
        rpm: toOptInt(limitRpm),
        rpd: toOptInt(limitRpd),
        itpm: toOptInt(limitItpm),
        otpm: toOptInt(limitOtpm),
        isPaidModel: limitIsPaid,
      });
      await load();
      setFeedback({
        type: 'success',
        text: `Limites configuráveis salvos para ${limitModelId.trim()}.`,
      });
    } catch (err) {
      setFeedback({ type: 'warning', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleAddFallback = () => {
    if (!settings) return;
    const candidate = newFallbackModel.trim();
    if (!candidate) return;
    if (settings.fallbackModels.includes(candidate)) {
      setNewFallbackModel('');
      return;
    }
    setSettings({
      ...settings,
      fallbackModels: [...settings.fallbackModels, candidate],
    });
    setNewFallbackModel('');
  };

  const moveFallback = (index: number, delta: -1 | 1) => {
    if (!settings) return;
    const target = index + delta;
    if (target < 0 || target >= settings.fallbackModels.length) return;
    const copy = [...settings.fallbackModels];
    const [item] = copy.splice(index, 1);
    copy.splice(target, 0, item);
    setSettings({ ...settings, fallbackModels: copy });
  };

  const removeFallback = (modelId: string) => {
    if (!settings) return;
    setSettings({
      ...settings,
      fallbackModels: settings.fallbackModels.filter((m) => m !== modelId),
    });
  };

  const validationByModel = new Map(modelValidation.map((v) => [v.modelId, v]));

  const selectableModelIds = Array.from(
    new Set([
      'openai/gpt-oss-20b',
      'openai/gpt-oss-120b',
      'qwen/qwen3.8-27b',
      ...models.map((m) => m.id),
      ...(settings
        ? [
            settings.modelSimple,
            settings.modelStandard,
            settings.modelComplex,
            settings.preferredAlternativeModel,
            ...settings.fallbackModels,
            ...Object.values(settings.taskModelOverrides ?? {}),
          ]
        : []),
    ])
  ).filter(Boolean);

  const consolidatedQuotas = useMemo(
    () => (dashboard ? dashboard.organizations.flatMap((o) => o.quotas) : []),
    [dashboard]
  );

  const projectQuotas = useMemo(
    () => (dashboard ? dashboard.organizations.flatMap((o) => o.projectQuotas) : []),
    [dashboard]
  );

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h1 className="page-title">APIs & Modelos Groq</h1>
          <p className="page-subtitle">
            Gerenciamento centralizado de chaves por organização/projeto, cotas (TPM, TPD, RPM, RPD, ITPM, OTPM) e seleção inteligente de modelos.
          </p>
        </div>
        <div className="row">
          <button
            className="btn"
            disabled={busy}
            onClick={() =>
              void (async () => {
                setBusy(true);
                await getApi().refreshGroqModels();
                const report = await getApi().validateGroqModels({ refreshRemote: false });
                setModelValidation(report);
                await load();
                setBusy(false);
              })()
            }
          >
            <RefreshCw size={15} /> Atualizar e Validar Modelos
          </button>
          <button
            className="btn"
            disabled={busy}
            onClick={() =>
              void getApi()
                .resumeQuotaTasks()
                .then((r) => {
                  setFeedback({
                    type: 'info',
                    text:
                      r.resumed > 0
                        ? `${r.resumed} tarefa(s) pausada(s) por cota foram retomadas.`
                        : 'Nenhuma tarefa pausada por cota no momento.',
                  });
                  return load();
                })
            }
          >
            Retomar Tarefas em Cota
          </button>
        </div>
      </div>

      {feedback && (
        <div
          className={`alert ${
            feedback.type === 'warning'
              ? 'alert-warning'
              : feedback.type === 'success'
                ? 'alert-success'
                : ''
          }`}
        >
          {feedback.text}
        </div>
      )}

      {dashboard && (
        <div className="grid-4">
          <div className="card">
            <div className="kpi-label">Organizações Ativas (Cotas Distintas)</div>
            <div className="kpi-value">
              {dashboard.activeDistinctOrganizations} / {dashboard.distinctOrganizations}
            </div>
            <div className="kpi-meta">
              {dashboard.activeValidKeys} de {dashboard.totalKeys} chave(s) válida(s) · sem duplicar orgs
            </div>
          </div>
          <div className="card">
            <div className="kpi-label">Consumo Hoje (Tokens Confirmados)</div>
            <div className="kpi-value">{dashboard.usage.todayTokens.toLocaleString('pt-BR')}</div>
            <div className="kpi-meta">
              {dashboard.usage.todaySuccessfulRequests} sucesso(s) · {dashboard.usage.todayFailedRequests} erro(s) hoje
            </div>
          </div>
          <div className="card">
            <div className="kpi-label">Chamadas Pagas</div>
            <div className="kpi-value" style={{ fontSize: 20 }}>
              {dashboard.paidCallsAllowed ? (
                <span className="tag tag-warning">Autorizadas</span>
              ) : (
                <span className="tag tag-success">
                  <Lock size={12} style={{ marginRight: 4 }} /> Bloqueadas
                </span>
              )}
            </div>
            <div className="kpi-meta">
              {dashboard.paidCallsAllowed
                ? 'Uso de plano pago autorizado manualmente'
                : 'Nenhuma cobrança automática permitida'}
            </div>
          </div>
          <div className="card">
            <div className="kpi-label">Recuperação de Cota</div>
            <div className="kpi-value" style={{ fontSize: 18 }}>
              {formatRelativeRecovery(dashboard.nextRecoveryAt)}
            </div>
            <div className="kpi-meta">
              {dashboard.nextRecoveryAt
                ? 'Menor janela de recuperação ativa'
                : 'Todas as cotas monitoradas com folga'}
            </div>
          </div>
        </div>
      )}

      {/* Key registration (Batch + Single) */}
      <div className="card stack">
        <div className="space-between">
          <div className="row">
            <h2 className="card-title" style={{ margin: 0 }}>
              Cadastrar Chaves Groq
            </h2>
            <button
              type="button"
              className={`btn btn-sm ${registerMode === 'batch' ? 'btn-primary' : ''}`}
              onClick={() => setRegisterMode('batch')}
            >
              <Layers size={13} /> Cadastro em Lote (12+ chaves)
            </button>
            <button
              type="button"
              className={`btn btn-sm ${registerMode === 'single' ? 'btn-primary' : ''}`}
              onClick={() => setRegisterMode('single')}
            >
              <Plus size={13} /> Individual
            </button>
          </div>
          <span className="kpi-meta">
            <Shield size={13} style={{ verticalAlign: 'middle', marginRight: 4 }} />
            Criptografia DPAPI (safeStorage do Windows)
          </span>
        </div>

        {registerMode === 'batch' ? (
          <div className="stack" style={{ gap: 12 }}>
            <div className="grid-4">
              <div>
                <label className="field-label">Agrupamento organizacional</label>
                <select
                  className="select"
                  value={batchGroupingMode}
                  onChange={(e) =>
                    setBatchGroupingMode(e.target.value as 'shared' | 'manual' | 'independent')
                  }
                >
                  <option value="independent">Contas distintas: 1 organização por chave (padrão)</option>
                  <option value="manual">Manual explícito por linha (Nome | Org | Projeto | Chave)</option>
                  <option value="shared">Mesma organização para todas (informe o nome da organização)</option>
                </select>
              </div>
              <div>
                <label className="field-label">Prefixo dos nomes</label>
                <input
                  className="input"
                  value={batchPrefix}
                  onChange={(e) => setBatchPrefix(e.target.value)}
                  placeholder="Conta Teste"
                />
              </div>
              <div>
                <label className="field-label">
                  {batchGroupingMode !== 'shared' ? 'Projeto padrão' : 'Nome da organização compartilhada'}
                </label>
                {batchGroupingMode !== 'shared' ? (
                  <input
                    className="input"
                    value={batchSharedProject}
                    onChange={(e) => setBatchSharedProject(e.target.value)}
                    placeholder="busca-vagas"
                  />
                ) : (
                  <input
                    className="input"
                    value={batchSharedOrg}
                    onChange={(e) => setBatchSharedOrg(e.target.value)}
                    placeholder="Ex: org-minha-empresa (vazio = 1 org por chave)"
                  />
                )}
              </div>
              <div>
                <label className="field-label">Plano das chaves</label>
                <select
                  className="select"
                  value={batchPlanTier}
                  onChange={(e) => setBatchPlanTier(e.target.value as GroqPlanTier)}
                >
                  <option value="free">Gratuito (Free / Teste)</option>
                  <option value="paid">Pago (bloqueado sem autorização)</option>
                </select>
              </div>
            </div>

            <div>
              <label className="field-label">
                Cole uma chave por linha — aceita <code>gsk_...</code> ou{' '}
                <code>Nome | Organização | Projeto | gsk_...</code>
              </label>
              <textarea
                className="textarea mono"
                rows={5}
                placeholder={
                  'gsk_chave_conta_1...\ngsk_chave_conta_2...\nConta 3 | org-3 | projeto-principal | gsk_chave_conta_3...'
                }
                value={batchRaw}
                onChange={(e) => setBatchRaw(e.target.value)}
              />
            </div>

            <div className="space-between">
              <span className="kpi-meta">
                {parsedBatchPreview.length > 0
                  ? `${parsedBatchPreview.length} chave(s) pronta(s) em ${
                      parsedBatchPreview.filter((i) => !i.orgGroup.trim()).length +
                      new Set(parsedBatchPreview.map((i) => i.orgGroup.trim()).filter(Boolean)).size
                    } organização(ões) distinta(s).`
                  : 'Cada chave recebe sua própria organização, salvo se você informar uma organização.'}
              </span>
              <button
                className="btn btn-primary"
                disabled={busy || parsedBatchPreview.length === 0}
                onClick={() => void handleAddBatch()}
              >
                <Layers size={15} /> Cadastrar e Validar {parsedBatchPreview.length || ''} em Lote
              </button>
            </div>
          </div>
        ) : (
          <div className="stack" style={{ gap: 12 }}>
            <div className="grid-4">
              <div>
                <label className="field-label">Identificação da chave</label>
                <input
                  className="input"
                  placeholder="Ex: Conta Teste 1"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                />
              </div>
              <div>
                <label className="field-label">Organização Groq (vazio = organização própria)</label>
                <input
                  className="input"
                  placeholder="Vazio = nova organização só para esta chave"
                  value={orgGroup}
                  onChange={(e) => setOrgGroup(e.target.value)}
                />
              </div>
              <div>
                <label className="field-label">Projeto</label>
                <input
                  className="input"
                  placeholder="busca-vagas"
                  value={projectGroup}
                  onChange={(e) => setProjectGroup(e.target.value)}
                />
              </div>
              <div>
                <label className="field-label">Plano</label>
                <select
                  className="select"
                  value={planTier}
                  onChange={(e) => setPlanTier(e.target.value as GroqPlanTier)}
                >
                  <option value="free">Gratuito (Free / Teste)</option>
                  <option value="paid">Pago</option>
                </select>
              </div>
            </div>
            <div className="row" style={{ flexWrap: 'nowrap' }}>
              <input
                className="input mono"
                type="password"
                placeholder="gsk_..."
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
              />
              <button
                className="btn btn-primary"
                disabled={busy || !label.trim() || !apiKey.trim()}
                onClick={() => void handleAddKey()}
              >
                <Plus size={15} /> Salvar e Validar
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Keys Table with manual org/project grouping */}
      <div className="card">
        <div className="space-between" style={{ marginBottom: 10 }}>
          <h2 className="card-title" style={{ margin: 0 }}>
            Chaves Cadastradas ({keys.length})
          </h2>
          <div className="row" style={{ gap: 8 }}>
            <span className="kpi-meta">
              Use <strong>Editar</strong> para alterar nome, organização, projeto e plano sem redigitar a chave.
            </span>
            {sharedOrgCount > 0 && (
              <button
                className="btn btn-sm btn-primary"
                disabled={busy}
                onClick={() => void handleSplitOrganizations()}
                title="Coloca cada chave em uma organização própria, mantendo as chaves criptografadas"
              >
                <Layers size={13} /> Separar em organizações independentes
              </button>
            )}
          </div>
        </div>
        {sharedOrgCount > 0 && (
          <div className="alert alert-warning" style={{ marginBottom: 10 }}>
            {sharedOrgCount} organização(ões) estão compartilhadas por mais de uma chave. Se cada chave vem de
            uma conta Groq diferente, separe-as para que as cotas sejam somadas e balanceadas.
          </div>
        )}
        {keys.length === 0 ? (
          <div className="empty-state">Nenhuma chave Groq cadastrada ainda.</div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Nome</th>
                <th>Organização / Projeto</th>
                <th>Plano</th>
                <th>Chave</th>
                <th>Status</th>
                <th>Modelos</th>
                <th>Ações</th>
              </tr>
            </thead>
            <tbody>
              {keys.map((k) => {
                const isEditing = editingKeyId === k.id;
                return (
                  <tr key={k.id}>
                    <td>
                      {isEditing ? (
                        <div className="stack" style={{ gap: 4 }}>
                          <input
                            className="input"
                            aria-label="Nome da chave"
                            placeholder="Nome da chave (obrigatório)"
                            maxLength={80}
                            aria-invalid={Boolean(editValidationError)}
                            value={editLabel}
                            onChange={(e) => setEditLabel(e.target.value)}
                          />
                          {editValidationError && (
                            <div className="kpi-meta" role="alert" style={{ color: 'var(--danger)' }}>
                              {editValidationError}
                            </div>
                          )}
                        </div>
                      ) : (
                        <>
                          <strong>{k.label}</strong>
                          {k.lastError && (
                            <div className="kpi-meta" style={{ color: 'var(--danger)' }}>
                              {k.lastError}
                            </div>
                          )}
                        </>
                      )}
                    </td>
                    <td>
                      {isEditing ? (
                        <div className="row" style={{ gap: 6 }}>
                          <input
                            className="input"
                            placeholder="Organização (vazio = própria)"
                            aria-label="Organização"
                            value={editOrg}
                            onChange={(e) => setEditOrg(e.target.value)}
                          />
                          <input
                            className="input"
                            placeholder="Projeto"
                            value={editProj}
                            onChange={(e) => setEditProj(e.target.value)}
                          />
                        </div>
                      ) : (
                        <>
                          <div>
                            <strong>{k.orgGroup}</strong>{' '}
                            <span className="tag" style={{ fontSize: 10 }}>
                              {k.orgSource === 'auto' ? 'Auto' : 'Manual'}
                            </span>
                          </div>
                          <div className="kpi-meta">Projeto: {k.projectGroup}</div>
                        </>
                      )}
                    </td>
                    <td>
                      {isEditing ? (
                        <div className="stack" style={{ gap: 6 }}>
                          <select
                            className="select"
                            value={editPlan}
                            onChange={(e) => {
                              const nextPlan = e.target.value as GroqPlanTier;
                              setEditPlan(nextPlan);
                              if (nextPlan === 'free') setEditAllowPaid(false);
                            }}
                          >
                            <option value="free">Gratuito</option>
                            <option value="paid">Pago</option>
                          </select>
                          {editPlan === 'paid' && (
                            <label className="row" style={{ gap: 6, cursor: 'pointer', fontSize: 12 }}>
                              <input
                                type="checkbox"
                                checked={editAllowPaid}
                                onChange={(e) => setEditAllowPaid(e.target.checked)}
                              />
                              Autorizar uso pago nesta chave
                            </label>
                          )}
                        </div>
                      ) : (
                        <div className="stack" style={{ gap: 4 }}>
                          <span className={`tag ${k.planTier === 'paid' ? 'tag-warning' : 'tag-accent'}`}>
                            {k.planTier === 'paid' ? 'Pago' : 'Gratuito'}
                          </span>
                          {k.planTier === 'paid' && (
                            <label className="row" style={{ gap: 5, cursor: 'pointer', fontSize: 11 }}>
                              <input
                                type="checkbox"
                                checked={k.allowPaidUsage}
                                disabled={busy}
                                onChange={(e) => void handleToggleKeyPaidUsage(k, e.target.checked)}
                              />
                              {k.allowPaidUsage ? 'Chave autorizada' : 'Bloqueada (padrão)'}
                            </label>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="mono">{k.maskedKey}</td>
                    <td>
                      <span className={`tag ${k.isValid ? 'tag-success' : 'tag-danger'}`}>
                        {k.isValid ? 'Válida' : 'Inválida'}
                      </span>{' '}
                      {!k.isActive && <span className="tag">Desativada</span>}
                    </td>
                    <td>{k.availableModels.length}</td>
                    <td className="row">
                      {isEditing ? (
                        <>
                          <button
                            className="btn btn-sm btn-primary"
                            onClick={() => void saveEditKey()}
                            disabled={busy || Boolean(editValidationError)}
                            title={editValidationError ?? 'Salvar alterações'}
                          >
                            <Save size={13} /> Salvar
                          </button>
                          <button className="btn btn-sm" onClick={() => setEditingKeyId(null)}>
                            <X size={13} /> Cancelar
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            className="btn btn-sm btn-primary"
                            onClick={() => startEditKey(k)}
                            title="Editar nome, organização, projeto e plano"
                          >
                            <Edit3 size={13} /> Editar
                          </button>
                          <button
                            className="btn btn-sm"
                            onClick={() => void getApi().validateGroqKey(k.id).then(load)}
                          >
                            <CheckCircle2 size={13} /> Validar
                          </button>
                          <button
                            className="btn btn-sm"
                            onClick={() => void getApi().toggleGroqKey(k.id, !k.isActive).then(load)}
                          >
                            {k.isActive ? 'Desativar' : 'Ativar'}
                          </button>
                          <button
                            className="btn btn-sm"
                            title="Excluir chave"
                            onClick={() => {
                              if (window.confirm(`Excluir a chave "${k.label}"? Esta ação não pode ser desfeita.`)) {
                                void getApi().deleteGroqKey(k.id).then(load);
                              }
                            }}
                          >
                            <Trash2 size={13} />
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* Intelligent Model Routing & Manual Overrides */}
      {settings && (
        <div className="card stack">
          <div className="space-between">
            <h2 className="card-title" style={{ margin: 0 }}>
              Seleção Inteligente de Modelos e Preferências
            </h2>
            <button
              className="btn btn-primary btn-sm"
              disabled={busy}
              onClick={() => void handleSaveAndValidateModels(settings)}
            >
              <Save size={14} /> Salvar e Validar na API Groq
            </button>
          </div>

          <div className="row" style={{ gap: 20 }}>
            <label className="row" style={{ gap: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={settings.autoModelSelection}
                onChange={(e) =>
                  setSettings({ ...settings, autoModelSelection: e.target.checked })
                }
              />
              Seleção automática por tipo e complexidade
            </label>
            <label className="row" style={{ gap: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={settings.autoFallbackEnabled}
                onChange={(e) =>
                  setSettings({ ...settings, autoFallbackEnabled: e.target.checked })
                }
              />
              Alternância automática (fallback)
            </label>
            <label className="row" style={{ gap: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={settings.autoResumeAfterQuota}
                onChange={(e) =>
                  setSettings({ ...settings, autoResumeAfterQuota: e.target.checked })
                }
              />
              Retomada automática após cota
            </label>
            <label className="row" style={{ gap: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={settings.allowPaidCalls}
                onChange={(e) => handleToggleAllowPaid(e.target.checked)}
              />
              Autorizar chamadas pagas (padrão: bloqueado)
            </label>
          </div>

          <div className="grid-4">
            <div>
              <label className="field-label">Modelo para tarefas simples</label>
              <select
                className="select"
                value={settings.modelSimple}
                onChange={(e) => setSettings({ ...settings, modelSimple: e.target.value })}
              >
                {selectableModelIds.map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="field-label">Modelo para tarefas intermediárias</label>
              <select
                className="select"
                value={settings.modelStandard}
                onChange={(e) => setSettings({ ...settings, modelStandard: e.target.value })}
              >
                {selectableModelIds.map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="field-label">Modelo para tarefas complexas</label>
              <select
                className="select"
                value={settings.modelComplex}
                onChange={(e) => setSettings({ ...settings, modelComplex: e.target.value })}
              >
                {selectableModelIds.map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="field-label">Alternativa preferencial</label>
              <select
                className="select"
                value={settings.preferredAlternativeModel}
                onChange={(e) =>
                  setSettings({ ...settings, preferredAlternativeModel: e.target.value })
                }
              >
                <option value="">(Nenhuma)</option>
                {selectableModelIds.map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Per-task override grid */}
          <div className="stack" style={{ gap: 8 }}>
            <label className="field-label">
              Personalização manual por tipo de tarefa (opcional — sobrescreve o padrão do nível)
            </label>
            <div className="grid-3">
              {TASK_TYPE_META.map((t) => (
                <div key={t.type}>
                  <label className="kpi-meta" style={{ display: 'block', marginBottom: 4 }}>
                    {t.label} <span style={{ opacity: 0.7 }}>({t.defaultSlot})</span>
                  </label>
                  <select
                    className="select"
                    value={settings.taskModelOverrides?.[t.type] ?? ''}
                    onChange={(e) => {
                      const next = { ...(settings.taskModelOverrides ?? {}) };
                      if (!e.target.value) {
                        delete next[t.type];
                      } else {
                        next[t.type] = e.target.value;
                      }
                      setSettings({ ...settings, taskModelOverrides: next });
                    }}
                  >
                    <option value="">Seguir padrão ({t.defaultSlot})</option>
                    {selectableModelIds.map((id) => (
                      <option key={id} value={id}>
                        {id}
                      </option>
                    ))}
                  </select>
                </div>
              ))}
            </div>
          </div>

          {/* Fallback priority list */}
          <div className="stack" style={{ gap: 8 }}>
            <label className="field-label">
              Ordem das alternativas (fallback em caso de limite ou indisponibilidade)
            </label>
            <div className="row" style={{ flexWrap: 'nowrap', gap: 8 }}>
              <input
                className="input"
                list="groq-discovered-models"
                placeholder="Selecione ou digite o ID de um modelo alternativo (ex: qwen/qwen3.8-27b)"
                value={newFallbackModel}
                onChange={(e) => setNewFallbackModel(e.target.value)}
              />
              <datalist id="groq-discovered-models">
                {selectableModelIds.map((id) => (
                  <option key={id} value={id} />
                ))}
              </datalist>
              <button className="btn btn-sm" type="button" onClick={handleAddFallback}>
                <Plus size={14} /> Adicionar Fallback
              </button>
            </div>

            {settings.fallbackModels.length === 0 ? (
              <div className="kpi-meta">Nenhum modelo alternativo configurado.</div>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th>Prioridade</th>
                    <th>Modelo alternativo</th>
                    <th>Disponibilidade na API Groq</th>
                    <th>Ações</th>
                  </tr>
                </thead>
                <tbody>
                  {settings.fallbackModels.map((modelId, idx) => {
                    const status = validationByModel.get(modelId);
                    return (
                      <tr key={modelId}>
                        <td>#{idx + 1}</td>
                        <td className="mono">{modelId}</td>
                        <td>
                          {status ? (
                            <span
                              className={`tag ${status.available ? 'tag-success' : 'tag-danger'}`}
                              title={status.reason ?? undefined}
                            >
                              {status.available
                                ? `Disponível (${status.supportedOrgGroups.length} org · ctx ${status.contextWindow?.toLocaleString('pt-BR') ?? '?'})`
                                : status.reason || 'Indisponível'}
                            </span>
                          ) : (
                            <span className="kpi-meta">Clique em Salvar e Validar</span>
                          )}
                        </td>
                        <td className="row">
                          <button
                            className="btn btn-sm"
                            type="button"
                            disabled={idx === 0}
                            onClick={() => moveFallback(idx, -1)}
                          >
                            <ArrowUp size={13} />
                          </button>
                          <button
                            className="btn btn-sm"
                            type="button"
                            disabled={idx === settings.fallbackModels.length - 1}
                            onClick={() => moveFallback(idx, 1)}
                          >
                            <ArrowDown size={13} />
                          </button>
                          <button
                            className="btn btn-sm"
                            type="button"
                            onClick={() => removeFallback(modelId)}
                          >
                            <Trash2 size={13} />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>

          {modelValidation.length > 0 && (
            <div>
              <div className="field-label">Validação direta na API Groq (/models)</div>
              <div className="row">
                {modelValidation.map((v) => (
                  <span
                    key={v.modelId}
                    className={`tag ${v.available ? 'tag-success' : 'tag-danger'}`}
                    title={v.reason ?? `Orgs: ${v.supportedOrgGroups.join(', ')}`}
                  >
                    {v.modelId}: {v.available ? `OK (${v.tier})` : 'Indisponível'}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Configurable Model Limits */}
      <div className="card stack">
        <div className="space-between">
          <div>
            <h2 className="card-title" style={{ margin: 0 }}>
              <Sliders size={15} style={{ verticalAlign: 'middle', marginRight: 6 }} />
              Limites Configuráveis por Modelo (TPM, TPD, RPM, RPD, ITPM, OTPM)
            </h2>
            <p className="kpi-meta" style={{ margin: '4px 0 0' }}>
              Padrão gratuito para GPT-OSS 20B, GPT-OSS 120B e Qwen 3.8 27B: 8.000 TPM · 200.000 TPD · 10 RPM · 100 RPD. Ajuste aqui sem alterar código.
            </p>
          </div>
          <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => void handleSaveModelLimit()}>
            <Save size={14} /> Salvar Limite
          </button>
        </div>

        <div className="grid-3">
          <div>
            <label className="field-label">Modelo</label>
            <select
              className="select"
              value={limitModelId}
              onChange={(e) => setLimitModelId(e.target.value)}
            >
              {selectableModelIds.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="field-label">Organização (vazio = Global)</label>
            <input
              className="input"
              placeholder="Global (todas as orgs)"
              value={limitOrgScope}
              onChange={(e) => setLimitOrgScope(e.target.value)}
            />
          </div>
          <div>
            <label className="field-label">Projeto (opcional)</label>
            <input
              className="input"
              placeholder="Todos os projetos da org"
              value={limitProjScope}
              onChange={(e) => setLimitProjScope(e.target.value)}
            />
          </div>
        </div>

        <div className="grid-4">
          <div>
            <label className="field-label">TPM (tokens/min)</label>
            <input className="input" type="number" value={limitTpm} onChange={(e) => setLimitTpm(e.target.value)} />
          </div>
          <div>
            <label className="field-label">TPD (tokens/dia)</label>
            <input className="input" type="number" value={limitTpd} onChange={(e) => setLimitTpd(e.target.value)} />
          </div>
          <div>
            <label className="field-label">RPM (req/min)</label>
            <input className="input" type="number" value={limitRpm} onChange={(e) => setLimitRpm(e.target.value)} />
          </div>
          <div>
            <label className="field-label">RPD (req/dia)</label>
            <input className="input" type="number" value={limitRpd} onChange={(e) => setLimitRpd(e.target.value)} />
          </div>
          <div>
            <label className="field-label">ITPM (entrada/min, opcional)</label>
            <input
              className="input"
              type="number"
              placeholder="Opcional"
              value={limitItpm}
              onChange={(e) => setLimitItpm(e.target.value)}
            />
          </div>
          <div>
            <label className="field-label">OTPM (saída/min, opcional)</label>
            <input
              className="input"
              type="number"
              placeholder="Opcional"
              value={limitOtpm}
              onChange={(e) => setLimitOtpm(e.target.value)}
            />
          </div>
          <div style={{ display: 'flex', alignItems: 'end', paddingBottom: 8 }}>
            <label className="row" style={{ gap: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={limitIsPaid}
                onChange={(e) => setLimitIsPaid(e.target.checked)}
              />
              Exige plano pago
            </label>
          </div>
        </div>

        {modelLimits.length > 0 && (
          <table className="table">
            <thead>
              <tr>
                <th>Escopo</th>
                <th>Modelo</th>
                <th>TPM</th>
                <th>TPD</th>
                <th>RPM</th>
                <th>RPD</th>
                <th>ITPM / OTPM</th>
                <th>Pago</th>
                <th>Ação</th>
              </tr>
            </thead>
            <tbody>
              {modelLimits.map((lim) => (
                <tr key={lim.id}>
                  <td>
                    <span className="tag">{lim.scopeKey}</span>
                  </td>
                  <td className="mono">{lim.modelId}</td>
                  <td>{lim.tpm?.toLocaleString('pt-BR') ?? 'Padrão'}</td>
                  <td>{lim.tpd?.toLocaleString('pt-BR') ?? 'Padrão'}</td>
                  <td>{lim.rpm ?? 'Padrão'}</td>
                  <td>{lim.rpd ?? 'Padrão'}</td>
                  <td>
                    {lim.itpm ?? '—'} / {lim.otpm ?? '—'}
                  </td>
                  <td>{lim.isPaidModel ? 'Sim' : 'Não'}</td>
                  <td>
                    <button
                      className="btn btn-sm"
                      onClick={() => void getApi().deleteGroqModelLimit(lim.id).then(load)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* Consolidated Quota Availability (Organization Ceiling) */}
      <div className="card">
        <div className="space-between" style={{ marginBottom: 10 }}>
          <h2 className="card-title" style={{ margin: 0 }}>
            Painel Consolidado de Cotas por Organização e Modelo (Teto Compartilhado)
          </h2>
          <span className="kpi-meta">
            Confirmado = cabeçalho HTTP Groq · Estimado = controle local persistido
          </span>
        </div>
        {consolidatedQuotas.length === 0 ? (
          <div className="empty-state">
            Cadastre ao menos uma chave para monitorar disponibilidade de TPM, TPD, RPM, RPD, ITPM e OTPM por organização.
          </div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Organização / Modelo</th>
                <th>TPM restante</th>
                <th>TPD restante</th>
                <th>RPM restante</th>
                <th>RPD restante</th>
                <th>ITPM / OTPM</th>
                <th>Reservas / Recuperação</th>
              </tr>
            </thead>
            <tbody>
              {consolidatedQuotas.map((q) => {
                const showIoTokens =
                  q.limitItpm !== null ||
                  q.limitOtpm !== null ||
                  q.usedItpm > 0 ||
                  q.usedOtpm > 0;
                return (
                  <tr key={`${q.orgGroup}-${q.modelId}`}>
                    <td>
                      <strong>{q.orgGroup}</strong>
                      <div className="mono">{q.modelId}</div>
                    </td>
                    <td>
                      <div>
                        {q.remainingTokens?.toLocaleString('pt-BR') ?? '—'} /{' '}
                        {q.limitTokens?.toLocaleString('pt-BR') ?? '—'}
                      </div>
                      <span className={`tag ${q.tpmSource === 'confirmed' ? 'tag-success' : ''}`} style={{ fontSize: 10 }}>
                        {q.tpmSource === 'confirmed' ? 'Confirmado' : 'Estimado'}
                      </span>
                    </td>
                    <td>
                      <div>
                        {q.remainingTpd?.toLocaleString('pt-BR') ?? '—'} /{' '}
                        {q.limitTpd?.toLocaleString('pt-BR') ?? '—'}
                      </div>
                      <span className="tag" style={{ fontSize: 10 }}>Estimado</span>
                    </td>
                    <td>
                      <div>
                        {q.remainingRpm ?? '—'} / {q.limitRpm ?? '—'}
                      </div>
                      <span className="tag" style={{ fontSize: 10 }}>Estimado</span>
                    </td>
                    <td>
                      <div>
                        {q.remainingRequests ?? '—'} / {q.limitRequests ?? '—'}
                      </div>
                      <span className={`tag ${q.rpdSource === 'confirmed' ? 'tag-success' : ''}`} style={{ fontSize: 10 }}>
                        {q.rpdSource === 'confirmed' ? 'Confirmado' : 'Estimado'}
                      </span>
                    </td>
                    <td>
                      {showIoTokens ? (
                        <div className="stack" style={{ gap: 2, fontSize: 12 }}>
                          <div>
                            ITPM:{' '}
                            {q.limitItpm !== null
                              ? `${q.remainingItpm?.toLocaleString('pt-BR') ?? '—'} / ${q.limitItpm.toLocaleString('pt-BR')}`
                              : `usado ${q.usedItpm.toLocaleString('pt-BR')}`}
                          </div>
                          <div>
                            OTPM:{' '}
                            {q.limitOtpm !== null
                              ? `${q.remainingOtpm?.toLocaleString('pt-BR') ?? '—'} / ${q.limitOtpm.toLocaleString('pt-BR')}`
                              : `usado ${q.usedOtpm.toLocaleString('pt-BR')}`}
                          </div>
                          <span className="tag" style={{ fontSize: 10, width: 'fit-content' }}>
                            Estimado
                          </span>
                        </div>
                      ) : (
                        <span className="kpi-meta">Não aplicável</span>
                      )}
                    </td>
                    <td className="mono">
                      {q.reservedRequests > 0 && (
                        <div className="kpi-meta">
                          Em voo: {q.reservedRequests} req ({q.reservedTokens} tok)
                        </div>
                      )}
                      {q.recoveryAt ? (
                        <span className="tag tag-warning">
                          {q.blockedDimensions.join(', ')} · {formatRelativeRecovery(q.recoveryAt)}
                        </span>
                      ) : (
                        <span className="tag tag-success">Disponível</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* Project-Level Quotas & Reservations (Bounded by Shared Org Ceiling) */}
      {projectQuotas.length > 0 && (
        <div className="card">
          <div className="space-between" style={{ marginBottom: 10 }}>
            <h2 className="card-title" style={{ margin: 0 }}>
              Cotas e Reservas por Projeto (Sujeitas ao Teto da Organização)
            </h2>
            <span className="kpi-meta">
              Consumo e reservas isolados por projeto · disponibilidade efetiva considera teto do projeto e da org
            </span>
          </div>
          <table className="table">
            <thead>
              <tr>
                <th>Organização / Projeto / Modelo</th>
                <th>TPM (efetivo)</th>
                <th>TPD (efetivo)</th>
                <th>RPM / RPD (efetivo)</th>
                <th>ITPM / OTPM</th>
                <th>Reservas / Status</th>
              </tr>
            </thead>
            <tbody>
              {projectQuotas.map((pq) => {
                const showIo =
                  pq.limitItpm !== null ||
                  pq.limitOtpm !== null ||
                  pq.effectiveRemainingItpm !== null ||
                  pq.effectiveRemainingOtpm !== null ||
                  pq.usedItpm > 0 ||
                  pq.usedOtpm > 0;
                return (
                  <tr key={`${pq.orgGroup}-${pq.projectGroup}-${pq.modelId}`}>
                    <td>
                      <strong>{pq.orgGroup}</strong> / <span>{pq.projectGroup}</span>
                      <div className="mono">{pq.modelId}</div>
                      {pq.hasProjectLimits && (
                        <span className="tag tag-accent" style={{ fontSize: 10 }}>
                          Limite próprio de projeto
                        </span>
                      )}
                    </td>
                    <td>
                      <div>{pq.effectiveRemainingTpm?.toLocaleString('pt-BR') ?? '—'}</div>
                      <div className="kpi-meta">
                        Proj: {pq.usedTpm.toLocaleString('pt-BR')}
                        {pq.limitTpm !== null ? ` / ${pq.limitTpm.toLocaleString('pt-BR')}` : ' (teto org)'}
                      </div>
                    </td>
                    <td>
                      <div>{pq.effectiveRemainingTpd?.toLocaleString('pt-BR') ?? '—'}</div>
                      <div className="kpi-meta">
                        Proj: {pq.usedTpd.toLocaleString('pt-BR')}
                        {pq.limitTpd !== null ? ` / ${pq.limitTpd.toLocaleString('pt-BR')}` : ' (teto org)'}
                      </div>
                    </td>
                    <td>
                      <div>
                        RPM: {pq.effectiveRemainingRpm ?? '—'} · RPD: {pq.effectiveRemainingRpd ?? '—'}
                      </div>
                      <div className="kpi-meta">
                        Proj: {pq.usedRpm} req/min · {pq.usedRpd} req/dia
                      </div>
                    </td>
                    <td>
                      {showIo ? (
                        <div style={{ fontSize: 12 }}>
                          <div>
                            ITPM: {pq.effectiveRemainingItpm?.toLocaleString('pt-BR') ?? '—'}{' '}
                            <span className="kpi-meta">(usado {pq.usedItpm})</span>
                          </div>
                          <div>
                            OTPM: {pq.effectiveRemainingOtpm?.toLocaleString('pt-BR') ?? '—'}{' '}
                            <span className="kpi-meta">(usado {pq.usedOtpm})</span>
                          </div>
                        </div>
                      ) : (
                        <span className="kpi-meta">Não aplicável</span>
                      )}
                    </td>
                    <td className="mono">
                      {pq.reservedRequests > 0 && (
                        <div className="kpi-meta">
                          Proj em voo: {pq.reservedRequests} req ({pq.reservedTokens} tok)
                        </div>
                      )}
                      {pq.recoveryAt ? (
                        <span className="tag tag-warning">
                          {pq.blockedDimensions.join(', ')} · {formatRelativeRecovery(pq.recoveryAt)}
                        </span>
                      ) : (
                        <span className="tag tag-success">Disponível</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Persisted Usage by Model & Organization/Project */}
      <div className="grid-2">
        <div className="card">
          <h2 className="card-title">Consumo Persistido por Modelo</h2>
          {!dashboard || dashboard.usage.byModel.length === 0 ? (
            <div className="empty-state">Nenhum consumo registrado ainda.</div>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>Modelo</th>
                  <th>Sucesso (2xx)</th>
                  <th>Erros (4xx/5xx)</th>
                  <th>Tokens (Confirmados)</th>
                </tr>
              </thead>
              <tbody>
                {dashboard.usage.byModel.map((m) => (
                  <tr key={m.modelId}>
                    <td className="mono">{m.modelId}</td>
                    <td>
                      <span className="tag tag-success">{m.successfulRequests}</span>
                    </td>
                    <td>
                      {m.failedRequests > 0 ? (
                        <span className="tag tag-danger">{m.failedRequests}</span>
                      ) : (
                        <span className="kpi-meta">0</span>
                      )}
                    </td>
                    <td>{m.tokens.toLocaleString('pt-BR')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <div className="card">
          <h2 className="card-title">Consumo por Organização e Projeto</h2>
          {!dashboard || dashboard.usage.byProject.length === 0 ? (
            <div className="empty-state">Nenhum consumo por projeto registrado ainda.</div>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>Organização / Projeto</th>
                  <th>Modelo</th>
                  <th>Sucesso / Erros</th>
                  <th>Tokens Confirmados (In / Out)</th>
                </tr>
              </thead>
              <tbody>
                {dashboard.usage.byProject.map((p) => (
                  <tr key={`${p.orgGroup}-${p.projectGroup}-${p.modelId}`}>
                    <td>
                      <strong>{p.orgGroup}</strong>
                      <div className="kpi-meta">{p.projectGroup}</div>
                    </td>
                    <td className="mono">{p.modelId}</td>
                    <td>
                      <span className="tag tag-success">{p.successfulRequests} ok</span>{' '}
                      {p.failedRequests > 0 && (
                        <span className="tag tag-danger">{p.failedRequests} err</span>
                      )}
                    </td>
                    <td>
                      {p.totalTokens.toLocaleString('pt-BR')}{' '}
                      <span className="kpi-meta">
                        ({p.promptTokens} / {p.completionTokens})
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
};
