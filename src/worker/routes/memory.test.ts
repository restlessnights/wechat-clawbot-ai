import { describe, it, expect, vi, afterEach } from "vitest";
import { handleMemory } from "./memory";
import { loadFactsForUser, saveFact } from "../services/facts";
import { Router } from "../utils/router";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Row = { user_id: string; fact: string; created_at: number; updated_at: number };

// A deliberately small D1 stand-in that enforces the real user_facts composite
// key and ON CONFLICT semantics. Unexpected SQL fails loudly so the sync route
// cannot silently start reading/writing unrelated tables.
class FakeD1 {
  rows: Row[] = [];
  sql: string[] = [];
  failWith: Error | null = null;

  async exec(query: string) {
    this.sql.push(query);
    if (this.failWith) throw this.failWith;
    // The real D1 exec splits on newlines: emulate the production regression
    // where a multi-line CREATE ended with "incomplete input: SQLITE_ERROR".
    if (/[\r\n]/.test(query)) throw new Error("D1_EXEC_ERROR: Error in line 1: incomplete input: SQLITE_ERROR");
    if (!/CREATE TABLE IF NOT EXISTS user_facts/i.test(query)) throw new Error("unexpected DDL: " + query);
    if (!/user_id\s+TEXT\s+NOT\s+NULL/i.test(query) || !/PRIMARY KEY \(user_id, fact\)/i.test(query)) {
      throw new Error("unexpected user_facts DDL");
    }
    return { success: true };
  }

  prepare(query: string) {
    const normalized = query.replace(/\s+/g, " ").trim();
    this.sql.push(normalized);
    const withArgs = (args: any[]) => ({
        all: async () => {
          if (this.failWith) throw this.failWith;
          if (normalized.startsWith("SELECT fact, created_at, updated_at FROM user_facts WHERE user_id = ?")) {
            const rows = this.rows
              .filter((r) => r.user_id === args[0])
              .sort((a, b) => a.created_at - b.created_at || (a.fact < b.fact ? -1 : a.fact > b.fact ? 1 : 0))
              .map((r) => ({ fact: r.fact, created_at: r.created_at, updated_at: r.updated_at }));
            return { results: rows };
          }
          if (normalized.startsWith("SELECT user_id FROM user_facts GROUP BY user_id")) {
            return { results: Array.from(new Set(this.rows.map((r) => r.user_id))).sort().slice(0, 2).map((user_id) => ({ user_id })) };
          }
          if (normalized.startsWith("SELECT user_id, fact, created_at, updated_at FROM user_facts WHERE user_id = ?")) {
            const rows = this.rows.filter((r) => r.user_id === args[0]).sort((a, b) => b.updated_at - a.updated_at).slice(0, 200).map((r) => ({ ...r }));
            return { results: rows };
          }
          throw new Error("unexpected SELECT: " + normalized);
        },
        run: async () => {
          if (this.failWith) throw this.failWith;
          if (!normalized.startsWith("INSERT INTO user_facts (user_id, fact, created_at, updated_at)") || !/ON CONFLICT\(user_id, fact\) DO UPDATE SET updated_at = excluded\.updated_at/.test(normalized)) {
            throw new Error("unexpected write: " + normalized);
          }
          const [user_id, fact, created_at, updated_at] = args;
          const existing = this.rows.find((r) => r.user_id === user_id && r.fact === fact);
          if (existing) {
            existing.updated_at = updated_at;
          } else {
            this.rows.push({ user_id, fact, created_at, updated_at });
          }
          return { success: true, meta: { changes: 1 } };
        },
      });
    return {
      ...withArgs([]),
      bind: (...args: any[]) => withArgs(args),
    };
  }
}

const TOKEN = "memory-sync-test-token-not-a-real-secret";
const AUTH = { Authorization: `Bearer ${TOKEN}` };

function makeEnv(pinnedUserId?: string) {
  const db = new FakeD1();
  const env: any = { DB: db as any, MEMORY_SYNC_TOKEN: TOKEN };
  if (pinnedUserId !== undefined) env.MEMORY_SYNC_USER_ID = pinnedUserId;
  return { env, db };
}

function call(env: any, init: RequestInit = {}, url = "http://localhost/api/memory") {
  return handleMemory(new Request(url, init), env);
}

function post(env: any, body: any, headers: Record<string, string> = AUTH, suffix = "") {
  return call(env, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }, "http://localhost/api/memory" + suffix);
}

