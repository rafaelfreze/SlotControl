# Supervisão técnica da continuidade do coordenador

Este runbook descreve exclusivamente infraestrutura, contratos e validação. Não é relatório financeiro, prova de publicação ou certificação para retirar Observability Plus.

Alvos: CoinOps, Supabase `otdfpmsegjxpqrzisfmi`, schema `coinops`, projeto Vercel `cripto`. A implementação não altera estratégias, posições, ordens, saldo, slots, leases de trading, incidentes financeiros ou critérios de push do Watchdog.

## Componentes e fronteiras

- `liveness-read-server.ts`: escopo server-side e um RPC de leitura; não importa Strategy Engine, transporte de executor, Capacity Manager nem notificações.
- `liveness-policy.ts`: preservação de resposta/erro, orçamento do observador, classificação de entrega e resposta pública mínima.
- `liveness-server.ts`: observação técnica e uma entrega limitada usando o transporte VAPID existente no próprio produto.
- `/api/coinops-service-health`: GET público mínimo, uma leitura de resumo, sem mutações, sem coleta Binance e sem dados de conta. Corpo exato `{"status":"OK"}` ou `{"status":"UNAVAILABLE"}`. Resposta 200 ou 503, `Cache-Control: no-store`; timeout de transporte do banco de 1,5 segundo e limite da rota de 5 segundos.
- Migration `20261205154555_coinops_control_plane_liveness.sql`: índice de conclusão, âncora persistida, episódios e outbox técnicos próprios. Nenhuma tabela financeira é alterada.

O GET não cria/resolve episódio nem avança timer. Tenant, credenciais, eventos, nomes/IDs de motores, códigos internos e dados retornados pelo banco nunca aparecem no endpoint público. Falha de banco, escopo ou formato é UNAVAILABLE/503. O estado interno WARMING_UP corresponde apenas ao prazo inicial explicitamente previsto pelo scheduler; o endpoint responde OK durante essa janela, sem registrar ou afirmar execução inexistente. Ausência da própria âncora é UNKNOWN/503.

## Política canônica no RPC

`read_operational_job_health(tenant)` lê no máximo a conclusão mais recente de cada um dos cinco jobs. Apenas quando há uma falha raiz ou duração alta consulta até quatro registros adicionais do mesmo job, por índice composto. O relógio é do banco. Empates de conclusão são resolvidos pelo UUID da invocação. Não há varredura do ledger financeiro.

| Job | Intervalo vigente | Teto de execução | Prazo sem conclusão |
|---|---:|---:|---:|
| live-execution no Node | 60s por shard | 240s por padrão | 150s por partição |
| live-execution no fallback Vercel | 60s via Watchdog | 300s | 420s |
| coinops-watchdog | 60s | 300s para comportar fallback | 180s |
| coinops-capacity | 60s | 60s | 180s |
| coinops-push | 60s | 60s | 180s |
| live-monitor | 6h | 60s | 21.720s |

O modo primário V7 usa a conclusão de cada partição Node como evidência de
`live-execution`. Em rollback, o Watchdog registra também a execução efetiva
dos motores atribuídos à Vercel. A política técnica do próprio Watchdog mantém
180 segundos de frescor e a referência de 60 segundos por execução. O teto
Vercel de 300 segundos permite terminar um fallback mais longo e mantém visível
qualquer atraso em relação ao prazo de supervisão.

Estados internos:

- OK: houve conclusão dentro do prazo, sem condição técnica persistente classificada abaixo. Não certifica a saúde financeira de todos os motores.
- WARMING_UP: o job ainda não tem registro, mas está dentro do primeiro prazo desde a âncora persistida.
- MISSING: não há conclusão dentro do prazo. Detecta, entre outros, boot/import com falha antes do handler e término sem registro após hard timeout.
- ROOT_FAILURE: pelo menos três falhas raiz consecutivas abrangendo 120 segundos ou mais. A leitura limitada usa até quatro registros para absorver jitter; registro de motor individual (`engine_count` conhecido) quebra a classificação de falha raiz.
- SLOW: três conclusões consecutivas com duração de pelo menos 90% do orçamento técnico. São 270s em `live-execution` Vercel, 90% do timeout registrado para cada partição Node e 54s nos demais jobs, incluindo o Watchdog. O estado indica atraso técnico e preserva os gates financeiros.
- UNKNOWN: âncora/evidência inválida ou indisponível. Nunca se torna sucesso por conveniência.

