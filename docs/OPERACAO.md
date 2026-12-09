# Operação

Este documento é o runbook do `mcp-dev-agent`.

## Pré-requisitos

- Linux/WSL/VM com `/bin/bash`;
- Node.js 20 ou superior no modo normal; Node.js 22.13+ no piloto de execução (`node:sqlite`);
- npm;
- acesso às ferramentas que o agente deverá usar (`git`, `gh`, `npx`, compiladores etc.);
- HTTPS público quando o cliente MCP estiver fora da VM.

## Variáveis de ambiente

| Variável | Obrigatória | Padrão | Finalidade |
|---|---|---|---|
| `MCP_AUTH_TOKEN` | Sim | — | Credencial estática do endpoint MCP e fallback da senha OAuth. |
| `PORT` | Não | `3000` | Porta HTTP. |
| `HOST` | Não | `0.0.0.0` | Endereço de bind. Em produção atrás de túnel/proxy, use `127.0.0.1`. |
| `PUBLIC_URL` | Produção/OAuth | `http://localhost:<PORT>` | Issuer OAuth e base pública do resource server. |
| `OAUTH_APPROVAL_PASSWORD` | Recomendado | `MCP_AUTH_TOKEN` | Senha da tela de aprovação OAuth. |
| `MCP_MAX_IMAGE_BYTES` | Não | `10485760` | Tamanho máximo de imagem lida por `read_image`. |
| `MCP_MAX_TEXT_FILE_BYTES` | Não | `10485760` | Tamanho máximo de arquivo de texto lido por `read_file` / `read_files`. |
| `MCP_COMMAND_MAX_BUFFER_BYTES` | Não | `52428800` | Máximo combinado capturado de stdout/stderr por comando. |
| `MCP_REQUEST_BODY_LIMIT` | Não | `16mb` | Limite do corpo JSON aceito em `POST /mcp`, aplicado depois da autenticação. |
| `MCP_TRUST_PROXY` | Não | `loopback` | Proxies confiáveis pelo Express; `loopback` é o recomendado com cloudflared local. |
| `MCP_AUDIT_LOG_PATH` | Não | `./data/audit.jsonl` | Arquivo JSONL para auditoria de `tools/call`. |
| `MCP_AUDIT_MAX_BYTES` | Não | `20971520` | Limite em bytes antes de rotacionar `audit.jsonl` para `audit.jsonl.1` (padrão 20 MiB). |
| `MCP_AUDIT_STDERR` | Não | `true` | Envia eventos estruturados também para stderr/journald. |
| `MCP_LOG_PROTOCOL_EVENTS` | Não | `false` | Quando `true`, inclui handshakes de protocolo (`mcp.initialize`, `mcp.sse_open`, `mcp.tools_list`) na lista de transações em `/logs`. |
| `MCP_REQUIRE_CONTEXT_ID` | Não | `false` | No modo normal, exigir ID de contexto no `initialize` somente depois de validar o cliente. |
| `MCP_TRACKED_READ_CLIENT_IDS` / `MCP_TRACKED_TOOL_CLIENT_IDS` | — | — | Listas antigas, sem efeito. Todas as ferramentas exigem `arguments.context_id` válido, inclusive para token estático e ferramentas do piloto, independentemente da configuração do transporte. |
| `MCP_RUN_PILOT_SHARED` | Não | `false` | Compatibilidade com a base compartilhada legada. Preserva a guarda de reservas abertas, mas não publica ferramentas de piloto nem permite novas reservas pela CLI nesse modo. |
| `MCP_RUN_PILOT_DATA_DIR` | Só no piloto ou compatibilidade legada | — | Diretório privado do histórico. Com a configuração compartilhada desligada, ativa o piloto dedicado; não desligue `MCP_RUN_PILOT_SHARED` na instância geral só para limpar o catálogo. Ver [PILOTO-EXECUCAO.md](./PILOTO-EXECUCAO.md). |
| `MCP_DATA_DIR` | Não | `./data` relativo ao projeto | Diretório base privado para estado OAuth, auditoria e outros estados locais. |
| `MCP_JOB_STORE_DIR` | Não | `/tmp/mcp-dev-agent-jobs` | Diretório privado para snapshots de jobs em segundo plano. |
| `MCP_COMMAND_ENV_MODE` | Não | `full` | `full` preserva o ambiente do processo. `sanitized` remove variáveis com nomes de token, senha, segredo, chave, credencial, cookie ou autenticação. |
| `MCP_MONITOR_LOGIN_MAX_ATTEMPTS` | Não | `10` | Tentativas de login do painel por IP em uma janela de 15 minutos. |
| `MCP_RUN_USER` | Não | `root` | Usuário usado pelo script de renderização do unit systemd. O unit precisa ser regerado após a alteração. |

