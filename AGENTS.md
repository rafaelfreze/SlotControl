# CoinOps / SlotControl — instruções do projeto

Estas regras valem para todo o repositório. Elas complementam as instruções globais carregadas pelo Codex e precisam continuar suficientes no Codex Desktop Local e também em execuções Cloud solicitadas explicitamente.

## Precedência e fonte de verdade

Quando houver conflito, aplicar nesta ordem:

1. segurança, integridade financeira e instrução explícita da tarefa atual;
2. documentação oficial atual;
3. arquitetura efetivamente usada pelo runtime e pela produção;
4. decisão mais recente comprovada pelo Git;
5. runbook atual;
6. instrução antiga ainda compatível;
7. hábito histórico.

GitHub e a branch oficial são a fonte do código. Backtests, snapshots, relatórios e READMEs anteriores à consolidação não vencem runtime, migrations ou runbooks atuais. READ-ONLY, NÃO IMPLEMENTAR AINDA e gates explícitos impedem qualquer mutação até nova autorização.

Descubra no Git, código, configuração e documentação tudo que for tecnicamente verificável antes de perguntar. Pergunte somente por decisão de negócio, credencial humana, alvo impossível de confirmar ou impacto materialmente irreversível.

## Identidade e limites oficiais

- Testnet operacional foi descontinuada em 30/09/2026 por decisão do proprietário. O menu, onboarding, controles, diagnóstico e cron Testnet ficam desativados pela política versionada `testnet-policy.ts`, mesmo com uma variável de ambiente antiga habilitada. Links antigos redirecionam para REAL sem executar ações. Preservar ledgers, relatórios e testes offline históricos; não reativar Testnet incidentalmente. Production/LIVE não muda. Ver `docs/COINOPS_TESTNET_RETIREMENT.md`.

- Repositório: github.com/rafaelfreze/SlotControl; branch de produção: main.
- CoinOps é uma plataforma de automação Binance multi-conta. Production/LIVE é o produto operacional; Testnet é somente histórico desde 30/09/2026. Painéis ativos: ADMIN da Automação e VIEWER de cada conta. O modelo manual anterior está descontinuado e não orienta arquitetura, navegação, novas features ou testes. Histórico financeiro e compatibilidade de leitura permanecem preservados.
- Monorepo: a aplicação Next.js fica em apps/web. Execute scripts Node nessa pasta; no Windows, prefira npm.cmd.
- Stack atual: Next.js 14.2.35, React 18, TypeScript, Supabase JS/SSR, npm e apps/web/package-lock.json. Node ainda não está declarado; não invente versão nem aplique regra do Next 16. Use a versão comprovada por Vercel/ambiente até uma tarefa específica declarar o runtime.
- Backend: OnPlay Platform otdfpmsegjxpqrzisfmi; schema operacional coinops.
- O cliente de dados e novas migrations CoinOps nunca apontam ao schema legado public. Dependências compartilhadas indispensáveis e já existentes podem permanecer em schemas de plataforma quando explícitas.
- Não há hard guard de project ref equivalente ao Fiscal. Antes de qualquer operação remota, confirme URL/ref/schema e pare se SUPABASE_DATA_SCHEMA não for coinops.
- Vercel: projeto cripto, ID prj_GNCqXG8MVG2ePgU3y6vuosz06GoR, root apps/web, domínio canônico https://cripto-flax.vercel.app.
- Resend e Mercado Pago não fazem parte da arquitetura atual. E-mails de Auth usam Supabase; SMTP/remetente live precisam ser reconfirmados antes de mudança.
- Não crie Supabase, Vercel, domínio ou integração substituta para contornar vínculo/configuração ausente.

Nunca misture schema, tenant, Auth, slots, ganhos, redistribuições, Vercel, secrets, dados ou regras deste produto com outro projeto.

## Ambiente de desenvolvimento e modelo

Desenvolvimento normal ocorre nos checkouts oficiais locais do PC principal e do notebook, com o Codex Desktop em modo Local, para código, migrations versionadas, testes, build, documentação, commit e push pelo fluxo Git oficial. Cada checkout Local pode usar suas próprias dependências, runtime, worktrees e datasets necessários, preservando o isolamento de backtests. O GitHub/main é o único meio de sincronizar código entre computadores: não use OneDrive, cópia direta de arquivos ou espelhamento do checkout. Antes de alinhar main em outro computador, preserve commits e alterações locais legítimas em uma branch/checkpoint recuperável, sem incluir secrets, caches ou artefatos, e nunca sobrescreva trabalho existente. O TeamViewer continua sendo o acesso remoto principal ao PC da loja. Codex Cloud e Codex Remote são opcionais e só devem ser usados quando o usuário os solicitar explicitamente. Task Cloud, URL Cloud e Apply não são requisitos; quando o Cloud for solicitado, qualquer Apply só pode ocorrer após validar task, repositório, branch/HEAD, diff e estado Local, nunca automaticamente.

Preferência do proprietário:

- preferência: GPT-6 Astra com esforço Ultra;
- fallback: GPT-5.6 Sol com o maior esforço suportado quando o modelo preferencial não estiver disponível.

Texto neste arquivo não troca o modelo. Use somente o seletor/configuração suportado; se Ultra não estiver disponível, use o maior esforço suportado e registre a limitação.

## Autonomia e guardas de alto impacto

Uma tarefa de mudança autoriza, dentro do escopo, leitura, comandos, dependências determinísticas, edição, migration versionada, validação proporcional, correção diretamente relacionada, commit/push e um deploy final pelo fluxo Git quando a entrega o incluir. Não interrompa com confirmações repetitivas.

Sem autorização explícita da tarefa, pare antes de:

- registrar gain, aporte, débito, redistribuição ou mudança de saldo em produção fora dos fluxos administrativos atuais da Automação;
- confirmar uma operação financeira preparada apenas como preview;
- efetuar pagamento, estorno, transferência, saque, compra, venda, trade ou ordem em exchange;
- apagar dados, executar DROP/TRUNCATE, migration destrutiva ou desfazer histórico;
- substituir/revogar secret, token ou credencial;
- alterar DNS/domínio, faturamento, cartão, Ads pagos ou comunicação em massa;
- force-push, reset destrutivo, excluir projeto ou descartar trabalho alheio.

Se a tarefa autorizar claramente uma operação de alto impacto, confirme por leitura tenant/escopo, entidade, valor, snapshot/hash, ambiente e limite; execute somente nesse limite, com confirmação prevista pelo produto, lock, idempotência, auditoria e evidência.

## Entrada, escopo e recuperação

Antes de editar:

1. execute git status, git diff, git diff --cached;
2. confirme HEAD, upstream, origin e commits recentes;
3. preserve arquivos modificados ou não rastreados que não pertençam à tarefa;
4. trabalhe a partir de apps/web para comandos Node;
5. leia somente módulo, dependências, testes, migrations e runbooks relacionados;
6. identifique Auth/RLS, tenant, dados financeiros, integrações e risco afetados;
7. formule o plano mínimo e corrija a causa raiz sem refatoração ampla.

Após interrupção, reconstrua o checkpoint com Git, arquivos novos, migrations locais/remotas e ações externas já concluídas. Reinício, 404 ou perda de interface não autoriza repetir webhook, deploy, migration, gain, redistribuição ou outra operação.

## Validação proporcional

- Tier 1 — pequena/documental: teste relacionado se existir; lint direcionado quando barato; typecheck quando aplicável; build somente se necessário.
- Tier 2 — pequena de código: testes relacionados, lint e typecheck; build conforme risco.
- Tier 3 — fluxo médio: testes relacionados, lint, typecheck e build; E2E/browser apenas no fluxo afetado quando útil.
- Tier 4 — financeira, migration/RLS/Auth estrutural ou grande: testes relacionados e suíte ampla justificada, lint, typecheck, build, E2E somente afetado e smoke não mutante após deploy quando necessário.

Não executar por rotina Playwright global, todos os viewports, Lighthouse, advisors completos, auditoria geral, builds repetidos ou testes não relacionados. Não repetir validação pesada aprovada no mesmo SHA sem mudança pertinente. Build não prova UI, mas navegador só é obrigatório quando o risco visual/interativo justificar.

O teste SQL financeiro deve usar banco efêmero/local explicitamente e rollback; nunca use o Supabase vinculado. Smokes não criam registro financeiro nem movimentam slots.

Preserve o harness Playwright, perfis e artefatos de falha existentes. Quando navegador for necessário, valide somente páginas/viewports afetados e inspecione Console/Network relevantes.

