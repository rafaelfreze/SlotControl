import { mkdirSync, lstatSync, openSync, readFileSync, writeFileSync, fsyncSync, closeSync, renameSync, constants } from "node:fs";
import { join } from "node:path";
import { createHmac, timingSafeEqual, randomUUID } from "node:crypto";
import { ExecutorRejection, sha256 } from "./security.mjs";

const NATIVE = ["operator_id", "exchange_account_id", "trading_engine_id", "environment", "executor_shard_id", "symbol", "quote_asset"];
const FULL = [...NATIVE, "run_id", "tenant_id", "product_id"];
const deny = () => { throw new ExecutorRejection("EXECUTOR_GENERATION_UNSENT_INVALID", 503); };
const mac = (secret, record) => createHmac("sha256", secret).update(`COINOPS_GENERATION_NOT_SUBMITTED_V1\n${JSON.stringify(record)}`).digest("hex");
const filename = (directory, scope, action, client, decision) => join(directory, "unsent-evidence", scope.trading_engine_id,
  `${sha256(JSON.stringify([action, client, decision]))}.json`);
function load(file, secret) {
  let info;
  try { info = lstatSync(file); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 16_384
    || process.platform !== "win32" && info.mode & 0o077) deny();
  let value, fd;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    value = JSON.parse(readFileSync(fd, "utf8"));
  } catch { deny(); } finally { if (fd !== undefined) closeSync(fd); }
  if (!value?.record || !/^[a-f0-9]{64}$/.test(value.signature ?? "") || typeof secret !== "string" || Buffer.byteLength(secret) < 32
    || !timingSafeEqual(Buffer.from(value.signature, "hex"), Buffer.from(mac(secret, value.record), "hex"))) deny();
  return value.record;
}

/** Synchronous because even the final no-await dispatch gate must persist its
 * evidence BEFORE throwing a typed rejection or allowing claim cleanup. */
export function persistGenerationUnsentEvidence({ directory, secret, scope, authority, operation, errorCode, now }) {
  const origin = operation.request_origin;
  if (typeof secret !== "string" || Buffer.byteLength(secret) < 32 || !origin || !authority
    || FULL.some(field => field in scope && scope[field] !== authority.scope[field])) deny();
  const record = { protocol: 1, reason: "EXECUTOR_GENERATION_AUTHORITY", scope: authority.scope,
    action: operation.action, client_order_id: operation.client_order_id, decision_id: origin.decision_id,
    original_body_sha256: origin.body_sha256, original_request_nonce: origin.request_nonce,
    original_request_timestamp: origin.request_timestamp, claim_body_sha256: operation.body_sha256,
    journal_key: operation.journal_key, journal_kind: operation.journal_kind,
    order_id: operation.order_id ?? null, only_unfilled: operation.only_unfilled ?? false,
    generation: authority.generation, owner_id: authority.owner_id, source: authority.source, control: authority.control,
    error_code: errorCode, recorded_at: new Date(now).toISOString() };
  const file = filename(directory, scope, operation.action, operation.client_order_id, origin.decision_id);
  const previous = load(file, secret);
  if (previous) {
    if (FULL.some(field => previous.scope?.[field] !== record.scope[field])
      || ["action", "client_order_id", "decision_id", "original_body_sha256", "claim_body_sha256", "journal_key", "journal_kind", "order_id", "only_unfilled"]
        .some(field => previous[field] !== record[field])) deny();
    return previous;
  }
  const parent = join(directory, "unsent-evidence"), engine = join(parent, scope.trading_engine_id);
  for (const path of [parent, engine]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const info = lstatSync(path);
    if (!info.isDirectory() || info.isSymbolicLink() || process.platform !== "win32" && info.mode & 0o077) deny();
  }
  const temporary = `${file}.${randomUUID()}.tmp`, fd = openSync(temporary, "wx", 0o600);
  try { writeFileSync(fd, JSON.stringify({ record, signature: mac(secret, record) })); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temporary, file);
  if (process.platform !== "win32") {
    for (const path of [engine, parent, directory]) {
      const folder = openSync(path, "r"); try { fsyncSync(folder); } finally { closeSync(folder); }
    }
  }
  return record;
}

export function readGenerationUnsentEvidence({ directory, secret, scope, action, clientOrderId, decisionId, originBodyHash }) {
  const record = load(filename(directory, scope, action, clientOrderId, decisionId), secret);
  if (!record) throw new ExecutorRejection("EXECUTOR_GENERATION_UNSENT_NOT_FOUND", 404);
  if (record.protocol !== 1 || record.reason !== "EXECUTOR_GENERATION_AUTHORITY"
    || FULL.some(field => record.scope?.[field] !== scope[field]) || record.action !== action
    || record.client_order_id !== clientOrderId || record.decision_id !== decisionId
    || !/^[a-f0-9]{64}$/.test(record.original_body_sha256 ?? "")
    || originBodyHash !== undefined && originBodyHash !== record.original_body_sha256
    || record.journal_kind !== (action === "CREATE_ORDER" ? "orders" : "cancels")) deny();
  return record;
}
