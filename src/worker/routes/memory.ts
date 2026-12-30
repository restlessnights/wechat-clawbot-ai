// Memory Sync API - token-protected access to the existing user_facts D1 table.
// This route never reads chat messages/contexts and never calls the WeChat API.

import type { Env } from "../index";
import { json } from "../utils";
import {
  ensureFactsTable,
  loadSyncFactsForUser,
  saveSyncFactsForUser,
  MAX_FACT_LENGTH,
  MAX_SYNC_FACTS,
} from "../services/facts";

class MemoryApiError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Compare fixed-length encodings without an early exit. SHA-256 is unnecessary
// here: the token is a high-entropy secret and both inputs stay in-process.
function constantTimeEqual(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  const length = Math.max(left.length, right.length);
  let diff = left.length ^ right.length;
  for (let i = 0; i < length; i++) {
    diff |= (left[i] || 0) ^ (right[i] || 0);
  }
  return diff === 0;
}

function hasOwn(value: Record<string, any>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function optionalUserId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new MemoryApiError(400, "invalid_user_id");
  const clean = value.trim();
  if (!clean || clean.length > 256) throw new MemoryApiError(400, "invalid_user_id");
  return clean;
}

// Resolve whose facts this personal bot should read/write. Explicit request
// identity wins, then the optional Worker variable. With neither configured,
// a single existing fact owner is unambiguous; multiple/zero owners require
// an explicit identity rather than risking cross-user reads or writes.
async function resolveUserId(request: Request, env: Env, body?: Record<string, any>): Promise<string | null> {
  const url = new URL(request.url);
  const fromQuery = url.searchParams.has("userId") ? optionalUserId(url.searchParams.get("userId")) : undefined;
  const fromBody = body && hasOwn(body, "userId") ? optionalUserId(body.userId) : undefined;
  if (fromQuery && fromBody && fromQuery !== fromBody) throw new MemoryApiError(400, "conflicting_user_id");
  if (fromQuery || fromBody) return (fromQuery || fromBody) as string;

  if (typeof env.MEMORY_SYNC_USER_ID === "string" && env.MEMORY_SYNC_USER_ID.trim()) {
    const pinned = env.MEMORY_SYNC_USER_ID.trim();
    if (pinned.length > 256) throw new MemoryApiError(500, "invalid_memory_sync_user_id_configuration");
    return pinned;
  }

  await ensureFactsTable(env.DB);
  const { results } = await env.DB.prepare(
    "SELECT user_id FROM user_facts GROUP BY user_id ORDER BY user_id LIMIT 2"
  ).all();
  const owners = Array.from(new Set((results || []).map((row: any) => String(row.user_id || "")).filter(Boolean)));
  if (owners.length === 1) return owners[0];
  if (owners.length > 1) throw new MemoryApiError(400, "ambiguous_user_id");
  return null;
}

async function handleGet(request: Request, env: Env): Promise<Response> {
  const userId = await resolveUserId(request, env);
  // An empty single-user table has no owner yet; GET is a safe empty no-op.
  const facts = userId ? await loadSyncFactsForUser(env.DB, userId) : [];
  return json({ ok: true, count: facts.length, facts });
}

function normalizeFacts(body: Record<string, any>): string[] {
  const hasFact = hasOwn(body, "fact");
  const hasFacts = hasOwn(body, "facts");
  if (hasFact === hasFacts) throw new MemoryApiError(400, "provide_exactly_one_of_fact_or_facts");

  let raw: unknown[];
  if (hasFact) {
    if (typeof body.fact !== "string") throw new MemoryApiError(400, "fact_must_be_a_string");
    raw = [body.fact];
  } else {
    if (!Array.isArray(body.facts)) throw new MemoryApiError(400, "facts_must_be_an_array_of_strings");
    raw = body.facts;
  }
  if (raw.length > MAX_SYNC_FACTS) throw new MemoryApiError(400, "too_many_facts");

  // Validate the entire request before writing anything. No partial writes on
  // malformed arrays. Dedupe trimmed values in-request; the D1 composite PK
  // also dedupes against facts already saved by remember_fact or older syncs.
  const unique: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    if (typeof raw[i] !== "string") throw new MemoryApiError(400, "facts_must_be_an_array_of_strings");
    const clean = (raw[i] as string).trim();
    if (!clean) throw new MemoryApiError(400, "fact_must_not_be_empty");
    if (clean.length > MAX_FACT_LENGTH) throw new MemoryApiError(400, "fact_too_long");
    if (!seen.has(clean)) {
      seen.add(clean);
      unique.push(clean);
    }
  }
  return unique;
}

async function handlePost(request: Request, env: Env): Promise<Response> {
  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    throw new MemoryApiError(400, "invalid_json");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new MemoryApiError(400, "json_body_must_be_an_object");
  }
  const body = parsed as Record<string, any>;
  const facts = normalizeFacts(body);
  if (facts.length === 0) return json({ ok: true, count: 0 });

  const userId = await resolveUserId(request, env, body);
  if (!userId) {
    throw new MemoryApiError(400, "user_id_required");
  }
  // saveSyncFactsForUser uses the same INSERT ... ON CONFLICT(user_id, fact)
  // as remember_fact. Existing rows retain created_at; duplicates only bump
  // updated_at; new rows get created_at = updated_at = this batch timestamp.
  const saved = await saveSyncFactsForUser(env.DB, userId, facts);
  return json({ ok: true, count: saved });
}

export async function handleMemory(request: Request, env: Env): Promise<Response> {
  const expected = typeof env.MEMORY_SYNC_TOKEN === "string" ? env.MEMORY_SYNC_TOKEN.trim() : "";
  if (!expected) return json({ ok: false, error: "memory_sync_not_configured" }, 503);

  const auth = (request.headers.get("Authorization") || "").trim();
  const match = auth.match(/^Bearer[ \t]+([^\s]+)$/i);
  if (!match || !constantTimeEqual(match[1], expected)) {
    return json({ ok: false, error: "unauthorized" }, 401, { "WWW-Authenticate": "Bearer" });
  }

  if (request.method !== "GET" && request.method !== "POST") {
    return json({ ok: false, error: "method_not_allowed" }, 405, { Allow: "GET, POST" });
  }
  if (!env.DB) return json({ ok: false, error: "memory_storage_unavailable" }, 503);

  try {
    return request.method === "GET" ? await handleGet(request, env) : await handlePost(request, env);
  } catch (error) {
    if (error instanceof MemoryApiError) {
      return json({ ok: false, error: error.message }, error.status);
    }
    // Log the underlying error server-side for Workers Observability, but never
    // put SQL, D1 contents, headers or tokens into the public error response.
    console.error("[memory-sync] storage error", error instanceof Error ? error.message : String(error));
    return json({ ok: false, error: "memory_storage_error" }, 500);
  }
}
