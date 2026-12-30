// 用户事实记忆 - 最小可用版
// AI 通过 remember_fact 工具写入；每次对话前把当前事实注入 system prompt
// 不做自动抽取与冲突检测（人工在后台面板治理）

export interface UserFact {
  userId: string;
  fact: string;
  createdAt: number;
  updatedAt: number;
}

export const MAX_FACT_LENGTH = 500;
export const MAX_SYNC_FACTS = 100;

export interface SyncFact {
  fact: string;
  created_at: number;
  updated_at: number;
}

export async function ensureFactsTable(db: D1Database): Promise<void> {
  // Keep this DDL on one line. D1Database.exec() splits input into separate
  // statements; the old multi-line CREATE produced
  // "D1_EXEC_ERROR: Error in line 1 ... incomplete input: SQLITE_ERROR".
  await db.exec(
    "CREATE TABLE IF NOT EXISTS user_facts (user_id TEXT NOT NULL, fact TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, fact))"
  );
}

export async function loadFactsForUser(db: D1Database, userId: string): Promise<UserFact[]> {
  try {
    await ensureFactsTable(db);
    const { results } = await db.prepare(
      `SELECT user_id, fact, created_at, updated_at FROM user_facts WHERE user_id = ? ORDER BY updated_at DESC LIMIT 200`
    ).bind(userId).all();
    return (results || []).map((r: any) => ({
      userId: r.user_id, fact: r.fact, createdAt: r.created_at, updatedAt: r.updated_at,
    }));
  } catch {
    return [];
  }
}

export async function loadAllFacts(db: D1Database): Promise<UserFact[]> {
  try {
    await ensureFactsTable(db);
    const { results } = await db.prepare(
      `SELECT user_id, fact, created_at, updated_at FROM user_facts ORDER BY updated_at DESC LIMIT 500`
    ).all();
    return (results || []).map((r: any) => ({
      userId: r.user_id, fact: r.fact, createdAt: r.created_at, updatedAt: r.updated_at,
    }));
  } catch {
    return [];
  }
}

export async function saveFact(db: D1Database, userId: string, fact: string): Promise<void> {
  const clean = (fact || "").trim();
  if (!clean || !userId) return;
  if (clean.length > 500) return;
  await ensureFactsTable(db);
  const now = Date.now();
  await db.prepare(
    `INSERT INTO user_facts (user_id, fact, created_at, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, fact) DO UPDATE SET updated_at = excluded.updated_at`
  ).bind(userId, clean, now, now).run();
}

export async function deleteFact(db: D1Database, userId: string, fact: string): Promise<boolean> {
  await ensureFactsTable(db);
  const res = await db.prepare(`DELETE FROM user_facts WHERE user_id = ? AND fact = ?`).bind(userId, fact).run();
  return (res.meta?.changes || 0) > 0;
}

// 外部 memory sync API 专用读取：只返回该用户的事实和两个事实时间戳。
// 不读取 messages/contexts，也不把内部 user_id 放进响应。
export async function loadSyncFactsForUser(db: D1Database, userId: string): Promise<SyncFact[]> {
  await ensureFactsTable(db);
  const { results } = await db.prepare(
    `SELECT fact, created_at, updated_at FROM user_facts WHERE user_id = ? ORDER BY created_at ASC, fact ASC`
  ).bind(userId).all();
  return (results || []).map((r: any) => ({
    fact: r.fact,
    created_at: r.created_at,
    updated_at: r.updated_at,
  }));
}

// API 已在路由层校验、trim 并去重；这里仍使用与 remember_fact 相同的 UPSERT。
// PRIMARY KEY(user_id, fact) 保证跨请求不追加重复行；重复时只更新 updated_at，
// 已存在的 created_at 保留。一个批次共用一个写入时间。
export async function saveSyncFactsForUser(db: D1Database, userId: string, facts: string[]): Promise<number> {
  if (!Array.isArray(facts) || facts.length === 0) return 0;
  await ensureFactsTable(db);
  const now = Date.now();
  for (const clean of facts) {
    if (!clean || clean.length > MAX_FACT_LENGTH) continue;
    await db.prepare(
      `INSERT INTO user_facts (user_id, fact, created_at, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id, fact) DO UPDATE SET updated_at = excluded.updated_at`
    ).bind(userId, clean, now, now).run();
  }
  return facts.length;
}

// 把事实列表拼成 system prompt 片段
export function factsToPrompt(facts: UserFact[]): string {
  if (!facts || facts.length === 0) return "";
  const lines = facts.map((f) => `- ${f.fact}`).join("\n");
  return `【关于用户的已知事实】（以下是此前对话中用户告知的事实，回答时优先参考；如用户后来更正，以最新说法为准）\n${lines}`;
}
