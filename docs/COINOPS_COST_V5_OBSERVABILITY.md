# CoinOps V5 — cobertura operacional e consolidação administrativa

Data da inspeção: 05/12/2026. Código-base: `e2a2acb3f6b86968edb581f508f9346dc2ad3e0d`.
Produto CoinOps; projeto Supabase `otdfpmsegjxpqrzisfmi`; schema `coinops`; Vercel `cripto` (`prj_GNCqXG8MVG2ePgU3y6vuosz06GoR`).

## Resultado e limite da decisão

O ledger financeiro, os incidentes persistidos, o Watchdog e os registros dos executores já fornecem a maior parte da investigação de trading. **Essas fontes não comprovavam, sozinhas, uma alternativa completa ao Observability Plus.** Os erros do orquestrador anteriores à descoberta de motores ficavam somente no console Vercel, e o journald não tinha retenção de 30 dias comprovada.

Esta entrega acrescenta um registro compacto por invocação autenticada dos cinco jobs críticos. A alteração é aditiva e não muda execução financeira, cron, prioridade, ordens, leases, recuperação ou alertas. A migration e a publicação precisam ser comprovadas pelo responsável pela entrega; testes locais não certificam retenção ou cobertura já ativas em Production.

Persistem limites para import/boot com falha antes do handler, OOM, término forçado e timeout de plataforma que impeça finalizar o registro. A leitura gratuita dos logs Vercel ajuda a investigar imediatamente esses casos, mas não equivale a um arquivo de 30 dias nem a um canário independente do coordenador. Não declarar remoção de Plus certificada enquanto esses limites não tiverem uma resposta operacional comprovada.

## Evidência atual das VPS — somente leitura

SSH autenticado em 05/12/2026, 15:19:11–15 UTC; serviço `coinops-live-executor`, usuário/grupo `coinops-executor`:

| Evidência | Executor 01 | Executor 02 |
|---|---|---|
| IP | 46.101.104.48 | 164.90.223.159 |
| Saída systemd | `StandardOutput=journal` | `StandardOutput=journal` |
| Journald persistente | `/var/log/journal`, aproximadamente 2,4 GB | `/var/log/journal`, aproximadamente 2,4 GB |
| Primeiro registro retido do serviço | 27/11/2026 10:22:45 UTC | 24/11/2026 17:47:19 UTC |
| Último registro observado | 05/12/2026 15:19:11 UTC | 05/12/2026 15:19:15 UTC |
| `MaxRetentionSec`/`SystemMaxUse` explícitos | Não | Não |
| Garantia comprovada de 30 dias | **Não** | **Não** |

Foram consultados apenas propriedades do serviço, configuração pública do journald, datas e ocupação. Não foram lidos env, vault, chaves Binance ou corpos financeiros. Não houve escrita remota nem restart. A presença de 8–11 dias atuais não prova retenção futura; a rotação por tamanho pode remover registros antes de 30 dias.

O `finally` do handler nativo registra identidade técnica de requisição/decisão, ação, resultado, código HTTP, latência e timestamp (`apps/live-executor/src/server.mjs`, função `createExecutorHandler`). O caminho `withWriteIdempotency` em `security.mjs` conserva resultado/pending financeiro em disco. Esses arquivos são mecanismos de segurança e não são candidatos a limpeza administrativa ou retenção de logs. Não usar um histórico de GETs no executor como prova de que um cron Vercel que nunca iniciou executou corretamente.

## Matriz de cobertura

