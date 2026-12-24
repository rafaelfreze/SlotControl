# Pool de níveis futuros guardados por meta — 24/12/2026

## Decisão e limites

`UNCOMMITTED_LEVEL_POOL_V1` permite que os slots elegíveis continuem usando, em ordem descendente, os níveis futuros existentes ainda sem compromisso. O preço prospectivo é independente da identidade física, do capital e do histórico do slot. Um slot que atingiu sua meta continua `CLOSED` e guardado; pode ceder seu nível prospectivo e receber um nível inferior da mesma permutação. Isso não transfere saldo, gain, meta ou operação para o destinatário.

O pool preserva spacing e gain configurados, regras acumulativas e suas exceções, PRIMARY/RESERVE e prioridade canônica. Não cria níveis pelo ticker, não reancora a escada, não reduz o capital e não renumera slots. OPEN, partial, BUY com fill, TP e qualquer nível comprometido ficam fora da permutação. Dado incompleto ou ausência de prova não significa nível livre.

Somente a alocação oficial sob lease, snapshot e CAS pode alterar `target_buy_price` e `entry_reference_price`. `goalHeld: true` identifica o proprietário que permanece `CLOSED`; seu rank pode continuar `null`. Seu saldo e `operation_sequence` permanecem inalterados. BUY residente afetada exige cancelamento próprio `ONLY_NEW`, confirmação exata e zero fill; fill concorrente vence e impede a permutação. Não usar cancelamento manual, atualização avulsa do ledger ou bypass de RLS para aplicar a política.

## Próxima competência

A virada atualiza elegibilidade e prioridade pela política de meta vigente. O slot que voltar a ser elegível usa seu nível prospectivo restaurado/atribuído, sujeito ao planejamento e aos guardas normais. Não se busca de volta o preço do fill histórico, não se reescreve ordem antiga e não se reancora pelo ticker. A troca continua uma permutação de níveis comprovados; parâmetros e operações anteriores conservam seu significado.

## Contrato persistido e proveniência

O run que efetivamente adotar a política grava `config_snapshot.entry_level_pool_policy = UNCOMMITTED_LEVEL_POOL_V1`. O checkpoint `entry_priority_checkpoint` mantém `policy = MONTHLY_GAINS_V1`, `level_pool_policy`, `plan_id`, `period`, `committed_at` e `assignments`.

Cada atribuição exporta `id`, `slotNumber`, `previousPrice`, `price`, `rank`, `sourceId`, `sourceOrigin` e, quando aplicável, `goalHeld`. `sourceId` identifica o dono anterior do nível, cujo `previousPrice` deve corresponder ao novo `price`. O conjunto é uma permutação: sem fonte duplicada, nível criado ou nível perdido. `entry_price_sources` mantém `run_id`, `engine_id`, `slot_id`, `source_slot_id`, `price`, `source_origin`, `plan_id` e `goal_held_level`, conforme persistidos pelo contrato oficial. Identidade/proveniência do preço não transfere ownership de uma ordem.

Ausência do marcador em snapshots antigos mantém a política anterior; não é adoção retroativa nem evidência de erro. Instalação de código ou migration não comprova que uma alocação já ocorreu. Snapshot histórico e evento imutável não são reescritos para preencher campos novos.

## Relatórios v35

JSON e `LIVE_EXECUTION.csv` expõem política, checkpoint e fontes. SLOT diferencia `prospective_entry_price`, `prospective_reference_price`, `prospective_price_basis`, `allocation_goal_held`, `allocation_role` e `prospective_level_source`. O papel `GOAL_HELD_PARKED` descreve a atribuição persistida; não certifica elegibilidade atual. Os preços de ORDER/FILL e operação histórica continuam sendo os preços efetivamente registrados, separados da referência futura do CLOSED.

`UNCOMMITTED_LEVEL_POOL_PROVENANCE` verifica exclusivamente a integridade da permutação no checkpoint persistido. PASS não certifica saldo, metas, proteção de TP, estado atual Binance, capacidade ou autorização de entrada. Checkpoint adotado sem prova completa é WARNING; permutação comprovadamente divergente é FAIL. Snapshots sem adoção não recebem PASS sintético. Exportar é somente leitura e nunca executa reconciliação com escrita.

Consumidores visuais devem mostrar separadamente a última entrada executada e a próxima referência prospectiva. Reutilizar o fill histórico como se fosse preço futuro de um CLOSED doador produz informação incorreta, mesmo que a ordem histórica esteja correta.
