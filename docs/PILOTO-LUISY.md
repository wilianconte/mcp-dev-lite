# Piloto LUISY — envios, comprovação e métricas (`1.5.7`)

## Na instância atual (modo compartilhado)

- Com Node.js 22.13+ e bind em loopback, configure `MCP_RUN_PILOT_SHARED=true` e `MCP_RUN_PILOT_DATA_DIR` em um diretório **privado 0700 e separado**. Não mude `MCP_DATA_DIR`, `PUBLIC_URL`, porta, OAuth ou endpoint `/mcp`. O registro do piloto usa `runs.sqlite` nesse novo diretório, separado do estado OAuth e da auditoria geral.
- O mesmo LUISY OAuth descobre as três ferramentas após uma atualização do catálogo. Clientes por token estático continuam com as 18 ferramentas gerais. Para criar uma tentativa, o controlador local precisa vincular o `run_id` a **um** cliente OAuth autorizado. Sem reserva correspondente, as ferramentas do piloto não executam. Configure essas mesmas variáveis no controlador; `clients` lê apenas metadados mínimos do OAuth existente.
- Enquanto houver reserva, **todas as sessões daquele OAuth** têm chamadas a ferramentas gerais recusadas, mesmo que o catálogo ainda mostre seus nomes. O painel `/logs` exige a credencial do operador; OAuth de conector não entra. Antes de reservar, confirme que não há execução geral ou job pendente para o cliente. A reserva não autentica uma janela nem é isolamento de processos contra outros clientes com permissões amplas. Limite a uma conversa supervisionada, sem tarefas mutantes.
- Verifique `/health`: `version: "1.5.7"`, `mode: "run-pilot-shared"`. Para rollback, preserve o banco e retire o override do modo compartilhado numa janela autorizada. Só libere o chat após reconciliação explícita.

## Consulta direta no OAuth compartilhado

`start_run` registra o início de uma tentativa com reserva válida usando o `run_id` fornecido pelo Xico. A criação de reservas cabe ao controlador local. Para diagnóstico direto, confirme com o usuário o objetivo, o repositório, o alvo, a ref quando aplicável e um `context_id` opaco e sem segredos. Use o mesmo contexto durante a tarefa. Se o usuário já confirmou o escopo e o ID, reutilize ambos.

Por exemplo, para investigar o roteamento no repositório fictício `/repos/exemplo` na ref `main`, depois de confirmar o ID `d7f2c9a1`, faça as leituras necessárias.

```text
git_overview({ path: "/repos/exemplo", context_id: "d7f2c9a1" })
search_code({ path: "/repos/exemplo/src", pattern: "route", context_id: "d7f2c9a1" })
read_file({ path: "/repos/exemplo/src/routes.ts", limit: 40, context_id: "d7f2c9a1" })
read_files({ files: [{ path: "/repos/exemplo/src/routes.ts", offset: 41, limit: 20 }], context_id: "d7f2c9a1" })
```

