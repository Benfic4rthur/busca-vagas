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
    ORCH --> APPLY[Agente Playwright DOM/Acessibilidade]
    MAIN --> DPAPI[SecretStore · Windows DPAPI]
    MAIN --> DB[SQLite Local + Migrações]
    MAIN --> WIN[Bandeja do Sistema + Notificações Nativas]
```

## 2. Decisões técnicas

| Decisão | Escolha | Justificativa |
|---|---|---|
| Runtime desktop | Electron 34 (x64 Windows) | Integração nativa com Windows DPAPI (`safeStorage`), bandeja do sistema, notificações nativas e isolamento de contexto. |
| Persistência local | SQLite via `sql.js` (WASM) com gravação atômica | 100% SQLite real com chaves estrangeiras, índices, transações e migrações versionadas, eliminando riscos de incompatibilidade ABI nativa (`node-gyp`) ao empacotar `.exe` para Windows 10 e 11. |
| Automação de navegador | `playwright-core` priorizando Microsoft Edge nativo (`channel: 'msedge'`) | Todo Windows 10/11 possui Edge instalado; evita inflar o instalador `.exe` com ~150 MB redundantes de Chromium e permite contextos persistentes por plataforma sem controlar mouse/teclado global. |
| Segurança de credenciais | Electron `safeStorage` (Windows DPAPI) | Chaves Groq e tokens corporativos nunca são gravados em texto puro no SQLite e nunca são enviados ao renderer. |
| Validação de contratos | `zod` em IPC e saídas JSON da IA | Impede payloads malformados entre renderer/main e rejeita respostas fora do esquema da API Groq. |

## 3. Estudo de viabilidade das integrações (verificado em tempo real)

| Plataforma | Status | Método verificado | Limitações conhecidas |
|---|---|---|---|
| **Greenhouse** | Ativo (busca + assistido/autônomo) | API pública oficial `api.greenhouse.io/v1/boards/{slug}/jobs?content=true` (HTTP 200) | Requer informar slugs das empresas de interesse. |
| **Lever** | Ativo (busca + assistido/autônomo) | API pública oficial `api.lever.co/v0/postings/{slug}?mode=json` (HTTP 200) | Requer slugs de empresas. |
| **Ashby** | Ativo (busca + assistido/autônomo) | API pública oficial `api.ashbyhq.com/posting-api/job-board/{slug}` (HTTP 200) | Requer slugs de empresas. |
| **Remotive** | Ativo (busca) | API pública oficial `remotive.com/api/remote-jobs` (HTTP 200) | Foco em vagas remotas internacionais/LATAM. |
| **Arbeitnow** | Ativo (busca) | API pública oficial `arbeitnow.com/api/job-board-api` (HTTP 200) | Desabilitado por padrão (foco Europa/remoto). |
| **Vagas.com.br** | Ativo (busca) / Somente Assistido | HTML público de listagens (`vagas.com.br/vagas-de-*`, HTTP 200) | Envio de candidatura exige autenticação pessoal do candidato. |
| **Gupy** | Ativo (busca corporativa) / Somente Assistido | O antigo endpoint global `portal.api.gupy.io/api/v1/jobs` retornou HTTP 404. Implementado suporte a páginas públicas corporativas `*.gupy.io` (`__NEXT_DATA__`, HTTP 200) e à API oficial `api.gupy.io/api/v2/jobs` (com Bearer Token). | Candidatura exige login de candidato e pode apresentar reCAPTCHA; mantida estritamente em modo assistido com intervenção humana. |
| **Páginas Corporativas** | Ativo (JSON-LD) / Somente Assistido | Leitura de blocos Schema.org `JobPosting` em URLs configuradas pelo usuário | Depende da empresa publicar dados estruturados JSON-LD. |
| **LinkedIn / Indeed / Glassdoor** | Restrito / Pendente | Não automatizados | Termos de uso, obrigatoriedade de login e defesas Cloudflare/anti-bot. O aplicativo nunca contorna CAPTCHAs ou controles de segurança. |

## 4. Funcionalidades pendentes / escopo futuro

- Assinatura digital Authenticode do instalador `.exe` (requer certificado EV/OV adquirido pelo publicador para eliminar avisos do Windows SmartScreen).
- Integração automatizada com LinkedIn, Indeed e Glassdoor condicionada à disponibilização de APIs oficiais autorizadas para candidatos.
- Exportação de currículos adaptados em PDF estilizado (atualmente gerados em arquivo `.txt` estruturado e limpo para máxima compatibilidade ATS).
