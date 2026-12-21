import crypto from 'node:crypto';
import { z } from 'zod';
import type { AgentChatMessage, AgentRule, AgentRuleKind, AgentRuntimeStatus } from '../../shared/types';
import type { AppRepositories } from '../db/repositories';
import type { GroqManager } from '../groq/manager';
import { SENIORITY_LABELS, detectJobSeniority, type SeniorityLevel } from '../matching/deterministicFilter';
import { parseChatSalaryAmount } from '../matching/salaryParser';
import { collapseWhitespace, normalizeText } from '../matching/textNormalize';

/**
 * Natural-language chat with the agent. Commands are understood LOCALLY first (zero tokens);
 * only phrasings the local parser does not recognize go to one tiny, cached Groq call that maps
 * the text to the same fixed set of intents. Permanent instructions become persisted rules.
 */

export type ChatIntent =
  | { type: 'add_rule'; kind: Exclude<AgentRuleKind, 'free_text'>; payload: Record<string, unknown> }
  | { type: 'apply_url'; url: string }
  | { type: 'why_discarded'; query: string }
  | { type: 'today_summary' }
  | { type: 'status' }
  | { type: 'start' }
  | { type: 'pause' }
  | { type: 'stop' }
  | { type: 'list_rules' }
  | { type: 'remove_rule'; query: string }
  | { type: 'help' }
  | { type: 'unknown' };

export interface AgentControls {
  start(): AgentRuntimeStatus;
  pause(): AgentRuntimeStatus;
  stop(): AgentRuntimeStatus;
  getStatus(): AgentRuntimeStatus;
  requestApplicationFromUrl(url: string): { ok: boolean; message: string };
}

function norm(text: string): string {
  return normalizeText(text);
}