- Todas as ferramentas, inclusive as do piloto, exigem `arguments.context_id` explícito. O ID é informado ou confirmado pelo usuário, não contém segredos e tem de 1 a 128 caracteres ASCII após aparar espaços: comece com letra ou dígito e use apenas letras, dígitos e `._~-`. `sem_contexto` é reservado. O ID só correlaciona telemetria; não substitui autenticação nem `run_id`.
- Não há herança que dispense o argumento. `CONTEXT_REQUIRED` traz a ação `ASK_USER_FOR_CONTEXT` e instrui, no primeiro bloco de texto, a perguntar ao usuário, aguardar e retomar a mesma operação. Um ID inválido retorna `CONTEXT_INVALID`; um ID diferente do vinculado no transporte retorna `CONTEXT_MISMATCH` / `MATCH_OR_REOPEN_CONTEXT`: informe o ID confirmado da sessão ou abra outra sessão para o contexto correto. Recusas de contexto não executam a operação nem registram seus argumentos ou resultados. Um ID avulso não vincula a sessão.
- O painel acumula em memória os totais de chamadas e erros dos primeiros 64 IDs de contexto avulso distintos por sessão, inclusive enquanto ela estiver no histórico de sessões encerradas. Chamadas com IDs excedentes continuam normalmente. Esses IDs seguem na auditoria e aparecem no painel enquanto houver chamadas em execução ou no histórico recente. Quando essas chamadas saem do histórico, sua contribuição aos totais do painel expira. O limite vale pelo ciclo da sessão.
- Depois de validar o contexto, o servidor aplica as guardas de reserva existentes. Enquanto o cliente OAuth tiver uma reserva ativa, use apenas as ferramentas do piloto. Em `RUN_NOT_AVAILABLE`, o primeiro bloco de texto mantém o código literal e o segundo traz a orientação. No OAuth compartilhado, `structuredContent` inclui `code: "RUN_NOT_AVAILABLE"` e `action: "CONFIRM_CONTEXT_OR_REQUEST_RESERVATION"`. A resposta é idêntica para IDs desconhecidos, de outro cliente ou de tentativas liberadas. Não invente nem reenvie um `run_id` após a recusa. Na instância dedicada, peça uma reserva válida ao Xico.
- Quando o transporte exige contexto, configure o cliente MCP para enviá-lo no `initialize` pelo cabeçalho `X-MCP-Context-Id` ou por `params._meta["com.criaelo/mcp-context-id"]`. Essa configuração depende do transporte do cliente. As respostas HTTP 400 com JSON-RPC `-32602` incluem `error.data` com orientação e ação para `CONTEXT_REQUIRED`, `CONTEXT_INVALID` e `CONTEXT_MISMATCH`. Para trocar de contexto vinculado, abra uma nova sessão com o ID desejado no `initialize`. `MCP_REQUIRE_CONTEXT_ID` continua sendo opt-in.

### Aceite no ChatGPT

A regra por chamada é global: não depende de listas de clientes ou de `MCP_REQUIRE_CONTEXT_ID`. Mantenha a autenticação e a descoberta do catálogo disponíveis antes de solicitar um ID. No aceite, confira a pergunta real do ChatGPT, nenhuma execução antes da resposta e a retomada da mesma chamada com o ID confirmado, também visível na auditoria. Atualize o catálogo no cliente para que as descrições novas apareçam.

## Isolamento e implantação em instância separada (alternativa)

- O modo normal não registra as ferramentas do piloto. Habilite o piloto em **outra instância**, com Node.js 22.13+ (testado em 22.23.1), porta de loopback, URL HTTPS, cliente OAuth e diretório de dados exclusivos. Não reaproveite OAuth, senha, diretório `data` nem o hostname do serviço geral. Use uma conta de serviço sem sudo com os privilégios mínimos; a instância HTTP não precisa de acesso direto ao repositório do plano. A captura é feita pelo controlador local autorizado.
- Prepare um arquivo de ambiente privado para a instância com `HOST=127.0.0.1`, porta distinta (ex.: `3011` após verificar), `PUBLIC_URL=https://<hostname-aprovado>`, `MCP_RUN_PILOT_DATA_DIR=<diretório-privado-absoluto-modo-0700>` e valores fortes, distintos, para `MCP_AUTH_TOKEN` e `OAUTH_APPROVAL_PASSWORD`. O primeiro serve ao login separado do painel e **não** é aceito em `/mcp` no piloto. O token OAuth do conector não acessa `/logs`; não forneça a credencial do painel ao ChatGPT. `MCP_AUDIT_STDERR=false` é recomendado para não duplicar auditoria no journal. Não grave segredos no repositório. `MCP_AUDIT_MAX_BYTES` limita o JSONL e sua rotação (padrão 20 MiB por arquivo, exceto margem da última linha). `MCP_AUDIT_LOG_PATH` é substituído pelo arquivo no diretório exclusivo do piloto.
- Verifique `GET /health` com a versão e `mode: "run-pilot"`, segurança OAuth, DNS/túnel HTTPS e catálogo do endpoint isolado. Só então adicione/atualize uma **conexão piloto separada** no ChatGPT e deixe o usuário autorizar. Não redirecione a conexão normal para o piloto. Em rollback, remova apenas a rota piloto e preserve o diretório de dados; não reinicie a instância normal como parte do piloto.
- A versão anterior publicada, usada como baseline da auditoria geral, é `1.5.6`. `1.5.5` foi uma candidata local, não uma baseline publicada. Não faça restart da unidade geral com `dist` antigo e `package.json` novo: a versão no `/health` vem do manifesto. Implante um artefato completo e coerente e revise a simulação de retenção de auditoria antes do restart. No modo geral `initialize` aceita ausência de contexto por padrão; `MCP_REQUIRE_CONTEXT_ID=true` é opt-in. Contexto não autentica uma janela.