O objetivo é continuidade do serviço, sem repetir a classificação financeira. `PARTIAL_FAILURE` de motores já abrangidos pelos alertas oficiais não vira outro alerta de coordenador apenas por produzir HTTP 503.

## Âncora e estado persistido

A migration cria a âncora uma única vez para os tenants CoinOps existentes, usando o primeiro job audit persistido da implantação V5 quando disponível, ou o instante de ativação se ainda não há auditoria. O primeiro observador autenticado pode inserir uma âncora ausente de um tenant novo pela mesma regra; `ON CONFLICT DO NOTHING` impede que reload, deploy ou leitura a reiniciem. O GET nunca insere essa linha.

Os episódios são exclusivamente técnicos, por tenant/job, com um aberto por vez. Uma conclusão posterior à abertura, classificada OK, encerra o episódio e expira as entregas ainda não iniciadas. Estado desconhecido ou simples leitura não encerra episódio. Eventos financeiros e suas provas/guards permanecem intactos.

## Observadores sem novo cron

O cron de push observa LIVE, monitor, Watchdog e capacidade. O cron de capacidade observa somente o push. Os imports de negócio dessas duas rotas são dinâmicos, avaliados depois da observação leve; uma falha de módulo de estratégia/capacidade não impede iniciar o observador independente.

Sequência:

1. Conferir a autenticação existente. Requisição não autorizada não observa nem notifica.
2. Observar e persistir somente transições/pendências técnicas. Leases financeiros não são acessados.
3. Executar uma única vez o handler normal, com a mesma resposta e erro.
4. Se houver entrega vencida e restarem mais de 15 segundos no limite de 60 segundos, tentar no máximo uma entrega técnica. Nenhuma chamada de claim é feita quando não há pendência.
5. Falha do observador/entrega produz somente log técnico sanitizado; não repete trading nem substitui o resultado original.

Saudável não gera UPDATE de heartbeat técnico por minuto: a evidência é o job audit já existente. Episódio aberto pode atualizar `last_seen_at` no máximo a cada 60s; isso não renova a conclusão do job. Os dois observadores compartilham apenas um lock técnico próprio por tenant, separado de qualquer lock/lease financeiro.

## Outbox, concorrência e incerteza

`operational_job_deliveries` é separada da outbox de motores. A elegibilidade de dispositivos é revalidada por tenant, operador ativo, usuário da assinatura e assinatura habilitada. Não há cópia de VAPID, Binance ou outro secret para VPS, novo produto ou arquivo.

O claim usa transação, `FOR UPDATE SKIP LOCKED`, token CAS e lease de 90 segundos. Antes do envio, lê novamente a saúde e confirma que o episódio continua aberto e o job ainda apresenta condição técnica. Um dispositivo recebe no máximo uma entrega por episódio.

- Aceitação confirmada pelo provedor: SENT.
- HTTP 429/500/502/503/504 comprovadamente rejeitado: backoff de 30s e depois 60s, no máximo três tentativas totais.
- HTTP 404/410: EXPIRED, sem modificar preferências globais do dispositivo.
- Timeout, socket fechado, erro não tipado ou ACK incerto: UNKNOWN/FAILED; não reenviar cegamente.
- Processo morto com SENDING vencido: UNKNOWN/FAILED, nunca PENDING.
- Replay idêntico do ACK: idempotente; token errado, outro tenant ou resultado divergente: rejeitado.

Assinatura desativada/fora do escopo e incidente recuperado expiram somente suas entregas pendentes. A outbox de notificações financeiras não é alterada.

## Cobertura externa oficial

Um monitor externo deve consultar HTTPS `/api/coinops-service-health`, sem credencial ou parâmetro de tenant. Isso permite detectar indisponibilidade comum da Vercel, do banco ou do código, mesmo quando ambos os observadores internos não conseguem executar.

