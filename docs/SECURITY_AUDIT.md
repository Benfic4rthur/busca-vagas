# Auditoria de Segurança e Privacidade — Busca Vagas

## 1. Isolamento do Electron e IPC

- `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true` e `webSecurity: true` habilitados na `BrowserWindow`.
- Content Security Policy (CSP) restritiva no `index.html`, bloqueando scripts externos e cargas arbitrárias.
- `will-navigate` e `setWindowOpenHandler` bloqueiam navegações não autorizadas na janela do aplicativo; links externos só são abertos via `shell.openExternal` após validação `http://` ou `https://` (`isSafeHttpUrl`).
- Todos os handlers IPC validam entradas com esquemas `zod` antes da execução.

## 2. Proteção de credenciais e dados pessoais

- Chaves de API Groq e tokens opcionais são criptografados com **Windows DPAPI** (`electron.safeStorage`) antes de serem gravados no SQLite.
- A interface recebe apenas versões mascaradas (`gsk_12...abcd`) e nunca tem acesso às chaves em texto puro.
- Logs estruturados e mensagens de erro passam por `redactSecrets()`, removendo chaves `gsk_*`, tokens `Bearer`, cookies e padrões de CPF.
- A exportação local de dados (LGPD) omite credenciais criptografadas e segredos.
- O arquivo `.gitignore` bloqueia o versionamento no repositório público de arquivos `.env`, `.key`, `.sqlite`, `.db`, `.pdf`, `.docx`, sessões/cookies do Playwright e diretórios `data/` e `release/`.

## 3. Defesa contra Prompt Injection e dados não confiáveis

- Descrições de vagas, rótulos de formulários e textos de currículos são higienizados por `sanitizeUntrustedText()` e encapsulados entre delimitadores explícitos (`<<<BEGIN_UNTRUSTED_DATA_*>>>`).
- Padrões conhecidos de tentativa de sequestro de instruções (em português e inglês) são neutralizados e registrados no log de segurança.
- Senhas, cookies e tokens de autenticação jamais são incluídos nos prompts enviados ao Groq.

## 4. Limites éticos e operacionais da automação

- O agente detecta CAPTCHAs (`reCAPTCHA`, `hCaptcha`, `Turnstile`), telas de login, testes técnicos, avaliações comportamentais e consentimentos legais obrigatórios, pausando a execução e encaminhando para intervenção humana.
- Nenhuma tentativa de contorno de CAPTCHA ou mecanismo anti-bot é implementada.
- Nenhuma candidatura é marcada como `confirmed` sem confirmação verificável na página e captura de evidência (URL final, texto de confirmação e screenshot).
