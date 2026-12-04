# Arquitetura

## Objetivo

O `mcp-dev-agent` é um servidor MCP executado dentro de uma VM de desenvolvimento. Ele permite que um cliente MCP autorizado execute comandos, manipule arquivos e leia artefatos visuais diretamente nessa VM.

O servidor é agnóstico em relação ao nome do conector e à integração que o consome. Cada consumidor define sua identidade de apresentação e, quando suportado, seu identificador de contexto. Esse identificador não substitui a autenticação OAuth nem constitui autorização por tarefa. Fluxos e políticas específicos de uma integração devem ser tratados fora do núcleo genérico; exemplos não impõem um cliente obrigatório.

A aplicação privilegia autonomia do agente. Não existe sandbox de comandos nem restrição de diretórios no código atual; os limites efetivos são as permissões do usuário do sistema operacional que executa o processo.

## Componentes

```text
Cliente MCP
  |  HTTPS
  |  Authorization: Bearer <token>
  v
Cloudflare Tunnel / reverse proxy
  |
  |  HTTP em loopback
  v
Express (src/server.ts)
  |-- endpoints OAuth
  |-- /mcp (Streamable HTTP)
  |-- /logs/login, /logs, /logs/api, /logs/stream (src/server.ts + src/monitor.ts)
  |-- /health
  |
  +--> DevAgentOAuthProvider (src/oauth.ts)
  |      |-- clients e tokens persistidos
  |      `-- aprovações e authorization codes em memória
  |
  `--> McpServer (com instructions de decisão das ferramentas)
         `--> tools[] (src/tools.ts)
                |-- shell síncrono (run_command) e assíncrono em background (start_command / poll_command)
                |-- busca nativa com ripgrep (search_code, find_files)
                |-- leitura/edição unitária e em lote (read_file, read_files, edit_file, multi_edit_file)
                |-- leitura de imagem (read_image)
                `-- armazenamento temporário de saídas grandes
                       `--> src/output-store.ts