## Git, Vercel e custo

- Revise diff e migrations; stage apenas o escopo; nunca inclua .env, secret, node_modules, dataset, relatório grande ou screenshot sensível.
- Crie commit claro e focado e faça push pela branch apropriada quando a tarefa incluir entrega. main é produção, mas desenvolvimento não precisa ocorrer diretamente nela.
- Nunca force-push. Se o push não puder ser concluído, preserve commit/diff, reporte o bloqueio e use o fluxo Git/PR suportado e apropriado.
- Prefira a integração Git da Vercel. Um bloco lógico recebe no máximo um deploy final, salvo falha real.
- Consulte deployment uma vez no fechamento; logs somente em falha, smoke ou diagnóstico. Não faça polling.
- O cron market-regime roda a cada 5 minutos; preserve autenticação, lock, idempotência, timeout e custo antes de mudar a frequência.
- O install command versionado ainda usa npm install. Não o troque incidentalmente; em tarefa de setup, valide npm ci contra o lockfile antes da mudança.
- Não afirme READY, domínio, cron, log ou produção validados sem evidência real.

## Supabase, migrations e segurança

Antes de ação remota, registre explicitamente:

produto = CoinOps
project_ref = otdfpmsegjxpqrzisfmi
schema = coinops
ambiente = alvo confirmado
tenant/escopo = alvo confirmado
migration = nome, se houver

- Use migrations versionadas, aditivas e qualificadas em coinops. Confirme histórico/local-remoto e faça dry-run quando suportado.
- supabase/schema.sql e instruções para SUPABASE_DATA_SCHEMA=public são legado; nunca os execute como bootstrap atual.
- O bootstrap/criação inicial do schema não está versionado neste repositório. Não reconstrua a base por inferência; primeiro identifique e documente o proprietário oficial.
- A ausência de supabase/config.toml reduz a reprodutibilidade. Não compense apontando teste/local ao projeto remoto.
- Aplicação remota só ocorre se a tarefa incluir publicação, o alvo estiver inequívoco e os guardas financeiros forem satisfeitos.
- RLS é obrigatória em dados expostos/tenant. Autorizações e mutações continuam server-side; não confie em tenant_id, role, valor ou status enviados pelo cliente.
- service_role e secret keys são server-side. SECURITY DEFINER exige necessidade real, search_path seguro, validação interna de escopo e EXECUTE mínimo.
- Revise índices, constraints, FKs, concorrência, locks, idempotência, auditoria e rollback conforme o risco.
- Advisors e queries caras são diagnósticos dirigidos, não ritual.

Os exemplos de ambiente usam `SUPABASE_DATA_SCHEMA=coinops`; nunca troque para
`public` por instrução histórica. Confirme o project ref e o tenant de serviço
no ambiente de destino antes de operação remota.

## Semântica financeira invariável

- Tabelas de ganhos manuais, aportes, débitos e redistribuições legadas são histórico/compatibilidade, não autorização para recriar operação manual. Preserve seus significados e dados para auditoria; ajustes/aportes administrativos atuais da Automação continuam válidos.
- Toda mutação financeira usa resolução server-side de escopo, validação de valor, snapshot/hash, preview quando previsto, confirmação explícita, lock, transação, idempotência e auditoria.
- Preserve histórico e trilha de origem; não sobrescreva resultado anterior para simplificar UI.
- Em timeout ou resposta incerta, consulte estado/idempotência antes de repetir.
- Nunca crie operação real para smoke, teste visual ou screenshot.
- O CoinOps REAL atual envia ordens Spot pela Strategy Engine, ledger e executor de IP fixo. Nenhum smoke ou teste cria ordem real; toda alteração nesse caminho exige reconciliação, proteção de TP, escopo e idempotência. Dados públicos de mercado e backtests não autorizam execução.
- Notificações e PWA devem preservar escopo por usuário/tenant, action URL, sessão, safe-area e ausência de dados financeiros sensíveis em cache/log.

### Padrões de spacing BTC/SOL

- Decisão autorizada em 09/10/2026: os padrões de novos motores são BTC 2% normal e pós-ATH; SOL 3% normal e pós-ATH, tanto em BRL quanto em USDT. Os dois parâmetros existentes permanecem independentes e editáveis por motor; não impor os defaults sobre configurações persistidas ao ler, reconciliar ou reiniciar.
- Esclarecimento do proprietário em 09/10/2026: o spacing normal individual de Rafael é intencional e deve permanecer BTC 1% / SOL 1,5%. O alvo pós-ATH é BTC 2% / SOL 3%; essa aplicação não autoriza padronizar o normal desses motores. Exceções individuais confirmadas vencem o default de cadastro e nunca devem ser tratadas como divergência a corrigir automaticamente.
- ATH continua organizando os grupos/ranks oficiais: até 15 elegíveis Primary em ordem crescente e demais Reserve em ordem decrescente, sem renumerar os 25 slots físicos. Igualar spacing não remove o regime, a prioridade mensal nem a seleção de slots.
- Padronizar motores existentes exige prévia e confirmação pelo Bulk Strategy Editor oficial, alterando somente `normal_spacing_rate` e `post_ath_spacing_rate`; nunca UPDATE manual de perfil/ledger. OPEN/TP e snapshots históricos permanecem intactos, e NEXT BUY do regime ativo passa pelo reconciliador com ownership, lease, CAS e confirmação de zero fill. Ver `docs/COINOPS_SPACING_STANDARDIZATION_20261009.md`.

### Topologia configurável por engine — 16/10/2026

- `trading_engines.slot_count` é a autoridade imutável da quantidade física;
  preparation, run e snapshots devem concordar. Ausência histórica significa
  25, nunca a quantidade de linhas retornadas. Leituras incompletas falham fechadas.
- O limite de validação de software desta release é 2..100, default 25;
  isso não certifica a capacidade de qualquer executor. Não redimensionar um
  motor financiado nem impor 100 sobre motores existentes. Versões históricas
  e relatórios devem conservar a configuração original.
- A prioridade canônica continua **até 15 elegíveis PRIMARY**, ordenados pelos
  ganhos conforme a regra vigente; os demais elegíveis são RESERVE. Para 100
  elegíveis, até 15/85, nunca uma proporção 60/40 implícita. Slots físicos não
  são renumerados; PRIMARY não significa os primeiros 15 números físicos.
- Uma NEXT BUY residente por engine continua sendo a invariante; N slots não
  autoriza N BUY simultâneas. Reserva de ordens por conta/par soma `N+1` por
  motor em todos os shards. Ownership permanece engine/order exato.
- Admissão de N exige perfil de carga certificado para a quantidade exata,
  runtime e política, incluindo fills concentrados/retries e isolamento dos
  irmãos. Certificação legada cobre somente 25; ausência de perfil retorna
  `CAPACITY_UNKNOWN / SLOT_WORKLOAD_UNCERTIFIED`. Nem uso atual baixo nem
  `ceil(N/25)` comprovam segurança. Projeção, histerese, whitelist, taxas, saldo
  não reservado, limites Binance, Watchdog e fleet parity são gates independentes.
- As referências anteriores a provas de 25 slots descrevem motores legados;
  em consumidores generalizados, a prova passa a exigir exatamente 1..N pelo
  valor canônico do motor/run, preservando identidade e integridade financeira.
- A topologia foi lançada no contrato 27; relatórios novos seguem a versão central vigente e snapshots históricos não são reescritos.
- Motores N>25 usam cotação BNB local à invocação por até 60s somente para
  contabilizar taxas, três retries extras GET compartilhados e até quatro
  reconciliações de SELL já reconhecidas em paralelo. BUY, PREPARED, criação e
  cancelamento continuam seriais. Falha drena as operações em curso antes de
  liberar lease. Motores de 25 conservam leituras/retries/loop anteriores.
- Observação de ordens N>25 usa o protocolo autenticado `order_observation_protocol=1`:
  ordem própria e seus fills no mesmo contexto, totais coerentes e confirmação
  GET limitada para fill/cancel concorrente. Ausência não é zero fill nem prova
  de cancelamento. O protocolo não autoriza POST, cache de estado financeiro ou
  adoção por conta/símbolo. Cotação BNB de uma leitura financeira obrigatória
  pode alimentar somente o contexto de taxas, sem estender seus 60s; trade BNB
  com comissão zero ainda exige cotação. Não exigir o protocolo de motores25.
