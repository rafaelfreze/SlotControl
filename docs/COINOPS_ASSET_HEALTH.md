# Saúde do Ativo — operação e entrega

## Escopo e fronteira

BTC e SOL inicialmente. Asset Health é informativo/read-only em relação ao trading. Não recomenda investimento, não prevê preço e não altera ordens, motores, estratégias, ciclos, slots, admission, Capacity Manager ou kill switches. Nenhuma credencial de exchange é usada. Não há LLM nem dependência do navegador/Codex para coleta.

Fontes públicas → coletor Vercel → normalização/última evidência válida → regras determinísticas → RPC transacional → snapshots/current/eventos → API autenticada → badges/drawer. Transições informativas ficam no painel. Watchdog observa apenas o coletor; o resultado fica separado da saúde e recuperação dos motores.

## Frequências, custos e orçamento

- Cron `/api/cron/coinops-asset-health` às 12h07 UTC (8h07 em Cuiabá), uma vez por dia em Production. Mantém `CRON_SECRET` e duração máxima de 120 s. Um dia UTC já concluído sai antes do claim e sem coletar novamente.
- FAST, STRUCTURAL e DEVELOPMENT entram no mesmo lote diário. Os TTLs continuam em 2 h, 12 h e 48 h, respectivamente. Validade da avaliação de estado atual continua limitada a 90 min e à validade das evidências usadas. Os probes públicos Spot da Binance mantêm seu TTL e a telemetria por executor conserva seu TTL de 180 s.
- Lease do coletor de 5 min, cooldown entre tentativas de 20 min e fencing por UUID. ADMIN pode coletar novamente por POST autenticado, respeitando a mesma lease e cooldown. As fontes são consultadas em paralelo com timeout.
- Lote diário completo prevê cerca de 24 requisições públicas (22 de ativos e 2 probes Spot), ante cerca de 606 por dia na agenda anterior. A estimativa usa a cadência e o código. Zero consultas autenticadas na Binance e zero requests a partir dos IPs de executores.
- Até três snapshots por lote, um para BTC, SOL e Binance. GET usa três leituras limitadas, cache cliente de 5 min e deduplicação em andamento. A interface consulta ao entrar, voltar à aba, reconectar ou trocar o período do histórico. A validade pode expirar localmente sem rede. Histórico de 30/90/365 dias, com até 500 mudanças recentes combinadas.
- O Watchdog continua a ler o singleton e persiste a observação informativa quando há transição ou após um dia sem novo checkpoint. Qualquer erro dessa leitura fica isolado do resultado operacional dos motores.
- Nenhuma API paga/assinatura nova. Não se afirma custo de infraestrutura zero: execução/armazenamento utilizam os serviços já inventariados em Custos & Operação. Não foi adicionado serviço fictício ao FinOps.

## Fontes, regras e evidência

Detalhamento completo em [Fontes e regras](./COINOPS_ASSET_HEALTH_SOURCES.md). Cada métrica guarda origem/URL, fetchedAt, observedAt, metricAt, value, status, confidence e erro quando disponível. Confiança não é probabilidade de perda.

HEALTHY exige cobertura mínima por categoria e fontes independentes. Indicadores são classificados como `CRITICAL`, `PRIMARY` ou `COMPLEMENTARY_PROXY`. Um proxy isolado pode aparecer como `OBSERVE`, mas não rebaixa o status global. ATTENTION exige ao menos dois sinais PRIMARY deteriorados de grupos independentes, ou um CRITICAL confirmado, de alta confiança. STRUCTURAL_RISK exige deterioração crítica não-proxy em2categorias e2fontes independentes, confirmada por novas observações por6h. Ausência/stale é INSUFFICIENT_DATA. GET pode degradar validade, nunca renovar evidência ou criar nova escalada estrutural. Preço/candle/retorno não é entrada permitida; TVL e volume DEX não são sinais de risco.

Uma leitura diária isolada consegue registrar sinais pontuais, mas não confirma continuidade de 6 h nem indisponibilidade Spot contínua entre coletas. A lacuna reinicia a contagem de persistência pelo mesmo critério de evidência. O monitoramento operacional dos motores e executores cobre os riscos de negociação no fluxo próprio.

