# CoinOps: mensuração institucional v2

Escopo exclusivo: site público https://cripto-flax.vercel.app, tenant técnico `platform`. Backend OnPlay Platform `otdfpmsegjxpqrzisfmi`, schema `coinops`. Não consulta nem exporta dados financeiros, clientes autenticados ou trading.

- SDK 1.4.18: eventos operacionais sem atribuição opcional quando consentimento recusado; uma sessão lógica deduplica contato entre páginas.
- Writer `/api/marketing/platform` usa callback v2, filtro QA e páginas públicas.
- Export `POST /api/marketing-hub/export-v2` usa HMAC institucional existente, nonce consumido por `claim_website_read_nonce_v1`, caminho exato assinado e DTO v2. Outros tenants são rejeitados.
- Dashboard nativo usa a mesma fonte v2; padrão mês atual. Fonte indisponível não vira zero e histórico v1 não entra na nova base.
- Migration 20261120130556: quatro tabelas RLS, leitura/escrita RPC somente service_role, epoch imutável, projeção comercial vazia. Nenhuma baseline ou evento falso é criado pela migration.

Ativação operacional deve acontecer somente após deployment READY do código v2. A RPC `activate_marketing_measurement_epoch_v2('platform', <UUID novo>, null)` fixa o instante real e aceita somente ator de sistema. Não retroagir o corte, não recriar uma ativação existente. Rollback do código preserva as tabelas e o histórico; não apagar a epoch para simular continuidade.

Validação: testes isolados de adapter/QA, execução PostgreSQL local com pgcrypto e readback remoto de ledger/RLS. Nenhum clique, contato, pedido, pagamento ou ordem real é usado como smoke.

## Orgânico360 — extensão institucional SDK1.5.1 preparada (18/12/2026)

A nova release usa WebsiteCounterV2 com capturaV3/IA opcional e desligada por padrão. Fonte compartilhada única: [contrato IA](https://github.com/rafaelfreze/onplay-fiscal/blob/main/docs/marketing/ai-traffic-attribution-v1.md). O SDK prepara apenas os campos aceitos pelo core e o wrapper fonte, sem referrer/URL/query/prompt/mensagem ou identidade adicional. Consentimento recusado/desconhecido continua document-local, sem storage de aquisição. Pago e conflitos preservam prioridade. Finance usa tarball privado1.5.1; CoinOps usa closure institucional reproduzível do mesmo dist e kit1.0.1 já existente, sem atualizar React/Next/dependências ou módulos de trading.

Migration 20261218190600_coinops_website_traffic_sources_v3.sql, alvo exclusivo otdfpmsegjxpqrzisfmi/coinops, acrescenta somente website_traffic_sources_daily_v3, trigger sobre delta real de marketing_activity_v2_daily, wrapper record_website_traffic_source_v3 e reader get_website_traffic_sources_v3. WriterV2/receipts/epoch/ativação/histórico permanecem intocados. Boolean true em replay não gera incremento. Falha do agregado causa rollback do core na mesma transação. RLS/service-only/search_path vazio e guard platform/epoch/range são preservados. Nenhuma leitura financeira, engine, ordens, contas privadas ou aplicativos nativos entra nesse caminho.

Após autenticação HMAC/nonce já existente, o export pode acrescentar attributionV1 com totais core no bucket other/unknown e trafficSourcesV3 como subconjunto prospectivo. História anterior permanece desconhecida; não reconstruir origens nem duplicar coreV2 e fonteV3. Sem detalhe/RPC, manter o responseV2 original; ausência não vira zero. A Central existente já aceita o envelope, sem novo painel/consulta recorrente.

Gates: MARKETING_TRAFFIC_SOURCES_V3_ENABLED + MARKETING_AI_TRAFFIC_V1_ENABLED no servidor; NEXT_PUBLIC_MARKETING_TRAFFIC_SOURCES_V3_ENABLED + NEXT_PUBLIC_MARKETING_AI_TRAFFIC_V1_ENABLED na captura. Todos exigem opt-in1. SDK1.5.1/receiver com gateIAoff reduz IA válida para referral; gateV3off preserva o core. Ordem: DB/readback → reader/receiver → captura no deploy consolidado. Não afirmar produção por compilação ou instalação; root coordena aplicação, flags, Git/deploy/readback. Nenhum backfill, nova epoch, evento fictício, cron, polling ou serviço pago.

Novos sites seguem [Orgânico360/SEO](https://github.com/rafaelfreze/onplay-fiscal/blob/main/docs/marketing/seo-organico-360-v1.md). Preservar SEO factual/identidade/layout aprovados, isolamento e escolhas de treinamento. Robots não substitui Auth/RLS. Testes desta extensão usam writer/trigger/reader nativos em PGlite e HMAC HTTP local com crypto-facade de fixture; não são tráfego/conversão real nem prova de produção.