Valores de tamanho são em bytes.

## Instalação local

```bash
npm ci
npm run build
```

Crie `.env` a partir de `.env.example` ou exporte as variáveis no ambiente do processo.

Exemplo de desenvolvimento:

```bash
export MCP_AUTH_TOKEN="$(openssl rand -hex 32)"
export HOST=127.0.0.1
export PORT=3000
npm run dev
```

O script `npm run dev` usa `tsx watch`.

## Produção

O fluxo recomendado é:

```text
Internet -> HTTPS/Cloudflare -> 127.0.0.1:3000 -> mcp-dev-agent
```

Compile antes de iniciar:

```bash
npm ci
npm run build
npm start
```

O template systemd está em `deploy/mcp-dev-agent.service`. Gere uma unidade configurada com `MCP_REPO_DIR`, `MCP_ENV_FILE`, `MCP_RUN_USER`, `MCP_NODE_BIN`, `MCP_PORT`, `MCP_PUBLIC_URL` e `MCP_DATA_DIR` usando `scripts/render-systemd-unit.sh`.

```bash
MCP_REPO_DIR=/root/repos/mcp-dev-lite \
MCP_ENV_FILE=/root/repos/mcp-dev/.env \
MCP_RUN_USER=root \
MCP_NODE_BIN=/root/.nvm/versions/node/v22.23.1/bin \
MCP_PORT=3001 \
MCP_PUBLIC_URL=https://mcp-lite.criaelo.com \
MCP_DATA_DIR=/root/repos/mcp-dev-lite/data \
scripts/render-systemd-unit.sh /tmp/mcp-dev-lite-agent.service
sudo install -m 0644 /tmp/mcp-dev-lite-agent.service /etc/systemd/system/mcp-dev-lite-agent.service
sudo systemctl daemon-reload
sudo systemctl restart mcp-dev-lite-agent.service
```

O guia de túnel está em [`DEPLOY-CLOUDFLARE.md`](./DEPLOY-CLOUDFLARE.md).

## Registro da publicação 1.5.4

A unidade `mcp-dev-lite-agent.service` reiniciou em **26/11/2026 às 19h16 CET (18h16 UTC)**. O painel abriu a janela da 1.5.4 com zero chamadas. A auditoria manteve as 1.609 chamadas da 1.5.3, usada como referência, e as 2.057 da 1.5.2. O expurgo removeu 2.024 registros da 1.5.1. A comparação por hash confirmou a integridade dos registros retidos.

Na origem, `/health` e o handshake autenticado confirmaram a 1.5.4. `tools/list` anunciou 18 ferramentas. Chamadas a `git_overview`, `read_files` e `read_command_output` confirmaram a consulta Git e a recuperação de uma seção parcial. O login respondeu `200` com `X-Robots-Tag: noindex`. No domínio público, o Cloudflare serviu seu próprio `robots.txt` e respondeu `403` à consulta automatizada ao login.

## Expurgo da auditoria local

A simulação usa os arquivos `audit.jsonl` e `audit.jsonl.1` definidos por
`MCP_AUDIT_LOG_PATH` ou `MCP_DATA_DIR`. Após o build, execute
`node scripts/preview-audit-retention.mjs 3` com a configuração da instância.
O relatório mostra as linhas e os bytes elegíveis por arquivo. O número inclui
a versão atual. Na 1.5.4, três versões correspondem a 1.5.4, 1.5.3 e 1.5.2.

Para aplicar a política aprovada, configure `MCP_AUDIT_RETAIN_VERSIONS` na
unidade **mcp-dev-lite-agent.service** com a quantidade escolhida (mínimo 2).
Use um override próprio da unidade quando o ambiente for compartilhado.
A configuração ausente mantém a rotação por tamanho existente. Com a retenção
ativa, o processo compacta cada JSONL por substituição atômica antes de aceitar
chamadas e carrega as versões retidas no painel. Reiniciar a mesma versão é
idempotente. O limite de tamanho da rotação continua valendo.