No BTC, um bloco isolado demorado é `LONG_BLOCK_INTERVAL` e somente `OBSERVE`. A produção só vira sinal PRIMARY quando uma janela de intervalos concluídos é estatisticamente anormal pela cauda Erlang, contém múltiplos intervalos longos e é confirmada por mempool.space e Blockstream. Isso separa `BLOCK_PRODUCTION_DEGRADED` de `NETWORK_DISRUPTION` e impede alternância estrutural a cada bloco.

## Persistência e segurança

Migration `20260927110357_add_coinops_asset_health.sql`, projeto oficial `otdfpmsegjxpqrzisfmi`, schema `coinops`:

- `asset_health_collector_state`: singleton, cadências, lease, status/falhas, duração e observação Watchdog.
- `asset_health_snapshots`: evidências e regras imutáveis por ativo/data.
- `asset_health_current`: ponteiro/assessment atual.
- `asset_health_events`: transições antes/depois, trigger, reasons, timestamp e snapshot com métricas/fontes.
- `asset_health_deliveries`: outbox por evento/dispositivo, tentativas/lease/resultado.
- RPCs `asset_health_claim`, `asset_health_finish`, `asset_health_fail`: `SECURITY INVOKER`, search_path vazio, grants service_role. Finish valida lease novamente, timestamps monotônicos e transaciona ambos ativos/cadências/eventos. Replay ou worker antigo não publica.
- RLS habilitada e forçada nas5tabelas, sem grants anon/authenticated; acesso exclusivamente pelo backend validado. Histórico sem UPDATE/DELETE nem para service_role, com trigger adicional.
- API GET exige usuário e operador CoinOps ativo no tenant oficial; VIEWER precisa vínculo ativo + conta/operador no tenant. POST de sync é ADMIN-only, mesma origem, não aceita escopo/provider/force do cliente e respeita lease/cooldown.
- Secrets permanecem nos envs existentes Vercel; nenhum secret novo, frontend ou histórico. APIs públicas de dados não recebem credenciais.

## UI

Os cards existentes mostram a data e hora da avaliação diária. O drawer registra o resultado naquele instante por até 24 h desde `evaluatedAt`. A faixa de estado atual usa o `validUntil` original. Quando as evidências vencem, ela indica dados insuficientes, mesmo que a avaliação datada ainda esteja disponível no resumo diário. O histórico preserva o resultado registrado. Deep link `?assetHealth=BTC|SOL|BINANCE` por allowlist.

## Alertas e monitor

Transições estruturais HEALTHY↔ATTENTION↔STRUCTURAL_RISK produzem evento auditado. O dispatcher informativo já retorna `PANEL_ONLY`, sem envio nem claim de entregas. Alertas de bloqueio dos motores e da infraestrutura usam o dispatcher separado, com confirmação do Watchdog.

## Operação e diagnóstico

1. Ler collector_state e current, comparar last_success_at/validUntil/fetchedAt/observedAt.
2. Fonte falhando: olhar errorCode e último valor; não inferir falha do ativo. Optional ausente é lacuna declarada, não falha operacional do coletor.
3. Cron parado: conferir Deployment READY/main, configuração cron e logs da rota; preservar snapshots e ordens.
4. Primeira coleta: aguardar próximo tick ou usar POST autenticado ADMIN da API. Nunca escrever valores inventados no banco.
5. Histórico: sem dados anteriores ao primeiro deploy. Conclusões novas sempre possuem snapshot/trigger/reasons.
6. UNKNOWN/source unavailable: informar limitação. Não contratar API, provisionar recurso ou alterar trading para conseguir verde.

## Validação

- Regras/fontes:23testes incluindo proxy isolado, quórum PRIMARY, CRITICAL confirmado, preço extremo, fontes conflitantes, persistência, APIs fora e stale.
- Serviço/auth/cron:11testes; push:8testes; UI:6testes. Total44 direcionados sem SQL.
- SQL:10/10 em PostgreSQL17 descartável real; concorrência, fencing, rollback, imutabilidade, RLS/grants e delivery dedupe. No Windows o start PostgreSQL exigiu permissão do sandbox; não foi falha da migration.
- UI:12cenários Chromium/WebKit em320/360/375/390/430/1280px; close após scroll, Escape, sem overflow, história/dedupe. WebKit é emulação, não iPhone físico.
- Lint/typecheck/build no fechamento. Evidência de publicação, primeira coleta real e smoke registrada no relatório da entrega.

## Rollback