## Procedimento de um único chat

Ferramentas remotas: `start_run({run_id,context_id})`, `list_plan_modules({run_id,context_id})`, `finish_run({run_id,context_id,result})`. Para `result`: `{"status":"ok","readReceipt":"<recibo da consulta>","modules":["id-do-modulo"]}` ou `{ "status":"failed"|"blocked", "code":"cannot_complete"|"source_unavailable"|"tool_error" }`. Não há shell, escrita no plano, leitura arbitrária nem ferramenta remota para ver/validar resultados. O servidor restringe cada tentativa ao cliente OAuth localmente selecionado. Os comprovantes efêmeros de transporte e o `run_id` não são credenciais.

1. No controlador local (mesmo proprietário do banco), exporte `MCP_RUN_PILOT_DATA_DIR` e use `node dist/run-pilot-cli.js clients` para selecionar explicitamente o `clientId` autorizado. Confira o vínculo canônico do ator no CCCC; uma URL de Projeto sem `/c/` não é um destino aceito.
2. Use `node dist/run-pilot-cli.js new-request 600` e preserve `runId` e `deadlineUtc`. Execute `node dist/run-pilot-cli.js reserve <runId> listar-modulos <id-opaco-do-vinculo-e-geracao> '<url-canônica-do-chat>' '<clientId>' '<deadlineUtc>'`. Se a resposta local se perder, repita exatamente esses argumentos: a mesma reserva é recuperada sem recapturar a fonte nem renovar o prazo. Isso grava a intenção **antes** do envio, recusa outra tentativa aberta na instância e congela a projeção do `/root/repos/plan/catalog.yaml` com hash dos bytes lidos. A regra é listar os IDs de módulos com pelo menos uma iniciativa `EXECUTING`; `VALIDATING` e `DESIGN` não contam. O arquivo não é modificado. Se o proprietário do banco não lê `/root/repos/plan` diretamente, o operador autorizado usa `node dist/run-pilot-cli.js export-catalog` **somente em pipe local** com `pipefail`, sem registrar stdout, para `reserve ... --catalog-stdin` executado pelo proprietário do banco. O comando de reserva deriva a lista e o hash dos mesmos bytes; não aceita uma lista e hash declarados pelo operador ou pelo modelo. Este modo não dá acesso do serviço ao repositório. A origem do resultado confirma o cliente autorizado, **não** a identidade da janela remota (`chatOrigin: unattested`).
3. Envie uma vez com `cccc send <prompt> --group <grupo> --to <ator> --client-id <run_id>`, no `CCCC_HOME` da instância correta. Prompt: “Para o run `<run_id>`, use o LUISY piloto. Informe o mesmo `context_id` confirmado pelo usuário em cada chamada; se ainda não foi confirmado, pergunte e aguarde. Execute `start_run`; consulte `list_plan_modules`; termine com `finish_run` com a lista completa e o recibo da consulta. Não use ferramentas genéricas nem altere arquivos.” Não encaminhe credenciais ou a lista esperada no prompt. O usuário aprova os cartões quando necessário.
4. Confirme evento, alvo e chegada real do prompt ao chat (recibo de eco inequívoco ou conferência autorizada). Registre `node dist/run-pilot-cli.js delivery <run_id> confirmed <event-id>` apenas após essa verificação; com `running_without_echo` ou sem confirmação, registre `delivery <run_id> ambiguous [event-id]`. Nunca marque `confirmed` apenas porque o ledger aceitou o envio. Se cair entre envio e recibo, use `active`, reconcilie o CCCC e **não reenvie automaticamente**.
5. `node dist/run-pilot-cli.js wait <run_id> 300`: consulta local com espera de 5 s até 30 s. Verifica automaticamente um relato `ok` só se a entrega foi confirmada; a comparação exata com o snapshot rejeita omissões, extras, IDs duplicados e recibo errado. `status` é somente leitura do registro; `verify` faz a mesma verificação explícita. Códigos de `wait`: `0` aceito, `3` pendente/indeterminado, `4` rejeição/falha/bloqueio. Use `active`/`status` para retomar depois de reiniciar o controlador, sem reenviar. Um relato válido não indica que a interface do ChatGPT já terminou de gerar texto.
6. Prazos iniciais desde reserva: entrega 60 s, início do LUISY 180 s, resultado até o prazo configurado (600 s por padrão); verificação, 120 s após relato `ok`. Ausência de sinal não comprova espera por consentimento ou travamento. O prazo final deixa a reserva intacta e recusa um primeiro resultado tardio. Use `release <run_id> chat_idle_confirmed` só após confirmar que poderá reutilizar o chat, ou `operator_reconciled`/`cancelled` após decisão explícita. Isso não cancela o ChatGPT remotamente. Não abra outro chat em paralelo nem alegue isolamento entre janelas que compartilham a mesma identidade OAuth.

