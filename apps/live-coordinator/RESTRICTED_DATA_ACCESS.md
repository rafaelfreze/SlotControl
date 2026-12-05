# Restricted CoinOps coordinator data access

This contract applies only to CoinOps, project `otdfpmsegjxpqrzisfmi`, schema
`coinops`, environment REAL. It does not provision identities, tokens or secrets.
The control plane must review provisioning separately before any LIVE rollout.

The runtime receives a native Supabase Auth technical session per shard. It never
receives the Platform service-role key, JWT signing key, an operator session or
a PostgreSQL login. The two NOLOGIN/NOBYPASSRLS/NOINHERIT database roles are
`coinops_coordinator_writer` and `coinops_executor_fence`.

The database checks the original signed request JWT role/sub/session/issuer,
expiry, an ACTIVE entry in `private.coordinator_principals`, its tenant/shard,
and the current `auth.sessions` row. App metadata corroborates the database
mapping; user metadata is never authority. Native metadata must contain:

```json
{"coinops_machine":{"kind":"COORDINATOR","tenant_id":"<uuid>",
"shard_id":"executor-XX","environment":"REAL","protocol":1}}
```

Fence identities use kind `EXECUTOR_FENCE`. New principal rows default DISABLED.
Do not set the product signup marker in user metadata: these are infrastructure
identities, not viewer/customer registrations. No global Auth hook is needed.

`scoped-client-contract.ts` lists the exact resources/RPC mappings consumed by
the Node adapter. Native PostgREST retains filtering, range/count, CAS and upsert
semantics. The client forwards only `from`, `rpc` and `schema`; Auth, Realtime,
Storage and Functions are unavailable. Deterministic scope failures return a
sanitized 403 before transport. A financial POST is never automatically retried.
The compiled workload fingerprint and release attribution headers replace caller
values. Operational fetch remains no-store; no financial response is cached.

Read access includes sibling engines of the same tenant where the canonical
capital/exposure/account-budget checks need it. Writes are confined to the
claimed engine/run on the principal's shard, with the exact generation and opaque
handle. Restrictive policies also constrain any historical PUBLIC permissive
policy. Direct grants enumerate current columns; lease, capital, quantity,
credit/fill and ownership columns are not generally writable.

Three read-only barriers preserve existing consumers without exposing their
owner-executed views or other shards' connection evidence:

| Canonical resource | Restricted resource |
| --- | --- |
| robot_v1_slot_gain_totals | coordinator_slot_gain_totals |
| account_executor_connections | coordinator_account_executor_connections |
| executor_shards | coordinator_executor_shards |

The connection barrier exposes only the seven fields required by the current
fresh account-budget probe, scoped to tenant + shard + REAL. It does not expose
vault data or credential/onboarding mutations. Its validation evidence stays
server-only.

Typed `coordinator_*` wrappers call the existing canonical financial functions
after validating all explicit run/order/slot/item/account/engine/lease identities.
They adapt only the legacy `request.jwt.claim.role` GUC and restore it on success
and exception. They never SET ROLE or replace the original JWT JSON. Write proof
locks run FOR UPDATE before authority FOR SHARE; GET proof is read-only.

Account probe acquisition also binds its nonce to principal + engine + generation
in a private table, in the same transaction. The explicit
`coordinator_release_account_order_budget_probe` RPC replaces only the Node
adapter's release call; the original table has no direct technical UPDATE grant.
The existing web path remains unchanged. No new cron is introduced.

`coordinator_partition_readiness` returns actual scope, software protocol,
enabled/assigned engine counts and the assigned engine IDs on its own partition.
It is not a capacity certificate, a healthy indicator, or permission to execute
another engine. Existing financial authority, native barrier, ownership and
per-engine protections remain independent requirements.

Local checks (synthetic data only):

```text
node --test tools/testing/coordinator-data-access-sql.test.mjs
cd apps/web
node --import ../../tools/testing/coordinator-unit-loader.mjs --experimental-strip-types --test lib/coinops-coordinator/scoped-client.test.ts
```

The SQL fixture contains catalog column/type names only, with synthetic rows.
SQL tests cover PUBLIC-policy interference, cross-tenant/shard denial, native
session revocation, opaque-handle/fence mismatch, immutable insert replay,
poisoned references, legacy claim restoration, GET read-only compatibility,
fresh probe binding and native fence observation. They do not constitute a
Production provisioning or a Binance order test.

At rollout, verify actual native tokens/roles and DB grants through non-mutating
reads before acquiring financial authority. Do not weaken RLS, copy a privileged
key, or fall back to service role if any proof is missing. A shared Auth/database
outage remains a shared dependency; preserving the existing safe control-plane
and rollback procedures is mandatory.

## Reviewed provisioning preparation

