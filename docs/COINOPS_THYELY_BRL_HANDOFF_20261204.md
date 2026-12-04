# Encerramento de Thyely BTC/BRL e SOL/BRL

O proprietário assume a venda manual dos ativos dos dois ciclos BRL. Os três
motores USDT continuam operacionais na mesma conta. `OFFBOARDED` preserva o
ledger, as posições e o histórico até a entrega e encerra o acompanhamento
CoinOps. Os TPs existentes continuam na Binance sob gestão do proprietário.

A migration restringe o caminho existente de handoff aos dois motores e ciclos
BRL autorizados no Executor 01. Ela exige os dois bloqueios de entrada, uma
reconciliação recente, lease disponível, inventário completo e zero BUY ou
dispatch pendente. Se a pausa ainda estiver assentando, os dois bloqueios
persistidos e essas provas são obrigatórios para a transferência.

`node --experimental-strip-types tools/operations/execute-engine-handoffs.mjs --offboard-thyely-brl`
usa o Supabase de produção explicitamente e o executor fixo. O procedimento
registra o snapshot e adquire os dois leases, confronta o ledger com a Binance,
bloqueia as escritas dos dois engines no registro e confirma novamente a
cobertura dos TPs. O commit é atômico para o par e preserva a conta ativa.

Após resultado incerto, verificar as linhas de `coinops.engine_handoffs`,
o status dos dois ciclos e o registro nativo antes de tentar de novo.
Liberar novas estratégias somente pelo fluxo regular de admissão e após
conferir o saldo efetivo e as ordens antigas sob gestão do proprietário.

Depois da confirmação de que as ordens antigas já saíram da Binance, o
preview exclui a reserva dos motores desligados do cálculo de saldo para um
novo motor. A prova combina handoff confirmado, cap e escopo correspondentes,
ausência de ciclo operacional e ausência de ordens do namespace antigo.
O inventário completo ainda vincula a confirmação do preview, e o teto nativo
continua incluindo os registros históricos.
