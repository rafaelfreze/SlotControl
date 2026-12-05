# Barreira durável por engine — protocolo candidato 1

Esta implementação ainda não certifica coordenação LIVE. O módulo
`src/engine-generation-fence.mjs` não inicia serviços nem envia ordens. O handler
envolve CREATE/CANCEL canônicos e exige callbacks restritos independentes para
instalação/ACK. Sem provisionamento desses callbacks não há nova instalação.

## Contrato e sequência

- `barrier(scope, permit, recoverPending)`: sinaliza imediatamente o handoff, invalida comandos
  antigos na fila e aguarda a operação financeira corrente terminar, incluindo
  sua persistência de idempotência. Só instala após GET autoritativo com fase
  `BARRIER_PENDING`. Retorna sequência durável; o control plane só poderá ativar
  o escritor depois de receber/conferir esse ACK.
- `execute(scope, permit, operation, work)`: envolve a operação canônica inteira,
  incluindo `withWriteIdempotency`; não substitui o reconciliador nem o journal.
- `work.beforeDispatch()`: GET fresco da autoridade e gravação durável do intent.
- `work.assertDispatchReady()`: cheque síncrono final de geração/epoch/validade;
  deve ocorrer imediatamente antes do fetch POST **ou** DELETE, sem outro await.
- `inspect(scope)`: leitura do marker e da operação ambígua, sem liberação.

O permit é opaco para o módulo. Um callback injetado deve consultá-lo pelo
transporte GET restrito oficial e retornar `protocol=1`, `scope`, `owner_id`,
`generation`, `source`, `control`, `expires_at`, `observed_at` e a fase solicitada. O scope
prova `operator_id`, `exchange_account_id`, `trading_engine_id`, `environment`,
`executor_shard_id`, `symbol`, `quote_asset`, além de `product_id`, `tenant_id` e
`run_id` oficiais. HMAC do request, marker de capability ou flag do caller não
substituem essa leitura. Sem verifier, não há instalação nem dispatch cercado.

A prova observada tem até 2s, com lease SQL de até 3min; seu vencimento é verificado novamente depois da
persistência, antes do fetch. Não existe cache compartilhado de autoridade ou
estado financeiro. Os limites de validade precisam permanecer coerentes com o
contrato SQL certificado, sem ampliar expiry automaticamente.

## Persistência e compatibilidade

Arquivos privados são indexados somente pelo engine UUID local; o conteúdo
confere o namespace contra o registry para impedir fuga por tenant/símbolo.
Mutex FIFO por engine e `flock` Linux exclusivo entre processos protegem todo o
dispatch. O holder usa apenas comando fixo `/usr/bin/flock` e script fixo; seu
stdin privado é mantido pelo Node. Crash fecha o pipe e o kernel libera o lock;
seu inode não é apagado. A fixture Windows usa lockfile exclusivo e não certifica
esse comportamento Linux. Intent/geração usam escrita temporária, fsync e rename atômico; Linux
também sincroniza o diretório. Somente código público pertence ao release.

Ausência de marker de autoridade conserva o modo legado. Mesmo esse tráfego
precisa entrar no serializer para que o primeiro handoff possa drenar operações
e identificar respostas incertas. Após instalação, ausência/falha de permit não
volta ao legado. Não existe downgrade/removal de geração.

## Falhas e bloqueios de promoção

- Timeout/503 após dispatch conserva o intent exato. O resolver exige journal
  original/hash/client/order e GET Binance próprio fresco; só então usa o
  `withWriteIdempotency` canônico em modo recovery-only, com execução financeira
  proibida. Cancelamento só se resolve com CANCELED/fill preservado comprovados.
- Crash conserva intent. Linux libera o mutex pelo kernel, não por PID/idade.
  O barrier só segue após o resolver exato; GET ausente ou resultado ambíguo não
  autoriza repetir POST/DELETE, apagar journal ou instalar nova geração.
- A primeira instalação também exige prova de que claims históricos anteriores
  à instrumentação estão assentados. Os journals legados têm nomes hash, sem
  índice reverso suficiente para o módulo deduzir essa condição sozinho.
- Corrupt state/ownership inválido afeta somente o engine correspondente.
- O módulo não altera caps, credenciais, TP, preço, gain, spacing ou estratégia.