## Retorno do executor em teste local

Prefira uma instância de teste do piloto com um `MCP_RUN_PILOT_DATA_DIR` novo, privado e isolado. Use `MCP_EXECUTOR_BRIDGE=true` no servidor e na CLI do teste. Sem o opt-in, ficam disponíveis as três ferramentas e o schema de resultado do catálogo. O opt-in acrescenta `record_progress` para OAuth e as duas formas de relato do executor a `finish_run`. A regra de uma reserva ativa e o bloqueio das ferramentas gerais para o OAuth reservado continuam valendo. A identidade da janela permanece `chatOrigin: unattested`.

```text
node dist/run-pilot-cli.js reserve-executor RUN_ID TASK_ID BINDING_ID CHAT_URL OAUTH_CLIENT_ID PRAZO_UTC_ISO
```

A reserva `executor` usa o mesmo teste de aprovação de cliente OAuth e o mesmo prazo UTC absoluto de `reserve`. Repetir os mesmos argumentos recupera a reserva. Um `run_id` usado para uma reserva de catálogo conflita com `reserve-executor`. A reserva do executor dispensa o catálogo e usa `start_run` antes de registrar checkpoints ou resultado.

```text
record_progress({
  run_id,
  context_id,
  progress: {
    seq: 1..32,
    stage: "analysis" | "implementation" | "verification" | "handoff",
    state: "in_progress" | "blocked" | "done",
    evidenceRef?: "label-opaco"
  }
})
finish_run({ run_id, context_id, result: { report_kind: "executor", status: "ok", summary, evidenceRefs } })
finish_run({ run_id, context_id, result: { report_kind: "executor", status: "blocked" | "failed", code, summary } })
```