| Necessidade | Fonte anterior existente | Acréscimo desta entrega | Limite / requisito de validação |
|---|---|---|---|
| Ordem, fill, posição, TP, capital e gains | Ledger por engine/run/slot e eventos financeiros imutáveis | Nenhum; nenhuma duplicação de ledger | Reconciliação oficial continua sendo a autoridade |
| Erro de um motor e recuperação | `robot_v1_live_alerts`, `watchdog_incidents`, recuperação sob lease/CAS | Outcome agregado do cron correlacionado por release e horário | `SUCCEEDED` do job não significa que cada motor está saudável |
| Falha de descoberta/handler do cron | `console.error` sanitizado | Outcome `FAILED`, HTTP, códigos técnicos permitidos, duração e release por 30 dias | Depende de o módulo/handler iniciar e terminar |
| Latência e memória do orquestrador | Console/Observability Plus | Duração de trabalho e RSS no final da invocação | RSS é uma amostra; **não é pico nem memória provisionada** |
| Idempotência dos diagnósticos | Não havia registro agregado por invocação | UUID por invocação; replay exato retorna falso, mismatch rejeita | Não repete trading para salvar diagnóstico |
| Fencing, dispatch ambíguo e POST | Ledger, claims/pending privados, receipt e journal próprios | Nenhum | Não limpar esses mecanismos como se fossem logs |
| Motor sem reconciliação recente | Watchdog server-side, `last_reconciled_at` e `watchdog_checks` | Último outcome de cada job para consulta técnica | Watchdog deve estar funcionando; não é canário independente dele próprio |
| Push crítico | Outbox/dedupe, leitura fresca e prova de bloqueio persistente | Nenhum | Não converter WARNING em push nem silenciar incidente financeiro |
| Import/boot/OOM/hard timeout antes do registro | Logs Vercel e recursos de plataforma | Não coberto por `finally` do wrapper | Exigir evidência independente antes de chamar a alternativa de equivalente |
| UI/API não cron, traces avançados e análise de requests externos | Vercel | Nenhum | Não afirmar que o novo agregado substitui traces, Query ou logs brutos de todas as rotas |
| Rollback | Releases Git/Vercel e runbooks da frota | Reverter wrappers mantendo tabela aditiva e seu histórico | Reativação de Plus apenas no projeto `cripto`, quando necessário |

O Watchdog abre incidentes em `apps/web/lib/coinops-watchdog/watchdog-server.ts:18`, persiste o episódio em `:28` e o checkpoint de saúde em `:237`. A política de push exige evidência fresca de até 150 segundos (`apps/web/lib/coinops-notifications/operational-push-policy.ts:3`, `:76`). Logo, o push atual **não deve ser anunciado como detecção independente de falha simultânea de todos os crons/Watchdog**. `live-cron-server.ts` e `watchdog-server.ts` compartilham imports de execução; uma falha comum de import pode ocorrer antes dos wrappers.

## Registro compacto novo

Arquivos:

- `apps/web/lib/coinops-observability/job-audit.ts`: wrapper puro, sanitização e execução única.
- `apps/web/lib/coinops-observability/job-audit-server.ts`: adaptador server-only, autenticação e escopo confirmados antes da persistência.
- `supabase/migrations/20261205152143_coinops_operational_job_audit.sql`: tabelas/RPC aditivos exclusivos de `coinops`.
- Wrappers nas rotas `live-execution`, `live-monitor`, `coinops-watchdog`, `coinops-capacity` e `coinops-push`.

Um único RPC por invocação já autenticada, depois da execução; timeout de transporte de 1,5 segundo, sem retry. Campos: UUID técnico da invocação, tenant técnico, job da allowlist, SHA de 40 caracteres ou desconhecido, início, horário de gravação pelo banco, duração, RSS, HTTP, outcome, contagens de estados permitidos e até 16 códigos técnicos. Sem IDs de clientes/contas/motores/ordens, valor de saldo, preço, quantidade, mensagem livre, URL, cabeçalhos de autenticação, stack livre ou corpo financeiro. Uma resposta sem lista de motores conserva `engine_count = NULL`, nunca zero presumido.

RLS habilitada/forçada; `anon` e `authenticated` não possuem leitura nem execução. `service_role` tem somente SELECT nas tabelas e EXECUTE no RPC. O RPC `SECURITY DEFINER`, com `search_path=''`, valida tenant existente em `coinops.operators`, campos e limites, insere de forma imutável e executa exclusivamente sua manutenção limitada. O serviço não recebe DML direto. O adaptador rejeita diagnóstico para outro project ref/schema e resolve o tenant na configuração server-side; isso não cria um gate financeiro.