Reverter apenas commit do módulo ou restaurar deployment anterior `1c40e4a` (inclui correção dos gains). Remove cron/UI/integração do coletor; manter as tabelas e histórico (aditivos) sem apagar evidência. Não reimplantar executores, não modificar secrets, não restaurar ledger nem cancelar ordens. Se somente fonte falhar, não fazer rollback de trading; módulo mostra coleta parcial/stale.

## Limitações deliberadas

Diversidade instalada por stake/cliente, Nakamoto atual agrupado por operador e feed completo de vulnerabilidades ainda indisponíveis. A coleta por conta de voto permanece rotulada `COMPLEMENTARY_PROXY`; não equivale ao Nakamoto por operador e não participa sozinha do quórum global. Liquidez de uma exchange não é liquidez global. Dados externos não garantem inexistência de risco, segurança econômica, preço futuro ou retorno. Observação temporal real de30/90/365dias só existirá após o respectivo período.

## Saúde da Binance (extensão, 28/09/2026)

`BINANCE_HEALTH_CANNOT_TRADE`: o terceiro card e o drawer são apenas observabilidade. Nunca conectar esse estado à Strategy Engine, BUY/SELL/TP, cancelamento, saques, transferências, chaves, whitelist, Capacity Manager ou kill switches sem nova decisão arquitetural explícita. O coletor importa apenas `fetch` público e telemetria persistida dos shards. Os executores são descobertos em `executor_shards`, sem contagem/IP fixos no código. Não são feitas requisições autenticadas Binance nem operações financeiras.

- A migration `20260928152148_add_coinops_binance_health.sql` amplia as mesmas tabelas/RPCs RLS/append-only para `BINANCE`, mantendo compatibilidade de rollout com o worker antigo de BTC/SOL. O novo worker transaciona três snapshots juntos sob o lease existente. Eventos, histórico 30/90/365 dias e outbox ADMIN/deduplicação são reaproveitados.
- O lote diário coleta Spot REST (`/api/v3/ping`), Market Data (`/api/v3/time`) e telemetria persistida de todos os shards habilitados. Os probes expiram em 90 min a partir de sua própria observação. São duas requisições públicas por lote, além das leituras de banco já existentes.
- `HEALTHY` significa apenas que os dois endpoints públicos responderam recentemente no ponto de coleta. Não comprova Spot completo, WebSocket, depósitos/saques, segurança ou custódia. `ATTENTION` por indisponibilidade operacional exige ambos os endpoints com falha por ≥1h e erros simultâneos em pelo menos dois shards independentes. Um executor/IP/key isolado fica `OBSERVAR` no drawer, sem rebaixar a Binance global. `CRITICAL_RISK` exige duas evidências críticas de alta confiança/grupos independentes persistentes por ≥6h; o coletor atual não dispõe de feed estruturado suficiente para produzi-las automaticamente. Ausência/stale/PoR indisponível vira `INSUFFICIENT_DATA` ou indicação explícita, nunca risco por si só.
- [PoR oficial Binance](https://www.binance.com/en/proof-of-reserves) é referência para consulta humana; o módulo não extrai nem inventa razão de reservas/data quando não existe feed estruturado verificável. PoR é snapshot pontual de ativos declarados, não auditoria completa de passivos. Segurança, depósitos/saques, regulação e WebSocket também permanecem `SOURCE_UNAVAILABLE` até fonte confiável automatizável e regras validadas. Essa cobertura parcial deve continuar visível no drawer.
- No mobile a home mostra `BTC | BINANCE | SOL` em uma linha CSS de três colunas `minmax(0,1fr)`, sem carrossel horizontal. O badge exibe o status completo em cada card; o nome da análise fica no título acessível e no drawer. O drawer rola verticalmente sem transbordamento horizontal e resume a telemetria dos executores em linguagem legível; valores brutos ficam em detalhes técnicos. Todos usam o mesmo provider/cache e deep links permitidos. Drawer mostra áreas, executor por shard, riscos, fontes, histórico e detalhes técnicos; status vencido não aparece como saudável.

Runbook: se Binance estiver `DADOS INSUFICIENTES`, confira primeiro `asset_health_collector_state`, lease/cadências e `asset_health_current` (somente leitura); inspecione `errorCode`, `fetchedAt` e TTL. Se só um shard estiver `WARNING`, investigue sua telemetria/weight/erros e a saúde operacional do próprio executor. Se ambos endpoints públicos falharem, confirme de outra rede/fonte oficial antes de concluir que houve falha global. Falhas do cron continuam diagnosticadas na rota e no monitor do Asset Health.
