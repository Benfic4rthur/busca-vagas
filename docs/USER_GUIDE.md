# Manual do Usuário — Busca Vagas (Windows 10 e Windows 11)

## 1. Instalação

1. Execute o instalador `Busca-Vagas-Setup-1.0.0-x64.exe` em um computador Windows 10 ou Windows 11 (64 bits).
2. Escolha a pasta de instalação (não exige privilégios de administrador na instalação por usuário).
3. Ao concluir, abra o **Busca Vagas** pelo atalho na Área de Trabalho ou Menu Iniciar.

> **Aviso sobre o SmartScreen do Windows:** como o instalador inicial ainda não possui certificado comercial Authenticode, o Windows pode exibir "O Windows protegeu o computador". Clique em **Mais informações** e depois em **Executar assim mesmo** apenas quando o instalador tiver sido gerado por você.

## 2. Configuração inicial (passo a passo)

1. **APIs & Modelos:**
   - Cadastre uma ou mais chaves da API do Groq (`gsk_...`) e informe o grupo/organização correspondente. O aplicativo valida a chave, descobre os modelos disponíveis e protege a chave com o **Windows DPAPI**.
   - Selecione os modelos para tarefas simples, padrão e complexas e configure a ordem de **modelos alternativos (fallback)**. Clique em **Salvar e Validar na API Groq** para confirmar a disponibilidade de cada modelo nas suas chaves ativas.
2. **Perfil & Currículo:**
   - Clique em **Importar PDF / DOCX**, selecione seu currículo e depois clique em **Estruturar com IA (Groq)**.
   - Revise e edite dados pessoais, **portfólio**, **experiências**, **formação acadêmica**, **idiomas**, **certificações**, **moeda salarial (BRL/USD/EUR/GBP)**, preferências e critérios eliminatórios, e clique em **Salvar Perfil**.
3. **Configurações:**
   - Escolha o modo de operação:
     - **Manual:** busca, analisa e recomenda oportunidades; o preenchimento e o envio automatizados ficam desabilitados e você se candidata manualmente pela URL da vaga.
     - **Assistido (padrão recomendado):** o agente preenche os formulários, anexa currículo, gera carta personalizada e **aguarda sua aprovação** (vinculada ao estado atual do perfil e do formulário) antes de clicar em Enviar. Alterações no perfil ou no formulário exigem nova preparação antes do envio.
     - **Autônomo:** disponível apenas se você ativar o modo autônomo **e** autorizar explicitamente cada plataforma compatível (como Greenhouse, Lever ou Ashby). Mesmo no modo autônomo, o botão **Preparar candidatura** apenas preenche o formulário e aguarda sua aprovação.
   - **Limite diário e verificação pós-envio:** o teto diário de candidaturas considera o dia local do seu computador e adia automaticamente tarefas excedentes para o dia seguinte. Caso um envio seja acionado sem confirmação conclusiva da plataforma, a candidatura fica em **Verificação pendente** (com reenvio automático bloqueado) até que você confirme o recebimento ou marque como não enviada na tela **Candidaturas**.
   - Configure se deseja **retomar tarefas automaticamente após renovação de cota Groq** (`autoResumeAfterQuota`). Se desativar, tarefas pausadas por cota podem ser retomadas manualmente pelo botão no Dashboard.
4. **Execução:** clique em **Buscar agora** para um ciclo imediato ou em **Iniciar** para operação contínua em segundo plano.

## 3. Bandeja do sistema e notificações

- Ao fechar a janela principal (com a opção ativada em Configurações), o aplicativo minimiza para a **bandeja do Windows** mantendo buscas e tarefas em segundo plano.
- Você receberá notificações nativas do Windows quando houver novas vagas compatíveis, candidaturas prontas para aprovação, confirmações registradas ou solicitações de intervenção humana (CAPTCHA, testes técnicos ativos, avaliações comportamentais ativas, perguntas novas ou declarações legais obrigatórias).

## 4. Privacidade e controle de dados

- Todos os dados ficam armazenados localmente em `%APPDATA%\Busca Vagas\busca-vagas-data\`.
- Em **Configurações -> Privacidade**, você pode:
  - **Exportar dados locais (JSON):** salva seu perfil, vagas, histórico e memória Q&A (sem exportar chaves ou tokens secretos).
  - **Excluir todos os dados locais:** interrompe tarefas ativas, fecha sessões abertas do navegador e apaga banco local, chaves Groq, tokens de plataformas, currículos importados/adaptados, evidências e sessões autenticadas. Caso algum arquivo esteja em uso no Windows e cause exclusão parcial, o aplicativo informa exatamente quais itens não puderam ser removidos.

## 5. Desinstalação

- Utilize **Configurações do Windows -> Aplicativos -> Busca Vagas -> Desinstalar**.