Uma falha de diagnóstico emite somente `COINOPS_JOB_AUDIT_UNAVAILABLE` e preserva o response/erro original. Nenhum erro de telemetria reexecuta handler, ordem, reconciliação ou cancelamento. Resposta incerta do RPC não provoca retry; repetir o mesmo registro por ferramenta administrativa exige a mesma identidade/payload.

### Retenção e custo do próprio diagnóstico

Retenção mínima: 30 dias desde `recorded_at` do servidor. O primeiro registro de cada tenant/dia UTC ganha, atomicamente, a manutenção; remove no máximo 10.000 registros diagnósticos expirados desse tenant, por índice. Nenhum cron novo, nenhum acesso a tabela financeira e nenhuma limpeza de outro tenant. Não haver execução também não apaga registros; um backlog excepcional pode conservar mais de 30 dias até os lotes diários alcançarem o volume.

Com quatro jobs por minuto e `live-monitor` quatro vezes/dia, o volume nominal adicional é **5.764 RPCs/dia e aproximadamente 172.920 registros/30 dias**, antes de falhas/replays. Isso aumenta ligeiramente chamadas externas enquanto Plus estiver incluído. É custo de cobertura explícito; não registrar como economia. O storage efetivo, custo e overhead precisam ser medidos após a publicação. Nenhuma plataforma paga nova foi criada.

### Readback depois da publicação

Consulta técnica somente leitura, executada no schema/projeto corretos e com tenant confirmado:

```sql
select job_name, max(recorded_at) as ultima_gravacao,
 count(*) filter(where recorded_at >= now()-interval '24 hours') as invocacoes_24h,
 count(*) filter(where outcome='FAILED' and recorded_at >= now()-interval '24 hours') as falhas_24h,
 max(duration_ms) filter(where recorded_at >= now()-interval '24 hours') as maior_duracao_ms,
 max(rss_bytes) filter(where recorded_at >= now()-interval '24 hours') as maior_amostra_rss_bytes
from coinops.operational_job_audits
where tenant_id = '<TENANT_COINOPS_CONFIRMADO>'::uuid
group by job_name order by job_name;
```

Conferir cinco jobs, SHA da release publicada, últimas execuções, grants/RLS e estado da manutenção. Ausência de linha é indisponível/pendente de observação, não sucesso nem zero. Não chamar os endpoints que movimentam trading para fabricar um smoke; aguardar as invocações normais e consultar os registros.

## Exclusão de Observability Plus somente para CoinOps