Falha de autoridade antes de qualquer fetch financeiro recebe o tipo local
`GenerationAuthorityNotSubmitted` somente após prova de ausência dos journals
anteriores e de pending, sob mutex. O receipt HMAC inclui namespace/body/nonce,
`reason=EXECUTOR_GENERATION_AUTHORITY`, `action` CREATE_ORDER/CANCEL_ORDER e
`error_code` exato. O fluxo canônico pode recuperar esse não-envio comprovado;
o native não repete trading. Um novo objeto de transporte com flag false não
comprova ausência de tentativa anterior. Pending/completed prévios, resposta
incerta após POST/DELETE e falha de ownership nunca recebem esse receipt.
O `withWriteIdempotency` original libera somente o claim novo e comprovadamente
não enviado; journals ambíguos anteriores permanecem intactos.

Esse motivo também é persistido de forma imutável antes do throw/reply, sob o
mesmo mutex, com HMAC de domínio próprio, fsync do arquivo e diretórios, corpo
original/hash normalizado, decisão, nonce e run. Assim, perder o reply ou falhar
o CP antes de salvar a prova não apaga a origem do não-envio. A rota autenticada
`/v1/read-generation-unsent` exige a autoridade ACTIVE atual, o mesmo engine/run,
registro original íntegro, journals ausentes e GET da ordem própria. Cerca os
envelopes antigos e reemite prova ligada ao nonce/body ATUAIS da consulta, com
`origin_body_sha256`, `origin_run_id` e `origin_decision_id` assinados. Funciona
também para INITIAL; não relaxa `/v1/prove-unsent-order` legado.

Somente ausência efetiva do registro retorna `EXECUTOR_GENERATION_UNSENT_NOT_FOUND`.
Tamper, origem estrangeira, marker perdido com evidência existente, pending,
completed ou ordem CREATE já existente continuam fechados e não permitem
fallback por ausência de ordem. Não há expiração/limpeza automática dessas
evidências financeiras. A versão desse contrato é anunciada como
`engine_generation_unsent_protocol=1`, sem afirmar promoção LIVE.

O `coordinator-authority-reader.mjs` permite somente os dois RPCs oficiais no
projeto/schema fixos, usando o tokengetter da sessão restrita oficial (nunca
service_role). Prova é POST read-only; única mutação permitida é NATIVE_ACK,
depois de drain/fsync. O opaque handle vai em
`x-coinops-coordinator-authority`, separado de body/hash/idempotência. Tokens,
handles e headers não são registrados. UI control e Node preservam `control`
do banco; ACK perdido só permite replay da mesma geração já persistida, após
prova ACTIVE fresca. Erros 429/503 não viram fallback para ACTIVE.

Não promover LIVE até conectar e certificar: sessão restrita real, fase/lease/geração
SQL, ACK native → ativação CP, crash/resultado incerto e rollback com uma única autoridade. Testes com callback
injetado não comprovam provisionamento ou assinatura real do control plane.

## Validação local

```powershell
node --test apps/live-executor/test/engine-generation-fence.test.mjs
```

Fixtures isoladas cobrem handoff/concorrência, expiry, duplicação, namespace,
partial cancel, 429/503/timeout de leitura, JSON corrupto e crash de processo real.
Nenhuma ordem real, credencial ou serviço LIVE participa desses testes.

## Parada e rollout

O entrypoint CLI trata SIGTERM/SIGINT fechando novas admissões HTTP e aguardando
`server.close()` **e** todas as promises dos handlers. Um cliente desconectado ou
uma resposta encerrada não prova que fsync, journal e callbacks financeiros já
terminaram. Sinais repetidos não acionam o encerramento padrão enquanto o drain
estiver em curso. Não há `closeAllConnections`, deadline que finja conclusão ou
liberação antecipada de geração/claim.

Durante rollout crítico, usar `TimeoutStopSec=infinity` no procedimento revisado
e comprovar DRAINED/saída do processo antes de iniciar o sucessor. `requestTimeout`
de 45s limita recepção da requisição, não duração do handler. O limite anterior
de 50s é insuficiente: só 25 GETs seriais de 8s, mais até três retries, já podem
consumir 224s antes de Auth/clock/persistência. 300s seria uma referência para uma
operação isolada, não prova de limite para fila admitida ou I/O de disco. Não
transformar um relógio em autorização para SIGKILL. Monitorar o drain e investigar
estagnação preservando journals e os demais motores.

O primeiro runtime anterior, sem esse handler, exige a janela operacional
canônica sem lease/backlog e comprovação fresca prevista no rollout. Este código
não altera units, não cria rota de drain nem força esse primeiro encerramento.
