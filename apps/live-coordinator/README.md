# CoinOps — coordenador Node V7

Código preparado para certificação e integração com o control plane canônico.
**Nenhum serviço LIVE é instalado ou ativado por este diretório.** Não há
estratégia financeira, ledger, recovery de ordens ou cliente Binance paralelo.

## Limites atuais

- SHADOW é o padrão. Sem um leitor dedicado certificado, retorna
  `SHADOW_UNCONFIGURED`, sem chamar banco ou executor.
- LIVE exige o adaptador canônico, prova atual validada por
  `assertLiveReadiness`, fencing de geração no transporte nativo e credencial
  de banco restrita ao escopo do coordenador. Marcadores de capability sozinhos
  não certificam esses controles.
- O protocolo 2 usa autoridade **por engine/run** no código canônico. O
  agendador não adquire um ticket por shard nem inventa renew/release externos.
  Implementação de fence/SQL e flags não comprovam provisionamento ou promoção:
  sessão restrita, barreira nativa, readiness e handoff precisam estar
  certificados. `COINOPS_COORDINATOR_LIVE_ENABLED` não contorna esses controles.
- O projeto permitido é `otdfpmsegjxpqrzisfmi`, schema `coinops`, ambiente REAL.
  A partição é um `executorShardId` explícito, sem mudar a exposição/orçamento
  global de contas que possuam motores em mais de um shard.

## Evidência Linux isolada da V6

O bundle do núcleo canônico (73 módulos ESM, sem servidor Next) foi executado
com Node v24.21.0 em ambos os hosts existentes, em unidades transitórias com
PrivateNetwork, DynamicUser, cofres/configuração inacessíveis, CPU limitada a
20% e MemoryMax de 256 MiB. O replay usou somente fixtures: duas rodadas das
partições de 8 e 10 motores, falha de leitura 503 e resposta de auditoria perdida.
Os quatro cenários passaram nos dois hosts, sem tentativa financeira, mutação
de Production ou alteração do PID do executor operacional.

Pico de RSS pelo processo no replay V4: 107.392 KiB no host 01 e 105.064 KiB no host 02.
CPU observada no replay: 3,099 s e 3,436 s, respectivamente. Os 13 testes do
agendador também passaram no Linux 02. São medidas amostrais de replay curto,
não p99, teste de rede real ou certificação de carga extrema/autoridade LIVE.
O bundle de fixture marca WORKING_TREE, possui I/O substituído explicitamente
e é recusado pelo runner de Production. Evidências privadas não integram o Git.
O transporte V4 comprovou 36 invocações por host com primeiro GET completo em
cada uma; 16/20 leituras iniciais e 96/120 reusos frescamente validados nas duas
partições. Cache de configuração não atravessa ciclos. Ordens/slots/contas são
novas em todos os pacotes. As cinco regressões adicionais de fixture verificam
alteração de estado financeiro sem alteração da configuração e invalidação do
dicionário quando seu conteúdo muda. Nenhum desses testes certifica fence nativo.

## Contrato do adaptador canônico

O entrypoint empacotado, pertencente ao código oficial, exporta:

```javascript
export const COORDINATOR_ADAPTER_PROTOCOL = 2;
export async function createCoordinatorAdapter({ scope, release }) {
  return {
    protocol: 2,
    capabilities: {
      financialFencing: 1,
      sharedAuthority: 1,
      nativeGenerationFencing: 1,
      scopedDatabaseCredential: 1,
    },
    observe: async ({ scope, release, signal }) => ({ status: "OBSERVED" }),
    assertLiveReadiness: async ({ scope, release, signal }) => false,
    execute: async ({ scope, release, source, signal }) => { /* partição canônica */ },
  };
}
```

O exemplo não é um adaptador LIVE e não é instalado. `scope` contém `product`,
`projectRef`, `schema`, `environment`, `tenantId` e `shardId`. A origem é
`NODE_COORDINATOR`. Cada engine reclama sua lease/geração, recebe a barreira
nativa e renova/libera pelo fluxo canônico; o agendador não recebe nem distribui
handles financeiros. As quatro capabilities são contratos declarados; a prova
atual de `assertLiveReadiness` e o enforcement financeiro independente continuam
obrigatórios, antes de cada ciclo e em cada fronteira canônica.