Opção suportada: [DigitalOcean Uptime](https://docs.digitalocean.com/products/uptime/), usando somente recurso/quota já disponíveis e destino de notificação validado pelo proprietário. Conferir o inventário antes de criar, sem duplicar checks e sem contratar recurso se a quota estiver ocupada. Reutilizar o canal oficial de e-mail/alerta do provedor; não transferir credenciais de trading ou VAPID para servidores.

Configuração técnica a conferir pelo responsável: um único check HTTPS, intervalo de um minuto, regiões independentes disponíveis, condição de indisponibilidade persistente e e-mail verificado. Registrar o ID real do check, alvo, regiões, estado, regra de alerta e readback em checkpoint privado. Configurar um check não comprova entrega de e-mail; não provocar indisponibilidade ou ordens em Production para testar.

O observador interno sozinho continua incapaz de alertar durante uma falha comum de Vercel/banco. A configuração e validação do monitor externo precisam ser comprovadas antes de considerar esse eixo coberto. Não afirmar equivalência integral com Plus: Query, traces e retenção de stack/logs de todas as rotas não são implementados por este resumo. CPU da função não é inferida de RSS ou duração.

## Validação isolada

```powershell
# Em apps/web
node --experimental-strip-types --test lib/coinops-observability/job-audit.test.ts lib/coinops-observability/liveness-policy.test.ts
# Na raiz; usa PGlite do fixture local, nunca Supabase
node --test tools/testing/operational-job-liveness.test.mjs
```

Os testes cobrem Auth negado sem efeito colateral, falha de import depois da observação, preservação de response/erro, orçamento de execução, endpoint sem payload privado, imports estáticos independentes, missing/timeout, prazo inicial/âncora, falhas raiz versus individuais, duração alta, UNKNOWN, GET sem escrita, RLS/grants, tenant/usuário, claim concorrente serializado pelo banco, token CAS, retry limitado, ACK incerto e recuperação técnica sem tabela financeira. O fixture PGlite não equivale a load test de sessões PostgreSQL independentes nem a prova de recebimento físico de push/e-mail.

## Publicação, readback e rollback

1. Confirmar projeto/schema, histórico remoto e a migration anterior de job audit. Aplicar a migration aditiva uma única vez pelo fluxo oficial.
2. Consolidar código, lint/typecheck/build e a publicação web. O grafo financeiro nativo dos executores não muda por estes arquivos.
3. Aguardar execuções normais, sem invocar trading para fabricar teste. Ler o resumo técnico server-side e fazer um GET público não mutante.
4. Confirmar que o endpoint retorna apenas o contrato público e que âncora não muda entre leituras. Conferir eventos/outbox apenas no tenant oficial.
5. Configurar/verificar o check externo existente pelo canal oficial. Não remover Plus por suposição.
6. Rollback web: reverter os adapters e desativar/remover somente o check criado por esta tarefa quando necessário. Preservar tabelas e histórico aditivos; não apagar eventos, mexer em ordens ou desligar proteção financeira.

Readback técnico, com tenant confirmado:

```sql
select coinops.read_operational_job_health('<TENANT_COINOPS_CONFIRMADO>'::uuid);
select tenant_id,armed_at from coinops.operational_job_monitor_state
 where tenant_id='<TENANT_COINOPS_CONFIRMADO>'::uuid;
select job_name,condition_code,opened_at,last_seen_at,resolved_at
 from coinops.operational_job_incidents where tenant_id='<TENANT_COINOPS_CONFIRMADO>'::uuid
 order by opened_at desc limit 20;
select status,completion_outcome,attempt_count,error_code,created_at,sent_at
 from coinops.operational_job_deliveries where tenant_id='<TENANT_COINOPS_CONFIRMADO>'::uuid
 order by created_at desc limit 20;
```

Nenhuma consulta deste runbook movimenta trading. Nunca publicar endpoints de assinatura, chaves, segredos, payloads privados ou relatório financeiro por causa dessa supervisão.
