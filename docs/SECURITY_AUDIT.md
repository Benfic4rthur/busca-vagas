# Auditoria de Segurança e Privacidade — Busca Vagas

## 1. Isolamento do Electron, IPC e proteção de arquivos

- `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true` e `webSecurity: true` habilitados na `BrowserWindow`.
- Content Security Policy (CSP) restritiva no `index.html`, bloqueando scripts externos e cargas arbitrárias.
- `will-navigate` e `setWindowOpenHandler` bloqueiam navegações não autorizadas na janela do aplicativo; links externos só são abertos via `shell.openExternal` após validação `http://` ou `https://` (`isSafeHttpUrl`).
- Todos os handlers IPC validam entradas com esquemas `zod` estritos antes da execução, incluindo `PROFILE_SAVE` (`SaveProfileSchema.strict()`):
  - O renderer **não pode** gravar ou alterar `resumeFilePath`, `resumeFileName`, `resumeRawText`, `id` ou `updatedAt`.
  - Nenhum canal IPC aceita caminhos arbitrários de arquivo enviados pelo renderer; currículos só são importados pelo diálogo nativo do processo principal (`dialog.showOpenDialog`) e copiados para `<userData>/resumes`.
  - No momento do anexo em formulários web, `isManagedResumePath()` verifica com `fs.realpathSync` que o arquivo reside estritamente em `<userData>/resumes` ou `<userData>/tailored-resumes` e possui extensão permitida (`.pdf`, `.docx`, `.txt`), bloqueando path traversal, symlinks externos e caminhos arbitrários.

## 2. Proteção de credenciais e dados pessoais

- Chaves de API Groq e tokens opcionais de plataformas são criptografados com **Windows DPAPI** (`electron.safeStorage`) antes de serem gravados no SQLite.
- Quando a proteção DPAPI do Windows está disponível, o arquivo de fallback `.local-vault.key` **nunca é criado no disco** (validado em testes unitários e na inicialização do aplicativo empacotado). O fallback AES-256-GCM existe exclusivamente para execução headless de testes Node/Vitest fora do runtime Electron.
- A interface recebe apenas versões mascaradas (`gsk_12...abcd`) e nunca tem acesso às chaves em texto puro.
- Logs estruturados e mensagens de erro passam por `redactSecrets()`, removendo chaves `gsk_*`, tokens `Bearer`, cookies e padrões de CPF.
- A exportação local de dados (LGPD) omite credenciais criptografadas e segredos.
- A exclusão total (`DATA_PURGE_ALL` -> `orchestrator.purgeAllLocalData()`) interrompe e drena tarefas ativas, fecha contextos Playwright abertos, limpa todas as tabelas do SQLite (incluindo `platform_configs.encrypted_token` e `groq_keys`), remove diretórios de currículos (`resumes`, `tailored-resumes`), evidências (`evidence`), sessões autenticadas (`browser-profiles`) e eventual `.local-vault.key`, reportando explicitamente ao usuário se houver exclusão parcial (`partial: true` e `failedItems`).
- O arquivo `.gitignore` bloqueia o versionamento no repositório público de arquivos `.env`, `.key`, `.sqlite`, `.db`, `.pdf`, `.docx`, sessões/cookies do Playwright e diretórios `data/` e `release/`.

## 3. Defesa contra Prompt Injection e dados não confiáveis

- Descrições de vagas, rótulos de formulários e textos de currículos são higienizados por `sanitizeUntrustedText()` e encapsulados entre delimitadores explícitos (`<<<BEGIN_UNTRUSTED_DATA_*>>>`).
- Padrões conhecidos de tentativa de sequestro de instruções (em português e inglês) são neutralizados e registrados no log de segurança.
- Senhas, cookies e tokens de autenticação jamais são incluídos nos prompts enviados ao Groq.

## 4. Limites éticos, confirmação contextual e confiabilidade da automação

- O agente detecta CAPTCHAs (`reCAPTCHA`, `hCaptcha`, `Turnstile`), telas de login, testes técnicos ativos (editores/iframes/desafios reais, distinguindo de menções em descrições de etapas seletivas), avaliações comportamentais ativas e consentimentos legais obrigatórios, pausando a execução e encaminhando para intervenção humana.
- Respostas a consentimentos legais obrigatórios valem exclusivamente para a vaga específica e nunca são salvas na memória global de Q&A.
- Nenhuma tentativa de contorno de CAPTCHA ou mecanismo anti-bot é implementada.
- Nenhuma candidatura é marcada como `confirmed` antes de clicar efetivamente no botão de envio final. Após o clique, `verifyPostSubmitConfirmation()` exige ausência de erros de validação **e** evidência contextual pós-submissão (novo texto de confirmação ausente antes do clique, mudança de URL com transição de formulário, ou desaparecimento do formulário acompanhado de confirmação), bloqueando falsos positivos em descrições de vagas.
- O encerramento do aplicativo limpa referências de janelas destruídas, protege eventos assíncronos contra `isDestroyed()`, fecha processos do navegador e garante o flush seguro do SQLite.
