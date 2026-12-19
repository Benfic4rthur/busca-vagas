# Busca Vagas — Agente Inteligente de Busca e Candidatura a Vagas (Windows 64 bits)

Aplicativo desktop nativo para **Windows 10 e Windows 11 (64 bits)** construído com **Electron, React, TypeScript, Node.js, Playwright, SQLite e API do Groq**, projetado para automatizar a busca ativa de oportunidades, analisar compatibilidade semântica e conduzir candidaturas nos modos **Manual**, **Assistido** ou **Autônomo**.

## Recursos principais

- **Perfil profissional e currículo:** importação local de PDF e DOCX, extração de texto sem envio a terceiros e estruturação via IA (Groq), além de preferências, critérios eliminatórios e memória reutilizável de perguntas e respostas.
- **Gerenciador centralizado de APIs Groq:** suporte a múltiplas chaves protegidas pelo **Windows DPAPI** (`safeStorage`), validação individual, descoberta de modelos, controle de cotas TPM/TPD/RPM/RPD por organização, alternância automática, roteamento por complexidade e suspensão/retomada automática de tarefas sem perda de progresso.
- **Busca ativa com adaptadores independentes:**
  - **Ativos (API oficial pública / páginas públicas):** Greenhouse, Lever, Ashby, Remotive, Arbeitnow, Vagas.com.br, Gupy (páginas corporativas `*.gupy.io` e API oficial v2 com token) e páginas corporativas Schema.org JSON-LD.
  - **Restritos / pendentes de fonte autorizada:** LinkedIn, Indeed e Glassdoor (não contornamos CAPTCHAs nem proteções anti-bot).
- **Análise inteligente de compatibilidade (0 a 100):** pré-filtro determinístico antes de gastar tokens, avaliação semântica com competências transferíveis e experiências equivalentes, diferenciando dados ausentes na vaga de incompatibilidades reais.
- **Agente Playwright de candidatura:** leitura estruturada do DOM e árvore de acessibilidade, preenchimento de formulários multi-etapas, anexo de currículo, geração de carta de apresentação e currículo adaptado, detecção de CAPTCHA/login/testes/consentimentos legais para intervenção humana, confirmação real com evidências (URL, texto de confirmação e screenshot) e proteção contra candidaturas duplicadas.
- **Integração com Windows 10/11:** bandeja do sistema (system tray), execução em segundo plano sem assumir mouse/teclado global, notificações nativas, tema claro/escuro e instalador `.exe` NSIS x64.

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
