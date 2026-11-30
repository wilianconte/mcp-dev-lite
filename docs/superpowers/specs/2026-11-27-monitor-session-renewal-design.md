# Renovação da sessão do painel

## Intenção

Evitar que o painel `/logs` deslogue durante uma aba aberta, mantendo a
sessão por pelo menos 24 horas e renovando-a enquanto o navegador continuar
usando o painel.

## Escopo

- A sessão do painel terá TTL deslizante de 24 horas.
- O cookie `mcp_monitor_session` receberá `Max-Age` de 24 horas.
- Requisições autenticadas ao painel renovarão a expiração do registro e
  reemitirão o cookie com a nova validade.
- A página do painel fará um heartbeat autenticado a cada 12 horas. O
  heartbeat será uma rota leve que passa pelo mesmo middleware de autenticação
  e permite ao servidor reemitir o cookie.
- Um heartbeat com 401 encerrará o stream e redirecionará ao login com o
  aviso de sessão expirada, seguindo o comportamento atual das consultas de
  KPI.
- Logout continuará removendo a sessão imediatamente.

## Fora do escopo

- Persistir sessões entre reinícios do processo.
- Alterar tokens OAuth ou sessões MCP de `/mcp`.
- Criar uma sessão sem atividade indefinidamente.

## Abordagens consideradas

1. Apenas aumentar o TTL para 24 horas. É a menor mudança, mas uma aba aberta
   sem requisições ainda pode perder a sessão ao atingir o limite.
2. Aumentar o TTL e adicionar heartbeat periódico da aba. Esta é a abordagem
   escolhida porque cobre abas abertas e ociosas, mantém a expiração deslizante
   e usa o armazenamento em memória já existente.
3. Persistir sessões por vários dias. Aumentaria a janela de exposição e
   exigiria armazenamento e revogação adicionais sem resolver melhor o caso
   imediato.

## Decisão

Implementar a abordagem 2. O heartbeat usará intervalo de 12 horas para
renovar a sessão antes do limite de 24 horas e terá tratamento explícito para
401 e falhas transitórias de rede. A alteração terá testes de integração para
`Max-Age`, renovação autenticada, rota sem cookie e logout.

## Validação

Executar `npm run typecheck`, `npm run lint`, `npm test` e `git diff --check`.