- Lotes grandes têm checkpoints cooperativos somente após reconciliação e
  proteção integral dos TPs, nunca atualização fictícia de last_reconciled_at.
  O RPC deriva progresso monotônico sob lease/CAS; repetição não renova horário.
  Watchdog só classifica RECONCILING com prova fresca e posição/TP/ownership
  atuais válidos, por até 15min. Erro financeiro real prevalece. Ver
  `docs/COINOPS_LARGE_ENGINE_RECONCILIATION_20261016.md`.
- Acesso técnico Platform pode usar a CLI oficial autenticada se o connected
  app/MCP não expuser a organização. Validar ref/schema/RLS/histórico pelo
  verificador somente leitura em `tools/operations/check-coinops-supabase-access.ps1`;
  ver `docs/COINOPS_SUPABASE_ACCESS_20261016.md`. Não usar `.env.local` legado.

## Prioridade mensal de entradas — decisão autorizada em 26/10/2026

- `MONTHLY_GAINS_V1` substitui preço/lifetime como prioridade principal de novas
  entradas REAL: elegíveis abaixo da meta por gains do mês DESC em
  America/Campo_Grande; lifetime DESC e físico ASC apenas desempatarão. Meta
  individual atingida aguarda o dia 1º; somente N/N metas completas libera todos
  no mesmo mês, sem zerar gains (confirmação explícita do proprietário).
  OPEN/partial/evidência incompleta
  não recebem outra entrada. Preservar limites PRIMARY/RESERVE do ciclo e a
  exceção canônica de reentrada; prioridade mensal dentro do conjunto permitido.
- Níveis não comprometidos são um pool separado do slot/capital/histórico.
  Strategy Engine atribui preços aos slots prioritários; BUY residente só muda
  por cancelamento próprio ONLY_NEW reconciliado sem fill, lease e permutação
  atômica `allocate_live_monthly_entry_levels`. Fill concorrente vence; resposta
  ambígua exige readback. Provar origem de cada nível no checkpoint/snapshot,
  sem enfraquecer tick, referência, ownership ou geometria GRID. Não alterar
  OPEN/TP/gain/meta/spacing/capital nem reescrever snapshots históricos.
- UI diferencia rank desejado, preço prospectivo e BUY confirmada. Auditoria
  v31 exporta política, atribuições e fontes; snapshots antigos sem marcador
  conservam significado legado. Ver `docs/COINOPS_MONTHLY_ENTRY_PRIORITY_20261026.md`.

### Entrada prioritária a mercado — autorização de 01/11/2026

- `PRIORITY_MISSED_MARKET_V1`: somente o dono prioritário elegível de um nível
  prospectivo já atravessado pode entrar MARKET, com o saldo inteiro do próprio
  slot (principal + ganhos), sujeito a caixa Spot, BNB, filtros e caps. Nunca
  reduzir a compra para o mínimo nocional nem comprar todos os níveis em lote.
- Níveis prospectivos inferiores ficam na fila. MISSED histórico exige pedido
  explícito escopado a run/engine/slot/operação, prova de ausência de execução e
  evento imutável; não converter todo o histórico em ordens de mercado.
- Esclarecimento posterior do proprietário em 01/11: a recuperação explícita
  de uma operação MISSED identificada usa `EXPLICIT_OPERATION_V1`, como Rafael
  BTCBRL #7/operação8. Seu conjunto permitido fica restrito à operação autorizada
  para que outro slot com gains no novo mês não a mantenha abandonada. Preservar
  meta/elegibilidade do próprio slot, grupos ATH, proteção/concorrência da BUY
  residente e prioridade mensal normal após a recuperação. Autorizações antigas
  sem esse marcador continuam na fila normal; não inferir exceções em massa.
- BUY residente NEW/zero-fill só sai por ONLY_NEW e reconciliação; fill concorrente
  vence. OPEN/partial não são entradas perdidas. Ownership, lease, idempotência,
  prioridade mensal/15+Reserve, gain, spacing e TPs anteriores permanecem.
- Intent MARKET tem snapshot próprio, protocolo nativo 1 e clientOrderId único.
  TP da nova operação usa seu fill real, nunca o nível planejado atravessado.
  Não usar essa regra como complemento de uma posição parcial. Ver
  `docs/COINOPS_PRIORITY_MARKET_ENTRY_20261101.md`.
- Recuperação explícita com reinvestimento comprovado pode alinhar somente o
  limite unitário ao saldo próprio autorizado, sob lease/evento imutável e
  `ORDER_CAP_ALIGNMENT_V1`. Native CAS precede RPC atômica de metadados; exige
  balanço contribuição + PnL - taxas íntegro, sem aportes/ganhos manuais/dust
  ambíguos. Limites totais do motor/conta, posições, valores e irmãos não mudam.
  Protocolo ausente ou metadados divergentes mantém HOLD antes de cancelar BUY.

## Leitura ATH — 02/11/2026

- TP com rejeição rate-limit comprovada antes de POST (14/11): receipt HMAC
  distinta do retry GET, guard orderPostAttempted=false, release/claim sob lease
  e mesma identidade. Recovery legado somente SHA/fingerprint/root/SELL exatos,
  journal/PID e claim íntegros, fence+GET e arquivo original preservado. Protocolo
  unsent_tp_recovery_protocol=1 é obrigatório. POST incerto continua fechado.
  Ver `docs/COINOPS_TP_PRE_POST_RATE_RECOVERY_20261114.md`.

- Rate limit em GET autenticado de observação (14/11) cede ao worker normal,
  sem burst. Recovery legado ARM_ENTRY exige prova duas vezes de uma única
  LIMIT PREPARED nunca despachada, GET exato ausente, TP/ledger/health/caps,
  lease e CAS; preserva ordem/client/slot. Guard, fill, decisão/dispatch pendente
  diferente ou POST incerto continuam fechados. Nunca estender a create/cancel.
  Ver `docs/COINOPS_RATE_LIMIT_READ_RECOVERY_20261114.md`.

- Ticker público ATH (13/11): somente GET do `ath_reference_symbol` original,
  duas tentativas de até4s/250ms, sem fallback/cache. Timeout/rede/502/503/504
  tipados usam checkpoint normal; após bloqueio prolongado, cron pode retomar
  via VERIFIED_READ_RECOVERY com dois GETs frescos, perfil/snapshot idênticos
  duas vezes e todos os guardas financeiros/lease/CAS. Erros duros e legado
  ATH_TRANSITION_FAILED/UNCLASSIFIED nunca herdam essa exceção. Sem retry de
  transição/UPDATE/trading. Ver `docs/COINOPS_ATH_TICKER_READ_RECOVERY_20261113.md`.

- ATH REAL usa observação GET limitada em `ledger/ath_profile`; ausência,
  ownership/configuração inválida e permissão/schema continuam fechados.
  Recuperação legada somente em ATH_TRANSITION/root exatos, com perfil atual
  íntegro e inalterado provado duas vezes, snapshot/versão/regime/rates iguais,
  zero edição pendente e todas as provas financeiras/lease/CAS usuais.
  Nunca repetir transição/UPDATE/trading como retry de leitura. Ver
  `docs/COINOPS_ATH_PROFILE_READ_RECOVERY_20261102.md`.

## Recuperação de parcial terminal — 01/11/2026

- `ORPHANED_PARTIAL_RECOVERY_V1` é recuperação explícita de uma BUY parcial
  terminal abaixo do mínimo de TP, dentro da mesma operação e saldo do slot.
  Não é reentrada perdida nem redimensionamento da estratégia. Controle
  `PARTIAL_RECOVERY` autoriza identidade exata; worker canônico prepara um único
  complemento mínimo sob lease, evento imutável e RPC service_role. Binance,
  caixa, BNB, caps e orçamento de ordens continuam obrigatórios. TP agrega
  somente as duas BUY próprias comprovadas; nenhuma proteção global é relaxada.
  O gate local continua fechado até proteção e retomada oficiais. BUY parcial
  ainda residente não deve ser cancelada enquanto o TP não for executável.
  Ver `docs/COINOPS_PARTIAL_ENTRY_RECOVERY_20261101.md`.

## Backtests e Local

- tools/backtests e datasets físicos são simulação isolada; não são fonte normativa para produção.
- Backtest local nunca usa Supabase remoto, Vercel, service_role ou credencial produtiva.
- Declare dataset, período, parâmetros, seed, fórmula e limitações; preserve reprodutibilidade.
- Resultado de simulação não altera slot, saldo, gain, regra operacional ou migration sem tarefa de produto própria.
- Arquivos não rastreados de backtest pertencem ao trabalho existente até prova em contrário; preserve-os e nunca faça stage por conveniência.

## Integrações, Chrome e observabilidade

