# Identificação e acompanhamento de contextos

## Intenção

Distinguir chats simultâneos que usam o mesmo servidor MCP e acompanhar o
estado de cada chat mesmo quando ele reconecta e recebe uma nova sessão MCP.

## Decisão

- Cada `initialize` deve trazer um identificador opaco de contexto.
- O transporte principal será `params._meta["com.criaelo/mcp-context-id"]`.
- O servidor aceitará `X-MCP-Context-ID` como fallback para clientes que não
  enviem `_meta`.
- O contexto será associado à sessão MCP e herdado pelas chamadas seguintes.
- IDs ausentes ou inválidos no `initialize` serão rejeitados com erro 400.
- O ID servirá somente para correlação e não substituirá autenticação.
- O identificador será validado por tamanho e caracteres e não conterá título,
  prompt ou conteúdo do chat.

## Dashboard

Adicionar a aba Contextos. Cada linha mostrará contexto, cliente, status,
última atividade, sessões associadas, chamadas em andamento, total de chamadas,
erros e última ferramenta. As abas de sessões e transações exibirão o contexto
e permitirão filtrar por ele.

Estados agregados:

- `executando` quando alguma chamada está em andamento
- `ativo` quando há sessão ativa e atividade recente
- `ocioso` quando há sessão ativa sem atividade recente
- `encerrado` quando não há sessão ativa
- `sem_contexto` somente para histórico legado sem identificador

## Compatibilidade e migração

Clientes MCP existentes sem o identificador deixarão de iniciar novas sessões
quando a versão for publicada. O teste de integração e o cliente de referência
devem enviar o ID no `initialize`. O histórico anterior continuará legível e
será agrupado em `sem_contexto`.

## Fora do escopo

- Autorizar ou bloquear operações com base no ID.
- Inferir o chat por IP, User-Agent, título ou conteúdo.
- Alterar os denominadores dos KPIs existentes.
