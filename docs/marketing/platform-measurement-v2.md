# CoinOps: mensuração institucional v2

Escopo exclusivo: site público https://cripto-flax.vercel.app, tenant técnico `platform`. Backend OnPlay Platform `otdfpmsegjxpqrzisfmi`, schema `coinops`. Não consulta nem exporta dados financeiros, clientes autenticados ou trading.

- SDK 1.4.18: eventos operacionais sem atribuição opcional quando consentimento recusado; uma sessão lógica deduplica contato entre páginas.
- Writer `/api/marketing/platform` usa callback v2, filtro QA e páginas públicas.
- Export `POST /api/marketing-hub/export-v2` usa HMAC institucional existente, nonce consumido por `claim_website_read_nonce_v1`, caminho exato assinado e DTO v2. Outros tenants são rejeitados.
- Dashboard nativo usa a mesma fonte v2; padrão mês atual. Fonte indisponível não vira zero e histórico v1 não entra na nova base.
- Migration 20261120130556: quatro tabelas RLS, leitura/escrita RPC somente service_role, epoch imutável, projeção comercial vazia. Nenhuma baseline ou evento falso é criado pela migration.

Ativação operacional deve acontecer somente após deployment READY do código v2. A RPC `activate_marketing_measurement_epoch_v2('platform', <UUID novo>, null)` fixa o instante real e aceita somente ator de sistema. Não retroagir o corte, não recriar uma ativação existente. Rollback do código preserva as tabelas e o histórico; não apagar a epoch para simular continuidade.

Validação: testes isolados de adapter/QA, execução PostgreSQL local com pgcrypto e readback remoto de ledger/RLS. Nenhum clique, contato, pedido, pagamento ou ordem real é usado como smoke.

## Orgânico 360° V1 — compatibilidade institucional verificada (18/12/2026)

O site institucional já usa identidade e fronteira `platform` próprias. O fluxo atual `WebsiteCounter(version=2)` → receiver institucional → writer/epochV2 → export HMAC preserva core, isolamento, QA e ausência diferente de zero. O collector institucional não oferece captura de `trafficSourceV3`/IA, inclusive no contratoWebsiteCounter do SDK1.5.0; o adapter elimina atribuição opcional e o banco institucionalV2 não tem a sérieV3. Portanto, não habilitar flags de IA/V3 de produtos com outro contrato, copiar schemas ou trocar a dependência apenas para aparentar cobertura. Referências por ChatGPT/Perplexity/Copilot permanecem indisponíveis por provedor; não são zero nem origem orgânica presumida.

Uma evolução futura usa o próprio contrato institucional, evento público elegível, rolloutbanco→reader/receiver→capture, gatingdefaultoff e teste local de RLS/tenant/epoch/dedupe. Sem backfill, visitas financeiras, dados privados, consultasIA por visita, infraestrutura ou cron novo. Nenhuma migration é necessária nesta revisãoSEO. A integração da Central e a Agenda manual existentes continuam sendo as fontes de cobertura/revisão; nenhuma execução comercial é iniciada por esta documentação.

Para novos sites e manutenção autorizada, consultar a [norma canônica Orgânico360/SEO](https://github.com/rafaelfreze/onplay-fiscal/blob/main/docs/marketing/seo-organico-360-v1.md), preservar identidade/SEO aprovados e reportar acesso/indexação somente com prova. Robots é orientação de rastreamento e não substitui Auth/RLS. Nenhuma preferência de treinamento é alterada.
