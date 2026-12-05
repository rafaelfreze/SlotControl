# Coordenação CoinOps V7: autoridade e transição

Código não comprova migração. Registrar release, principals, assignments,
barreiras, reconciliação e rollback realmente observados no checkpoint privado.
Nenhum ensaio descrito aqui autoriza ordens REAL de teste.

## Fronteiras

O coordenador Node empacota o núcleo canônico, sem Next. Cada engine mantém seu
shard, capital, estratégia e namespace. Uma partição agenda até quatro engines
por vez; não possui uma autoridade financeira coletiva. `ACQUIRE` reclama a
lease canônica e uma geração crescente em PostgreSQL, com handle opaco de uso
exclusivo. A geração fica PREPARING até o executor drenar sua seção financeira,
persistir a barreira sob flock e confirmar NATIVE_ACK no banco.

Todo POST/DELETE verifica autoridade fresca e faz a última checagem síncrona
imediatamente antes da transmissão. DML financeiro e RPCs canônicos também
conferem lease/geração/handle sob lock. Um writer atrasado não herda autoridade
da configuração local. Resposta incerta nunca autoriza repetir trading.

As sessões Auth técnicas são separadas: `coinops_coordinator_writer` e
`coinops_executor_fence`, por tenant/shard. Nenhuma service_role, signing key ou
credencial Binance vai para o coordenador. Grants por coluna, RLS restritiva,
bindings privados e validação da sessão original cercam os acessos. O usuário
fence só observa/ACKa sua autoridade; não acessa os dados financeiros do writer.
Provisionamento, receiver cifrado e instalação: `apps/live-coordinator/deploy`
e `apps/live-coordinator/RESTRICTED_DATA_ACCESS.md`.

## Handoff progressivo

1. Confirmar runtime comum, health, whitelist, capacidade e reconciliação real.
2. Aplicar somente migrations novas revisadas, no projeto/schema oficiais.
3. Publicar o código web com a autoridade distribuída habilitada e primary
   ainda desabilitado. O cron Vercel continua como fonte até o handoff.
4. Instalar sessões restritas, executor certificado e bundle COMMITTED. Importar
   como os usuários reais; não iniciar código WORKING_TREE em Production.
5. Após reconciliação posterior ao rollout nativo, `ENROLL` pelo control plane
   oficial exige posições/TP íntegros, lote Binance concreto, zero despacho
   ambíguo e lease livre. Não adotar engines por UPDATE manual.
6. Usar `DRAIN` com `require_idle=true` e geração esperada. A operação não força
   nem limpa lease. `FINISH_DRAIN` troca a fonte somente após a drenagem.
7. Promover primeiro um engine, observar ciclos naturais e conferir Binance ×
   ledger × engine, NEXT BUY, TPs, exclusividade, recursos e Watchdog. Completar
   uma partição antes de iniciar a seguinte. Preservar todas as ordens válidas.
8. Somente após todas as partições aprovadas, remover o agendamento LIVE da
   Vercel e habilitar `COINOPS_COORDINATOR_PRIMARY_ENABLED`. A flag
   `COINOPS_LIVE_CRON_ENABLED` permanece como disponibilidade lógica do fluxo de
   ativação, não como prova de que o cron ainda está agendado.

Uma primeira ativação posterior ao cutover usa
`activate_and_enroll_live_coordinator`: a ativação canônica e a atribuição Node
de um ciclo comprovadamente prístino são atômicas. Retry ACTIVE somente lê o
vínculo exato; não adota um engine histórico sem evidência. Ausência de
assignment após primary falha fechada. Reset/successor conserva a identidade do
engine e exige nova geração/barreira para o run atual.

## Falhas, rollback e supervisão

Parada graciosa aguarda o trabalho reclamado e sua persistência; não há kill
financeiro por timeout. Expiração/crash permite takeover somente com nova
geração e barreira. Rejeição pré-POST de geração tem registro HMAC durável:
`read-generation-unsent` verifica origem, journal e GET próprio, e emite recibo
atual. INITIAL não ganha a exceção histórica de simples ausência.

Rollback muda a fonte via DRAIN/FINISH_DRAIN, nunca por flag ou UPDATE. Depois
do cutover, o Watchdog existente executa apenas os engines explicitamente
atribuídos a VERCEL, no mesmo pool limitado, com auditoria factual
`live-execution`. Na frota all-NODE não executa um segundo loop financeiro.
Não há transferência automática de fonte por falha de rede. Systemd reinicia
somente seu próprio coordenador; o Watchdog independente mantém incidentes e
push críticos. Não duplicar crons/monitores.

Saúde operacional exige cada partição atribuída. O grace da transição usa
`assigned_at`, sem ser renovado por GET, retry ou deploy. Report v34 exporta
somente metadados de geração/ACK/partição, sem handle, owner ou hash secreto.

## Certificação e limites

Testes dirigidos: authority state/data-access/partition/pristine-activation SQL,
concorrência PostgreSQL real, executor fence/HTTP/drain/receiver Linux,
coordinator protocolo2/runner/bundle, rollback Watchdog e regressões financeiras.
Replay extremo aplica o limite de peso por IP e confirma retomada entre janelas,
idempotência, TPs e NEXT BUY. 429 exige ceder ao worker, sem burst de retry.
Recuperar a rajada não comprova headroom para novas admissões.

Medir CPU/RSS no Node sem contabilizar PGlite/WASM como memória do coordenador.
Validar coexistência no host antes da promoção e observar recursos naturais
durante o canário. Medições curtas e payload decodificado não são economia
faturada; custos exigem janela UTC completa e contabilização do fornecedor.
