# CoinOps: transporte e coordenação incremental V6

## Estado operacional

A autoridade LIVE continua exclusivamente no control plane existente da Vercel.
O candidato em `apps/live-coordinator` não possui adaptador financeiro de
Production nem autorização para assumir a frota. Não desabilitar o cron LIVE
para executar um teste de fixture. O serviço nativo dos executores, seus cofres,
leases, journals e configuração privada permanecem independentes do candidato.

O handler canônico usa Request/Response nativos e aceita uma partição interna
opcional por executor. As rotas HTTP existentes não recebem essa opção do
cliente e mantêm a descoberta de todos os shards. A partição limita somente o
trabalho; saldo, exposição e orçamento Binance por conta continuam globais.
Descoberta com identidade de outro shard é rejeitada antes da reconciliação.

## Ledger: protocolos de transporte 3 e 4

`coinops.read_live_ledger_snapshot_compact_v3` é GET, STABLE e SECURITY INVOKER,
com search_path vazio e EXECUTE exclusivo de service_role. Não modifica rows,
snapshots históricos, índices, políticas RLS ou regras da estratégia.

Além do dicionário de configurações V2, a página compartilha duas estruturas
repetidas: pares de `entry_price_sources` e elementos ordenados de
`entry_priority_checkpoint.assignments`. A comparação textual exata impede
fusão por hash ou por representação numérica. Objetos heterogêneos, peças
maiores que 100 e peças pouco repetidas ficam inline. O pacote mantém a primeira
página de 500 ordens e as mesmas continuações autoritativas existentes.

O decoder restaura todas as propriedades antes de validar topologia, ownership,
financeiro ou estratégia. Referências inválidas, versões desconhecidas e
conflitos de caminhos falham fechados. Cada ordem e cada elemento repetido
recuperam objetos independentes. Não há cache de ledger, saldo ou ordem.
Os relatórios financeiros conservam sua semântica e os campos reconstruídos;
uma alteração de transporte não reescreve snapshots nem metas históricas.

Rollback: publicar o leitor V2 anterior. Manter o RPC V2 e a função V3 aditiva;
não reverter dados nem apagar histórico.

### Validação fresca do dicionário (V4)

O medidor por invocação identificou reenvio relevante de configurações iguais
entre etapas da mesma reconciliação. O leitor V4 sempre consulta novamente as
ordens, slots e contas no PostgreSQL. Calcula SHA-256 sobre a representação
canônica exata do dicionário completo e seu namespace run/tenant/engine, no
mesmo snapshot MVCC. A prova inclui ordem dos elementos, escala decimal e a
distinção entre SQL NULL e JSON null.

Somente se o SHA atual corresponder ao enviado pelo cliente o RPC omite as três
arrays de configurações. As linhas financeiras, status, quantidade, taxas,
saldos, posições, paginação e ownership nunca são omitidos ou reutilizados.
A leitura inicial e qualquer alteração do dicionário retornam o corpo completo.
O protocolo continua GET, STABLE, INVOKER e service-only; não há cache no banco.

O contexto AsyncLocalStorage nasce após claim e validação do run no reconciliador
canônico. Conserva no máximo um dicionário privado, clonado e congelado; desaparece
em finally. Reconciliações concorrentes, outro engine, retry de um novo ciclo e
sucessor de run não compartilham esse contexto. A resposta omitida exige escopo,
SHA enviado, SHA persistido somente em memória e nova prova do servidor exatos.
Ausência de contexto/prova, referências inválidas e corpo conflitante falham
fechados. Não há fallback para um dicionário anterior se a resposta for inválida.

Auditoria e recuperação fora desse contexto recebem sempre o pacote completo.
Elas não precisam de cache para continuar funcionando. Cada ordem decodificada
retorna objetos independentes e passa pelos mesmos guardas financeiros existentes.
Rollback do transporte V4 é o leitor V3, sem modificar dados nem remover funções.

## Atribuição de payload

A auditoria técnica existente recebe `data_io` opcional. O fetch contabiliza
bytes do corpo já decodificado, em fluxo, somente para o project ref oficial e
schema coinops dentro de uma invocação autenticada. Não persiste URL, parâmetros,
IDs, cabeçalhos, conteúdo, credenciais ou saldo. O fechamento registra respostas
incompletas; desconhecido não vira zero. A mesma gravação de auditoria inclui os
totais, sem nova requisição por chamada ou timer.

`decoded_payload_bytes` mede payload consumido pela aplicação, não egress
comprimido faturado. Logs do gateway e contagem de requests não permitem ratear
faturas por bytes. Não multiplicar a participação de requests pelo custo total
do projeto compartilhado. Usar os novos dados para identificar categorias e
comparar janelas completas de releases, respeitando atraso de contabilização.

## Agendamentos

Permanecem: LIVE, Watchdog, capacidade e push por minuto; monitor completo a
cada seis horas; saúde informativa diária. Nenhuma frequência financeira foi
reduzida. Os agendamentos legados `market-regime` e `exchange-reconciliation`
foram removidos após comprovar ausência de engines SHADOW ativos. Suas rotas
autenticadas e todos os dados históricos continuam preservados. Reativar SHADOW
exigirá tarefa própria, consumidor explícito e avaliação de frequência/custo.

## Gates para uma futura transferência LIVE

O controle de sobreposição local, os testes de geração simulada e um bundle
compilado não certificam liderança distribuída. Antes de habilitar o candidato:

1. Provisionar credencial de dados restrita a CoinOps, com grants e isolamento
   testados, sem copiar a service_role ampla do projeto compartilhado.
2. Implementar autoridade compartilhada e geração persistida, respeitada pelos
   caminhos Vercel, Node, Watchdog, recuperação e controles administrativos.
3. Fazer o executor nativo rejeitar escritores cercados no limite do POST,
   inclusive comandos atrasados após expiração de lease. Uma consulta antes
   do POST não resolve a janela de corrida por si só.
4. Certificar handoff/drain/rollback, PostgreSQL real descartável concorrente,
   rede/reconexão, recuperação de POST ambíguo e pico conjunto com executores.
5. Transferir uma partição de cada vez com prova fresca, sem dois laços LIVE.
   Só então retirar o agendamento correspondente e validar a supervisão externa.

Streams privados Binance podem sinalizar trabalho para uma fila coalescida;
não substituem ownership, reconciliação, filtros, saldo fresco nem prova de
ausência de ordem. O candidato desta release não abre streams privados e não
altera a frequência da reconciliação.

## Validação reproduzível sem rede financeira

```powershell
cd apps/web
node --experimental-strip-types --test lib/execution/compact-ledger-v3.test.ts lib/execution/live-ledger-read.test.ts lib/execution/live-read-recovery-server.test.ts lib/execution/live-cron-partition.test.ts
cd ../..
node --experimental-strip-types --test tools/testing/live-ledger-snapshot-v3.test.mjs tools/testing/data-io-audit-sql.test.mjs
node --experimental-strip-types --test tools/testing/live-ledger-snapshot-v4.test.mjs
cd apps/web
node --experimental-strip-types --test lib/execution/live-ledger-dictionary-scope.test.ts
cd ../..
node --experimental-strip-types --test tools/testing/hundred-fills-reconciliation.test.mjs
cd apps/live-coordinator
npm.cmd test
```

Testes SQL usam somente PGlite descartável e transporte Binance simulado.
Métricas privadas, planos Production, datasets, bundles e relatórios financeiros
ficam fora do Git. Encerrar apenas os recursos transitórios próprios conforme V7.
