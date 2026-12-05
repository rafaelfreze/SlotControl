# CoinOps LIVE — leitura consolidada do ledger

A função `coinops.read_live_ledger_snapshot` entrega, em um `GET`, os slots, suas contas e as primeiras 500 ordens do ciclo. A consulta lê um único snapshot do Postgres, com a mesma seleção e ordenação das três consultas anteriores. O tamanho máximo do conjunto físico continua validado no reconciliador. Um lote cheio de ordens exige a continuação paginada e a validação de IDs únicos.

Cada ponto de leitura do reconciliador continua pedindo dados novos. As provas da Binance, o lease, a autorização, os saldos e as condições de envio mantêm suas leituras e verificações próprias. Uma falha transitória descarta toda a leitura antes da segunda tentativa limitada. Erros de permissão ou identidade continuam bloqueando o fluxo afetado.

## Publicação e reversão

1. Aplicar a migration aditiva no projeto OnPlay Platform `otdfpmsegjxpqrzisfmi`, schema `coinops`, antes da publicação web. Confirmar `SECURITY INVOKER`, execução exclusiva de `service_role` e paridade com as leituras REST antigas por comparação somente leitura.
2. Publicar pelo Git e observar a reconciliação normal dos motores, sem disparar o cron manualmente. Conferir erros `ledger/run_snapshot`, progresso do Watchdog e o novo GET em Vercel Observability.
3. Para reverter o consumidor, promover a publicação web anterior. Ela continua compatível com o banco, pois a migration não altera dados, tabelas ou permissões existentes. Conservar a função durante o rollback para atender invocações da versão nova ainda em andamento.

## Medição

Comparar janelas de mesma duração com a mesma frota LIVE em Vercel External APIs. Somar as rotas REST antigas e o novo RPC, incluindo páginas adicionais. Conferir eventos de observabilidade, invocações, latência, CPU ativa e memória provisionada na mesma janela. Separar a contagem de chamadas da fatura. O teste isolado confirma três chamadas para uma no primeiro lote, enquanto custos e duração dependem da carga e do tempo de instância da Vercel.

## Renovação do vínculo com o executor

`coinops.read_executor_engine_binding` consolida os quatro GETs de operador, conta, motor e shard em um GET autorizado para o mesmo escopo. O consumidor conserva as verificações de ownership, IP, configuração e validade do vínculo. A chamada não carrega credenciais, posições, ordens ou saldos. Os GETs de estado e despacho na Binance mantêm suas fronteiras.

Aplicar a migration aditiva antes da web e comparar os vínculos dos motores ativos, em leitura, com as quatro consultas anteriores. Os erros de leitura seguem o diagnóstico `executor_binding/snapshot` e a política existente de tentativas limitadas. Se for necessário reverter, promover a web anterior com a função ainda disponível para invocações em andamento. Os executores não precisam de publicação para consumir a mudança.
