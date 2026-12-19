# Decisões Arquiteturais e Viabilidade Técnica — Busca Vagas

## 1. Visão geral da arquitetura

O aplicativo segue uma arquitetura modular com separação rígida de privilégios entre processo de interface (renderer sandboxed) e núcleo operacional (main process):

```mermaid
flowchart TD
    UI[Interface React + TypeScript] -->|IPC validado com Zod| MAIN[Processo Principal Electron]
    MAIN --> ORCH[Orquestrador Central]
    ORCH --> QUEUE[Fila Persistente SQLite]
    ORCH --> GROQ[Gerenciador Groq Multi-Chave e Cotas]
    ORCH --> SEARCH[Adaptadores de Plataformas]
    ORCH --> MATCH[Filtro Determinístico + Análise Semântica]
    ORCH --> APPLY[Agente Playwright DOM/Acessibilidade + Mutex]
    MAIN --> DPAPI[SecretStore · Windows DPAPI]
    MAIN --> DB[SQLite Local + Migrações]
    MAIN --> WIN[Bandeja do Sistema + Notificações Nativas]
```

## 2. Decisões técnicas

| Decisão | Escolha | Justificativa |
|---|---|---|
| Runtime desktop | Electron 34 (x64 Windows) | Integração nativa com Windows DPAPI (`safeStorage`), bandeja do sistema (`resources/assets/tray.png`), notificações nativas e isolamento de contexto. |
| Persistência local | SQLite via `sql.js` (WASM) com gravação atômica | 100% SQLite real com chaves estrangeiras, índices, transações e migrações versionadas, eliminando riscos de incompatibilidade ABI nativa (`node-gyp`) ao empacotar `.exe` para Windows 10 e 11. |
| Automação de navegador | `playwright-core` priorizando Microsoft Edge nativo (`channel: 'msedge'`) | Todo Windows 10/11 possui Edge instalado; evita inflar o instalador `.exe` com ~150 MB redundantes de Chromium. O acesso ao perfil persistente (`browser-profiles/<plataforma>`) é serializado por mutex por plataforma com liberação garantida em `finally`. |
| Segurança de credenciais | Electron `safeStorage` (Windows DPAPI) | Chaves Groq e tokens corporativos nunca são gravados em texto puro no SQLite, nunca são enviados ao renderer e o arquivo `.local-vault.key` não é criado quando DPAPI está disponível. |
| Validação de contratos | `zod` estrito em todos os canais IPC (incluindo `PROFILE_SAVE`) | Impede injeção de campos controlados pelo servidor (como `resumeFilePath`), rejeita protocolos não-HTTP e valida todas as respostas estruturadas da IA. |
| Fila persistente, cotas e limite diário | Separação entre `paused_quota`, `deferred_daily_limit` e `attempts` de erro | Pausas por esgotamento de cota Groq e adiamentos por limite diário não consomem tentativas de erro e respeitam `autoResumeAfterQuota` e o calendário local do usuário. Reservas atômicas (`daily_apply_reservations`) garantem o teto diário sob concorrência. A detecção de loop improdutivo considera apenas falhas consecutivas da mesma assinatura. |
| Autorização e proteção pós-envio | Intenções explícitas (`prepare` / `submit_approved` / `autonomous_apply`), token de uso único e estado `submission_pending_verification` | Preparação nunca envia automaticamente; aprovações exigem token único válido + integridade do perfil/formulário; resultados pós-envio inconclusivos ou quedas durante o envio bloqueiam reenvio automático inclusive após reinicialização até verificação humana. |
| Encerramento seguro | Drenagem assíncrona no `before-quit` | Limpa referências de janelas destruídas (`closed`), protege eventos assíncronos contra `isDestroyed()`, fecha contextos Playwright abertos, aguarda tarefas em execução e faz flush do SQLite antes de encerrar. |

## 3. Estudo de viabilidade das integrações

| Plataforma | Status | Método verificado | Limitações conhecidas |
|---|---|---|---|
| **Greenhouse** | Ativo (busca + assistido/autônomo) | API pública oficial `api.greenhouse.io/v1/boards/{slug}/jobs?content=true` | Requer informar slugs das empresas de interesse. |
| **Lever** | Ativo (busca + assistido/autônomo) | API pública oficial `api.lever.co/v0/postings/{slug}?mode=json` | Requer slugs de empresas. |
| **Ashby** | Ativo (busca + assistido/autônomo) | API pública oficial `api.ashbyhq.com/posting-api/job-board/{slug}` | Requer slugs de empresas. |
| **Remotive** | Ativo (busca) | API pública oficial `remotive.com/api/remote-jobs` | Foco em vagas remotas internacionais/LATAM. |
| **Arbeitnow** | Ativo (busca) | API pública oficial `arbeitnow.com/api/job-board-api` | Desabilitado por padrão (foco Europa/remoto). |
| **Vagas.com.br** | Ativo (busca) / Somente Assistido | HTML público de listagens (`vagas.com.br/vagas-de-*`) | Envio de candidatura exige autenticação pessoal do candidato. |
| **Gupy** | Ativo (busca corporativa) / Somente Assistido | O antigo endpoint global `portal.api.gupy.io/api/v1/jobs` retornou HTTP 404. Implementado suporte a páginas públicas corporativas `*.gupy.io` (`__NEXT_DATA__`) e à API oficial `api.gupy.io/api/v2/jobs` (com Bearer Token). | Candidatura exige login de candidato e pode apresentar reCAPTCHA; mantida estritamente em modo assistido com intervenção humana. |
| **Páginas Corporativas** | Ativo (JSON-LD) / Somente Assistido | Leitura de blocos Schema.org `JobPosting` em URLs configuradas pelo usuário | Depende da empresa publicar dados estruturados JSON-LD. |
| **LinkedIn / Indeed / Glassdoor** | Restrito / Pendente | Não automatizados | Termos de uso, obrigatoriedade de login e defesas Cloudflare/anti-bot. O aplicativo nunca contorna CAPTCHAs ou controles de segurança. |

## 4. Funcionalidades pendentes e validações dependentes de credenciais reais

- **Validação em produção com chave Groq real:** a descoberta real de modelos, consumo de tokens em produção e renovação de cabeçalhos `x-ratelimit-*` foram validados com mocks fiéis na suíte automatizada e dependem do cadastro de uma chave `gsk_...` real pelo usuário.
- **Validação com token Bearer real da Gupy v2 e contas autenticadas em portais:** o fluxo completo de candidatura assistida foi validado em servidor local controlado com Playwright real (para evitar candidaturas reais involuntárias); testes em portais reais dependem das credenciais do candidato.
- **Assinatura digital Authenticode do instalador `.exe`:** pendente de certificado EV/OV para suprimir alertas do Windows SmartScreen.
- **Validação visual interativa em Windows 10 separado:** instalação silenciosa, inicialização empacotada (bandeja + SQLite + DPAPI) e desinstalação foram validadas em Windows 11 x64; a validação visual em máquina Windows 10 permanece pendente.
- **LinkedIn, Indeed e Glassdoor:** permanecem restritos/pendentes de fonte oficial autorizada.
- **Currículo adaptado em PDF estilizado:** atualmente gerado em `.txt` estruturado para compatibilidade ATS.