- O primeiro checkpoint usa `seq: 1` e cada novo checkpoint avança uma posição. O replay idêntico de qualquer sequência registrada devolve o recibo original enquanto a reserva estiver aberta. Reusar a sequência com outro conteúdo, pular posição ou repetir o conteúdo do checkpoint anterior como novidade gera erro. O prazo absoluto e a primeira finalização encerram a gravação de novos checkpoints.
- `summary` deve conter texto e caber em 6000 bytes UTF-8. `evidenceRefs` aceita até 12 referências distintas. Os labels têm até 128 caracteres, começam com letra ASCII ou dígito e admitem letras, dígitos e `._:~-`. Use identificadores opacos. O servidor armazena os labels como texto e não os abre como URL, caminho ou artefato executável. Para `blocked` ou `failed`, os códigos são `cannot_complete`, `source_unavailable` e `tool_error`.
- `status RUN_ID` lê o relato e o último checkpoint no SQLite privado. O replay idêntico do relato devolve o mesmo recibo. A auditoria registra o `run_id` e o resultado sanitizado da chamada. Resumos, referências e recibos ficam fora da auditoria e dos alertas. O expurgo da tentativa liberada remove também seus checkpoints.
- Continue registrando a entrega só após confirmação pelo procedimento acima. O relato aguarda entrega em `result_waiting_for_delivery` e passa a `result_reported` após confirmação. Para um relato `ok` do executor com entrega confirmada, `wait` imprime o status e sai com **5**, recebido para revisão. Os códigos anteriores continuam disponíveis, inclusive **4** para falha ou bloqueio. Após a confirmação da entrega, `verify` devolve `EXECUTOR_REVIEW_REQUIRED`. O aceite fica pendente de revisão humana e o fluxo não libera a reserva nem dispara continuação automática. Os prazos de entrega, início e relato valem para o executor. O prazo de verificação de 120 s é exclusivo do catálogo.

### Migração e rollback de um banco existente

A primeira abertura com opt-in, inclusive pela CLI, migra o SQLite de `user_version=1` para `2` em uma transação. Um processo da versão anterior com o banco já aberto não detecta essa troca. Qualquer migração ou rollback de um banco existente exige autorização operacional específica.

1. Para migrar, bloqueie o tráfego e novas reservas. Reconcilie o chat e o ledger e encerre qualquer tentativa ativa. Confirme que a guarda está vazia. Pare o servidor anterior e todos os processos que escrevem no banco, inclusive CLI e retenção.
2. Com todos os escritores parados, faça um backup SQLite consistente e privado. Registre o `user_version` e o estado da guarda, da reserva e do ledger no momento do backup. Só então abra o banco com o binário novo e confira o schema e a guarda antes de retomar o tráfego. Nunca misture escritores antigos e novos no mesmo arquivo.
3. Para avaliar rollback, congele entradas e novas reservas e pare todos os escritores. Preserve uma cópia consistente e privada do v2. Reconcilie o chat e todo o delta de reservas desde o backup, incluindo tentativas que ficaram ativas ou foram removidas e suas liberações. Valide o backup v1 em uma cópia e confira a guarda ativa dessa cópia contra o estado reconciliado antes de retomar qualquer tráfego.
4. Considere restaurar v1 somente quando puder garantir a segurança da retomada e confirmar que ambas as visões estão sem reservas ativas. Se isso não puder ser garantido, não restaure v1 por automação. Mantenha o binário novo com a flag desligada sob controle do operador e escale a decisão.

### Recuperação após reinício com a flag desligada

Desligar a flag preserva o schema v2 e os registros. Antes de desligar a flag de forma planejada, reconcilie e libere a tentativa do executor. Se o servidor reiniciar inesperadamente com a flag desligada e uma reserva do executor ativa, a guarda continua restringindo o cliente OAuth reservado no modo compartilhado. A reserva permanece ativa após qualquer timeout.

