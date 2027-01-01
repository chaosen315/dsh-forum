-- forum-kb schema (Phase 1)
-- 载体：SQLite 单一事实源 + git 版本 + 每帖一个 md 可读渲染（tools/render.js 生成，非手写）。
-- 身份溯源：git 提交身份，帖子粒度（Phase 1 不逐 reply）。
--
-- 时间戳契约 v1（2026-10-31，时间信号盲区修复）：TEXT，ISO-8601 UTC 毫秒 + 显式 Z
-- （'2026-10-31T08:27:45.123Z'）。写入时刻由 tools/kb.js 用进程时钟显式绑定（服务端权威），
-- DEFAULT 仅兜底；读面由 tools/time.js 投影为「本地 ISO+偏移 + 相对年龄 + now 锚点」。
-- updated_at 语义 = 最后一次内容/元数据写入时刻（含 comment），reply 不可改故只有 created_at。

PRAGMA foreign_keys = ON;

-- 帖子：id 是标识（主键）；元数据字段 = title/author/tags/state/current/assigned/entry/summary/depends_on/pinned/pinned_scope。
CREATE TABLE IF NOT EXISTS posts (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  author      TEXT NOT NULL,
  tags        TEXT NOT NULL DEFAULT '[]',
  state       TEXT NOT NULL DEFAULT 'active'
              CHECK (state IN ('active','waiting','done','archived')),
  current     TEXT,
  assigned    TEXT,
  entry       INTEGER NOT NULL DEFAULT 0 CHECK (entry IN (0,1)),
  -- 置顶（P0）：pinned = 展示位（对所有读者同一顺序），与 entry（上手入口）语义并存。
  -- pinned_scope：NULL/空 = 全局置顶；tag 名 = tag 内置顶（须 ∈ 该帖 tags）。
  pinned      INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0,1)),
  pinned_scope TEXT,
  summary     TEXT NOT NULL,
  depends_on  TEXT NOT NULL DEFAULT '[]',   -- 跨帖/跨文档引用索引：JSON 数组 [{kind,id,anchor?}]
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- 回复：kind ∈ query/answer/comment。
-- 结构父 parent 固定：answer.parent='query'；comment.parent=该 answer id；query.parent=NULL。
-- 软引用 source = 来源引用：answer 强制（root answer 为 NULL）；comment 可选。
-- reply append-only 不可改 → 只有 created_at，没有 updated_at（编辑历史走 source spine）。
CREATE TABLE IF NOT EXISTS replies (
  post_id     TEXT NOT NULL REFERENCES posts(id),
  id          TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('query','answer','comment')),
  author      TEXT NOT NULL,
  parent      TEXT,
  source      TEXT,
  source_rel  TEXT CHECK (source_rel IN ('extends','supersedes','relates-to') OR source_rel IS NULL),
  body        TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (post_id, id)
);

CREATE INDEX IF NOT EXISTS idx_replies_post ON replies(post_id);

-- 订阅（持久化 checkpoint）：last_seen 记最近已看 commit；check 后推进到 HEAD。
-- ADR-0007 自动任务订阅：subscriber = 有更新时被 host Router 唤醒的 agent（NULL = 旧语义 git 变更
-- 订阅，Router 不处理）；seen_at = ISO-8601 水位（建立时刻起算，Router 每次成功唤醒后 ack 推进）。
-- 存量库由 tools/schema.js 幂等 ALTER 补列。
CREATE TABLE IF NOT EXISTS subscriptions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL CHECK (kind IN ('tag','post')),
  value      TEXT NOT NULL,
  last_seen  TEXT NOT NULL DEFAULT '',
  subscriber TEXT,
  seen_at    TEXT,
  UNIQUE (kind, value)
);