function cleanTerm(raw: string): string {
  return collapseWhitespace(
    raw
      .replace(/^(de|da|do|das|dos|com|em|na|no|a|o|as|os|para|pra)\s+/i, '')
      .replace(/^(vagas?|empresas?|oportunidades?)\s+(de|da|do|com|em|na|no)?\s*/i, '')
      .replace(/[.!?;,"'“”]+$/g, '')
      .replace(/^["'“”]+/, '')
  );
}

export function parseAmount(text: string): number | null {
  return parseChatSalaryAmount(text);
}

const SENIORITY_WORDS: Array<[RegExp, SeniorityLevel]> = [
  [/\b(estagio|estagiario|intern|trainee)\b/, 'intern'],
  [/\b(junior|jr)\b/, 'junior'],
  [/\b(pleno|pl|mid)\b/, 'mid'],
  [/\b(senior|sr)\b/, 'senior'],
  [/\b(especialista|staff|principal)\b/, 'staff'],
  [/\b(lider|lead|tech lead)\b/, 'lead'],
];

function seniorityIn(text: string): SeniorityLevel | null {
  for (const [re, level] of SENIORITY_WORDS) if (re.test(text)) return level;
  const detected = detectJobSeniority(text);
  return detected === 'unknown' ? null : detected;
}

/** Local intent parser (Portuguese and basic English). Returns 'unknown' when unsure. */
export function parseChatIntent(rawText: string): ChatIntent {
  const original = rawText.trim();
  const t = norm(original);
  if (!t) return { type: 'unknown' };

  const url = /(https?:\/\/[^\s<>"']+)/i.exec(original)?.[1];
  if (url) return { type: 'apply_url', url };

  if (/^(ajuda|help|comandos|o que voce (sabe|pode) fazer)\??$/.test(t)) return { type: 'help' };

  // Why was a job discarded?
  const why = /(por ?que|porque|motivo|why).{0,25}(descart|rejeit|recus|filtr|ignor|discard)\w*\s*(?:a |o |essa |esta |aquela )?(?:vaga )?(?:de |da |do |na |no )?(.*)$/.exec(t);
  if (why) {
    const query = (why[3] ?? '')
      .replace(/^(de|da|do|na|no|a|o)\s+/, '')
      .replace(/[.!?;,"'“”]+$/g, '')
      .trim()
      .replace(/^(essa|esta|aquela|a|o)?\s*(vagas?|oportunidades?|jobs?)$/, '').trim();
    return { type: 'why_discarded', query };
  }

  // Today's summary
  if (/(resumo|relatorio|como foi|balanco|summary).{0,40}(hoje|dia|today)|(candidaturas|envios) de hoje/.test(t)) {
    return { type: 'today_summary' };
  }

  // Minimum salary: "não aceite salários inferiores a R$ 7.000 para vagas pleno", "para pleno, mínimo de 7,5 mil", "7.5k"
  const isSalaryRule =
    (/salari|remunera|salary/.test(t) &&
      /(inferior|abaixo|menor|menos|minimo|pelo menos|below|under|nao aceit)/.test(t)) ||
    (/\bminimo\b/.test(t) && /(r\$|\bmil\b|\d+(?:[.,]\d+)?k\b)/.test(t));
  if (isSalaryRule) {
    const amount = parseAmount(t);
    if (amount && amount >= 500) {
      const scopePart =
        /\bpara\b(.*)$/.exec(t)?.[1] ??
        /\b(vagas?|nivel)\b(.*)$/.exec(t)?.[2] ??
        t;
      const seniority = seniorityIn(scopePart) ?? seniorityIn(t);
      return { type: 'add_rule', kind: 'min_salary', payload: { amount, seniority } };
    }
  }

  // Prioritize work mode / keyword
  const prio = /\b(prioriz\w*|prefira|preferencia|de preferencia|focar em|foque em|priority|prioritize)\b\s*(.*)$/.exec(t);
  if (prio) {
    const rest = prio[2];
    if (/remot|home ?office|anywhere/.test(rest)) return { type: 'add_rule', kind: 'prioritize_work_mode', payload: { workMode: 'remote' } };
    if (/hibrid|hybrid/.test(rest)) return { type: 'add_rule', kind: 'prioritize_work_mode', payload: { workMode: 'hybrid' } };
    if (/presencial|on-?site/.test(rest)) return { type: 'add_rule', kind: 'prioritize_work_mode', payload: { workMode: 'onsite' } };
    const keyword = cleanTerm(rest);
    if (keyword.length >= 2) return { type: 'add_rule', kind: 'prioritize_keyword', payload: { keyword } };
  }

  // Exclude a company (preserves original casing/accents while collapsing repeated spaces cleanly)
  const collapsedOriginal = collapseWhitespace(original);
  const company = /(?:nao (?:me )?candidat\w* (?:na|a|para a|em|pela)?\s*|nao quero (?:a )?|ignore (?:a )?|exclua (?:a )?|bloqueie (?:a )?|evite (?:a )?)empresa\s+(.+)$/.exec(t);
  if (company) {
    const origMatch = /\bempresa\s+(.+)$/i.exec(collapsedOriginal);
    const rawName = (origMatch ? origMatch[1] : company[1])
      .replace(/[.!?;,"'“”]+$/g, '')
      .replace(/^["'“”]+/, '');
    const name = collapseWhitespace(rawName);
    if (name.length >= 2) return { type: 'add_rule', kind: 'exclude_company', payload: { company: name } };
  }

  // Exclude a role/keyword: "pare de buscar vagas de suporte"
  const excl = /(?:pare de (?:buscar|procurar|me mostrar|aplicar (?:para|em)|candidatar (?:a|para|em))|nao (?:quero|busque|procure|aplique (?:para|em)|me candidate (?:a|para|em))|ignore|exclua|evite|sem|stop (?:searching|applying)(?: for)?|no more)\s+(?:mais\s+)?(?:as\s+|os\s+)?(?:vagas?|oportunidades?|jobs?|roles?|cargos?)\s+(?:de|para|com|como|em|of|for)?\s*(.+)$/.exec(t);
  if (excl) {
    const keyword = cleanTerm(excl[1]);
    if (keyword.length >= 2) return { type: 'add_rule', kind: 'exclude_keyword', payload: { keyword } };
  }

  if (/^(liste|listar|mostre|mostrar|quais)?\s*(as |minhas )?(regras|instrucoes)( ativas| salvas| permanentes)?\??$/.test(t)) {
    return { type: 'list_rules' };
  }
  const removeRule = /(remova|apague|exclua|desative|esqueca|cancele)\s+(a )?(regra|instrucao)\s*(.*)$/.exec(t);
  if (removeRule) return { type: 'remove_rule', query: cleanTerm(removeRule[4] ?? '') };

  if (/^(status|situacao|o que (voce )?(esta|ta) fazendo|como (voce )?esta|como estao as coisas)\??$/.test(t)) return { type: 'status' };
  if (/^(pause|pausar|pausa|de uma pausa|pare um pouco|espere)\b/.test(t)) return { type: 'pause' };
  if (/^(pare|parar|stop|interrompa|encerre)( o agente| tudo| a busca)?[.!]?$/.test(t)) return { type: 'stop' };
  if (/^(inicie|iniciar|comece|comecar|retome|retomar|continue|continuar|start|resume|bora|pode comecar|volte a buscar)\b/.test(t)) {
    return { type: 'start' };
  }
  return { type: 'unknown' };
}

const AiIntentSchema = z.object({
  intent: z.enum([
    'prioritize_work_mode',
    'prioritize_keyword',
    'exclude_keyword',
    'exclude_company',
    'min_salary',
    'why_discarded',
    'today_summary',
    'status',
    'start',
    'pause',
    'stop',
    'list_rules',
    'unknown',
  ]),
  workMode: z.enum(['remote', 'hybrid', 'onsite']).nullish(),
  keyword: z.string().max(80).nullish(),
  company: z.string().max(120).nullish(),
  amount: z.number().positive().max(1_000_000).nullish(),
  seniority: z.enum(['intern', 'junior', 'mid', 'senior', 'staff', 'lead']).nullish(),
  query: z.string().max(200).nullish(),
});

function describeRule(rule: Pick<AgentRule, 'kind' | 'payload'>): string {
  const p = rule.payload;
  switch (rule.kind) {
    case 'prioritize_work_mode':
      return `Priorizar vagas ${p.workMode === 'remote' ? 'remotas' : p.workMode === 'hybrid' ? 'híbridas' : 'presenciais'}`;
    case 'prioritize_keyword':
      return `Priorizar vagas com "${String(p.keyword)}"`;
    case 'exclude_keyword':
      return `Não buscar vagas de "${String(p.keyword)}"`;
    case 'exclude_company':
      return `Não se candidatar na empresa "${String(p.company)}"`;
    case 'min_salary': {
      const amount = Number(p.amount).toLocaleString('pt-BR');
      const level = p.seniority ? ` para vagas ${SENIORITY_LABELS[p.seniority as SeniorityLevel] ?? String(p.seniority)}` : '';
      return `Salário mínimo de R$ ${amount}${level} (só quando a vaga informa o salário)`;
    }
    default:
      return String(p.text ?? 'Instrução livre');
  }
}

const HELP_TEXT = [
  'Posso entender pedidos como:',
  '• "Priorize vagas remotas"',
  '• "Não aceite salários inferiores a R$ 7.000 para vagas pleno"',
  '• "Pare de buscar vagas de suporte"',
  '• "Não me candidate na empresa X"',
  '• "Candidate-se nesta oportunidade: <link>"',
  '• "Por que descartou a vaga da Empresa X?"',
  '• "Resumo das candidaturas de hoje"',
  '• "Status", "Pause", "Continue", "Minhas regras", "Remova a regra de suporte"',
].join('\n');

export class AgentChatService {
  constructor(
    private readonly repos: AppRepositories,
    private readonly groq: GroqManager,
    private readonly controls: AgentControls
  ) {}

  list(limit = 100): AgentChatMessage[] {
    return this.repos.listChatMessages(limit);
  }

  async send(text: string): Promise<AgentChatMessage[]> {
    const clean = text.trim().slice(0, 2000);
    if (!clean) return this.list();
    this.repos.addChatMessage('user', clean);
    let reply: string;
    try {
      let intent = parseChatIntent(clean);
      if (intent.type === 'unknown') intent = await this.classifyWithAi(clean);
      reply = this.execute(intent, clean);
    } catch (err) {
      reply = `Não consegui concluir esse pedido: ${err instanceof Error ? err.message : String(err)}`;
    }
    this.repos.addChatMessage('agent', reply);
    this.repos.addLog('info', 'chat', `Chat: "${clean.slice(0, 120)}" → ${reply.slice(0, 160)}`);
    return this.list();
  }

  execute(intent: ChatIntent, sourceText: string): string {
    switch (intent.type) {
      case 'add_rule': {
        const rule = this.repos.saveAgentRule(intent.kind, intent.payload, sourceText);
        const extra =
          intent.kind === 'exclude_keyword' || intent.kind === 'exclude_company'
            ? ' Vale a partir da próxima busca; vagas já descartadas continuam no histórico.'
            : intent.kind === 'min_salary'
              ? ' Vagas sem salário informado não são descartadas por isso.'
              : ' A fila de análise passa a seguir essa ordem.';
        return `Anotado como regra permanente: ${describeRule(rule)}.${extra}`;
      }
      case 'apply_url':
        return this.controls.requestApplicationFromUrl(intent.url).message;
      case 'why_discarded':
        return this.explainDiscard(intent.query);
      case 'today_summary':
        return this.todaySummary();
      case 'status':
        return this.statusText();
      case 'start':
        this.controls.start();
        return 'Agente em execução: vou buscar, analisar e seguir com as candidaturas conforme o modo configurado.';
      case 'pause':
        this.controls.pause();
        return 'Agente pausado. Nada novo será iniciado até você mandar continuar.';
      case 'stop':
        this.controls.stop();
        return 'Agente parado. Tarefas pendentes ficam salvas e voltam quando você iniciar de novo.';
      case 'list_rules': {
        const rules = this.repos.listAgentRules();
        if (rules.length === 0) return 'Você ainda não tem regras permanentes. Exemplo: "Priorize vagas remotas".';
        return ['Suas regras:', ...rules.map((r) => `${r.active ? '•' : '○ (desativada)'} ${describeRule(r)}`)].join('\n');
      }
      case 'remove_rule': {
        const rules = this.repos.listAgentRules();
        const q = norm(intent.query);
        const hit = q
          ? rules.find((r) => norm(`${describeRule(r)} ${JSON.stringify(r.payload)} ${r.sourceText}`).includes(q))
          : null;
        if (!hit) return 'Não achei essa regra. Diga "minhas regras" para ver a lista, ou desative pela tela Início.';
        this.repos.deleteAgentRule(hit.id);
        return `Regra removida: ${describeRule(hit)}.`;
      }
      case 'help':
        return HELP_TEXT;
      default:
        return `Não entendi esse pedido.\n${HELP_TEXT}`;
    }
  }

  private explainDiscard(query: string): string {
    // Jointly inspect discarded, filtered_out, and expired jobs with accent/space normalization.
    const allExcluded = this.repos.listJobsByStatuses(['discarded', 'filtered_out', 'expired'], 500);
    const qNorm = norm(query);
    const matches = qNorm
      ? allExcluded.filter((j) =>
          norm(`${j.title} ${j.company} ${j.location} ${j.discardReason ?? ''}`).includes(qNorm)
        )
      : allExcluded;

    if (matches.length === 0) {
      return query
        ? `Não encontrei vaga descartada, filtrada ou encerrada com "${query}". Tente o nome da empresa ou do cargo.`
        : 'Ainda não há vagas descartadas, filtradas ou encerradas.';
    }

    // Most recent first across all three statuses
    const job = [...matches].sort((a, b) => b.discoveredAt.localeCompare(a.discoveredAt))[0];
    const reason =
      job.discardReason ??
      job.analysis?.summary ??
      (job.status === 'expired' ? 'vaga encerrada ou expirada' : 'motivo não registrado');
    const score = job.score !== null ? ` Nota: ${job.score}/100.` : '';
    const blockers = job.analysis?.blockers?.length
      ? `\nBloqueios: ${job.analysis.blockers.slice(0, 3).join('; ')}.`
      : '';
    const verb =
      job.status === 'expired'
        ? 'foi encerrada'
        : job.status === 'filtered_out'
          ? 'foi filtrada localmente'
          : 'foi descartada';
    return `"${job.title}" (${job.company}) ${verb}: ${reason}${score}${blockers}\nSe quiser que eu tente mesmo assim, mande o link dela aqui.`;
  }

  private todaySummary(): string {
    const m = this.repos.getDashboardMetrics({ periodDays: 1 });
    const status = this.controls.getStatus();
    const lines = [
      `Hoje: ${m.todayConfirmedApplications} candidatura(s) confirmada(s)` +
        (m.todayPendingVerification ? ` e ${m.todayPendingVerification} aguardando verificação` : '') +
        ` (limite ${m.maxApplicationsPerDay}/dia).`,
      `Encontradas: ${m.totalJobs} • analisadas: ${m.analyzedJobs} • descartadas: ${m.discardedJobs}.`,
    ];
    if (m.awaitingApproval) lines.push(`${m.awaitingApproval} esperando sua aprovação.`);
    if (m.pendingInterventions) lines.push(`${m.pendingInterventions} pendência(s) precisam de você (aba Pendências).`);
    if (m.discardReasons.length) {
      lines.push(`Principal motivo de descarte: ${m.discardReasons[0].reason} (${m.discardReasons[0].count}).`);
    }
    lines.push(`Agente: ${this.stateLabel(status.state)}.`);
    if ((status.state === 'idle' || status.state === 'paused') && status.pendingTasks > 0) {
      lines.push(
        `Atenção: há ${status.pendingTasks} tarefa(s) na fila aguardando o agente sair do estado ${this.stateLabel(status.state)}. Clique em Iniciar ou diga "continue".`
      );
    }
    return lines.join('\n');
  }

  private statusText(): string {
    const s = this.controls.getStatus();
    const lines = [
      `Agente: ${this.stateLabel(s.state)} — ${s.currentAction}.`,
      `Fila: ${s.pendingTasks} pendente(s), ${s.runningTasks} em andamento` +
        (s.pausedQuotaTasks ? `, ${s.pausedQuotaTasks} aguardando cota da IA` : '') +
        (s.deferredDailyLimitTasks ? `, ${s.deferredDailyLimitTasks} para amanhã (limite diário)` : '') +
        '.',
      `Hoje: ${s.todayConfirmedApplications} confirmada(s), ${s.todayPendingVerification} em verificação, ${s.todayAnalyzed} analisada(s).`,
    ];
    if ((s.state === 'idle' || s.state === 'paused') && s.pendingTasks > 0) {
      lines.push(
        `As ${s.pendingTasks} tarefa(s) pendente(s) estão aguardando o agente sair do estado ${this.stateLabel(s.state)}. Clique em Iniciar ou diga "continue".`
      );
    }
    return lines.join('\n');
  }

  private stateLabel(state: AgentRuntimeStatus['state']): string {
    const labels: Record<string, string> = {
      idle: 'parado',
      running: 'em execução',
      paused: 'pausado',
      stopping: 'encerrando',
      waiting_quota: 'aguardando cota da IA',
      error: 'com erro',
    };
    return labels[state] ?? state;
  }

  /** One small cached call that maps free text to a fixed intent. Never invents actions. */
  private async classifyWithAi(text: string): Promise<ChatIntent> {
    if (!this.groq.hasAnyConfiguredKey()) return { type: 'unknown' };
    const cacheKey = `chat_intent:v1:${crypto.createHash('sha256').update(norm(text)).digest('hex').slice(0, 24)}`;
    const cached = this.repos.getAiCache<z.infer<typeof AiIntentSchema>>(cacheKey, 'v1');
    let parsed: z.infer<typeof AiIntentSchema> | null = cached ? AiIntentSchema.safeParse(cached).data ?? null : null;
    if (!parsed) {
      try {
        const res = await this.groq.complete({
          taskName: 'chat_intent',
          taskType: 'information_extraction',
          complexity: 'simple',
          jsonMode: true,
          temperature: 0,
          maxTokens: 200,
          messages: [
            {
              role: 'system',
              content:
                'Classifique o pedido do usuário a um agente de busca de vagas. Responda só JSON: {"intent": one of prioritize_work_mode|prioritize_keyword|exclude_keyword|exclude_company|min_salary|why_discarded|today_summary|status|start|pause|stop|list_rules|unknown, "workMode": remote|hybrid|onsite|null, "keyword": string|null, "company": string|null, "amount": number|null (BRL mensal), "seniority": intern|junior|mid|senior|staff|lead|null, "query": string|null}. Use unknown se não for claramente um desses.',
            },
            { role: 'user', content: text.slice(0, 600) },
          ],
        });
        const json = JSON.parse(res.content.slice(res.content.indexOf('{'), res.content.lastIndexOf('}') + 1));
        parsed = AiIntentSchema.parse(json);
        this.repos.setAiCache(cacheKey, 'chat_intent', 'v1', parsed, 150);
      } catch {
        return { type: 'unknown' };
      }
    }
    switch (parsed.intent) {
      case 'prioritize_work_mode':
        return parsed.workMode ? { type: 'add_rule', kind: 'prioritize_work_mode', payload: { workMode: parsed.workMode } } : { type: 'unknown' };
      case 'prioritize_keyword':
      case 'exclude_keyword':
        return parsed.keyword?.trim()
          ? { type: 'add_rule', kind: parsed.intent, payload: { keyword: parsed.keyword.trim() } }
          : { type: 'unknown' };
      case 'exclude_company':
        return parsed.company?.trim()
          ? { type: 'add_rule', kind: 'exclude_company', payload: { company: parsed.company.trim() } }
          : { type: 'unknown' };
      case 'min_salary':
        return parsed.amount && parsed.amount >= 500
          ? { type: 'add_rule', kind: 'min_salary', payload: { amount: parsed.amount, seniority: parsed.seniority ?? null } }
          : { type: 'unknown' };
      case 'why_discarded':
        return { type: 'why_discarded', query: parsed.query?.trim() ?? '' };
      case 'unknown':
        return { type: 'unknown' };
      default:
        return { type: parsed.intent };
    }
  }
}