1. Com o binário novo e a flag desligada, leia a reserva com `active` e `status RUN_ID` e reconcilie o chat e o ledger.
2. Mantenha o servidor com a flag desligada. Aplique o opt-in somente ao comando local de liberação autorizado, por exemplo `MCP_EXECUTOR_BRIDGE=true node dist/run-pilot-cli.js release RUN_ID operator_reconciled` após a reconciliação.
3. Com a flag desligada, confirme `active` igual a `null` e confira a liberação em `status RUN_ID` antes de retomar o catálogo ou reutilizar o chat.

## KPIs e revisão periódica

A fonte de verdade é `runs.sqlite` — uma linha por tentativa reservada e fatos por etapa; o JSONL e `/logs` permanecem para diagnóstico de chamadas. Backoff, retry idêntico, reconexão, `tools/list` e recargas não contam como tentativas adicionais. Relatórios contêm apenas agregados, sem prompt, catálogo, tokens ou URLs dos chats.

```
node dist/run-pilot-cli.js kpis <AAAA-MM-DD-inclusivo> <AAAA-MM-DD-exclusivo>
node dist/run-pilot-cli.js task-kpis <AAAA-MM-DD-inclusivo> <AAAA-MM-DD-exclusivo>
node dist/run-pilot-cli.js retention
# Só após revisar a simulação e a política:
node dist/run-pilot-cli.js retention --apply
```

- O JSON de `kpis` usa `schemaVersion: 2` e `cohort: "utc_reservation_day_by_version_and_kind"`. Cada linha de `daily` inclui `day`, `version` e `kind` (`catalog` ou `executor`) com seus contadores. Cada linha de `byVersion` soma a janela por `version` e `kind`. O histórico v1 pertence ao catálogo, inclusive os agregados migrados.
- No funil, divida entregas confirmadas, episódios de envio ambíguo (no máximo um por tentativa) e inícios por reservas. Divida relatos por inícios. No catálogo, `acceptedPerRun` divide aceites por reservas e `rejectedPerVerified` divide rejeições por verificações (`aceitos + rejeitados`). Reporte também falhas, bloqueios, reservas abertas e liberações sem decisão interna, falha ou bloqueio (`unresolved`). Para o executor, `acceptedPerRun`, `rejectedPerVerified` e `sampleReady` são `null` por não se aplicarem.
- A taxa de atraso divide as tentativas que ultrapassaram pelo menos um prazo de etapa pelas reservas. Cada tentativa conta uma vez. Falta de evidência não equivale a janela travada. A coorte de tentativas abertas é provisória.
- Use médias e número de amostras para confirmação da entrega e primeiro início (desde a reserva), execução (início → relato), verificação (relato → decisão) e ponta a ponta nas aceitas. Denominador zero retorna `null`.
- Semanalmente, compare janelas completas equivalentes de sete dias com a mesma natureza de tarefa. Registre contagens, taxas, latências, versão e tipo. Use a primeira amostra como baseline. Para o catálogo, `sampleReady` exige pelo menos 20 reservas e nenhuma aberta na versão e na janela. Caso contrário, amplie para 28 dias e informe a amostra, sem declarar mudança. Como gatilho inicial para investigação use queda de 5 pontos percentuais no aceite, aumento de 5 pontos em ambiguidades ou atrasos, ou alta de 20% na latência ponta a ponta, sempre com as contagens.
- Semanalmente, simule o expurgo, revise as contagens e aplique apenas sob a política aprovada. Detalhes de tentativas liberadas ficam 30 dias após a liberação e tentativas abertas ficam preservadas. Numa única transação o expurgo preserva os totais e somas por dia UTC de reserva, versão e tipo, sem IDs, e remove os detalhes. Totais e taxas da mesma janela permanecem iguais após a consolidação enquanto seus agregados estiverem na retenção de 180 dias. Em `retention`, `aggregateDays` conta as linhas agregadas que expiram. Uma chamada repetida de expurgo não reconta. Proteja os backups conforme essa política. Se a agenda for automatizada após a publicação, mantenha a simulação no registro e use o mesmo diretório isolado. Este pacote não ativa timer de produção.