O expurgo remove eventos de ferramentas atribuíveis a versões conhecidas
anteriores ao corte. Linhas malformadas e versões desconhecidas são preservadas.
O escopo é a auditoria JSONL desta instância e seu painel. O journal do systemd,
os dados OAuth e os objetos e tags Git possuem ciclos de vida independentes.

## Health check

`GET /health` não exige autenticação.

Exemplo esperado:

```json
{
  "status": "ok",
  "version": "1.5.7"
}
```

Esse endpoint confirma que o processo HTTP está respondendo. Ele não enumera ferramentas nem valida execução de shell, escrita em disco, OAuth ou conectividade do túnel.

## Validação antes de publicar

Execute:

```bash
npm run typecheck
npm run lint
npm run format:check
npm test
npm run test:coverage
```

Depois valide:

```bash
curl http://127.0.0.1:3000/health
```

Por fim, faça um handshake MCP autenticado conforme o exemplo do README.

## Logs e Painel em Tempo Real (`/logs`)

O servidor disponibiliza uma interface web em `/logs`. Ao abrir a rota no navegador sem sessão, o servidor redireciona para `/logs/login`, onde o operador informa o mesmo valor de `MCP_AUTH_TOKEN`. A validação ocorre no servidor e a sessão é mantida por cookie `HttpOnly` de 24 horas, renovado enquanto o painel estiver aberto. O token não é armazenado no navegador. Também é possível autenticar chamadas técnicas com `Authorization: Bearer`. O cookie permite que o `EventSource` do painel mantenha o SSE sem expor o Bearer ao JavaScript. O painel possui cinco abas principais:
- **Contextos**: agrupamento por identificador de chat, estado da atividade das ferramentas, idade da última atividade, janela restante, tempo ocioso, sessões, chamadas e erros;
- **Conexões**: sessões MCP ativas, cliente conectado, IP, contadores de chamadas/erros e atividade em andamento;
- **Transações (Logs em Tempo Real)**: stream SSE (`/logs/stream`) e histórico (`/logs/api`) com filtros de busca, status, ferramenta, sessão e modal de detalhes completos da requisição/resposta.
- **Alertas**: watchdog configurável de inatividade com alerta sonoro e histórico de incidentes;
- **KPI's**: massa crítica, scorecards, comparação de versões e diagnóstico agregado em `/logs/kpis`.

O botão **Sair** envia `POST /logs/logout`, invalida a sessão em memória e redireciona para a tela de login.

No cartão **Jobs e polling**, a proporção de esperas de pelo menos 60 s usa somente consultas com configuração conhecida: valor explícito ou o padrão de 60 s quando o argumento foi omitido. Falhas e consultas de encerramento não se aplicam; registros sem evidência suficiente são desconhecidos. `longWaitPolls` e `longWaitPollPct` usam esse denominador, detalhado em `polling.wait`. A duração p50/p95 mede a resposta das consultas com configuração e tempo observados (não o intervalo entre consultas nem o tempo total do job). Uma resposta rápida pode ter uma espera configurada longa. A janela não recebe aprovação automática com base na duração de espera.

### Notas do candidato MCP Dev Lite 1.5.11

- Um contexto nomeado fica `executando` enquanto houver uma chamada admitida em voo. Após a última conclusão, inclusive com erro, fica `ativo` até 299.999 ms e `ocioso` a partir de 300.000 ms. Antes da primeira atividade, aparece como `sem_atividade`. Sessões, heartbeats, tráfego de protocolo e recusas antes do handler deixam o relógio do contexto como estava. O navegador atualiza os tempos localmente a partir do relógio recebido do servidor.
- O monitor protege em memória até 1.024 IDs nomeados por cinco minutos desde sua última conclusão admitida, com uma janela independente do buffer de transações. As chamadas em voo continuam visíveis, inclusive quando a janela está cheia. Se a janela lotar, a aba informa o total de conclusões sem proteção desde o início do processo. As vagas voltam a ficar disponíveis no vencimento. A presença de uma linha depois da janela depende do diagnóstico ainda disponível nas sessões e no histórico de transações. A retomada após reinício usa o histórico já disponível. **Arquivar** fica fora desta entrega.
- Nos KPIs, `callOutcomes` usa todas as chamadas concluídas registradas como denominador e separa falhas de ferramenta, recusas esperadas e chamadas atendidas. `commandResults` usa todas as chamadas a `start_command` e `run_command` e inclui uma categoria para chamadas sem resultado de processo. Em `polling`, falhas de consulta e recusas usam todos os polls. `jobResults` usa os polls atendidos, incluindo respostas sem resultado de processo identificável. Cada resposta de poll é uma observação e o mesmo job pode aparecer várias vezes. As chaves legadas continuam disponíveis com seus critérios originais.
- O painel abre em 1.5.11 e usa 1.5.10 como baseline. Sem eventos da versão nova, seus contadores começam em zero. O histórico retido mantém a versão original de cada evento. Ao reiniciar a mesma versão, os eventos já registrados recompõem os contadores.

