# Busca Vagas — Agente Inteligente de Busca e Candidatura a Vagas (Windows 64 bits)

Aplicativo desktop nativo para **Windows 10 e Windows 11 (64 bits)** construído com **Electron, React, TypeScript, Node.js, Playwright, SQLite e API do Groq**, projetado para automatizar a busca ativa de oportunidades, analisar compatibilidade semântica e conduzir candidaturas nos modos **Manual**, **Assistido** ou **Autônomo**.

## Recursos principais

- **Perfil profissional e currículo:** importação local de PDF e DOCX, extração de texto sem envio a terceiros, estruturação via IA (Groq), edição completa de experiências, formação, idiomas, certificações, portfólio e moeda salarial, além de preferências, critérios eliminatórios e memória reutilizável de perguntas e respostas.
- **Gerenciador centralizado de APIs Groq:** suporte a múltiplas chaves protegidas exclusivamente pelo **Windows DPAPI** (`safeStorage`, sem criar arquivo de chave local no Windows), validação individual, descoberta de modelos, configuração e validação de modelos alternativos (fallback) contra a API Groq, distinção entre limites de tokens (TPM/TPD) e requisições (RPM/RPD), failover entre chaves da mesma organização em erros individuais de autenticação (401/403), e pausa/retomada de tarefas por cota separada das tentativas por erro (respeitando `autoResumeAfterQuota`).
- **Busca ativa com adaptadores independentes:**
  - **Ativos (API oficial pública / páginas públicas):** Greenhouse, Lever, Ashby, Remotive, Arbeitnow, Vagas.com.br, Gupy (páginas corporativas `*.gupy.io` e API oficial v2 com token) e páginas corporativas Schema.org JSON-LD.
  - **Restritos / pendentes de fonte autorizada:** LinkedIn, Indeed e Glassdoor (não contornamos CAPTCHAs nem proteções anti-bot).
- **Análise inteligente de compatibilidade (0 a 100):** pré-filtro determinístico antes de gastar tokens, avaliação semântica com competências transferíveis e experiências equivalentes, diferenciando dados ausentes na vaga de incompatibilidades reais.
- **Agente Playwright de candidatura e controles de autorização:** leitura estruturada do DOM e árvore de acessibilidade com seletores únicos, preenchimento de formulários multi-etapas (inputs, selects, radios, checkboxes obrigatórios, `<input type="button">` e `<input type="submit">`), anexo de currículo restrito ao diretório gerenciado, geração de carta de apresentação e currículo adaptado, serialização por plataforma para perfis persistentes do navegador, separação estrita entre preparação, aprovação de uso único (com validação de integridade do perfil/formulário e bloqueio no modo Manual) e execução autônoma, reserva atômica de limite diário pelo calendário local com adiamento (`deferred_daily_limit`), detecção de CAPTCHA/login/testes/consentimentos legais sem recriação infinita, confirmação estritamente contextual pós-envio com evidências (URL, texto e screenshot) e estado persistente `submission_pending_verification` que bloqueia reenvios automáticos após resultado inconclusivo ou reinicialização.
- **Integração com Windows 10/11:** bandeja do sistema com recursos empacotados (`assets/tray.png` e `assets/icon.png`), encerramento seguro com drenagem de tarefas e contextos Playwright, notificações nativas, tema claro/escuro, exclusão completa (com alerta explícito em caso de falha parcial) e instalador `.exe` NSIS x64.

## Requisitos de desenvolvimento

- Windows 10 ou Windows 11 (64 bits)
- Node.js 22 LTS (64 bits)
- Microsoft Edge (nativo no Windows 10/11) ou Google Chrome para o Playwright

## Instalação e execução em desenvolvimento

```powershell
npm install
npm run typecheck
npm test
npm start
```

## Gerar instalador Windows x64 (.exe)

```powershell
npm run pack:win
```

O instalador será gerado em `release/Busca-Vagas-Setup-1.0.0-x64.exe`.

## Documentação

- [Arquitetura e Viabilidade de Integrações](docs/ARCHITECTURE.md)
- [Manual do Usuário (Windows 10/11)](docs/USER_GUIDE.md)
- [Auditoria de Segurança e Privacidade](docs/SECURITY_AUDIT.md)