O piloto fica tecnicamente aceito depois de comprovar no LUISY real inicialização sem header custom, execução única no alvo, readback com evidência, retomada depois de reinício e rejeição de outra identidade ou ferramenta. A mesma identidade em outra janela pode chamar ferramentas de uma tentativa se conhecer seu ID; isso bloqueia qualquer alegação de autoria por janela. Não se oferece webhook nesta versão.

### Eficiência por tarefa (relatório local, opt-in)

`task-kpis` usa o ledger privado existente em `MCP_RUN_PILOT_DATA_DIR` em modo somente leitura, sem iniciar o servidor ou modificar os KPIs por reserva. Requer Linux e `/dev/shm` em tmpfs: abre uma cópia privada de até 64 MiB do descritor validado, removida antes da consulta SQLite. Se o ledger estiver em escrita/rotação ou indisponível, execute novamente depois; a consulta não cria nem migra o ledger real. A janela aceita até 30 dias UTC e abrange apenas o catálogo, cujo aceite já é verificado pelo ledger. Use `task:<UUIDv4 minúsculo>` como `TASK_ID` de cada tarefa lógica: reutilize-o somente entre tentativas da mesma tarefa e use um `RUN_ID` novo em cada tentativa. Não use ID de chat, título ou segredo. IDs legados e runs do executor não são convertidos em tarefas medidas.

- A coorte é selecionada pelo primeiro início **retido** da tarefa por versão. Inclui tentativas iniciadas antes do limite exclusivo, com os fatos dessas tentativas observados até o instante do relatório. `startCoverage` conta tentativas iniciadas na janela com ID de tarefa válido, inclusive retries de tarefas cuja coorte começou antes da janela; `acceptanceCoverage` conta tarefas com primeiro início retido nesta janela. Se só houver um retry de coorte anterior, os dois denominadores podem ser `1/1` e `0/0`. Não compare o mesmo trabalho cruzando versões como se fosse uma única amostra. `dailyRollupPresent` sinaliza a presença de agregados que não permitem recompor identidades antigas; `invalidVersionStartsExcluded` conta inícios excluídos por versão fora do formato numérico `X.Y.Z`.
- `acceptedPerStartedTask` usa somente aceite verificado, uma vez por tarefa, com início ≤ relato válido ≤ decisão ≤ instante do relatório. `timeToAcceptMs` vai do primeiro início retido até o primeiro aceite, incluindo o intervalo entre tentativas; publica tamanho da amostra e p50/p95 pelo posto mais próximo acima. Sem denominador, o resultado é `null`. Reservas abertas deixam a coorte provisória mesmo quando já existe aceite; prazo excedido é um sinal separado, não um veredito de falha. `inconsistentDecisionAttempts` conta decisões sem relato válido ou fora da ordem temporal; elas não geram aceite nem latência.
- `observedCallsPerAcceptedTask` inclui chamadas piloto da identidade vinculada às tentativas iniciadas da coorte, inclusive falhas e retries, do momento da reserva até a liberação ou a leitura. Usa somente a auditoria local retida, não chamadas gerais, tokens ou tempo humano. O relatório mostra a cobertura dos marcadores de início e relato; auditoria ausente, degradada, incompleta nesses marcadores, decisão inconsistente ou nenhum aceite deixam a razão indisponível. A presença de todos os marcadores não prova que todas as chamadas intermediárias foram retidas.
- O modo isolado lê a auditoria do diretório do piloto. Em modo compartilhado, use os mesmos `MCP_RUN_PILOT_SHARED`, `MCP_DATA_DIR` e `MCP_AUDIT_LOG_PATH` do servidor; a auditoria desativada deixa o esforço indisponível, sem ocultar o aceite verificado. O JSON não inclui identificadores de tarefa, tentativa ou cliente, nem conteúdo do trabalho.