`control_coordinator_principal(auth_uid,kind,tenant_id,shard_id,status)` and
`read_coordinator_principal(auth_uid)` are service-role-only control-plane RPCs.
The private registry cannot be retargeted. ENROLL/ACTIVE validate the native Auth
record, exact custom role and machine metadata, confirmed identity, official
CoinOps tenant and enabled shard. No operator/viewer identity may be reused.
DISABLED remains possible for an existing exact binding after Auth deletion or
ban: revocation must not depend on the deleted credential still being valid.
Audit metadata stays in a private append-only table, without email or tokens.

Use `x-coinops-principal-request-id` as a stable UUID for a reviewed operation.
A retry of an older ACTIVE request after a newer DISABLED request returns the
current disabled state and never reactivates it. Reusing the request ID for
different parameters is rejected. Read the state after an uncertain reply.

`tools/operations/prepare-coordinator-principal.mjs` defaults to offline planning
(`--prepare-only`). It has not been executed against a real key or Auth service
as part of these source changes. Its separate future `--execute` mode requires
the reviewed compiled workload hash, fixed auth UUID/email/request UUID, and a
recipient RSA public-key fingerprint independently verified on the destination
through the existing trusted SSH channel. It then reads
`read_coordinator_provisioning_target` before any Auth creation.

Central API keys are obtained only by the official CLI inside the short-lived
process and captured in memory. They are never printed, stored or included in
an executor envelope. The utility never changes global Auth settings, resets an
existing user's password, adopts another UID, or generates a second user after
an uncertain create response. Existing active principals are preserved; an
existing user without confirmed ciphertext requires readback/review.

Only the new technical session is sealed using RSA-OAEP-SHA256 + AES-256-GCM.
Associated data binds project/schema/REAL, auth UID, tenant/shard/kind, request ID,
destination IP, OS owner and destination path. No plaintext session is written
locally or passed to SSH. The local `.sealed.json` is exclusive-create, and must
be preserved until destination installation and private-file readback have been
confirmed. Creation of that ciphertext alone is not proof of installation.

Reviewed V7 destinations:

| Kind | Owner | Private session file |
| --- | --- | --- |
| COORDINATOR | coinops-coordinator | /var/lib/coinops-live-coordinator/auth/session.json |
| EXECUTOR_FENCE | coinops-executor | /var/lib/coinops-live-executor/authority-auth/session.json |

Only Executor 01 and 02 are allowed by this preparation utility. The receiver,
private atomic file installation (0600), native refresh persistence and final
ACTIVE registration remain the reviewed deployment procedure's responsibility.
The utility registers DISABLED only and performs no SSH, engine activation,
authority acquisition or exchange operation. Public worker configuration remains
separate from the session and never includes a Platform key or Binance key.

Offline unit checks inject synthetic clients and an ephemeral recipient:

```text
node --test tools/operations/prepare-coordinator-principal.test.mjs
```

## VPS receiver

`tools/operations/install-coordinator-session.mjs` is the offline receiver. It
imports the canonical `validateMachineSession` from `scoped-auth-session.ts`;
deploy it with the repository layout and use Node 24 TypeScript stripping. Do
not copy only the single entry file. Its pure public wire contract is
`tools/operations/coordinator-session-envelope.mjs`; the receiver does not import
the sender or its central-key-loading implementation.

Default mode is a public plan. `--prepare-recipient --execute` generates a
dedicated RSA key only under the actual expected service user on the official
host IP, returning only public PEM + public fingerprint. The receiver never
runs sudo, changes an owner, calls Auth, reads a central API key or starts a
service. The dedicated service base must already exist with its correct owner
and mode 0700; it creates only the private child directory when needed.

`--install --execute` consumes the sealed JSON on stdin. Independently supplied
kind/shard/request/auth-UID/tenant/fingerprint must match the packet. The live OS
UID/name/interface IP, complete directory path, private files and RSA/GCM/AAD are
checked before publication. Session and receipt are 0600, symlinks and multiply
linked files are rejected. Publication uses an exclusive hardlink CAS followed
by directory fsync; a session that already exists is never replaced.

A PENDING private receipt precedes the atomic session publication and becomes
COMMITTED afterward. It binds request/UID/scope and the encrypted packet digest,
not a token hash. A crash at either boundary can resume the same operation.
Replays preserve a currently refreshed session rather than reinstalling old
refresh tokens. The ephemeral recipient private key is removed after commit;
its public PEM remains available. Different requests, unscoped existing sessions
and a missing committed session fail closed for control-plane investigation.

`--verify` performs only local scope/file checks, without RSA decryption, token
refresh or a backend call. Neither installation nor local verification proves
the Auth signature/session is still accepted, database ACTIVE status, financial
authority, or LIVE operation. The parent must independently verify the provider
and control plane before ACTIVE registration or starting the coordinator.

Isolated receiver tests use generated fake RSA/session data under a disposable
workspace directory. Windows policy adapters simulate Linux UID/mode/fsync and
exclusive link behavior because the host sandbox blocks hardlinks/symlinks.
Run the same suite in isolated Linux before treating those kernel semantics as
certified; the Linux branch uses the real hardlink/symlink primitives.

```text
node --experimental-strip-types --test tools/operations/install-coordinator-session.test.mjs
```
