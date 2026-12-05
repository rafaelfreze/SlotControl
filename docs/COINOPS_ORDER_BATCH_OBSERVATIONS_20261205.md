# Observação de ordens em lote — protocolo 1

O endpoint autenticado `POST /v1/query-orders` é equivalente a leituras GET
Binance, não a uma operação financeira. Mantém o envelope HMAC/nonce e o
roteamento exato de operador, conta, engine, ambiente, símbolo e shard.

## Contrato e limites

- `orders` contém de 1 a 25 pares `clientOrderId`/`orderId` já reconhecidos.
- Todos os namespaces e IDs são validados antes do primeiro acesso Binance.
  Duplicatas, IDs inválidos e identidades estrangeiras são recusados.
- As consultas Binance permanecem seriais e exatas. Compartilha-se somente
  o offset do relógio na mesma requisição; não há cache de saldo, ordens ou fills.
- Cada item tem seu próprio `observed_at`. Não é um snapshot atômico da Binance.
- O lote interrompe antes de iniciar outra leitura após 20 segundos; cada GET
  conserva seu timeout de 8 segundos. Não retorna prefixo parcial em erro.
- Rate limit 429/418/-1003 cede imediatamente. Timeout, 503 e lote incompleto
  são checkpoints de leitura. O cliente não repete o lote inteiro no mesmo
  ciclo, evitando amplificar peso com um prefixo já lido.
- Ausência continua `null`, nunca cancelamento/zero fill comprovado. O lote
  não retorna trades e não autoriza criação, cancelamento ou crédito.

## Integração da reconciliação

A resposta fresca de `/v1/state` anuncia `order_batch_observation_protocol=1`.
Sem esse marcador, a reconciliação mantém as leituras individuais anteriores.
Os motores de 50/100 slots conservam seu protocolo coerente de ordem/fills;
esta otimização do caminho normal limita-se aos motores de até 25 slots.

Somente ordens residentes `NEW`, reconhecidas, com quantidades e valor
executados iguais a zero entram no lote. Uma invocação usa seu próprio lote
imutável, sem compartilhar entre engines ou execuções. A observação só evita
uma leitura individual quando todos os critérios existentes de ordem própria
inalterada forem verdadeiros e o item tiver até 30 segundos. Ordem alterada,
fill, parcial, ausência ou observação vencida segue a consulta canônica fresca.

Nenhum contexto do lote é passado aos demais chamadores de reconciliação:
criação, cancelamento, proteção, créditos e decisões seguintes mantêm suas
verificações frescas e guards anteriores. OPEN, TP, NEXT BUY, capital, gains,
prioridade, spacing, regras de preço, leases e CAS não mudam.

## Economia e limites da evidência

Um lote de N ordens estáveis substitui N chamadas Vercel→executor por uma.
Os N GETs de ordem Binance permanecem. No transporte simulado de 25 ordens,
o relógio Binance passa de 25 GETs para 1: 50→26 requisições Binance totais,
com peso teórico 125→101 nessa observação. Isto não é economia financeira
medida; fills e respostas ambíguas continuam exigindo leituras adicionais.

O benefício real depende da proporção de residentes estáveis. Não permite
reduzir headroom, frequência de trading ou controles de admissão.

## Validação e publicação

Fixtures isoladas cobrem lote completo, ausência, fill concorrente, duplicata,
cross-account/engine/symbol/shard, serialização, deadline, timeout, 429 e 503.
Os testes web exercitam as funções reais de seleção e reconciliação, com I/O
simulado, incluindo fallback de runtime antigo, observação vencida e engines
irmãos. Nenhuma ordem REAL é enviada ou cancelada.

Publicar primeiro o runtime comum sequencialmente em todos os shards ativos;
validar fingerprint, health e paridade pelo runbook oficial. Depois publicar
a web e revalidar certificação de admissão correspondente. Durante rollout,
shard sem protocolo usa o caminho anterior. Rollback web volta às leituras
individuais; rollback nativo exige retirar a web ou comprovar que o estado
anuncia ausência de protocolo antes de novas invocações.
