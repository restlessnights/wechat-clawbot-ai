-- user_facts: shared by remember_fact and the /api/memory sync route.
CREATE TABLE IF NOT EXISTS user_facts (
  user_id TEXT NOT NULL,
  fact TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, fact)
);
