# Recuperação de leitura de fills na Binance

Em 04/12/2026, uma BUY do slot 23 foi preenchida antes de a lista de trades
ficar consistente com os totais da ordem. O Postgres recusou a transação com
`COINOPS_LIVE_TRADE_SNAPSHOT_INCOMPLETE`. O reconciliador registrou o fill e o TP
no minuto seguinte, mas o alerta genérico de `ARM_ENTRY` manteve novas BUYs
bloqueadas.

- `/v1/trades` compara os fills com a ordem pelo ID, lado, símbolo, quantidade
  e nocional. Divergência nos totais permite uma confirmação, após 250 ms,
  dentro do orçamento de leitura. Identidade inválida ou trade duplicado falha
  fechado. A validação transacional do ledger continua obrigatória.
- Se a divergência persistir, o worker registra `COINOPS_LIVE_TRADE_SNAPSHOT_INCOMPLETE`
  com o endpoint e mantém as entradas protegidas pelo checkpoint de leitura.
  Uma recuperação exige reconciliação recente após a falha, dois snapshots
  financeiros consistentes sob lease, cobertura dos TPs, decisões e reservas
  concluídas e CAS do incidente exato.
- O alerta genérico já persistido só é elegível com a BUY original totalmente
  executada e reconciliada, um TP posterior da mesma operação e nenhuma BUY
  residente. O TP deve estar residente e comprovado ou executado na Binance,
  reconciliado e creditado no slot exato. O log original é a fonte da causa
  histórica.
- Em caso de dúvida, conservar o bloqueio do engine e confrontar o clientOrderId,
  a ordem e os trades da Binance com o ledger. Uma confirmação de leitura jamais
  repete submissão, cancelamento, trade, crédito ou criação de TP.

A evidência de retomada fica em `LIVE_RESUMED`, fonte `VERIFIED_READ_RECOVERY`,
com `recovery_proof=ORDER_TRADE_SNAPSHOT_SETTLED_TWICE` e o diagnóstico disponível.
Conferir o alerta resolvido, o incidente do Watchdog e o próximo checkpoint normal
do engine antes de encerrar.