describe("GET /api/memory", () => {
  it("rejects missing/wrong credentials before touching D1", async () => {
    const { env, db } = makeEnv("wx_user_a");
    for (const headers of [{}, { Authorization: "Basic YWRtaW46cGFzcw==" }, { Authorization: "Bearer wrong-token" }, { Authorization: TOKEN }]) {
      const resp = await call(env, { headers });
      expect(resp.status).toBe(401);
      const text = await resp.text();
      expect(text).not.toContain(TOKEN);
      expect(resp.headers.get("WWW-Authenticate")).toBe("Bearer");
    }
    expect(db.sql).toEqual([]);
  });

  it("stays disabled when the Worker secret is absent, including for an empty Bearer", async () => {
    const { env, db } = makeEnv("wx_user_a");
    delete env.MEMORY_SYNC_TOKEN;
    const resp = await call(env, { headers: { Authorization: "Bearer " } });
    expect(resp.status).toBe(503);
    expect((await resp.json() as any).error).toBe("memory_sync_not_configured");
    expect(db.sql).toEqual([]);
  });

  it("returns only the pinned user's facts and timestamps, sorted, with no chat/user rows", async () => {
    const { env, db } = makeEnv("wx_user_a");
    db.rows.push(
      { user_id: "wx_user_a", fact: "B喜欢猫", created_at: 200, updated_at: 300 },
      { user_id: "wx_user_a", fact: "A在上海", created_at: 100, updated_at: 150 },
      { user_id: "wx_user_b", fact: "OTHER_USER_SECRET", created_at: 50, updated_at: 50 },
    );
    const resp = await call(env, { headers: { Authorization: `bearer ${TOKEN}` } });
    expect(resp.status).toBe(200);
    expect(resp.headers.get("Cache-Control")).toBe("no-store");
    const body = await resp.json() as any;
    expect(body).toEqual({
      ok: true,
      count: 2,
      facts: [
        { fact: "A在上海", created_at: 100, updated_at: 150 },
        { fact: "B喜欢猫", created_at: 200, updated_at: 300 },
      ],
    });
    const raw = JSON.stringify(body);
    expect(raw).not.toContain("OTHER_USER_SECRET");
    expect(raw).not.toContain("wx_user_a");
    expect(raw).not.toContain("messages");
    expect(db.sql.every((s) => /user_facts/i.test(s))).toBe(true);
  });

  it("auto-selects a sole existing owner, and requires explicit identity when multiple owners exist", async () => {
    const auto = makeEnv();
    auto.db.rows.push({ user_id: "wx_only", fact: "喜欢吃甜食", created_at: 1, updated_at: 1 });
    let resp = await call(auto.env, { headers: AUTH });
    expect(resp.status).toBe(200);
    expect((await resp.json() as any).facts).toEqual([{ fact: "喜欢吃甜食", created_at: 1, updated_at: 1 }]);

    const many = makeEnv();
    many.db.rows.push(
      { user_id: "wx_a", fact: "A fact", created_at: 1, updated_at: 1 },
      { user_id: "wx_b", fact: "B fact", created_at: 1, updated_at: 1 },
    );
    resp = await call(many.env, { headers: AUTH });
    expect(resp.status).toBe(400);
    expect((await resp.json() as any).error).toBe("ambiguous_user_id");

    // Explicit identity beats the optional pinned default.
    const pinned = makeEnv("wx_a");
    pinned.db.rows.push(...many.db.rows);
    resp = await call(pinned.env, { headers: AUTH }, "http://localhost/api/memory?userId=wx_b");
    expect(resp.status).toBe(200);
    expect((await resp.json() as any).facts.map((f: any) => f.fact)).toEqual(["B fact"]);
  });

  it("returns an empty list for an empty table without inventing an owner", async () => {
    const { env } = makeEnv();
    const resp = await call(env, { headers: AUTH });
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ ok: true, count: 0, facts: [] });
  });
});