- Use APIs oficiais, timeout, retry finito, backoff, cache, rate limit e idempotência.
- Não transforme Binance/CoinGecko em polling por render; o cron/job mantém checkpoint e dedupe.
- Não introduza Resend, Mercado Pago ou biblioteca cross-repo apenas porque são padrões de outros produtos.
- Chrome/Computer Use local está pré-autorizado quando a tarefa depende de sessão autenticada. Preserve perfil, extensão e Native Messaging; não limpe/reinstale por rotina.
- Nenhum clique em Gain, Open, confirmação de redistribuição ou outra ação financeira serve como smoke.
- Logs devem ser estruturados, sanitizados e sem token, secret, PII ou payload financeiro desnecessário. Não adicione plataforma paga sem lacuna comprovada.

- Cache antirreplay do executor tem retenção própria e não é ledger de idempotência financeira. A manutenção isolada remove somente arquivos de nonce privados, regulares e de link único, com timestamp autenticado e mtime vencidos há pelo menos uma hora, sob flock exclusivo comprovado. Nunca expirar `.pending`, resultados de dispatch, journal, vault, registry ou claims financeiros. Disco com bytes livres pode estar sem inodes; saúde pública HTTP 200 não prova que requisições autenticadas funcionam. Falha de armazenamento exige diagnóstico do shard e recuperação financeira pelo reconciliador oficial, nunca limpeza manual de gates. Ver `docs/COINOPS_NONCE_RETENTION_20261019.md`.

- Persistência de auditoria REAL é um INSERT idempotente imutável por run/event_key, não uma etapa de trading a repetir. Resposta incerta exige GET do mesmo escopo e comparação do payload antes de eventual segunda tentativa limitada do mesmo evento; erro duro, divergência ou identidade ambígua permanece fechado. A recuperação automática de `COINOPS_LIVE_EVENT_PERSIST_FAILED` restringe-se a `AUDIT_EVENT`, exige nova reconciliação auditada posterior ao incidente, provas financeiras completas, decisões/dispatches assentados duas vezes e CAS do incidente exato sob lease. Nunca recriar o minuto histórico ausente nem declarar 503/timeout quando o wrapper legado descartou essa informação. Ver `docs/COINOPS_AUDIT_EVENT_RECOVERY_20261021.md`.

- `RESET_RECOVERED` é um marco histórico único por successor run/predecessor, não um snapshot renovável. Ler e validar o marco persistido antes de cogitar nova emissão; não comparar sua contagem de posições com a contagem atual nem reescrever payload/horário. O comparador genérico de auditoria continua estrito. A exceção de recovery para replay legado exige diagnóstico tipado exato de RESET_RECOVERED/READBACK_MISMATCH, chave do predecessor, marco íntegro anterior ao incidente, predecessor COMPLETED/sucessor único, além de todas as provas financeiras, reconciliação fresca, lease e CAS duas vezes. Outros mismatches continuam fail-closed. Ver `docs/COINOPS_RESET_MILESTONE_RECOVERY_20261022.md`.

- Feed histórico do painel é leitura opcional e não derruba posições/ordens
  verificadas. Eventos usam operator/account/engine/run exatos no índice atual;
  core GET-only limitado e falha isolada por motor. Error boundary exige RSC
  refresh + reset, com retry apenas transitório tipado e orçamento por episódio.
  Reconhecer WARNING de saldo é preferência visual por fingerprint/aparelho,
  nunca resolver ledger, liberar BUY ou apresentar espera como HEALTHY. Ver
  `docs/COINOPS_DASHBOARD_READ_RECOVERY_20261013.md`.

- Pausa intencional por conta fecha somente novas BUY de cada engine, sequencialmente,
  preservando OPEN/TP/fills/gain e o worker ACTIVE no registry com run PAUSED.
  PAUSED não recicla/reentra/reset nem retoma automaticamente. Ocultar Home exige
  prova integral e fresca de proteção e preferência persistente ADMIN; selector,
  ledger, auditoria e Watchdog permanecem. Falha real/ownership/TP/stale/incomplete
  reexibe a conta, nunca força verde. Reexibir não retoma BUY. Não executar pausa
  LIVE como smoke. Ver `docs/COINOPS_ACCOUNT_PAUSE_HOME_20261013.md`.

## Multi-account, isolamento e capacidade

- Saldo Spot físico fresco deve financiar novas BUY; capital lógico/Earn não
  substitui caixa. Falta de saldo aguarda reposição sem redimensionar estratégia
  nem interromper TP/fills. Claim ambíguo nunca é apagado para repetir ordem.
  Recuperação de rejeição pré-POST exige prova assinada e lease; compatibilidade
  histórica restrita: `docs/COINOPS_QUOTE_BALANCE_RECOVERY_20261007.md`.

- BNB Spot livre até 0.00001 é um aviso para reposição opcional, sem bloquear
  BUY. Saldo Spot da moeda da compra, filtros, caps e proteção de TPs seguem
  obrigatórios. O ledger contabiliza a comissão no ativo efetivo de cada fill.
  Evidências pré-POST assinadas e recuperação de ordens legadas conservam seus
  guardas de identidade e lease. Ver `docs/COINOPS_BNB_FEE_RECOVERY_20261011.md`.

- Diagnóstico de saldo completo é informativo, autenticado e por conta/moeda:
  todos os motores operacionais/shards, 25 slots, posição pelo custo, BUY própria
  residente comprovada e Spot livre contado uma vez. PENDING separado; cap não é
  alocação; Earn/locked externo/lucro futuro não são caixa. BNB guard não garante
  taxas futuras. Dado incompleto/obsoleto não certifica suficiência. Sem novo gate,
  cron ou mutação financeira: `docs/COINOPS_ACCOUNT_FUNDING_DIAGNOSTIC_20261013.md`.

- Coleta de orçamento account-global pode alinhar retry somente após amostra
  integral validada, usando intervalos/offset Binance originais, cooldown de
  5,5s, até 3 leituras/35s e margem de dispatch de 4s. Não estender validade nem
  repetir ordem. Sem prova, causa histórica permanece desconhecida; preservar
  razão tipada futura: `docs/COINOPS_ACCOUNT_BUDGET_WINDOW_20261013.md`.

- Hold de orçamento já superado deve ser encerrado pelo resolver canônico após
  reconciliação/proteção e antes de planejar entradas. Exigir ordem/decisão/ACK
  e CAS exatos; DEFERRED impede planejamento, sem limpar gates ou outro alerta.
  Não deixar um alerta SELL confirmado bloquear o RPC que antecedia sua baixa.
  Cada novo dispatch ainda exige orçamento fresco. Ver
  `docs/COINOPS_TP_BUDGET_PRIORITY_GUARD_20261105.md`.

- Watchdog operacional é server-side: crons Vercel, telemetria dos executores e reconciliação LIVE. Navegador, PC e Codex não são componentes do laço 24/7. A checagem rápida usa dados internos; Binance REST e qualquer correção de ordem passam somente pelo reconciliador com lease/idempotência por motor. Condição ambígua permanece `BLOCKED_SAFE` no menor escopo, com incidente persistido e push. Consulte `docs/COINOPS_SERVER_WATCHDOG.md`; não aumente o polling Binance para satisfazer um indicador visual.
- Push automático escala somente bloqueio persistente confirmado pelo Watchdog (120s, evidência fresca até 150s, identidade exata engine/account/run/shard/código e sem recovery). Lease adia até 10min; depois, bloqueio confirmado ainda OPEN/BLOCKED_SAFE pode notificar apesar do worker de proteção, sem starvation. RECOVERING nunca escala. WARNING, reconciliação, recuperação, pausa intencional, saúde do ativo e recomendações de capacidade ficam no painel. Executor OFFLINE persistente também exige prova Watchdog fresca. Revalidar antes de enviar e deduplicar por episódio/dispositivo, inclusive alerta raiz/derivado. Aceitação pelo provedor ou resposta incerta nunca autoriza reenvio cego; envio de teste é manual. Não resolver incidente financeiro para silenciar push. Ver `docs/COINOPS_BLOCKED_ONLY_PUSH_20261015.md`.
- Auditoria de refresh de capital usa GET completo paginado/escopado com retry limitado de observação; confirmação de evento permanece fora do retry. Recuperação legada de `COINOPS_LIVE_CAPITAL_AUDIT_UNAVAILABLE` só em root/stage exatos e após auditoria GET fresca, prova financeira integral, duas provas de dispatch/decisão e CAS sob lease. Erros duros/permissão/schema permanecem fechados. Ver `docs/COINOPS_CAPITAL_AUDIT_READ_20261015.md`.
- Leitura do ledger não confunde erro de provider com slots faltantes. GET-only: 2 conjuntos completos de até 5s/250ms, ordens paginadas e slots físicos únicos 1..25. Falha transitória usa checkpoint persistido; permissão/schema/dado incompleto permanece fail-closed. Retomada de erro legado exige reconciliação integral, TP/ownership/caps e CAS do mesmo incidente sob lease; nunca limpar gate/alerta manualmente. Ver `docs/COINOPS_LEDGER_READ_RECOVERY_20261007.md`.

