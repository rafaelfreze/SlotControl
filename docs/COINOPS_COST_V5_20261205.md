# CoinOps V5 — redução estrutural de consultas e processamento

## Escopo e arquitetura

Base oficial `e2a2acb3f6b86968edb581f508f9346dc2ad3e0d`, após V3/V4.
CoinOps / OnPlay Platform `otdfpmsegjxpqrzisfmi` / schema `coinops` / REAL.
Projeto Vercel `cripto`; dois executores habilitados. Nenhuma estratégia ou
operação financeira é alterada por esta entrega.

Antes, a Vercel fazia uma chamada autenticada ao executor para cada ordem
residente. Cada transporte também obtinha seu próprio relógio Binance.
Agora, o executor persistente recebe um lote do mesmo motor e faz as consultas
exatas seriais no servidor existente. Uma resposta imutável serve somente à
fase atual da reconciliação. Somente ordens NEW próprias, reconhecidas,
zeradas, inalteradas e observadas há até 30s dispensam a consulta individual.
Fills, cancelamentos, proteção e decisões posteriores conservam seus guardas.
O protocolo ausente mantém o caminho anterior. Detalhes e rollback em
`COINOPS_ORDER_BATCH_OBSERVATIONS_20261205.md`.

No caso simulado de 25 residentes estáveis, Vercel→executor passa de 25 para
1 chamada. As consultas de ordem Binance continuam 25; o relógio compartilhado
na mesma requisição reduz os GETs totais de 50 para 26. Essa contagem isolada
não é economia faturada nem capacidade adicional certificada.

## Administrativo e informativo

Saúde do Ativo passa de 48 para 1 coleta programada por dia, às 12:07 UTC
(08:07 America/Cuiaba). Os grupos de fontes são consolidados juntos e o
ADMIN conserva atualização manual com lease/cooldown. A interface lê snapshots,
exibe a avaliação datada e não faz polling de cinco minutos. Os TTLs originais
das fontes continuam vigentes; evidência vencida não certifica saúde atual.
As regras de continuidade de risco não são inferidas a partir de amostras diárias.

FinOps já não tinha cron agendado nesta base e continua sob demanda/manual.
Relatórios existentes não iniciam trading. O dispatcher de saúde estrutural já
era PANEL_ONLY, sem envios informativos recorrentes a converter. Push crítico,
LIVE, Watchdog e capacidade continuam a cada minuto; monitor financeiro a cada
seis horas. Os dois crons SHADOW continuam com seu guard e cadência anteriores.

## Diagnóstico e Observability Plus

Migration aditiva `20261205152143` cria uma auditoria compacta por invocação
dos cinco jobs críticos, service-only, RLS e replay imutável. Guarda somente
SHA, job, resultado, duração, RSS amostrado, contagens e códigos permitidos.
Retenção mínima de 30 dias com limpeza limitada diária pelo próprio RPC.
Nenhum novo cron, serviço pago, log drain ou automação Codex.

O instalador `install-log-retention.sh` configura journald persistente,
35 dias, teto de 6GiB e preservação de 4GiB livres. A segurança de disco pode
encurtar a retenção; não recupera logs históricos já rotacionados. Confere
que o PID do executor não mudou, não limpa journal, vault ou estado financeiro.

Plus permanece condicionado à cobertura independente de falha do coordenador.
A UI autenticada confirmou Default Alert Rule, built-in, todos os projetos e
tipos, severidades High/Critical, assinaturas Web/Email/Push para o proprietário.
Retirar `cripto` interromperia esses alertas e a retenção ampliada. O novo
registro não cobre import/boot/hard timeout que impeça sua execução, nem uma
indisponibilidade conjunta Vercel/Supabase. O Watchdog não é canário independente
para essa falha. Assim, a cobertura alternativa ainda não certifica a exclusão.
Os demais projetos e suas configurações ficam preservados. Matriz detalhada
em `COINOPS_COST_V5_OBSERVABILITY.md`.

## Infraestrutura e limites econômicos

Não houve resize, novo VPS, migração do coordenador ou transferência de
credenciais. O lote transfere a iteração de observação para os dois processos
nativos existentes, conservando os escritores financeiros e leases atuais.
Streams privados Binance foram avaliados como evolução: exigem subscrição
autenticada, reconexão, ordenação/deduplicação e reconciliação dos gaps; não
foram ativados sem certificação de replay e ownership.

Referência anterior V4: Vercel US$3,78/dia (7 dias), último dia completo US$6,19,
DigitalOcean cerca de US$14/mês, TCO projetado R$724,85 a câmbio de referência
R$5,6934. São referências anteriores, não nova fatura nem economia V5 medida.
Dois VPS de 2GiB custariam US$24/mês básicos em vez de US$12, além dos extras
confirmáveis, caso uma migração futura certificada compensasse esse aumento.
Não foi autorizada contratação nesta entrega. Reduzir Fluid abaixo de 2GiB
não é opção suportada para a configuração atual.

O acompanhamento conserva a tarefa manual `CoinOps — Controle de custos Vercel`
já cadastrada na OnPlay Agenda, sem duplicação. A verificação pós-publicação
deve comparar janelas iguais de chamadas/tempo e depois dias UTC completos de
cobrança. Não inferir consumo zero enquanto a contabilização estiver atrasada.
A meta abaixo de US$1/dia e TCO abaixo de R$200 não estão comprovados.

## Validação consolidada

- Batch nativo direcionado 51/51; batch web 8/8; regressões web relacionadas 64/64.
- Nativo amplo consolidado 221 PASS, 3 FAIL já reproduzidos no SHA base, 6 SKIP Linux.
  As três asserções antigas ainda esperam bloqueio por BNB e não foram alteradas.
  As três limitações Windows iniciais passaram na base e no código atual fora
  do sandbox. Não declarar a suíte ampla integralmente verde.
- Saúde do Ativo 63/63; auditoria operacional 8/8 + SQL PGlite 1/1.
- Retenção diagnóstica 1/1, lint dirigido, typecheck e build Next.js aprovados.
  Build preservou avisos existentes de CSS/Browserslist/Supabase Edge.
- Validação visual anterior ao push no Chrome externo: componentes reais SSR com fixtures
  sem autenticação, desktop 1280px e mobile 390px, sem overflow horizontal;
  avaliação diária datada e evidência vencida desconhecida conferidas.
- Nenhum teste enviou ou cancelou ordens REAL. A validação Production observa
  exclusivamente os ciclos normais e registros persistidos, sem dispará-los.

Runtime alvo `a79cfc076708ab8d6e79114ed0381a6af0cd8a74`, fingerprint
`d47f5672bd68c47f9a083056a8278453b24d551d9d4839944fd9bf422547cee5`.
O fechamento exige rollout sequencial, fleet parity, promoção dos parâmetros
públicos e preflight oficial de admissão; manifesto sozinho não comprova rollout.