```

## Módulos

### `src/server.ts`

Responsável por:

- inicialização do Express;
- registro dos endpoints OAuth fornecidos pelo SDK MCP;
- autenticação do endpoint `/mcp`;
- criação e gerenciamento das sessões Streamable HTTP;
- registro das ferramentas MCP e instruções (`instructions`) de orientação ao modelo;
- login server-side em `/logs/login` com cookie administrativo temporário e rotas de monitoramento autenticadas (`/logs`, `/logs/api`, `/logs/kpis`, `/logs/stream`);
- endpoint `/health`.

Cada sessão MCP recebe uma instância de `McpServer`. Os transportes ativos são indexados pelo header `Mcp-Session-Id` em um `Map` em memória.

### `src/oauth.ts`

Implementa um provider OAuth 2.1 self-hosted com:

- Dynamic Client Registration;
- authorization code;
- PKCE validado pelo handler do SDK MCP;
- refresh token com rotação;
- revogação de tokens;
- tela local de aprovação protegida por senha.

Estado persistente:

- clients registrados;
- access tokens;
- refresh tokens.

Estado somente em memória:

- autorizações pendentes;
- authorization codes;
- contador de falhas de senha por IP.

### `src/tools.ts`

Define o catálogo de 18 ferramentas, seus schemas Zod e os módulos internos de cache *zero-stale* e governança de jobs. Os handlers retornam `CallToolResult`, permitindo resultados textuais e multimodais.

Os grupos principais são:

- execução de shell síncrono (`run_command`, `read_command_output`) e assíncrono em background (`start_command`, `poll_command`), com coalescência (re-attach) de jobs idênticos em execução, auto-promoção de invocações síncronas longas de subagentes CLI (`agy --print`) para background job, fallback para job único recém-concluído ainda não consultado e limpeza automática de watchers órfãos (`gh run watch` / `gh pr checks --watch`);
- busca nativa de código e de arquivos via `ripgrep` (`search_code`, `find_files`), com poda de worktrees, fallback `--no-ignore-vcs` e auto-detecção de colchetes literais;
- verificação de existência/metadados (`stat_path`) e leitura/escrita de filesystem unitária e em lote (`read_file`, `read_files`, `write_file`, `edit_file`, `multi_edit_file`, `list_directory`, `move_file`, `make_directory`, `delete_path`), com normalização em 6 estágios em edições (incluindo sub-frases com prefixo `- `, marcadores de lista e formatação inline Markdown) e ranking estrito pós-ordenação de sugestões `ENOENT`;
- leitura de screenshots como `ImageContent` MCP (`read_image`);
- **Caches Internos Zero-Stale (`v1.4.9+`)**:
  1. `WorktreeDirectoryIndexCache`: cache em memória das listagens de diretórios pai (como `/root/repos/work`), validado a cada acesso via `statSync(dirPath).mtimeMs` (`~0.04ms`), eliminando varreduras repetidas de `readdirSync` e `sort` sem qualquer risco de dado defasado;
  2. `FileContentPaginationLruCache`: cache LRU (máx. 16 arquivos / 512 KiB) de arquivos recém-lidos com líneas pré-indexadas para paginação `offset`/`limit`, validado contra `(stat.mtimeMs, stat.size)` em cada leitura e invalidado explicitamente em `write_file`, `edit_file`, `multi_edit_file`, `move_file` e `delete_path`.

### `src/monitor.ts`

Mantém o rastreamento em tempo real das sessões MCP, transações (`tools/call`), contextos de chat, alertas de inatividade e motor de KPI's qualitativos (`/logs/kpis`), hidratando o histórico inicial a partir da cauda (últimos 25 MiB, incluindo `audit.jsonl.1` rotacionado) do arquivo JSONL de auditoria (`data/audit.jsonl`) e transmitindo atualizações ao vivo via Server-Sent Events (`/logs/stream`) para o painel web em `/logs`. O snapshot informa `history.hydrationStatus` e `hydratedAuditEntries`, agrupa registros sem identificador em `sem_contexto` e os eventos distinguem sucesso, erro de ferramenta, saída de comando não zero, timeout, limite de saída e cancelamento. Inclui o `KpiWindowComputationCache`, que memoriza as métricas computadas por janela (`v1.4.3`..`v1.5.5`) indexadas pelo contador monotônico `kpiMutationSeq`.

### `src/output-store.ts`

Armazena a saída que a ferramenta preparou antes de reduzi-la à prévia textual. Em `read_files`, o artefato contém as seções na ordem solicitada, com as respectivas faixas de leitura.

Características atuais:

- diretório: `${TMPDIR}/mcp-dev-agent-output`;
- arquivos com permissão `0600`;
- diretório com permissão `0700`;
- validade de até 24 horas
- máximo de 250 artefatos
- identificação por UUID.

## Fluxo de autenticação

### Token estático

1. Cliente envia `Authorization: Bearer <MCP_AUTH_TOKEN>`.
2. `checkAuth` normaliza o header.
3. Se o token coincidir com `MCP_AUTH_TOKEN`, a chamada é aceita.

Esse fluxo é usado principalmente por integrações que suportam Bearer token direto.

### OAuth

1. Cliente descobre metadata em `/.well-known/*`.
2. Cliente é registrado via DCR.
3. O fluxo de autorização abre a tela de aprovação.
4. O usuário informa `OAUTH_APPROVAL_PASSWORD`.
5. É emitido um authorization code de uso único.
6. O endpoint de token valida PKCE por meio do SDK MCP.
7. São emitidos access token e refresh token.
8. Chamadas futuras ao `/mcp` usam o access token.

TTL atuais:

- access token: 2 horas;
- refresh token: 30 dias;
- authorization code: 10 minutos;
- autorização pendente: 10 minutos.

## Fluxo de uma sessão MCP

1. O cliente chama `POST /mcp` com um request `initialize` sem `Mcp-Session-Id`.
2. O servidor cria um `StreamableHTTPServerTransport`.
3. O SDK gera um UUID para a sessão.
4. O transporte é guardado em memória.
5. O cliente reenvia `Mcp-Session-Id` nas chamadas posteriores.
6. `GET /mcp` atende o canal de eventos; `DELETE /mcp` encerra a sessão.
7. No fechamento do transporte, a sessão é removida do `Map`.

### Consequência arquitetural

Sessões são locais ao processo. Reiniciar o processo encerra todas as sessões e, sem afinidade de sessão ou armazenamento compartilhado, múltiplas réplicas não podem atender a mesma sessão de forma intercambiável.

## Fluxo de execução de comando

```text
run_command
  |
  +--> spawn /bin/bash -c <command>
  |      |-- cwd configurável
  |      |-- timeout máximo de 10 min
  |      `-- grupo de processos próprio
  |
  +--> captura stdout/stderr
  |
  +--> se timeout ou limite de buffer:
  |      `-- SIGTERM e depois SIGKILL no grupo
  |
  `--> resultado
         |-- até ~30k chars: resposta direta
         `-- acima disso:
                |-- preview início + fim
                `-- conteúdo completo no output-store
```

## Fluxo de screenshot

```text
Projeto / Playwright / navegador
  |
  `--> arquivo PNG/JPEG/GIF/WebP
          |
          `--> read_image
                 |-- valida tipo e tamanho
                 |-- calcula SHA-256
                 `-- retorna ImageContent MCP nativo
```

Esse fluxo evita transportar base64 como texto de shell e preserva a semântica multimodal para o cliente/modelo.

## Persistência e ciclo de vida

| Dado | Local | Persistente após restart? |
|---|---|---|
| Clients OAuth | `data/oauth-state.json` | Sim |
| Access tokens OAuth | `data/oauth-state.json` | Sim |
| Refresh tokens OAuth | `data/oauth-state.json` | Sim |
| Authorization codes | memória | Não |
| Autorizações pendentes | memória | Não |
| Sessões MCP | memória | Não |
| Saídas grandes | diretório temporário | Pode sobreviver ao processo, mas expira por TTL |
| Auditoria | `data/audit.jsonl` e stderr/journald por padrão, com `MCP_AUDIT_LOG_PATH` opcional | Conforme retenção do coletor/arquivo |

## Limites arquiteturais atuais

- Um único processo mantém todo o estado de sessão MCP.
- Não existe fila nem controle de concorrência por ferramenta.
- Não existe sandbox ou allowlist de comandos.
- Não existe restrição de path.
- A auditoria de `tools/call` é local ao processo e não possui backend central próprio.
- O armazenamento OAuth é local ao filesystem e não serve como backend compartilhado para múltiplas réplicas.
- O Express usa `trust proxy=loopback` por padrão, adequado ao cloudflared local; deployments com outra topologia devem ajustar `MCP_TRUST_PROXY`.

Consulte [`SEGURANCA.md`](./SEGURANCA.md) para o impacto e os controles recomendados.