- Registry usa GET-only completo e limitado, sem classificar UNKNOWN como transitório. Recuperação reconhece somente estágios GET comprovados com root/stage exatos. Monitor possui lease real, preserva causa primária e não fabrica freshness; recuperação explícita usa incidente único/CAS e prova de decisões/dispatches assentados. STALE genérico nunca vira autorização automática. Ver `docs/COINOPS_REGISTRY_MONITOR_RECOVERY_20261014.md`.
- Checkpoint bulk, gate de configuração, preparação, operador e cap usam a mesma política de observação GET-only limitada, nunca retry de uma mutação ou etapa financeira inteira. Recuperação de checkpoint legado exige origem CONFIG_UPDATE, zero edição PENDING/APPLYING/BLOCKED_SAFE em qualquer run do engine, gate false e prova financeira integral sob lease/CAS. Não usar recuperação para aprovar uma edição real. Ver `docs/COINOPS_CONFIG_READ_RECOVERY_20261007.md`.
- Target e totais de gains mensais REAL usam a mesma observação GET-only limitada. Não zerar contador na falha, não repetir crédito/trading e não contornar divergência de identidade/período/gains. Legado mensal só retoma sob prova integral e CAS: `docs/COINOPS_MONTHLY_LEDGER_RECOVERY_20261007.md`.

- Exposição account-global e routing por engine usam observação GET-only limitada
  (2 conjuntos completos/5s/250ms), com erro tipado e evidência sanitizada. Exposição
  exige páginas completas/contagem exata, ownership e 25 slots por run ACTIVE/PAUSED;
  leitura vazia/incompleta não é zero. Routing indisponível não é shard negado;
  binding ausente/estrangeiro/desativado continua fail-closed, sem fallback. Legado
  EXPOSURE_UNAVAILABLE só qualifica em ARM_ENTRY/root exato e após prova financeira
  integral sob lease/CAS. Não repetir POST financeiro. Ver
  `docs/COINOPS_EXPOSURE_ROUTING_READ_RECOVERY_20261014.md`.

- Encerramento de aviso ACCOUNT_ORDER_BUDGET não certifica orçamento Binance:
  alvo ausente não gera UPDATE; alvo existente exige o mesmo client/order,
  decisão concluída e ACK/reserva do shard correto. Repetição limitada somente
  ao CAS de resolved_at, após readback de resposta incerta, nunca ao trading.
  Erro legado só retoma com origem exata, prova financeira integral, decisões/
  dispatches assentados duas vezes e incidente inalterado sob lease. Permissão,
  schema e ambiguidade continuam fail-closed. Ver
  `docs/COINOPS_BUDGET_ALERT_RECOVERY_20261015.md`.

- O CoinOps é multi-account. Toda ação deve carregar explicitamente `operator_id`, `exchange_account_id`, `trading_engine_id`, ambiente e símbolo ao atravessar account → engine → job → lease/lock → reconciliação → alerta → kill switch. Falha local bloqueia somente o engine afetado; kill switch global exige causa sistêmica comprovada.
- Norma autorizada em 04/10/2026: a conta pode possuir N motores, inclusive do mesmo símbolo, em N executores. O `trading_engine_id` pertence a exatamente um shard imutável; a conta não fica presa ao shard. Novos motores podem usar outro executor certificado sem mover os existentes. O campo antigo `exchange_accounts.executor_shard_id` é compatibilidade/bootstrap, nunca autoridade de roteamento de um motor. A implementação e os gates ainda precisam de prova antes da liberação; consultar `docs/COINOPS_MULTI_ENGINE_MULTI_SHARD.md`. Não rotacione IP para contornar rate limit Binance nem rebalanceie LIVE automaticamente.
- Capacidade é medida, não deduzida do número de usuários. Antes de admitir nova carga, exigir telemetria fresca do shard, custo incremental conservador e headroom para recovery: peso Binance/IP, CPU, RAM, backlog, reconciliação, heartbeat e retries. Se a evidência estiver ausente, a decisão é `CAPACITY_UNKNOWN`, nunca um SIM inventado.
- Planeje SCALE_OUT/novo IP antes da saturação de peso Binance; SCALE_UP somente se CPU/RAM forem o gargalo medido. Nenhuma conta pode consumir o headroom de recuperação das demais. Não crie VPS/IP/recurso cobrável sem autorização.
- O modelo de decisão fica em `apps/web/lib/coinops-capacity/capacity-manager.ts`. O gate de admissão somente é considerado ativo após migration, coleta contínua, publicação do executor e web, e smoke comprovados. Motores existentes não dependem do Capacity Manager para operar; indisponibilidade dele bloqueia apenas novas ativações.
- Admissão canônica: `coinops.executor_capacity_policy()` e `preview_executor_admission` são a única fórmula usada pelo preview, ASSIGN e reserva serializada. `capacity-manager.ts` classifica saúde/pressão; regressão SQL exige paridade dos thresholds. Perfil comum: 6000/min, projeção <=65%, reserva única de 35%, incremento conservador de 900 (não chamar de p95 medido). Política v3: média dos máximos por minuto em 15 min, pelo menos 15 amostras; pico histórico somente OBSERVE, que pode coexistir com SIM. Histerese persistida pelo coletor por shard/ambiente/+N: reabrir após 10 min contínuos com projeção <=60%; bloquear quando média projetada >65%, atual >=75% ou atual projetado >=90%, preservando gates de freshness/recursos/Watchdog. GET/reload nunca avança o relógio. Não há cota de sete motores. Ver `docs/COINOPS_ADMISSION_HYSTERESIS_20260930.md`.
- Todo novo shard herda defaults da política, Node/release do `fleet-release.json`, e permanece sem admissão até `capacity-preflight.mjs --record` no control plane autorizado. A certificação exige FLEET_PARITY_PASS de todos os habilitados; SQL revalida política, runtime da telemetria, IP, registry e Watchdog por shard. Falha só bloqueia novas admissões; não pausa motores. Reexecutar após mudança de runtime/política/IP e antes de onboarding. Ver `docs/COINOPS_CAPACITY_AUDIT_20260929.md`.
- Fechamento de rollout (27/10/2026): `DEPLOY_HEALTHY`/`FLEET_PARITY_PASS` não
  concluem a publicação se a certificação de admissão ainda aponta a outra release.
  Após atualizar sequencialmente todos os shards habilitados, usar o preflight
  oficial e conferir `plus_one.ready.ready` em cada um. A CLI autenticada existente
  é suportada por `node tools/operations/certify-executor-admission.mjs --record
  --ssh-key CAMINHO_DA_CHAVE_EXISTENTE`, sem exportar secrets ou tocar motores.
  O comando padrão/`--verify` é somente leitura. Nunca atualizar atestação por
  UPDATE manual ou copiar perfil 50/100 entre releases; não alterar timers nem
  forçar CAPACITY_OK. Ver `docs/COINOPS_CAPACITY_READINESS_20261027.md`.
- Política vigente desde 04/12/2026, `capacity-v4-20261204`: projeção sustentada
  incluindo reservas e nova carga admite até 70% (4200/6000). A margem nominal
  é 30% e a reabertura ocorre na próxima amostra saudável até o mesmo teto.
  A faixa antiga de 60% e os 600 segundos são históricos. Permanecem 15
  amostras, limites críticos atuais de 75% e de projeção instantânea de 90%,
  critérios de saúde, certificação, Watchdog e reserva serial. Pico histórico
  ainda pode mostrar OBSERVE com +1 SIM. Ver `docs/COINOPS_ADMISSION_HYSTERESIS_20260930.md`.

### Contrato multi-shard e onboarding