A [documentação oficial Vercel](https://vercel.com/docs/observability/observability-plus) permite excluir um projeto sem desligar Plus da equipe. O projeto excluído deixa de gerar eventos faturáveis de Plus, conserva a experiência gratuita, perde retenção/recursos avançados. Não confundir exclusão do projeto com desligamento global do addon. A documentação também descreve perda dos alertas dependentes de Plus; confirmar a configuração efetivamente utilizada antes de alterar.

Sequência de certificação:

1. Confirmar migration e wrappers publicados e outcomes normais reais dos cinco jobs, sem acionamento artificial de ordens.
2. Conferir continuidade do ledger, Watchdog, push e journal nativo; não basta uma tabela criada.
3. Reproduzir em ambiente isolado auth negado, erro de handler, falha de diagnóstico, replay/mismatch, tenant e limpeza; os testes abaixo cobrem esses casos.
4. Tratar explicitamente import/boot/timeout e falha conjunta do coordenador. Um sinal independente precisa detectar ausência de progresso sem depender do módulo falho e ter canal de alerta preservado. Não criar novo polling contínuo, serviço residente ou gasto como efeito indireto sem a avaliação de arquitetura do responsável.
5. Registrar a cobertura residual aceita e comprovação de diagnóstico/alerta/rollback. Só então excluir **`cripto`** por ferramenta oficial e ler de volta a seleção. Preservar os demais projetos.
6. Medir consumo pós-mudança com janelas completas comparáveis, separando atraso de contabilização, custo projetado e cobrado. O outcome compacto não é medidor oficial de cobrança.

Se a cobertura não passar, preservar Plus enquanto se entrega a redução de chamadas/batching; a segurança não depende de declarar a economia pretendida já realizada. Rollback: reintroduzir apenas `cripto` em Plus e reverter wrappers se necessário; manter o histórico aditivo e não desfazer dados financeiros.

## Cadência administrativa — inventário-base e fronteiras

Inventário-base em `apps/web/vercel.json`, anterior à alteração V5 de cadência:

| Job | Cadência-base | Classificação / tratamento seguro |
|---|---|---|
| `market-regime` | 5 min | Guard de SHADOW em `nonreal-cron-gate.ts`; nenhum efeito REAL. Remover/agrupar somente com inventário atual provando ausência de SHADOW ou política explícita |
| `exchange-reconciliation` | 5 min | Reconciliador/ladder SHADOW; mesmo guard. Não confundir com a reconciliação REAL |
| `live-execution` | 1 min | Financeiro/TP/entradas/recuperação; preservar |
| `live-monitor` | 6 h | Auditoria profunda REAL com worker canônico; não é apenas consolidação administrativa |
| `coinops-watchdog` | 1 min | Proteção operacional; preservar detecção/recuperação |
| `coinops-capacity` | 1 min | Telemetria/admissão e freshness; não tornar diário mantendo thresholds de minutos |
| `coinops-push` | 1 min | Críticos persistentes; preservar SLA/dedupe/freshness |
| `coinops-asset-health` | 30 min | Informativo, isolado de trading; candidato à coleta diária com semântica coerente |
| `coinops-finops` | Não agendado neste `vercel.json` | Endpoint existente; dados administrativos/snapshots e comando manual da Agenda, sem cron paralelo |

Na base, `collector-policy.ts` usa FAST 30 min e STALE após 90 min. `sources.ts` concede TTL de 2h/12h/48h por grupo; `binance.ts` tem métricas de probes de 90min e heartbeat local de 180s. Reduzir apenas o schedule para 24h produziria estados obsoletos quase o dia inteiro. A consolidação diária precisa distinguir **snapshot administrativo diário** de **estado operacional atual**, ajustar supervisão esperada e preservar timestamps/expiração reais, sem estender artificialmente uma leitura financeira nem fabricar um verde. A alteração de cadência V5 é coordenada separadamente pelo agente principal; este registro de jobs não a modifica.

Leituras administrativas devem consumir snapshots persistidos e registrar a data real. Renovação manual autorizada pode coletar o necessário sob os cooldowns/leases existentes. Eventos críticos continuam imediatos. O acompanhamento de custo reutiliza a tarefa manual OnPlay Agenda existente; esta implementação não cria automação Codex, tarefa Windows, workflow ou cron novo.

## Testes e fechamento deste escopo

Executados localmente, sem conexão Supabase e sem transporte de exchange:

```powershell
# apps/web
node --experimental-strip-types --test lib/coinops-observability/job-audit.test.ts
# raiz; PGlite existente do ambiente de testes isolado
node --test tools/testing/operational-job-audit.test.mjs
```

Resultado em 05/12/2026: **8/8 testes unitários PASS; 1/1 suíte SQL PGlite PASS**, incluindo auth sem persistência, execução única, resposta/erro intactos, métricas/códigos sanitizados, ausência diferente de zero, callbacks de diagnóstico falhando, RLS/grants, replay, mismatch, tenant inválido, campos indevidos, 10.000 exclusões limitadas/dia e preservação do outro tenant. O SQL foi executado em banco descartável em memória com tabelas fixture; nenhuma migration foi aplicada por este subescopo.

Lint/typecheck/build e publicação são consolidados pelo responsável pela entrega V5. Esta documentação não declara deploy, economia medida, retenção histórica de 30 dias já observada ou cobertura Plus certificada em Production.

Recursos próprios: comandos e testes finalizados; PGlite fechado em `finally`; conexões SSH encerradas normalmente. Nenhum dev server, watcher, browser, túnel, serviço ou agenda foi criado. Worktree compartilhada preservada para revisão/publicação pelo agente principal.