Protocolo 1 permanece para SHADOW e fixtures legadas identificadas explicitamente
por `fixtureOnly: true`. O runner LIVE recusa protocolo 1 e qualquer adaptador
`fixtureOnly`, mesmo com flags/capabilities habilitadas. A compatibilidade de
fixture não é uma rota alternativa para Production.

`execute` delega a `executeLiveCoordinatorPartition({executorShardId, engineIds},
signal)` e aos reconciliadores existentes. Esse entrypoint interno valida o
contexto restrito do coordenador; não cria Request com bearer de operador nem
simula a autenticação do cron HTTP. A autorização compartilhada
deve alcançar cada fronteira de dispatch, inclusive Watchdog/retomada e chamadas
Vercel remanescentes. Uma asserção inicial não cerca um POST que já começou.

## Scheduling, falhas e encerramento

- Um ciclo por processo; chamada concorrente retorna `TICK_ALREADY_RUNNING`.
- Pool, prioridade, TP/NEXT BUY, saldo, filtros e strategy são do código canônico.
- Cadência padrão de 60s. Não acumula ciclos perdidos nem repete execução
  financeira após timeout, 503, falha de log ou ACK incerto.
- Deadline solicita abort cooperativo. Não abandona a promise, não libera
  autoridade nem inicia outro ciclo enquanto houver trabalho em voo.
- No protocolo 2, renew/release são por engine dentro do canônico, sem lease
  externa por shard. O signal de parada chega à partição e sua promise só termina
  após o cleanup correspondente; o agendador não fabrica conclusão financeira.
- SIGTERM/SIGINT param novos ciclos e aguardam execução/cleanup. Não há
  kill por nome de processo nem timeout que finja que uma ordem terminou.
- Falhas canônicas permanecem visíveis; não causam retry de trading pelo
  agendador. Um novo owner depende do CAS/expiração/barreira canônicos. Os testes
  de release/renew do protocolo 1 continuam isolados como fixtures históricas.
- Eventos contêm somente estado, shard, release e código sanitizado. Não contêm
  tickets, tenant/account IDs, saldos, payloads, credenciais ou mensagens brutas.

## Configuração privada de runtime

Somente nomes; nenhum segredo faz parte do bundle:

| Nome | Regra |
|---|---|
| `COINOPS_COORDINATOR_MODE` | SHADOW padrão; LIVE somente após gates reais |
| `COINOPS_COORDINATOR_LIVE_ENABLED` | habilitação local explícita; insuficiente sem provas |
| `COINOPS_COORDINATOR_SHARD_ID` | partição obrigatória |
| `COINOPS_COORDINATOR_RELEASE` | SHA completo do bundle |
| `COINOPS_COORDINATOR_BUNDLE_SHA256` | hash confiável obrigatório para LIVE |
| `COINOPS_SERVICE_TENANT_ID` | UUID do tenant resolvido no servidor |
| `SUPABASE_DATA_SCHEMA` | exatamente `coinops` |
| `NEXT_PUBLIC_SUPABASE_URL` | origem exata do projeto oficial; obrigatório em LIVE |
| `COINOPS_COORDINATOR_INTERVAL_MS` | 60000 padrão; não alterar para reduzir proteções |
| `COINOPS_COORDINATOR_CYCLE_TIMEOUT_MS` | 240000 padrão; abort cooperativo |
| `COINOPS_COORDINATOR_RENEW_MS` | compatibilidade das fixtures protocolo 1; não agenda renew no protocolo 2 |

Credencial restrita do control plane e transportes são responsabilidade do
adaptador/provisionamento certificado. Não copiar `service_role` Platform,
cofre, API Binance, journal, private key ou configuração privada de outro shard.
SHADOW recusa ambiente com `service_role`, HMAC de executor ou API Binance.

O leitor opcional `createShadowObserver` só conhece um GET:
`/rest/v1/rpc/read_coinops_coordinator_shadow`, no projeto/schema e tenant/shard
exatos. Exige grant dedicado, role `coinops_coordinator_reader`, expiração e
verificador de prova externa; valida frescor/escopo da resposta. A validação
local de claims só rejeita credenciais inadequadas: assinatura, RLS/ACL e
privilégios mínimos continuam no backend. **Nenhum RPC/token foi criado ou
exposto nesta entrega.** Sem provisão certificada, o observador permanece inerte.
SHADOW bloqueia métodos HTTP diferentes de GET/HEAD, inclusive POSTs equivalentes
a GET de um executor, para não exigir credenciais financeiras.

