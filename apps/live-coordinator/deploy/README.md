# Deployment público do coordenador restrito

Preparação de código; estes arquivos não foram executados em Production.
Node `v24.21.0`, o mesmo alvo público certificado da frota, com SHA-256 do
binário Linux x64 fixado no installer. Um arquivo upstream de dono numérico é
copiado para inode próprio root-owned; nunca se altera o inode do executor.
Hardlink é permitido somente para origem já pertencente a root. Não há servidor
Next, porta HTTP, nova plataforma, chave Platform ou credencial Binance aqui.

O bundle vem do builder existente, de revisão **COMMITTED** do GitHub/main:

```text
node apps/live-coordinator/build.mjs --entry apps/web/lib/coinops-coordinator/live-adapter.ts --out DIRETORIO_VAZIO --revision SHA40
```

O SHA-256 do manifesto deve ser conferido fora do artefato. O installer recusa
Node divergente, manifesto não publicado, arquivo extra, symlink de fonte,
alteração de código, lock não íntegro, Next e origem npm privada. Copia somente
os arquivos públicos listados, nunca um checkout, `.env`, `node_modules`, cofre,
journal ou sessão. Faz `npm ci --ignore-scripts --omit=dev --no-audit --no-fund`
com ambiente vazio, registry público e lock congelado. Não executa lifecycle
scripts nem herda configurações/tokens npm do operador.
Os arquivos de configuração npm user/global são vazios e distintos: npm 11
recusa carregar `/dev/null` com os dois papéis. Reutilizar o npm 11.19.0 da
instalação Node existente; seu alias CLI não altera o executor.

## Preparar, instalar e promover são etapas distintas

```text
node apps/live-coordinator/deploy/install-release.mjs --prepare-only --bundle BUNDLE_PUBLICO --revision SHA40 --manifest-sha256 HASH64 --shard executor-02
```

O padrão é `--prepare-only`: consulta apenas dados públicos e não escreve, não
cria usuário, não instala unit, não abre sessão e não inicia processos. Em Linux,
a execução explícita `--install` exige root, Node exato e IP local do shard
oficial (`01`: 46.101.104.48; `02`: 164.90.223.159). Ela prepara:

- Usuário/grupo `coinops-coordinator`, sem sudo, shell nologin, sem grupos extras.
- `/opt/coinops-coordinator/releases/SHA40`, root:root, diretórios 0755/arquivos 0644.
- Binário público por hardlink do Node instalado para
  `/usr/local/lib/coinops-coordinator/node-v24.21.0/bin/node`, fora de `/opt/coinops`.
  Falta de suporte a hardlink/caminho/versão falha fechada; não baixa outro Node.
- Preflight público versionado por SHA em `/usr/local/lib/coinops-coordinator/releases/SHA40`.
- Estado próprio `/var/lib/coinops-live-coordinator`, coordenador 0700.
- Unit `coinops-live-coordinator.service`, **sem enable, start ou restart**.

Um install completo repetido não reinstala dependências sob um worker. Release
parcial não é ativada; retry usa os mesmos arquivos/hash. Arquivo existente com
conteúdo diferente exige revisão; não é sobrescrito silenciosamente.

Antes da promoção, o responsável único pelo control plane deve confirmar os
gates reais: contratos/RLS/principal restrito e sessão válidos, readiness,
assignment autorizado, barreira nativa, fencing, certificação de capacidade e
condições operacionais pertinentes. Instalar código não satisfaz esses gates.
Não mova engines ou authority por SQL manual para completar o deployment.

O receiver cifrado separado instala a sessão própria em
`/var/lib/coinops-live-coordinator/auth/session.json`, 0600 e diretório 0700.
O env `/etc/coinops/live-coordinator.env` é root:coinops-coordinator 0640;
contém somente metadata pública, flags e HMAC próprio do mesmo shard/host.
Sua preparação permanece no fluxo controlado do responsável: este installer
não lê/copía HMAC do executor nem credenciais de outro host. Chaves Platform,
JWT signing key e APIs Binance são proibidas. `NODE_OPTIONS`, loader injection
e variáveis de preloading são recusados. Não colocar `CRON_SECRET` nesse env.

`--check` valida permissões da sessão/env e importa o bundle como o **User/Group
real** da unit, usando `env -i`. Não carrega o env privado, não lê o token, não
constrói o adaptador e não executa ciclo. O preflight bloqueia `fetch` durante
o import. Não certifica assinatura da sessão, DB, exchange nem resultado LIVE.

Somente `--promote` aponta `current` e inicia a unit. Não habilita boot
automaticamente. Requer os mesmos `--revision`, `--manifest-sha256` e `--shard`,
usando release instalada (não precisa de `--bundle`). Antes da troca, faz
preflight; solicita parada graciosa somente de `coinops-live-coordinator`;
aguarda drain sem timeout/KILL; comprova unit parada; troca o symlink
`/opt/coinops-coordinator/current` atomicamente e inicia uma única unit.
Nenhum comando toca `coinops-live-executor.service`.

O `deployment.env` público da release é carregado por último e fixa somente
release, hash e caminho da sessão. A unit usa `flock --no-fork --nonblock`,
Restart on-failure/15s e `TimeoutStopSec=infinity`. O coordenador perde acesso
a `/opt/coinops`, cofre/estado/env nativos, home, dispositivos e privilégios;
somente seu estado privado permanece gravável. Não há limite de RAM/CPU
inventado: a medição/certificação Node nos VPS deve preceder eventual cap.

## Rollback

Preservar a revisão/hash anteriores fora do processo e as releases instaladas.
O responsável primeiro confirma ou restaura assignment/fencing pelo protocolo
canônico; nunca usa rollback para permitir dois writers. Então usar `--rollback`
com **SHA/hash antigos explicitamente conferidos**. Aplica o mesmo preflight,
drain e troca atômica; não repete trading nem remove lease/claim. Falha de start
deixa o estado visível, sem fallback financeiro automático. Não usar `--once`
como smoke: ele pode executar ordens.

O retorno `STARTED_REQUIRES_CONTROL_PLANE_READBACK` ou
`ROLLBACK_STARTED_REQUIRES_CONTROL_PLANE_READBACK` significa somente que o
systemd aceitou o start. Conferir sessão/principal/readiness server-side,
heartbeat, authority por engine, reconciliação, TP/NEXT BUY e integridade dos
irmãos antes de declarar operação saudável. O histórico e os cofres nativos
permanecem preservados. `enable` no boot, se necessário e autorizado, é etapa
explícita posterior; não está oculto em install/check.

Testes locais: `node --test apps/live-coordinator/test/deployment.test.mjs`.
Fixtures não executam root/systemd/npm/rede nem leem configurações reais.
O resultado Windows não substitui a validação da unit/import e drain reais
no Linux isolado antes da promoção.

## Memória do instalador — 24/12/2026

A integridade do binário Node usa SHA-256 por streaming nas duas leituras, sem manter duas cópias inteiras do executável em RAM. Hash, versão, ownership e permissões continuam obrigatórios; instalação em release nova permanece inativa até preflight/import pelo usuário real e promoção explícita. Em host existente, nenhum binário é copiado. Bootstrap sem hardlink ainda copia somente o binário público validado.

Um cgroup temporário pode conter somente o instalador para preservar os serviços LIVE. Limite não certifica que a instalação cabe: falha mantém a release anterior selecionada, sem fallback ou marker fabricado. Nunca aplicar esse limite às units financeiras nem usar --once como smoke.
