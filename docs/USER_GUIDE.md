# Manual do Usuário — Busca Vagas (Windows 10 e Windows 11)

## 1. Instalação

1. Execute o instalador `Busca-Vagas-Setup-1.0.0-x64.exe` em um computador Windows 10 ou Windows 11 (64 bits).
2. Escolha a pasta de instalação (não exige privilégios de administrador na instalação por usuário).
3. Ao concluir, abra o **Busca Vagas** pelo atalho na Área de Trabalho ou Menu Iniciar.

> **Aviso sobre o SmartScreen do Windows:** como o instalador inicial ainda não possui certificado comercial Authenticode, o Windows pode exibir "O Windows protegeu o computador". Clique em **Mais informações** e depois em **Executar assim mesmo** apenas quando o instalador tiver sido gerado por você.

## 2. Configuração inicial (passo a passo)

1. **APIs & Modelos:** cadastre pelo menos uma chave da API do Groq (`gsk_...`) e informe o nome da organização. O aplicativo valida a chave automaticamente, lista os modelos disponíveis e protege a chave com o **Windows DPAPI**.
2. **Perfil & Currículo:** clique em **Importar PDF / DOCX**, selecione seu currículo e depois clique em **Estruturar com IA (Groq)**. Revise os campos extraídos, ajuste cargos desejados, modalidades (remoto/híbrido/presencial), regimes (CLT/PJ) e critérios eliminatórios, e clique em **Salvar Perfil**.
3. **Configurações:** escolha o modo de operação:
   - **Manual:** busca, analisa e recomenda oportunidades; você se candidata manualmente.
   - **Assistido (padrão recomendado):** o agente preenche os formulários, anexa currículo, gera carta personalizada e **aguarda sua aprovação** antes de clicar em Enviar.
   - **Autônomo:** disponível apenas se você ativar o modo autônomo **e** autorizar explicitamente cada plataforma compatível (como Greenhouse, Lever ou Ashby).
4. **Execução:** clique em **Buscar agora** para um ciclo imediato ou em **Iniciar** para operação contínua em segundo plano.

## 3. Bandeja do sistema e notificações

- Ao fechar a janela principal (com a opção ativada em Configurações), o aplicativo minimiza para a **bandeja do Windows** mantendo buscas e tarefas em segundo plano.
- Você receberá notificações nativas do Windows quando houver novas vagas compatíveis, candidaturas prontas para aprovação, confirmações registradas ou solicitações de intervenção humana (CAPTCHA, testes técnicos, perguntas novas ou declarações legais).

## 4. Privacidade e controle de dados

- Todos os dados ficam armazenados localmente em `%APPDATA%\Busca Vagas\busca-vagas-data\`.
- Em **Configurações -> Privacidade**, você pode exportar todo o seu histórico em JSON ou excluir permanentemente todos os dados locais.

## 5. Desinstalação

- Utilize **Configurações do Windows -> Aplicativos -> Busca Vagas -> Desinstalar**.