- Roteamento canônico: `operator_id + exchange_account_id + trading_engine_id + environment + executor_shard_id`, resolvido no backend pelo motor. Símbolo, posição visual e bootstrap da conta não identificam um motor. Um engine desconhecido nunca cai no Executor 01. O backfill mantém cada motor no executor onde já opera; alterações posteriores do shard do engine são proibidas. O antigo RPC de reatribuição staged não autoriza mover motores sob este contrato: sua compatibilidade deve ser revisada/guardada antes da nova release.
- Cada vínculo conta/executor exige validação própria de credencial e whitelist no IP correto, mantendo todos os IPs anteriores. A identidade física Binance permanece única por conta/operador, não por shard; uma chave nova não transfere ownership. Não copiar vault, private keys, credenciais Binance ou estado entre executores. Credencial de outro shard é inserida pelo proprietário via painel/HTTPS e armazenada apenas no vault daquele shard; nenhum secret retorna ao browser.
- Exceção operacional expressamente autorizada em 16/10/2026: somente Thyely
  01→03 pode reutilizar a mesma credencial por transferência SSH autenticada,
  cifrada no próprio 01 para chave efêmera do 03 e recriptografia no cofre do
  destino. Não exportar ao notebook/browser/chat/log nem copiar vault/HMAC/estado.
  Validar UID global, permissões e whitelist/IP antes de registrar. A validação
  de credencial já instalada sem vínculo exige admissão e prova oficial; não
  ativa motor. Ver `docs/COINOPS_INSTALLED_CREDENTIAL_REVALIDATION_20261016.md`.
- Exceção autorizada em 25/10/2026: Samya 03→02 pode reutilizar a mesma
  credencial pelo mesmo relay cifrado, após whitelist e UID/permissões/IP
  comprovados nos destinos. Somente ciphertext atravessa o notebook; não copiar
  vault, HMAC, chave privada, journal ou claims. Isso não ativa nem migra motores.
- Binance request weight é por IP; `ORDERS` e filtros de conta são compartilhados entre chaves/IPs. Admissão e dispatch multi-shard exigem amostra assinada recente, inventário completo e reserva serializada por conta, sem reset presumido, bypass, quota fixa de motores ou polling por render. Conservar orçamento para proteção/recovery. Motores do mesmo par exigem STP maker-preserving (`EXPIRE_TAKER`) em todos os transportes envolvidos: nunca usar EXPIRE_MAKER/BOTH para cancelar ordens de outro engine. Suporte publicado pela Binance, sozinho, não prova enforcement.
- Ownership de BUY/TP/NEXT BUY/fill/cancel/recovery exige namespace determinístico do engine e identidade exata de ordem. `CANCELED`, account+symbol, orderId avulso ou flag do caller nunca são prova de ownership. Locks/leases/run/ledger/slots/strategy/ATH/meta/cap/recovery são por engine. Watchdog e falhas são do engine/shard afetado, nunca dos irmãos por compartilharem conta/símbolo.
- Account UUID e identidade física Binance são fronteiras distintas: a mesma identidade Binance não pode ganhar outro dono em outro shard. Claims de identidade ficam server-side, sem UID/secret no frontend; falha de claim impede nova ativação.
- Cadastro: ASSIGN por capacidade fresca → exibir executor/IP → whitelist e credential → Preview → gate final serializado → Activate. Atribuição não reserva capacidade indefinidamente. Revalidar no último instante; não mover contas existentes nem desligar um motor para abrir espaço.
- Filas concorrentes LIVE e Testnet são limitadas e independentes por shard. Locks/idempotência financeiros continuam por engine/run. Falha de transporte ou deploy de um shard não deve monopolizar a fila do outro.
- Configuração web multi-shard é server-only (`COINOPS_EXECUTOR_SHARDS_JSON`); cada entrada tem IP/base/HMAC exclusivos. Executor usa `COINOPS_EXECUTOR_SHARD_ID` e rejeita envelope de shard divergente antes de acessar vault/exchange. Não copiar credenciais, locks ou estado do Executor 01 para um novo executor.
- Novo shard pode usar `COINOPS_EXECUTOR_XX_CONFIG_JSON` server-only dedicado para preservar um JSON `sensitive` existente sem decrypt/substituição. Não sobrescreve IDs já configurados; exige IP/HMAC exclusivos e os mesmos gates canônicos. Nunca tornar secrets recuperáveis para facilitar scale-out. Ver runbook de shard.
- Peso Binance é orçamento de cada IP, jamais soma de orçamentos de IPs diferentes. Shard vazio coleta evidência pública limitada; ausência de métrica não é peso zero nem capacidade disponível. Alertas incluem shard e contexto de conta/engine quando aplicável; ausência de telemetria não resolve incidentes anteriores.
- Production e Testnet possuem evidência de request weight separada por host. Production mantém sua tabela de capacidade; Testnet usa amostra por ambiente e inventário de contas autorizadas no vault combinado com engines do ledger. Ausência desse payload em executores antigos bloqueia apenas nova admissão Testnet, nunca sua execução existente. Não atribuir peso fictício Testnet ao budget Production.
- Deploy/rollback de novo executor usa GitHub/main + SHA completo, release imutável, health exato e estado persistente separado. Não dependa de checkout ou arquivo particular de PC/notebook. Nunca reinicie o Executor 01 para testar o Executor 02.
- Deploy e rollback de qualquer executor exigem leitura/import do código como `User`/`Group` reais do systemd antes de restart, não apenas como root. Código público usa `umask 022`; env/vault/estado mantêm permissões privadas. Usar `deploy-legacy.sh` somente no checkout estabelecido do Executor 01 e `deploy-shard.sh` nos demais; ambos usam `runtime-preflight.sh`. Incidente EACCES causado por root/umask077 nesta manutenção e procedimento seguro: `docs/COINOPS_SHARD_DEPLOY_RUNBOOK.md`.
- Não declarar a infraestrutura ativa com base apenas no código: conservar gates, SHA, IP, health, migrations, smoke e limitações no runbook/relatório da entrega. Teste de fixture não comprova uma ordem Binance Testnet real nem entrega física de push.

### Paridade obrigatória dos executores

- Regras, runtime e contrato financeiros são comuns a todos os shards, atuais e futuros. IP, HMAC, vault, contas e limites por conta permanecem isolados: paridade nunca significa copiar configuração privada ou capital.
- A release comum revisada está em `apps/live-executor/deploy/fleet-release.json`. Alteração de runtime exige publicação sequencial para TODOS os shards habilitados descobertos no registry oficial, seguida de `fleet-parity.mjs --check-code` e `--verify`. Um health individual ou SHA declarado não basta: conferir código público por fingerprint, processo, Node, identidade/IP e freshness. Nunca encerrar rollout sem `FLEET_PARITY_PASS`.
- Novos shards usam a mesma release e entram na verificação automaticamente. Bootstrap/DEPLOY_HEALTHY individual não significa pronto para onboarding. Diferença durante janela rolling autorizada é transitória, não PASS final. Divergência de paridade não autoriza kill global, restart automático, troca de credenciais, migração de contas ou ordem corretiva.
- Mudança exclusivamente web que não altera o grafo de runtime do executor não exige restart de VPS. A Strategy Engine/reconciliação server-side é compartilhada, não copiada como regra particular de uma conta. Procedimento e evidência: `docs/COINOPS_EXECUTOR_FLEET_PARITY.md`.
- Fechamento de rollout exige também a versão aceita pela web: promover os
  parâmetros públicos VALIDATED_VERSION e NEXT_VALIDATED_VERSION de cada shard
  para o alvo comprovado. NEXT de janela antiga expirada ainda prevalece sobre
  o base; não ampliar allowlists/janelas nem tocar HMAC/credenciais. Conferir
  `/api/coinops-executor-observations` autenticada e painel em Production antes
  de declarar conclusão. Verificador somente leitura: `tools/operations/executor-version-config.mjs`.

## Custos & Operação (FinOps ADMIN)

- Handoff autorizado de 25/10/2026: somente Renato/Jenny podem passar a
  OFFBOARDED com gestão dos clientes, sem cancelar TPs ou encerrar posições.
  Somente os dois engines Samya podem migrar 03→02 pelo protocolo auditado sob
  lease/CAS, origem cercada e parada, Admission e prova exata do destino. Não
  usar UPDATE manual ou remover os guards de identidade. Relatório v30 distingue
  histórico arquivado de estado atual. Ver `docs/COINOPS_CONTROLLED_HANDOFFS_20261025.md`.

- Redução de custo comprovada em 05/10/2026: watchdog/LIVE/Capacity/push continuam
  a cada minuto. Não recriar supervisão Codex de 2h: a automação existente usa
  auditoria diária. Alertas de capacidade saudáveis não fazem UPDATE vazio;
  transições reais permanecem imediatas. Logs LIVE saudáveis são sumários amostrados,
  nunca substituem o ledger; falha/retry/recovery e transição não são amostrados.
  Custos faturados, incluídos e projetados permanecem separados. Ver
  `docs/COINOPS_VERCEL_COST_AUDIT_20261005.md`.