describe("POST /api/memory", () => {
  it("writes {fact} to the same user_facts row format used by remember_fact, and GET/chat read it back", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-29T14:00:00.123Z"));
    const { env, db } = makeEnv("wx_user_a");
    const resp = await post(env, { fact: "  用户叫小维，喜欢猫  " });
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ ok: true, count: 1 });
    expect(db.rows).toEqual([{ user_id: "wx_user_a", fact: "用户叫小维，喜欢猫", created_at: Date.parse("2026-12-29T14:00:00.123Z"), updated_at: Date.parse("2026-12-29T14:00:00.123Z") }]);
    // Existing chat path reads the same table with the same owner and injects it.
    const fromChatPath = await loadFactsForUser(db as any, "wx_user_a");
    expect(fromChatPath.map((f) => f.fact)).toContain("用户叫小维，喜欢猫");
    const list = await (await call(env, { headers: AUTH })).json() as any;
    expect(list.facts[0].fact).toBe("用户叫小维，喜欢猫");
  });

  it("dedupes within a batch and across requests; keeps original created_at while upserting updated_at", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    const { env, db } = makeEnv("wx_user_a");
    await saveFact(db as any, "wx_user_a", "旧事实");
    db.rows.push({ user_id: "wx_user_b", fact: "别动这条", created_at: 500, updated_at: 500 });
    vi.setSystemTime(2000);
    let resp = await post(env, { facts: ["  新事实 ", "新事实", "旧事实", "再一条"] });
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ ok: true, count: 3 });
    expect(db.rows.filter((r) => r.user_id === "wx_user_a").map((r) => r.fact).sort()).toEqual(["再一条", "旧事实", "新事实"].sort());
    expect(db.rows.find((r) => r.fact === "新事实")).toMatchObject({ created_at: 2000, updated_at: 2000 });
    expect(db.rows.find((r) => r.fact === "旧事实")).toEqual({ user_id: "wx_user_a", fact: "旧事实", created_at: 1000, updated_at: 2000 });
    expect(db.rows.find((r) => r.user_id === "wx_user_b")).toEqual({ user_id: "wx_user_b", fact: "别动这条", created_at: 500, updated_at: 500 });

    vi.setSystemTime(3000);
    resp = await post(env, { facts: ["旧事实", "新事实", "再一条"] });
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ ok: true, count: 3 });
    expect(db.rows.length).toBe(4); // three A rows + untouched B row, never appended again
    expect(db.rows.find((r) => r.fact === "旧事实")).toMatchObject({ created_at: 1000, updated_at: 3000 });
    expect(db.rows.find((r) => r.fact === "新事实")).toMatchObject({ created_at: 2000, updated_at: 3000 });
  });

  it("works for a new user with an explicit/pinned identity and supports an empty facts batch", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(123456);
    const { env, db } = makeEnv();
    let resp = await post(env, { fact: "无主表的新事实" });
    expect(resp.status).toBe(400);
    expect((await resp.json() as any).error).toBe("user_id_required");
    expect(db.rows).toEqual([]);
    resp = await post(env, { fact: "无主表的新事实", userId: "wx_new" });
    expect(resp.status).toBe(200);
    expect(db.rows).toEqual([{ user_id: "wx_new", fact: "无主表的新事实", created_at: 123456, updated_at: 123456 }]);
    resp = await post(env, { facts: [] });
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ ok: true, count: 0 });
  });

  it("rejects invalid payloads before any partial write", async () => {
    const { env, db } = makeEnv("wx_user_a");
    const cases: Array<[any, string]> = [
      ["{", "invalid_json"],
      [[], "json_body_must_be_an_object"],
      [{}, "provide_exactly_one_of_fact_or_facts"],
      [{ fact: "a", facts: ["b"] }, "provide_exactly_one_of_fact_or_facts"],
      [{ fact: 12 }, "fact_must_be_a_string"],
      [{ facts: "not-array" }, "facts_must_be_an_array_of_strings"],
      [{ facts: ["valid-first", 42] }, "facts_must_be_an_array_of_strings"],
      [{ facts: ["valid-first", "   "] }, "fact_must_not_be_empty"],
      [{ fact: "   " }, "fact_must_not_be_empty"],
      [{ fact: "x".repeat(501) }, "fact_too_long"],
      [{ facts: Array.from({ length: 101 }, (_, i) => "fact-" + i) }, "too_many_facts"],
      [{ fact: "ok", userId: 7 }, "invalid_user_id"],
    ];
    for (const [payload, code] of cases) {
      const resp = await post(env, payload);
      expect(resp.status, code).toBe(400);
      expect((await resp.json() as any).error).toBe(code);
    }
    expect(db.rows).toEqual([]);
  });

  it("allows only GET/POST and hides internal database errors", async () => {
    const { env, db } = makeEnv("wx_user_a");
    let resp = await call(env, { method: "DELETE", headers: AUTH });
    expect(resp.status).toBe(405);
    expect(resp.headers.get("Allow")).toBe("GET, POST");
    db.failWith = new Error("SQLITE_ERROR: C:/private/path/api_key.txt");
    resp = await call(env, { headers: AUTH });
    expect(resp.status).toBe(500);
    const raw = await resp.text();
    expect(raw).toContain("memory_storage_error");
    expect(raw).not.toContain("SQLITE");
    expect(raw).not.toContain("api_key");
    expect(raw).not.toContain(TOKEN);
  });
});

describe("router registration", () => {
  it("serves both methods at /api/memory through the existing Router", async () => {
    const { env } = makeEnv("wx_router_user");
    vi.useFakeTimers();
    vi.setSystemTime(777);
    const router = new Router();
    let resp = await router.route(new Request("http://localhost/api/memory", {
      method: "POST",
      headers: { ...AUTH, "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.10" },
      body: JSON.stringify({ fact: "router path fact" }),
    }), env);
    expect(resp.status).toBe(200);
    resp = await router.route(new Request("http://localhost/api/memory", {
      headers: { ...AUTH, "CF-Connecting-IP": "198.51.100.10" },
    }), env);
    expect(resp.status).toBe(200);
    const body = await resp.json() as any;
    expect(body.facts).toEqual([{ fact: "router path fact", created_at: 777, updated_at: 777 }]);
  });
});
