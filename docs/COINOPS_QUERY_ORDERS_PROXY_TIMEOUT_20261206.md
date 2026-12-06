# Prazo do proxy para leitura de ordens em lote

## Incidente comprovado

Em 06/12/2026, o Nginx do Executor 01 retornou 504 em `/v1/query-orders`
às 12:59:01 UTC, por `upstream timed out while reading response header`.
O executor concluiu a mesma requisição como `200 READ_ONLY` às
12:59:10.887 UTC, com duração de 24.053 ms. O reconciliador recuperou a
leitura no ciclo seguinte; nenhuma ordem financeira foi repetida.

A rota herdava o prazo genérico de 15s. Entretanto, o lote serial permite
iniciar observações durante 20s, com até 8s no último GET, e o cliente
autenticado já espera 35s. O proxy interrompia uma leitura ainda válida.

## Correção e limites

Os dois modelos Nginx têm uma localização **exata** para `/v1/query-orders`
com `proxy_read_timeout 35s`. Criação/cancelamento conservam 15s;
credenciais conservam os 35s anteriores. As demais observações revisadas
seguem a tabela abaixo; rotas não listadas conservam o prazo genérico. Não há
mudança em HMAC, ownership, filtros, estratégia, prioridade, BUY, TP,
limites Binance, retries ou concorrência. Os lotes permanecem seriais e
incompletos não retornam prefixos utilizáveis. A correção não promete
eliminar indisponibilidade externa ou timeouts reais.

## Demais rotas de observação

A auditoria subsequente encontrou também `/v1/state` interrompida pelo
proxy de 15s no histórico do Executor 01. Ambas as configurações mantêm
somente localizações **exatas**, sem regex abrangente ou exceção financeira:

| Rota | Proxy | Consumidor vigente | Motivo |
|---|---:|---:|---|
| `/v1/query-order` | 35s | 35s | Relógio + ordem podem ultrapassar 15s |
| `/v1/trades` | 35s | 35s | Verificações de ordem e fills seriais |
| `/v1/observe-order` | 35s | 35s | Ordem, fills e confirmação concorrente |
| `/v1/health` autenticada | 35s | 35s | Observação de permissão sem cache |
| `/v1/reconciliation` | 35s | 35s | Comparador legado GET-only já existente |
| `/v1/state` | 30s | 25s | Margem externa; consumidor segue limitando 25s |
| `/v1/admin/snapshot` | 30s | 25s | Inspeção GET-only; não salva credenciais |
| `/v1/admin/order-budget` | 25s | até 20s | Somente observação; janela original preservada |

Saúde pública (`/health`, cliente 5s), capacidade (cliente 8s) e rotas
financeiras conservam proxy 15s. A configuração não reativa comparador
legado nem certifica motores maiores: as guardas originais continuam
obrigatórias. Provas de não envio, geração/fencing, credenciais, promoção,
capital e registry não entram na lista de observações.

Os 25s/35s são limites por requisição do consumidor, não uma promessa
de prazo global de reconciliação. O estado e o snapshot administrativo
podem exigir etapas acima de 25s em falhas extremas; nesse caso o cliente
continua recusando a observação. Resposta tardia/incompleta nunca vira
saldo ou orçamento válido. Validade, leases, margem de dispatch e CAS do
orçamento de conta não foram ampliados. Não adicionar retries para
compensar latência nem aplicar timeouts de observação a POST financeiro.

## Aplicação e rollback

1. Confirmar main, shard/IP, configuração Nginx efetiva e saúde atual.
2. Preservar a configuração anterior em backup privado do mesmo servidor.
3. Renderizar o modelo versionado para o IP exato, sem copiar secrets.
4. Executar `nginx -t`; em falha, restaurar imediatamente a configuração,
   sem reload. Não reiniciar executor, coordenador ou motores.
5. Aplicar `systemctl reload nginx`, um shard por vez; preservar conexões
   em curso. Conferir a configuração efetiva e ciclos naturais antes do próximo.
6. Validar Watchdog e reconciliação; observar 504s e latência apenas nos
   mecanismos existentes. Não criar polling, cron ou trades de teste.
7. Rollback: restaurar o backup exato, `nginx -t` e reload gracioso. Não
   reexecutar decisões financeiras para testar a infraestrutura.

## Regressão isolada

`node --test apps/live-executor/test/nginx-read-deadline.test.mjs` verifica
os modelos e os orçamentos atuais. Em Linux com Nginx, a mesma suíte cria
apenas servidores temporários loopback e upstream fictício: leituras de
16s, 17s, 24s e 32s recebem 200 dentro dos clientes correspondentes, enquanto
o proxy antigo retorna 504 em 15s. Rotas não listadas continuam em 15s e
clientes de 20s/25s continuam abortando respostas tardias. O replay original
de 24.053s permanece documentado acima. Não acessa Binance,
Supabase, credenciais nem o serviço operacional. Encerra os processos e
remove somente seu diretório temporário. No Windows essa integração é
explicitamente ignorada; a certificação completa deve ocorrer em Linux.