### MCP Dev Lite 1.5.12

- O painel abre em 1.5.12, com 1.5.11 como baseline. Os KPIs operacionais mantêm suas fórmulas.
- `task-kpis` é um relatório local somente leitura para tarefas do piloto de catálogo com identificação explícita. Não muda o painel nem os KPIs legados por reserva. Consulte `docs/PILOTO-EXECUCAO.md` para os limites do relatório.

### MCP Dev Lite 1.5.13 — histórico por contexto

- A janela padrão dos KPIs é 1.5.13, com 1.5.12 como baseline. O histórico por contexto recupera chamadas admitidas de qualquer versão ainda presente nos segmentos lidos.

- Na aba **Contextos**, selecione um contexto nomeado para consultar suas últimas dez chamadas de ferramenta concluídas e as chamadas admitidas em andamento. A lista mostra horário, ferramenta, estado, resultado resumido e duração, sem argumentos, saídas ou detalhes de erro. O feed global de **Execucoes** continua separado e com os mesmos limites.
- Cinco minutos desde a última conclusão admitida mudam o estado para `ocioso`, mas não removem o histórico. Em memória, o histórico tem até 1.024 contextos e descarta o contexto com a conclusão mais antiga quando o limite é atingido e chega outro contexto mais recente. O painel indica cobertura parcial. Tráfego de um contexto já retido não ocupa vagas de outro. As sessões e chamadas em voo não dependem desse histórico.
- Ao reiniciar, o painel recompõe o histórico dos dois segmentos disponíveis na auditoria local (`audit.jsonl` e `.1`), na faixa já lida para hidratação. Não é um arquivo permanente: registros rotacionados fora desses segmentos ou expurgados pela política existente não podem ser recompostos. Os totais de uma linha recuperada podem refletir apenas as chamadas ainda observáveis, nunca uma contagem vitalícia.

### MCP Dev Lite 1.5.14 — arquivamento de contextos

- A janela padrão dos KPIs é 1.5.14, com 1.5.13 como referência.

- Na aba **Contextos**, use **Arquivar** na linha desejada. Para consultá-la ou reverter a ação, abra **Arquivados** e use **Restaurar**. Não se pode arquivar `sem_contexto` nem um contexto com chamada admitida em andamento.
- Arquivar só altera a visualização. Não encerra sessões, não bloqueia novas chamadas, não altera a aba **Execucoes** nem apaga a auditoria. Novas chamadas não removem a marca de arquivamento automaticamente. Se a auditoria já não contiver execuções retidas, o item arquivado continua consultável, mas restaurá-lo não recria o histórico.
- O estado contém apenas ID e horário de arquivamento em `context-archives.json`, no diretório de dados do servidor. Sobrevive ao reinício e tem limite de 1.024 contextos, sem expurgo automático. O armazenamento requer instância única em Linux com `/proc/self/fd` e um sistema de arquivos que suporte sincronização de diretórios. Se o armazenamento estiver indisponível, a aba continua exibindo a telemetria e suspende as ações de arquivamento até a leitura voltar a funcionar. Inclua esse arquivo no backup se existir; um runtime anterior não o utiliza.

Além disso, a aplicação escreve em stdout/stderr:

- inicialização e lista de ferramentas;
- registro de clientes OAuth;
- aprovações OAuth;
- falhas de autenticação;
- falhas de senha da tela de aprovação;
- eventos estruturados `[audit]` para cada execução de ferramenta validada.

