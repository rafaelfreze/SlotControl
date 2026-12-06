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
com `proxy_read_timeout 35s`. As demais rotas conservam 15s, inclusive
criação/cancelamento; credenciais conservam os 35s anteriores. Não há
mudança em HMAC, ownership, filtros, estratégia, prioridade, BUY, TP,
limites Binance, retries ou concorrência. Os lotes permanecem seriais e
incompletos não retornam prefixos utilizáveis. A correção não promete
eliminar indisponibilidade externa ou timeouts reais.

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
apenas servidores temporários loopback e upstream fictício de 24.053s:
o proxy antigo retorna 504; a rota corrigida retorna 200. Não acessa Binance,
Supabase, credenciais nem o serviço operacional. Encerra os processos e
remove somente seu diretório temporário. No Windows essa integração é
explicitamente ignorada; a certificação completa deve ocorrer em Linux.