- `/custos-operacao` é exclusivamente ADMIN; VIEWER não acessa custos internos nem APIs FinOps. Tabelas `coinops.finops_*` são server-only, com RLS e escopo tenant/operator.
- Capital Binance e P&L de estratégias nunca são receita da plataforma. Custos seguem `REAL > ESTIMADO > RATEIO_ESTIMADO > INDISPONIVEL`; `MANUAL` identifica entrada/evidência, não cobrança confirmada. Sem fatura não significa custo zero.
- Política Vercel V1.2 (29/11/2026): a tela lê snapshots persistidos; atualização administrativa exclusivamente sob demanda. O cron FinOps de seis horas foi removido da agenda Vercel. Conferência de fornecedores pertence ao coordenador mensal global existente, dia 1 às 17h America/Campo_Grande, mês anterior; não criar outro cron mensal CoinOps. A projeção administrativa de mês corrente não substitui o fechamento. Não acoplar billing, câmbio ou FinOps a trading, watchdog, admissão ou reconciliação com escrita. Falha de billing não bloqueia nenhum motor.
- O botão Atualizar dados preserva autorização ADMIN, lease/fencing e cooldown móvel de seis horas para fornecedores. Pode atualizar capital e telemetria separadamente, com snapshot read-only pelos executores e cooldown operacional persistido de 60s; nunca reaplicar o cooldown de billing ao capital. Preservar datas de cada fonte e distinguir coleta parcial. A rota cron autenticada permanece como mecanismo controlado sem agendamento; somente `syncAllFinops` habilita `SCHEDULED`: nunca aceitar esse modo/force do browser. Coleta operacional, ajuste manual sem coleta externa e reparo FX não alteram o relógio dos fornecedores. Ver `docs/COINOPS_FINOPS_DELIVERY.md`.
- Preservar moeda original, fonte/data, método de rateio, período do fornecedor e câmbio congelado em cada snapshot. USD não equivale a USDT. Tarifas documentadas são estimativas, nunca valores pagos.
- Registry descobre executores automaticamente; preço de um novo recurso precisa de evidência/configuração, não herda US$6 cegamente. Regras e limites: `docs/COINOPS_FINOPS_PROVIDERS.md`.

## Variáveis — nomes, nunca valores

Descubra sempre o conjunto atual no runtime e nos exemplos. O inventário auditado inclui:

- Públicas/config de cliente: NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY, NEXT_PUBLIC_SITE_URL, NEXT_PUBLIC_APP_NAME.
- Config server-side: SUPABASE_DATA_SCHEMA, COINOPS_SERVICE_TENANT_ID.
- Secrets: SUPABASE_SERVICE_ROLE_KEY, CRON_SECRET.
- Billing opcional server-side: FINOPS_DIGITALOCEAN_TOKEN (inventário de recursos, leitura), FINOPS_VERCEL_TOKEN (billing, leitura). Sem credencial, preservar preço/rateio documentado e identificar a origem; não inventar sincronização de fatura.
- Teste/build: PLAYWRIGHT_BASE_URL, NEXT_DIST_DIR, CI, NODE_ENV.

NEXT_PUBLIC_ é público e nunca recebe credencial. Nunca copie secret produtivo para arquivo local, Git, URL, log, screenshot ou relatório.

## Contrato obrigatório de auditoria e relatórios

Toda nova regra operacional, estado de slot, tipo de ordem, mecanismo de execução, regime, meta, aporte, reciclagem, proteção ou comportamento que possa alterar decisões do robô deve ser incorporado à camada de auditoria/relatórios na mesma entrega, com testes correspondentes. Nova regra sem observabilidade/exportação = tarefa incompleta.

- Central: `/relatorios`; exports autenticados em `/api/coinops-reports`, sempre no escopo de produto, tenant e usuário com RLS.
- Contrato versionado: `apps/web/lib/coinops-reports`, `report_version = 35`, com topologia canônica por engine, progresso cooperativo sem fabricar reconciliação, observação própria coerente de ordens/fills, roteamento e isolamento por shard, evidência de atribuição/retry do trading, proteção da pausa intencional, auditoria final imutável e marcos históricos de reset sem reemissão, autoridade distribuída por motor e supervisão técnica por partição. Inclui o pool de níveis prospectivos dos slots guardados, separado de fills históricos. Declaração de identidade não substitui certificação de runtime, credencial e capacidade; ausência de evidência não é READY. Ao mudar semântica ou formato, versionar e atualizar fontes, regras, checks, CSV/JSON, documentação e testes juntos.
- Aporte aplicado ao slot da NEXT BUY: o reconciliador oficial pode atualizar quantidade no mesmo preço somente após prova de aporte, BUY sem fills, caps sincronizados e suporte `ONLY_NEW`. OPEN/TP nunca são ampliados; fill concorrente vence a substituição. Ver `docs/COINOPS_NEXT_BUY_CAPITAL_REFRESH.md`. Não usar cancelamento manual, MARKET complementar ou outra implementação de estratégia.
- Preservar identidade física de slots, histórico imutável, separação SHADOW/TESTNET/REAL e origem da evidência. Lacunas históricas, snapshots atuais e ambiguidades devem ser explícitos; não transformar ausência de evidência em PASS ou zero.
- Relatório é somente leitura. Nunca iniciar execução, reconciliação com escrita em exchange ou operação financeira para gerar relatório/smoke.
- Persistência UTC; apresentação auditável em `America/Campo_Grande`; exportação sem secrets. Consulte `docs/COINOPS_REPORTS_V1.md`.

## Saúde do Ativo — fronteira obrigatória

- `apps/web/lib/coinops-asset-health` é informativo e read-only em relação ao trading. BTC/SOL usam fontes públicas, coleta server-side, snapshots e regras determinísticas. Ver `docs/COINOPS_ASSET_HEALTH.md` e `docs/COINOPS_ASSET_HEALTH_SOURCES.md`.
- `BINANCE_HEALTH_CANNOT_TRADE`: Saúde da Binance usa o mesmo pipeline de snapshots/eventos, probes públicos e telemetria por shard. Falha de um executor/IP/key não é falha global Binance. PoR sem feed verificável é dado indisponível, nunca solvência presumida. Não importar cliente de ordens/saques/transferências nem acoplar status a trading.
- `STRUCTURAL_RISK` nunca significa SELL ALL, PAUSE, cancelar ordens, mudar estratégia, slots, ciclos, ATH, spacing, TP, NEXT BUY, kill switch ou Capacity Manager. Qualquer acoplamento futuro exige nova decisão arquitetural explícita do usuário.
- Watchdog observa somente execução/freshness/falhas do coletor; saúde estrutural não entra na saúde ou recuperação dos motores. Alertas usam outbox separada e ADMIN, nunca `robot_v1_live_alerts`.
- GET lê snapshots persistidos; não coleta fontes nem prolonga validade ou promove status. Sem evidência recente: DADOS INSUFICIENTES, nunca falso verde/vermelho. Preço não é sinal de risco estrutural.
- Testes direcionados: `npm run test:asset-health`; SQL concorrência/RLS local: `npm run test:asset-health:sql` (PostgreSQL local descartável, nunca Production). Histórico começa na implantação, sem preencher datas passadas artificialmente.

## Entrega e fechamento

Relate de forma proporcional:

- resultado e causa raiz;
- arquivos/dependências alterados;
- testes, lint, typecheck, build, E2E/smoke realmente executados;
- páginas/viewports e Console/Network efetivamente inspecionados, quando houver navegador;
- project ref, schema, tenant/escopo e migrations;
- qualquer operação financeira: preview, confirmação, idempotency key/hash e resultado, sem dados sensíveis;
- SHA, branch, push e deployment;
- limitações e pendências reais.

Nunca declare teste, migration, operação financeira, webhook, READY, smoke ou produção sem prova.

## Padrão global de sites sem fricção e mensuração (30/10/2026)

Todos os sites e landing pages atuais e futuros seguem o padrão OnPlay: navegação rápida, sem bloqueios e sem banners invasivos de cookies. Remover somente avisos desnecessários; tecnologias opcionais que dependem de consentimento mantêm escolha explícita, discreta, acessível e não bloqueante de aceitar, recusar e configurar/alterar preferências. Silêncio, navegação ou clique WhatsApp nunca significam aceite. Não contornar recusa por Pixel, CAPI, fingerprinting ou identificadores ocultos.