Com systemd:

```bash
journalctl -u mcp-dev-agent -f
journalctl -u mcp-dev-agent --since today
```

A auditoria é persistida por padrão em `./data/audit.jsonl` e enviada ao stderr/journald. Configure `MCP_AUDIT_LOG_PATH` para escolher outro caminho ou use `false` para desativar a cópia em arquivo. Os registros são JSON Lines e têm redaction de campos/padrões sensíveis.

## Diagnóstico rápido

### Processo não inicia

Verifique:

```bash
node --version
npm run typecheck
npm run build
```

Confirme se `MCP_AUTH_TOKEN` está definido. Sem ele, a aplicação encerra intencionalmente no startup.

### `/health` não responde

```bash
ss -ltnp | grep 3000
systemctl status mcp-dev-agent
journalctl -u mcp-dev-agent -n 100 --no-pager
```

Confirme `HOST` e `PORT`.

### Cliente recebe 401

Verifique:

- presença do header `Authorization`;
- token correto;
- expiração do access token OAuth;
- logs `[auth] 401`;
- `PUBLIC_URL` compatível com a URL pública usada pelo cliente OAuth.

O servidor tolera `Bearer` duplicado no header para compatibilidade com conectores que adicionam o esquema automaticamente.

### Cliente recebe “Sessão inválida”

Faça um novo `initialize`. Isso ocorre quando:

- `Mcp-Session-Id` está ausente em uma chamada posterior;
- o processo reiniciou;
- a sessão foi encerrada;
- o request foi encaminhado para outra réplica sem estado compartilhado.

### `run_command` termina por timeout

A resposta apresenta `exit_code: timeout`. O servidor envia sinais ao grupo do processo para evitar descendentes órfãos.

Aumente `timeout_ms` apenas quando necessário; o máximo do schema é 600000 ms.

### `run_command` atinge limite de saída

A resposta apresenta `output_limit_exceeded: true`. Reduza a verbosidade do comando ou ajuste `MCP_COMMAND_MAX_BUFFER_BYTES` com cautela.

### Saída grande foi resumida

Procure `artifact_id` na resposta e use `read_command_output` até `has_more=false`.

### `read_image` rejeita arquivo

Verifique:

- formato PNG/JPEG/GIF/WebP;
- tamanho abaixo de `MCP_MAX_IMAGE_BYTES`;
- path correto;
- permissões do usuário do serviço.

## Estado OAuth

Arquivo:

```text
data/oauth-state.json
```

Ele é ignorado pelo Git e deve permanecer com permissão restrita.

Apagar esse arquivo e reiniciar o processo revoga na prática os clients/tokens persistidos e exige nova autorização.

Antes de qualquer backup desse arquivo, trate-o como segredo: ele contém credenciais OAuth ativas em formato recuperável pelo processo.

## Saídas temporárias

Saídas grandes são armazenadas em:

```text
${TMPDIR}/mcp-dev-agent-output
```

Os artefatos expiram após 24 horas. O servidor mantém até 250 arquivos e remove os mais antigos quando precisa abrir espaço. O diretório é privado ao usuário do processo.

## Reinício seguro

1. confira o `WorkingDirectory` da unidade Lite, as chamadas em andamento no painel e os processos no cgroup. Se houver processos filhos ativos, aguarde sua conclusão ou preserve-os antes de reiniciar.
2. rode typecheck/testes quando houver mudança de código;
3. reinicie o serviço;
4. valide `/health`;
5. valide uma conexão MCP;
6. espere que sessões MCP anteriores precisem ser reinicializadas.

Com systemd:

```bash
sudo systemctl restart mcp-dev-lite-agent.service
systemctl status mcp-dev-lite-agent.service --no-pager
```

## Checklist operacional

- [ ] processo roda como usuário de baixo privilégio;
- [ ] `HOST=127.0.0.1` quando houver proxy/túnel local;
- [ ] HTTPS público válido;
- [ ] `MCP_AUTH_TOKEN` forte e fora do repositório;
- [ ] `OAUTH_APPROVAL_PASSWORD` separado do token estático;
- [ ] `.env` e `data/oauth-state.json` com acesso restrito;
- [ ] typecheck e testes verdes;
- [ ] `/health` responde;
- [ ] handshake MCP funciona;
- [ ] logs do serviço estão acessíveis.