## Bundle público reproduzível

```powershell
node apps/live-coordinator/build.mjs --entry apps/web/lib/coinops-coordinator/adapter.ts --out CAMINHO_VAZIO --revision SHA_COMPLETO
```

O adaptador deve existir na revisão oficial; o caminho acima é uma interface,
não um arquivo criado por este diretório. O builder lê fontes e runtime por
blobs Git da revisão. O alvo Node vem do `fleet-release.json` público, sem
alterá-lo. A opção `--node-version` é para um alvo explicitamente certificado.

- Compila somente o grafo permitido. Next, require dinâmico, imports calculados,
  fontes estrangeiras/ocultas, `.env`, vault e diretórios de teste são recusados.
- Não copia o SDK instalado, node_modules ou contexto privado.
- Deriva package/lock do runtime do lock oficial, somente dependências realmente
  externas e integridades npm públicas; hoje o SDK Supabase usa nove pacotes.
- O lock da aplicação não é alterado. Não existe versão de SDK mantida à parte.
- Manifesto ordenado, SHA-256 por arquivo e hash externo confiável; sem timestamp
  variável, caminhos absolutos privados ou segredos no artefato.
- A verificação recusa arquivo alterado, path traversal/symlink externo, Node
  divergente ou entrypoint ausente.
- `--working-tree` produz candidato de inspeção. O runner recusa seu manifesto:
  candidato de fixture não é promoção nem autorização LIVE.

Depois de uma revisão publicada/certificada: `npm ci --ignore-scripts --omit=dev
--no-audit --no-fund` dentro do artefato, seguido de
`node runtime/src/runner.mjs --verify`. `--once` executa um ciclo; `--run` inicia
o laço explícito. Nenhum comando é disparado automaticamente por esta documentação.
Não abrir servidor Next/porta 3000. O coordenador não precisa de porta de entrada;
egress autorizado mantém HTTPS 443 e o transporte nativo existente.

## Validação isolada e Linux

```powershell
node --test apps/live-coordinator/test/coordinator.test.mjs apps/live-coordinator/test/bundle.test.mjs
node apps/live-coordinator/test/build-fixture.mjs apps/live-coordinator/test-results/CANDIDATO_VAZIO v24.21.0
```

O fixture reutiliza o estudo V5.1 preservado, atualizado apenas para o pacote
compacto v3 e partição explícita. Não reconstrói um backtest nem usa produção.
`compiled-probe.mjs` executa o grafo ESM **compilado**, injetando somente I/O
fictício. Cenários: 8/10 motores, posições/TPs estáveis, 503 com retomada normal e
ACK perdido de evento já persistido sem duplicação. Transportes de ordem são
proibidos; ledger sintético é comparado integralmente.

O procedimento Linux existente usa arquivo público temporário, usuário isolado,
`PrivateNetwork`, `PrivateTmp`, `ProtectSystem=strict`, limites de CPU/memória e
`InaccessiblePaths` dos cofres/env/registry. O pai executa a prova transiente e
preserva os processos operacionais. Um symlink público do Node que aponte para
um diretório bloqueado deve ser resolvido com cópia/hardlink temporário do binário
público, preservando os bloqueios dos segredos. Não abrir o cofre para fazer o
teste passar. Nenhuma instalação/ativação LIVE faz parte desses comandos.

Fixture mede processo e comportamento simulado, não certifica SQL distribuído,
assinatura nativa, crash após POST ou saldo Binance. A certificação LIVE requer
essas provas, coexistência/picos/recovery e procedimento de handoff/rollback.

## Bloqueios ao handoff LIVE

1. Instalação e enforcement certificados do fence nativo, incluindo cancelar/criar/recuperar.
2. Credencial de banco restrita e seu provisionamento precisam de prova atual.
3. Adaptador canônico protocolo 2, autoridade compartilhada e readiness atuais.
4. Validar crash após POST, concorrência distribuída e rollback
   Vercel↔Node sem duas autoridades e preservando TP/NEXT BUY.

O processo atual pode ser construído/testado com SHADOW inerte e fixtures.
Nenhuma dessas lacunas é contornada por flags, README, marker de capability ou
um teste de unidade. Apenas o control plane certificado pode liberar o futuro LIVE.