Priorizar contadores operacionais próprios, agregados e minimizados de páginas e cliques WhatsApp/telefone quando a finalidade e base legal permitirem. Não armazenar nomes, números de visitantes, mensagens, IP completo, cookies de visitante, IDs persistentes ou reconstruir sessões de quem recusou. Dedupe técnica usa apenas recibo efêmero de evento; falha de analytics nunca bloqueia o contato. Registrar produto/empresa, seção/CTA, período e origem apenas quando legitimamente conhecida. Preservar LGPD, ANPD e políticas Meta/Google.

Componentes-base, templates e páginas legadas herdam a regra. Master e cliente usam a mesma fonte agregada por empresa/período/filtro, com cobertura explícita e indisponível diferente de zero. Não somar cliques operacionais e autorizados nem tratar clique como conversa, lead qualificado ou venda. Eventos publicitários, conversas recebidas e resultados comerciais permanecem separados. Preservar isolamento, consentimento, RLS, Auth, integrações e campanhas. Validar aceite/recusa/sem escolha, mudança posterior, mobile, falha de rede, repetição, navegação e isolamento usando fixtures sem conversões comerciais falsas.

### Continuidade — referência Hostinger (30/10/2026)
Preservar os modos de consentimento válidos por site, inclusive Google Consent Mode avançado já existente: defaults negados, ads_data_redaction, sem cookies publicitários ou IDs de clique antes do aceite. Meta e demais tecnologias opcionais dependem da autorização aplicável. Não substituir silenciosamente o modo avançado por bloqueio total e não copiar carregamento presumido do Hostinger. A coleta operacional própria continua separada, agregada, com recibo efêmero/deduplicação e retry finito, sem identificar visitantes e sem bloquear WhatsApp. Labels, metas, campanhas e orçamentos permanecem intocados.

## Coordenação econômica V7 — contrato de transição

- A implementação Node não prova que o handoff ocorreu. Confirmar o assignment
  persistido por engine/run e a geração/barreira efetivamente observadas antes
  de afirmar fonte LIVE ou retirar o cron Vercel.
- Autoridade compartilhada usa lease canônica, handle opaco e geração crescente;
  DML financeiro e POST/DELETE nativos aplicam fencing. Flags/capabilities locais
  não substituem esses controles. Nunca limpar lease ou atribuir por UPDATE.
- Node usa somente sessões Auth técnicas restritas CoinOps por tenant/shard;
  service_role/signing key do Platform nunca vai para VPS. Grants/RLS e bindings
  são independentes para writer e executor-fence.
- Depois do cutover, novas ativações prístinas ativam e atribuem atomicamente;
  ACTIVE sem assignment não é adotado por retry. O Watchdog executa fallback
  somente quando o control plane atribuiu explicitamente a fonte VERCEL; a
  frota all-NODE não ganha um segundo loop financeiro permanente.
- Preservar supervisão independente, report v34, recovery durável de resposta
  pré-POST perdida e encerramento gracioso. Procedimento, certificação e rollback:
  `docs/COINOPS_COORDINATOR_HANDOFF_V7.md`.

## Meta acumulativa REAL — decisão de 03/11/2026

Comparação de metas JSONB é estrutural, independente da ordem das propriedades.
Não reemitir MONTHLY_PRIORITY_REFRESHED por ordem de campos. Recovery do replay
tipado desse evento exige prova histórica e financeira duas vezes sob lease/CAS;
não relaxar mismatch genérico nem alterar evento original. Ver
`docs/COINOPS_MONTHLY_AUDIT_REPLAY_20261104.md`.

`CUMULATIVE_LIFETIME_V1` substitui a meta mensal resetável nos engines adotados.
Meta acumula competências desde o primeiro BUY reconciliado original do engine
em America/Campo_Grande, incluindo predecessor runs. Progresso e prioridade usam
lifetime confirmado DESC, físico ASC. Não zerar ganhos/âncora em dia1/reset/deploy.
O valor configurado é individual; edições do Bulk Editor vigoram na próxima
competência, preservando metas passadas. A exceção de mesma competência exige
todos os disponíveis para entrada na meta, com conjunto físico/evidência íntegros;
OPEN/partial/MISSED/bloqueado não entra outra vez nem impede a exceção dos demais.
Preservar PRIMARY/RESERVE, reentrada, preços comprovados e protocolo de uma BUY.
Adoção/virada não reancora o ticker; troca residente só pelo ONLY_NEW/lease/CAS
oficial. Histórico sem marcador conserva a política original. Ver
`docs/COINOPS_CUMULATIVE_SLOT_GOALS_20261103.md`.

### Pool de níveis livres — decisão expressa de 24/12/2026

`UNCOMMITTED_LEVEL_POOL_V1`: quem atingiu a meta acumulativa permanece guardado;
os demais elegíveis reutilizam seus níveis prospectivos livres para manter a
sequência de entradas. Níveis são permutados independentemente do capital e da
identidade do slot. CLOSED somente doa com posição zero, TP próprio FILLED já
creditado, operação reconciliada e nenhuma ordem ativa/ambígua. O proprietário
guardado recebe apenas uma referência futura na cauda do pool, sem nova BUY,
sem mudar sequência, gains, aporte ou histórico. OPEN/partial/MISSED e níveis
atravessados não são doadores. Preservar PRIMARY/RESERVE e exceções canônicas.
Troca residente exige ONLY_NEW, cancelamento confirmado, lease/CAS e readback;
fill concorrente vence. Não reancorar ao ticker nem criar níveis. Política,
fontes e papel guardado são auditados no contrato v35. Ver
`docs/COINOPS_GOAL_HELD_LEVEL_POOL_20261224.md`.

### Início da apuração em outubro — ajuste autorizado de 03/11/2026

Setembro/2026 foi teste e não acumula meta nos motores que começaram nesse mês.
A correção única `EXCLUDE_SEPTEMBER_TEST_V1` inicia a apuração em outubro, sem
apagar gains de setembro: meta individual2 resulta outubro2/novembro4/dezembro6;
meta7 resulta7/14/21. A primeira BUY original continua em `execution_anchor_at`
e no evento imutável com políticas antes/depois. Motores iniciados em outubro ou
posteriormente conservam sua própria âncora, nunca são retrodatados. Aplicação
somente pelo RPC service_role `correct_cumulative_goal_october_start`, com
CAS, lease breve própria e engine reconciliado/assentado. Não limpar lease alheia,
gates ou alertas. Worker existente atualiza ranks prospectivos em PRESERVE_LEVELS;
OPEN/TP, lifetime, capital, parâmetros e snapshots históricos permanecem intactos.

Exceção adicional autorizada em 03/11/2026: somente Thyely/SOLBRL, engine
`fa551904-15da-4e17-8259-b0a76e206fac`, meta mensal3, iniciou no fim de outubro
e apura a partir de novembro: novembro3/dezembro6/janeiro9. Usar o RPC específico
`correct_thyely_goal_november_start`, com os mesmos guards/lease/CAS/auditoria.
Manter o gain já reconciliado e a primeira BUY original; não aplicar a exceção
a outro engine, mesmo símbolo/conta, nem alterar as metas dos demais motores.

## Orgânico 360° V1 — site institucional (18/12/2026)

Novos sites públicos seguem a [norma canônica Orgânico360/SEO](https://github.com/rafaelfreze/onplay-fiscal/blob/main/docs/marketing/seo-organico-360-v1.md) e o [contrato institucional nativo](docs/marketing/platform-measurement-v2.md): identidade/conteúdo factual, canonical, sitemap, robots, dados estruturados coerentes, metadados sociais e integração à Central existente com evidência/cobertura. Preservar design aprovado, privacidade, áreas protegidas e preferências de treinamento; não criar outra Central, crawler residente, cron ou conector Google.

Esta referência alcança somente o site institucional público de CoinOps, sem telemetria de operações autenticadas, preços/assinaturas, apps nativos ou processos financeiros/trading. O core institucional V2 permanece isolado e preservado. A extensão SDK1.5.1 acrescenta fonteV3/IA prospectiva por opt-in institucional, com migrations e receiver/export próprios conforme o contrato acima. Banco/readback e reader/receiver compatíveis precedem captura; antes da ativação, ausência é indisponível, nunca zero. Não inferir origem, reconstruir histórico nem ativar flags de outro produto. Instalar SDK isoladamente não comprova cobertura. Nenhuma mudança de treinamento, engine ou operação decorre deste padrão.
