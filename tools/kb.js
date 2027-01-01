#!/usr/bin/env node
// forum-kb 交互工具（P2）：query / search / claim / answer / subscribe。
// 时间戳契约 v1（2026-10-31 时间信号盲区修复）：存储 ISO-8601 UTC 毫秒 + 显式 Z，写入时刻由本进程
// 生成（服务端权威）；读面投影 now/tz + 本地 ISO 带偏移 + 服务端算好的相对年龄（见 tools/time.js）。
// 单一事实源 = kb.sqlite；每次写后重渲染该帖 md。提交到 git 由调用方负责。
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { renderPost } = require('./render.js');
const schema = require('./schema.js');
const TIME = require('./time.js');
// view 投影 + 单帖体积上限（不变量 ⑨）：cmdView / 写入拦截 / validate.js 同一实现。
const PROJ = require('./projection.js');
// 归档压缩（compact / archive 子命令）。
const COMPACT = require('./compact.js');
const RECOMMEND = require('./recommend.js');

const ROOT = path.resolve(__dirname, '..');
const DB_PATH = path.join(ROOT, 'kb.sqlite');
const VALID_REL = new Set(['extends', 'supersedes', 'relates-to']);
// 排序档位（置顶排序 P0，全部零新依赖）：缺省保持 id 序（向后兼容）；
// new=created_at；active=updated_at（所有写路径已维护）；top=answer 数+评论数。
const QUERY_SORTS = {
  default: 'p.id ASC',
  new: 'p.created_at DESC, p.id DESC',
  active: 'p.updated_at DESC, p.id DESC',
  top: `((SELECT COUNT(*) FROM replies ra WHERE ra.post_id = p.id AND ra.kind = 'answer') + (SELECT COUNT(*) FROM replies rc WHERE rc.post_id = p.id AND rc.kind = 'comment')) DESC, p.id ASC`,
};
// 帖子 id 形状（hash-post-id-and-forum-nav 定案）：小写 slug（人工显式指定，向后兼容）
// 或系统生成的十六进制哈希（≥12 位）——同一字符集，与 validate.js / Web 发帖表单三方对齐。
const ID_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;

function parseArgs(argv) {
  const args = [];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { opts[key] = next; i++; }
      else opts[key] = true;
    } else {
      args.push(a);
    }
  }
  return { args, opts };
}

function openDb() {
  const db = new DatabaseSync(DB_PATH);
  // 并发写者等待锁而非立即 SQLITE_BUSY（D4：单宿主多 DSH 派活会话并发是常态面）。
  // 没有它，并发进程会在 schema.apply 的 DDL / 事务首语句上裸抛 BUSY 崩栈
  // （.build/verify-claim-cas.mjs 对照运行坐实）；5s 覆盖单笔短事务，真超时仍上抛 host。
  db.exec('PRAGMA busy_timeout = 5000');
  schema.apply(db); // 幂等：schema.sql 重放 + 存量库缺列迁移
  return db;
}

// body 双通道：调用方（host 服务/工具包）经 subprocess.spawn argv 传 body 时，
// Windows 下 argv→命令行字符串会损坏嵌入的双引号（且尾部截断）。故走 --body-b64
// （base64 仅含 A-Za-z0-9+/=，无引号/空白，argv 安全）。保留 --body 供人工 CLI
// 直用（不经 spawn argv，无此问题）。优先取 --body-b64。
function bodyOf(opts) {
  if (opts['body-b64'] !== undefined) {
    return Buffer.from(String(opts['body-b64']), 'base64').toString('utf8');
  }
  return opts.body;
}

// 文本面时间后缀：服务端算相对年龄（agent 不做日期算术）；绝对时间走 kb_view JSON。
function textTime(createdTs, updatedTs) {
  return '⏱ 创建 ' + TIME.ageLabel(createdTs) + ' · 更新 ' + TIME.ageLabel(updatedTs);
}

function rerender(db, postId) {
  const post = db.prepare('SELECT * FROM posts WHERE id = ?').get(postId);
  if (!post) return;
  const file = path.join(ROOT, 'posts', `${postId}.md`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, renderPost(db, post));
}

function nextAnswerId(db, postId) {
  const rows = db.prepare(`SELECT id FROM replies WHERE post_id = ? AND kind = 'answer'`).all(postId);
  let max = 0;
  for (const r of rows) { const m = /^a(\d+)$/.exec(r.id); if (m) max = Math.max(max, parseInt(m[1], 10)); }
  return 'a' + (max + 1);
}

// --- 帖子 id（hash-post-id-and-forum-nav 目标 1）---
// 显式指定的 id 走 slug 校验（文件名安全 + 与 Web 表单/validate.js 同一字符集）；
// 缺省时系统生成哈希 id：sha256(title+author+body+熵) 取 12 hex（48 bit），碰撞时逐级加长。
function assertPostId(id) {
  if (!ID_RE.test(id)) {
    console.error(`✗ id 非法：${id}（应小写字母/数字开头，仅含小写字母/数字/连字符，≤80 字符）`);
    process.exit(2);
  }
}

function generatePostId(db, title, author, body) {
  const seed = [title, author, body, Date.now(), process.pid, Math.random()].join('\n');
  const digest = crypto.createHash('sha256').update(seed, 'utf8').digest('hex');
  for (const len of [12, 16, 24, 32, 64]) {
    const cand = digest.slice(0, len);
    if (!db.prepare('SELECT id FROM posts WHERE id = ?').get(cand)) return cand;
  }
  for (let i = 2; ; i++) {
    const cand = `${digest.slice(0, 12)}-${i}`;
    if (!db.prepare('SELECT id FROM posts WHERE id = ?').get(cand)) return cand;
  }
}

// --- 跨帖/跨文档引用索引（depends_on + 正文 [[token]]） ---
function parseDeps(raw) {
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v : []; } catch { return []; }
}

// 内联引用 token：[[target]] / [[target#anchor]]。target 含 '/' 或 '.md' → doc，否则 → post。
function extractTokens(body) {
  const out = [];
  const re = /\[\[([^\[\]#]+)(?:#([^\[\]]+))?\]\]/g;
  let m;
  while ((m = re.exec(body)) !== null) {
    const id = m[1].trim();
    const anchor = m[2] ? m[2].trim() : undefined;
    if (!id) continue;
    out.push({ kind: (id.includes('/') || id.endsWith('.md')) ? 'doc' : 'post', id, anchor });
  }
  return out;
}

// 反向索引：目标 `${kind}:${id}` -> 引用者列表（depends_on 结构引用 + 正文 [[token]] 内联引用）。
function collectRefs(db) {
  const index = new Map();
  const add = (kind, id, anchor, from, where) => {
    if (!id) return;
    const key = `${kind}:${id}`;
    if (!index.has(key)) index.set(key, []);
    index.get(key).push({ from, anchor, where });
  };
  for (const p of db.prepare('SELECT * FROM posts ORDER BY id').all()) {
    for (const d of parseDeps(p.depends_on)) add(d.kind, d.id, d.anchor, p.id, 'depends_on');
    for (const r of db.prepare('SELECT id, body FROM replies WHERE post_id = ?').all(p.id)) {
      for (const t of extractTokens(r.body)) add(t.kind, t.id, t.anchor, p.id, r.id);
    }
  }
  return index;
}

function cmdQuery(opts) {
  const db = openDb();
  const sort = opts.sort == null ? 'default' : String(opts.sort);
  if (!QUERY_SORTS[sort]) { console.error(`✗ sort 非法：${sort}（应 default/new/active/top）`); process.exit(2); }
  const conds = [];
  const params = [];
  if (opts.tag) { conds.push('EXISTS (SELECT 1 FROM json_each(p.tags) WHERE value = ?)'); params.push(opts.tag); }
  if (opts.state) { conds.push('p.state = ?'); params.push(opts.state); }
  if (opts.assigned) { conds.push('p.assigned = ?'); params.push(opts.assigned); }
  if (opts.entry) { conds.push('p.entry = 1'); }
  if (opts.pinned) { conds.push('p.pinned = 1'); }
  const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
  // --json 输出补 pinned/pinned_scope/时间/计数（置顶标记 + 排序数据通道，P0）。
  const rows = db.prepare(`SELECT p.id, p.title, p.state, p.current, p.assigned, p.entry, p.summary, p.pinned, p.pinned_scope, p.created_at, p.updated_at,
      (SELECT COUNT(*) FROM replies ra WHERE ra.post_id = p.id AND ra.kind = 'answer') AS answers,
      (SELECT COUNT(*) FROM replies rc WHERE rc.post_id = p.id AND rc.kind = 'comment') AS comments
    FROM posts p ${where} ORDER BY ${QUERY_SORTS[sort]}`).all(...params);
  if (opts.json) { console.log(JSON.stringify(rows, null, 2)); return; }
  if (!rows.length) { console.log('（无匹配帖子）'); return; }
  for (const r of rows) {
    const pin = r.pinned ? `  📌${r.pinned_scope || 'global'}` : '';
    console.log(`[${r.state}] ${r.id}  assigned=${r.assigned ?? '-'}  current=${r.current ?? '-'}${r.entry ? '  ENTRY' : ''}${pin}  ${textTime(r.created_at, r.updated_at)}`);
    console.log(`    ${r.summary}`);
  }
}

function rebuildFts(db) {
  db.exec(`DROP TABLE IF EXISTS posts_fts`);
  db.exec(`CREATE VIRTUAL TABLE posts_fts USING fts5(post_id UNINDEXED, title, summary, body, tokenize='trigram')`);
  const ins = db.prepare(`INSERT INTO posts_fts (post_id, title, summary, body) VALUES (?, ?, ?, ?)`);
  const posts = db.prepare(`SELECT * FROM posts ORDER BY id`).all();
  for (const p of posts) {
    const bodies = db.prepare(`SELECT body FROM replies WHERE post_id = ? ORDER BY rowid`).all(p.id).map((r) => r.body);
    ins.run(p.id, p.title, p.summary, bodies.join('\n'));
  }
}

function cmdSearch(rest, opts) {
  const term = rest[0];
  if (!term) { console.error('用法：kb search <关键词> [--json]'); process.exit(2); }
  const db = openDb();
  let rows;
  if ([...term].length < 3) {
    // trigram 最短 3 字；短词退回 LIKE
    const like = `%${term}%`;
    rows = db.prepare(`SELECT DISTINCT p.id, p.title, p.state, p.current, p.summary, p.created_at, p.updated_at FROM posts p LEFT JOIN replies r ON r.post_id = p.id WHERE p.title LIKE ? OR p.summary LIKE ? OR r.body LIKE ? ORDER BY p.id`).all(like, like, like);
  } else {
    rebuildFts(db);
    const q = `"${term.replaceAll('"', '""')}"`;
    const ids = db.prepare(`SELECT post_id FROM posts_fts WHERE posts_fts MATCH ?`).all(q).map((r) => r.post_id);
    rows = ids.length
      ? db.prepare(`SELECT id, title, state, current, summary, created_at, updated_at FROM posts WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id`).all(...ids)
      : [];
  }
  if (opts.json) { console.log(JSON.stringify(rows)); return; }
  if (!rows.length) { console.log('（无匹配帖子）'); return; }
  for (const r of rows) console.log(`[${r.state}] ${r.id}  current=${r.current ?? '-'}  ⏱ 更新 ${TIME.ageLabel(r.updated_at)}  ${r.title}`);
}

function cmdClaim(rest, opts) {
  const postId = rest[0];
  const agent = opts.as;
  // --steal <answer-id>（D4 合并设计，接管判据见库内认领语义定案）：抢认领他人持有的帖子。
  // 凭证 = 本帖既有 answer id（被抢理由 answer 或接管 answer），记入认领 answer 正文留审计链。
  const steal = opts.steal;
  const nowTs = TIME.nowIso(); // 认领 answer 与帖 updated_at 同一写入时刻
  if (!postId || !agent) { console.error('用法：kb claim <post-id> --as <agent> [--body "…"] [--steal <answer-id>]'); process.exit(2); }
  if (steal === true) { console.error('✗ --steal 必须带凭证 answer id（被抢理由或接管 answer）：kb claim <post> --as <agent> --steal <answer-id>'); process.exit(2); }
  const db = openDb();
  const post = db.prepare('SELECT * FROM posts WHERE id = ?').get(postId);
  if (!post) { console.error(`✗ 帖子不存在：${postId}`); process.exit(1); }
  // 幂等自认领（Q1 定案保持）：skip 不新增 answer。读到的快照若已过期（skip 判定后帖子被他人
  // steal）无害——skip 不落任何写；本进程后续真实写动作会被事务内 CAS 拒绝。
  if (post.assigned === agent) {
    console.log(steal !== undefined
      ? `· ${postId} 已由 ${agent} 认领，跳过（--steal 仅对他人持有的帖子有意义，凭证未消费）`
      : `· ${postId} 已由 ${agent} 认领，跳过`);
    return;
  }
  // 抢认领前置：帖子必须确实被他人持有；凭证必须是本帖既有 answer（审计锚点）。
  let body = bodyOf(opts) || `认领：${agent} 接手此帖。起点：已按阅读协议反向读现状，下一步待补充。`;
  let casSql, casParams;
  if (steal !== undefined) {
    if (!post.assigned) { console.error(`✗ ${postId} 未被认领，无需 --steal，直接 claim 即可`); process.exit(1); }
    const cred = db.prepare(`SELECT id FROM replies WHERE post_id = ? AND id = ? AND kind = 'answer'`).get(postId, steal);
    if (!cred) { console.error(`✗ --steal 凭证非法：${steal}（须为本帖既有 answer id——被抢理由或接管 answer）`); process.exit(2); }
    body += `\n\n抢认领（steal 自 ${post.assigned}），凭证：answer ${steal}。`;
    // CAS：仅当 assigned 仍被「他人」持有时改写（NULL/自己 → 状态已变，拒绝走常规判定）
    casSql = `UPDATE posts SET assigned = ?, updated_at = ? WHERE id = ? AND assigned IS NOT NULL AND assigned != ?`;
    casParams = [agent, nowTs, postId, agent];
  } else {
    // CAS（D4 修复核心）：assigned 条件进 UPDATE 本体，在事务内原子判定，消除 check-then-act
    //（TOCTOU）窗口——assigned 检查与写入合一，并发双 claim 仅恰一方 changes=1。
    // 语义：空位可认领（assigned IS NULL）或重入自己（幂等，防御与上方 skip 之间的并发间隙）。
    casSql = `UPDATE posts SET assigned = ?, updated_at = ? WHERE id = ? AND (assigned IS NULL OR assigned = ?)`;
    casParams = [agent, nowTs, postId, agent];
  }

  // 不变量 ⑨：认领 answer 同样占用投影体积。
  guardLimit('reply', PROJ.predictReplyBytes(db, post, { id: nextAnswerId(db, postId), kind: 'answer', author: agent, parent: 'query', source: post.current || null, source_rel: post.current ? 'relates-to' : null, body, created_at: nowTs }), { postId, current: post.current });
  db.exec('BEGIN IMMEDIATE'); // 取号前先持写锁：并发 claim 在事务入口排队，读到的必是已提交现状
  let id;
  try {
    // answer id 在事务内分配：取号本身也是 check-then-act，事务外取号会与并发写者撞 PK
    id = nextAnswerId(db, postId);
    const source = post.current || null;
    const rel = source ? 'relates-to' : null; // root answer 不允许有 source_rel
    db.prepare(`INSERT INTO replies (post_id, id, kind, author, parent, source, source_rel, body, created_at) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(postId, id, 'answer', agent, 'query', source, rel, body, TIME.nowIso());
    const r = db.prepare(casSql).run(...casParams);
    if (r.changes === 0) {
      // CAS 败：另一写者已先持帖。回滚整笔（含 answer 插入，不落孤儿），带事务内一致现状退出。
      const cur = db.prepare('SELECT assigned, current FROM posts WHERE id = ?').get(postId);
      db.exec('ROLLBACK');
      console.error(`✗ 认领失败：${postId} 已被 ${cur.assigned ?? '（无）'} 认领（并发判定 changes=0，未落任何写入；current=${cur.current ?? '-'}）。先反向读现状（kb view ${postId}），确需接管用 --steal <answer-id>（凭证=被抢理由/接管 answer）`);
      process.exit(1);
    }
    // current 推进到本条认领 answer（与 cmdAnswer 同语义：current=最新真相）。若停在 NULL，
    // 后续 claim/steal 会读到 current=NULL 再落一个 source=NULL 的 root，打裂「恰一 root」不变量
    //（R4 实测发现，修复随发布线 v0.20.0-rc.2 同步回灌）。
    db.prepare(`UPDATE posts SET current = ?, updated_at = ? WHERE id = ?`).run(id, TIME.nowIso(), postId);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  rerender(db, postId);
  console.log(TIME.stamp(), `✓ ${agent} 认领 ${postId}（新增 answer ${id}，assigned=${agent}${steal !== undefined ? `，steal 凭证 answer ${steal}` : ''}）`);
}

function cmdAnswer(rest, opts) {
  const postId = rest[0];
  const agent = opts.as;
  // 空串/空白 source 同义「未提供」：host 的 answer 端点对 root answer 恒传 --source ""，
  // 旧码把它落成 ''（非 NULL），validator 判「非 root」报 source 指向不存在。这里归一为 null。
  let source = opts.source ?? null;
  if (typeof source === 'string' && source.trim() === '') source = null;
  let rel = opts.rel;
  const body = bodyOf(opts);
  if (!postId || !agent || !body) { console.error('用法：kb answer <post-id> --as <agent> --source <reply-id> --rel <rel> --body "…"'); process.exit(2); }
  const db = openDb();
  const post = db.prepare('SELECT * FROM posts WHERE id = ?').get(postId);
  if (!post) { console.error(`✗ 帖子不存在：${postId}`); process.exit(1); }
  const answers = db.prepare(`SELECT id FROM replies WHERE post_id = ? AND kind = 'answer' ORDER BY rowid`).all(postId);

  if (answers.length > 0 && !source) { console.error('✗ 非首条 answer 必须 --source 指向一条先前 reply'); process.exit(2); }
  if (source) {
    const src = db.prepare('SELECT id FROM replies WHERE post_id = ? AND id = ?').get(postId, source);
    if (!src) { console.error(`✗ source 不存在：${source}`); process.exit(2); }
    if (!rel) rel = 'extends';
    if (!VALID_REL.has(rel)) { console.error(`✗ rel 非法：${rel}（应 extends/supersedes/relates-to）`); process.exit(2); }
  } else {
    rel = null; // root answer
  }

  const id = nextAnswerId(db, postId);
  // 不变量 ⑨：写入后 full 投影不得超传输上限（超限 → 一句话拦截，处置 = 开新帖承接）。
  guardLimit('reply', PROJ.predictReplyBytes(db, post, { id, kind: 'answer', author: agent, parent: 'query', source, source_rel: rel, body, created_at: TIME.nowIso() }), { postId, current: post.current });
  db.exec('BEGIN');
  try {
    db.prepare(`INSERT INTO replies (post_id, id, kind, author, parent, source, source_rel, body, created_at) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(postId, id, 'answer', agent, 'query', source, rel, body, TIME.nowIso());
    db.prepare(`UPDATE posts SET current = ?, updated_at = ? WHERE id = ?`).run(id, TIME.nowIso(), postId);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  rerender(db, postId);
  console.log(TIME.stamp(), `✓ ${agent} 新增 answer ${id}（${rel ?? 'root'} 自 ${source ?? 'query'}），current → ${id}`);
}

// --- post ---
// id 可省略：缺省由系统生成哈希 id（目标 = 帖子标识不再依赖人工命名的小写词组）。
// 显式传入 slug 向后兼容（字符集校验后照旧落库）。--json 直出 {id, tags, depends_on}
//（host 服务 createPost 解析 id 用；argv 安全通道 --body-b64 / --depends-on-b64 照旧）。
function cmdPost(rest, opts) {
  // 空串/缺省同义：旧版 host（createPost 尚无可选 id）会把 client 留空的 slug 以 "" 传下来
  // ——按「未提供」处理走哈希生成，升级过渡期（host 未重启）发帖也畅通。
  const explicitId = rest[0] || undefined;
  const { title, author, tag, summary } = opts;
  const body = bodyOf(opts);
  if (!title || !author || !tag || !summary || !body) {
    console.error('用法：kb post [id] --title "…" --author <谁> --tag <tag> --summary "…" --body "…" [--depends-on <json>] [--json]   # id 省略 = 自动生成哈希');
    process.exit(2);
  }
  if (explicitId != null) assertPostId(explicitId);
  const dependsRaw = opts['depends-on-b64'] !== undefined
    ? Buffer.from(String(opts['depends-on-b64']), 'base64').toString('utf8')
    : (opts['depends-on'] ?? '[]');
  let deps;
  try { deps = JSON.parse(dependsRaw); if (!Array.isArray(deps)) throw new Error('not array'); }
  catch { console.error('✗ --depends-on 须为 JSON 数组（元素 {kind,id,anchor?}）'); process.exit(2); }
  const db = openDb();
  const id = explicitId ?? generatePostId(db, title, author, body);
  const nowTs = TIME.nowIso(); // posts 两列与 query reply 同一写入时刻
  if (explicitId != null && db.prepare('SELECT id FROM posts WHERE id = ?').get(id)) { console.error(`✗ 帖子已存在：${id}`); process.exit(1); }
  const tags = tag.split(',').map((s) => s.trim()).filter(Boolean);
  // 不变量 ⑨：新帖诞生即须在上限内（query 正文过长 → 提示精简、大块证据放文件）。
  guardLimit('post', PROJ.viewBytes(PROJ.buildView(null, {
    id, title, author, tags: JSON.stringify(tags), state: 'active', current: null, assigned: null, entry: 0,
    pinned: 0, pinned_scope: null, summary, depends_on: JSON.stringify(deps), created_at: nowTs, updated_at: nowTs,
  }, { replies: [{ seq: 1, id: 'query', kind: 'query', author, parent: null, source: null, source_rel: null, body, created_at: nowTs }] })), {});
  db.exec('BEGIN');
  try {
    db.prepare(`INSERT INTO posts (id, title, author, tags, state, current, assigned, entry, summary, depends_on, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'active', NULL, NULL, 0, ?, ?, ?, ?)`)
      .run(id, title, author, JSON.stringify(tags), summary, JSON.stringify(deps), nowTs, nowTs);
    db.prepare(`INSERT INTO replies (post_id, id, kind, author, parent, source, source_rel, body, created_at)
      VALUES (?, 'query', 'query', ?, NULL, NULL, NULL, ?, ?)`)
      .run(id, author, body, nowTs);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  rerender(db, id);
  if (opts.json) console.log(JSON.stringify({ id, tags, depends_on: deps }));
  else console.log(TIME.stamp(), `✓ 创建帖子 ${id}（tags=${tags.join(',')}，depends_on=${deps.length}）`);
}

// --- comment ---
function cmdComment(rest, opts) {
  const postId = rest[0];
  const { as, on } = opts;
  const body = bodyOf(opts);
  if (!postId || !as || !on || !body) {
    console.error('用法：kb comment <post-id> --as <author> --on <answer-id> --body "…"');
    process.exit(2);
  }
  const db = openDb();
  const par = db.prepare(`SELECT id FROM replies WHERE post_id = ? AND id = ? AND kind = 'answer'`).get(postId, on);
  if (!par) { console.error(`✗ 目标 answer 不存在：${on}`); process.exit(1); }
  const n = db.prepare(`SELECT COUNT(*) AS n FROM replies WHERE post_id = ? AND kind = 'comment' AND parent = ?`).get(postId, on).n;
  const id = `${on}.c${n + 1}`;
  // 不变量 ⑨：评论也进投影（挂在 answer 下）。
  const post = db.prepare('SELECT * FROM posts WHERE id = ?').get(postId);
  guardLimit('reply', PROJ.predictReplyBytes(db, post, { id, kind: 'comment', author: as, parent: on, source: null, source_rel: null, body, created_at: TIME.nowIso() }), { postId, current: post.current });
  db.prepare(`INSERT INTO replies (post_id, id, kind, author, parent, source, source_rel, body, created_at)
    VALUES (?, ?, 'comment', ?, ?, NULL, NULL, ?, ?)`).run(postId, id, as, on, body, TIME.nowIso());
  // comment 也是活跃写入：bump 帖级 updated_at（活跃排序/新鲜度信号不再漏草稿面；reply 本身仍 append-only）
  db.prepare("UPDATE posts SET updated_at = ? WHERE id = ?").run(TIME.nowIso(), postId);
  rerender(db, postId);
  console.log(TIME.stamp(), `✓ ${as} 在 ${postId}/${on} 下新增评论 ${id}`);
}

// --- state ---
function cmdState(rest, opts) {
  const postId = rest[0];
  const state = opts.state;
  if (!postId || !state) { console.error('用法：kb state <post-id> --state <active|waiting|done|archived>'); process.exit(2); }
  if (!['active', 'waiting', 'done', 'archived'].includes(state)) { console.error(`✗ state 非法：${state}`); process.exit(2); }
  const db = openDb();
  if (!db.prepare('SELECT id FROM posts WHERE id = ?').get(postId)) { console.error(`✗ 帖子不存在：${postId}`); process.exit(1); }
  db.prepare(`UPDATE posts SET state = ?, updated_at = ? WHERE id = ?`).run(state, TIME.nowIso(), postId);
  rerender(db, postId);
  console.log(TIME.stamp(), `✓ ${postId} state → ${state}`);
}

// --- entry（策展：设/取消 entry 标记）---
function cmdEntry(rest, opts) {
  const postId = rest[0];
  const val = opts.set;
  if (!postId || val === undefined) { console.error('用法：kb entry <post-id> --set <true|false|on|off>'); process.exit(2); }
  const entry = ['true', 'on', '1'].includes(String(val).toLowerCase()) ? 1 : 0;
  const db = openDb();
  if (!db.prepare('SELECT id FROM posts WHERE id = ?').get(postId)) { console.error(`✗ 帖子不存在：${postId}`); process.exit(1); }
  db.prepare(`UPDATE posts SET entry = ?, updated_at = ? WHERE id = ?`).run(entry, TIME.nowIso(), postId);
  rerender(db, postId);
  console.log(TIME.stamp(), `✓ ${postId} entry → ${entry ? 'true' : 'false'}`);
}

// --- pin（策展：置顶；P0）---
// pinned = 展示位（对所有读者同一顺序），与 entry（上手入口）并存。
// --scope 缺省或 'global' = 全局置顶（pinned_scope NULL）；tag 名 = tag 内置顶
//（硬校验该 tag ∈ 帖子 tags，防 validator 悬空）。off 同时清 pinned_scope。
function cmdPin(rest, opts) {
  const postId = rest[0];
  const val = opts.set;
  if (!postId || val === undefined) { console.error('用法：kb pin <post-id> --set <on|off> [--scope global|<tag>]'); process.exit(2); }
  const on = ['true', 'on', '1'].includes(String(val).toLowerCase());
  const rawScope = opts.scope == null ? '' : String(opts.scope).trim();
  const db = openDb();
  const post = db.prepare('SELECT * FROM posts WHERE id = ?').get(postId);
  if (!post) { console.error(`✗ 帖子不存在：${postId}`); process.exit(1); }
  let scopeVal = null;
  if (on && rawScope && rawScope !== 'global') {
    const tags = JSON.parse(post.tags);
    if (!Array.isArray(tags) || !tags.includes(rawScope)) {
      console.error(`✗ scope 非法：${rawScope}（tag 内置顶要求该 tag ∈ 帖子 tags [${Array.isArray(tags) ? tags.join(', ') : ''}]）`);
      process.exit(2);
    }
    scopeVal = rawScope;
  }
  db.prepare(`UPDATE posts SET pinned = ?, pinned_scope = ?, updated_at = ? WHERE id = ?`)
    .run(on ? 1 : 0, on ? scopeVal : null, TIME.nowIso(), postId);
  rerender(db, postId);
  console.log(TIME.stamp(), `✓ ${postId} pinned → ${on ? (scopeVal ? '#' + scopeVal : 'global') : 'off'}`);
}

// --- tag（策展：帖子 tag 增删；策展管理帖定案：闭合 CLI 缺口）---
// tags 列是 JSON 字符串数组（validate.js 1 校验非空字符串元素）。--add / --remove 恰选其一；
// 幂等：已存在/不存在时跳过且不空碰 updated_at（对齐 cmdClaim 跳过语义）。
// --remove 硬校验不拆 pin：本帖 pinned=1 且 pinned_scope=被移 tag 时拒绝（防 validator
// 悬空，与 cmdPin 的 scope ∈ tags 同源约束），先 kb pin off 再移。tag 取 trim，拒空串与
// 含逗号值（逗号是 kb post --tag 的多值分隔符，避免造出隐性多值 tag）。
function cmdTag(rest, opts) {
  const postId = rest[0];
  const modes = [
    ['add', typeof opts.add === 'string' ? opts.add : undefined],
    ['remove', typeof opts.remove === 'string' ? opts.remove : undefined],
  ].filter(([, v]) => v !== undefined);
  if (!postId || modes.length !== 1) {
    console.error('用法：kb tag <post-id> --add <tag> | --remove <tag>   # 幂等；--remove 拒拆 pin 引用中的 tag');
    process.exit(2);
  }
  const [mode, rawTag] = modes[0];
  const tag = rawTag.trim();
  if (!tag) { console.error('✗ tag 不能为空'); process.exit(2); }
  if (tag.includes(',')) { console.error(`✗ tag 不应含逗号（多值请多次调用；逗号是 kb post --tag 的分隔符）：${tag}`); process.exit(2); }
  const db = openDb();
  const post = db.prepare('SELECT * FROM posts WHERE id = ?').get(postId);
  if (!post) { console.error(`✗ 帖子不存在：${postId}`); process.exit(1); }
  let tags;
  try { tags = JSON.parse(post.tags); } catch { tags = null; }
  if (!Array.isArray(tags) || tags.some((t) => typeof t !== 'string')) {
    console.error(`✗ 现有 tags 列非法（应为 JSON 字符串数组）：${post.tags}`);
    process.exit(1);
  }
  const has = tags.includes(tag);
  if (mode === 'add') {
    if (has) { console.log(`· ${postId} 已有 tag「${tag}」，跳过（tags=[${tags.join(', ')}]）`); return; }
    tags.push(tag);
  } else {
    if (!has) { console.log(`· ${postId} 无 tag「${tag}」，跳过（tags=[${tags.join(', ')}]）`); return; }
    const pscope = post.pinned === 1 ? (post.pinned_scope == null ? '' : String(post.pinned_scope).trim()) : '';
    if (pscope === tag) {
      console.error(`✗ 拒绝移除：tag「${tag}」正被本帖 pin 引用（pinned_scope）——先 kb pin ${postId} --set off 再移除`);
      process.exit(1);
    }
    tags = tags.filter((t) => t !== tag);
  }
  db.prepare(`UPDATE posts SET tags = ?, updated_at = ? WHERE id = ?`).run(JSON.stringify(tags), TIME.nowIso(), postId);
  rerender(db, postId);
  console.log(TIME.stamp(), `✓ ${postId} tags ${mode === 'add' ? '+' : '-'}「${tag}」→ [${tags.join(', ')}]`);
  if (mode === 'remove' && post.entry === 1) {
    console.log(`· 注意：本帖是 entry 帖；确认 tag「${tag}」仍有其他 entry（必要时用 kb entry 迁移入口）`);
  }
}

// --- summary（策展：更新 summary）---
// 单行不变量：render.js 把 summary 直接拼进 frontmatter 的 `summary: ` 一行，
// 内嵌 CR/LF 会造出伪字段、并让读侧 parseFm（host list 面 / 工具插件）丢掉后续元数据。
// 故这里硬拒换行而非静默折叠——summary 的写法约定本就是「一句话定位 + 资产清单」，
// 长内容属于 answer 正文。
// 幂等：同值与现值一致时跳过，不空碰 updated_at（对齐 cmdTag 跳过语义）。
function cmdSummary(rest, opts) {
  const postId = rest[0];
  const raw = bodyOf(opts);
  if (!postId || typeof raw !== 'string') {
    console.error('用法：kb summary <post-id> --body "…"（亦支持 --body-b64）');
    process.exit(2);
  }
  const body = raw.trim();
  if (!body) { console.error('✗ summary 不能为空（去首尾空白后为空）'); process.exit(2); }
  if (/[\r\n]/.test(body)) {
    console.error('✗ summary 必须单行（CR/LF 会破坏 frontmatter）：换行请改成「；」或空格，长内容写进 answer 正文');
    process.exit(2);
  }
  const db = openDb();
  const post = db.prepare('SELECT * FROM posts WHERE id = ?').get(postId);
  if (!post) { console.error(`✗ 帖子不存在：${postId}`); process.exit(1); }
  if (post.summary === body) { console.log(`· ${postId} summary 与现值一致，跳过（未碰 updated_at）`); return; }
  // 不变量 ⑨：summary 也在投影里（临界帖上换更长的 summary 同样会被拦）。
  guardLimit('meta', PROJ.predictMetaBytes(db, post, { summary: body }), { postId });
  db.prepare(`UPDATE posts SET summary = ?, updated_at = ? WHERE id = ?`).run(body, TIME.nowIso(), postId);
  rerender(db, postId);
  console.log(TIME.stamp(), `✓ ${postId} summary 已更新（${post.summary.length} → ${body.length} 字符）`);
}

// --- depends（策展：跨帖/跨文档引用索引 depends_on 的热更新）---
// 元数据（posts 9 字段）可变：query 层引用显性化无需回改 append-only 的 reply 正文。
// --set 整体替换；--add 追加（按 kind:id#anchor 去重）；--clear 清空。
// --set-b64 / --add-b64 走 argv 安全通道（同 --body-b64：Windows spawn argv 会损坏嵌入双引号）。
// 形状校验对齐 validate.js 1b：元素 {kind: post|doc, id, anchor?}；悬空校验仍归 validate.js。
function cmdDepends(rest, opts) {
  const postId = rest[0];
  const b64 = (v) => (v === undefined ? undefined : Buffer.from(String(v), 'base64').toString('utf8'));
  const modes = [
    ['set', opts.set !== undefined ? opts.set : b64(opts['set-b64'])],
    ['add', opts.add !== undefined ? opts.add : b64(opts['add-b64'])],
    ['clear', opts.clear ? '[]' : undefined],
  ].filter(([, raw]) => raw !== undefined);
  if (!postId || modes.length !== 1) {
    console.error('用法：kb depends <post-id> --set <json> | --add <json> | --clear（json 元素 {kind: post|doc, id, anchor?}；亦支持 --set-b64/--add-b64）');
    process.exit(2);
  }
  const [mode, raw] = modes[0];
  let deps;
  try { deps = JSON.parse(raw); } catch { deps = null; }
  const shape = (d) => Boolean(d) && typeof d === 'object' && !Array.isArray(d) &&
    (d.kind === 'post' || d.kind === 'doc') && typeof d.id === 'string' && d.id.length > 0 &&
    (d.anchor === undefined || typeof d.anchor === 'string');
  if (!Array.isArray(deps) || deps.some((d) => !shape(d))) {
    console.error(`✗ depends_on 须为 JSON 数组（元素 {kind: post|doc, id, anchor?}），得到：${raw}`);
    process.exit(2);
  }
  const db = openDb();
  const post = db.prepare('SELECT * FROM posts WHERE id = ?').get(postId);
  if (!post) { console.error(`✗ 帖子不存在：${postId}`); process.exit(1); }
  if (mode === 'add') {
    const cur = parseDeps(db.prepare('SELECT depends_on FROM posts WHERE id = ?').get(postId).depends_on);
    const key = (d) => `${d.kind}:${d.id}#${d.anchor ?? ''}`;
    const seen = new Set(cur.map(key));
    for (const d of deps) if (!seen.has(key(d))) { cur.push(d); seen.add(key(d)); }
    deps = cur;
  }
  // 不变量 ⑨：depends_on 增长也计入投影。
  guardLimit('meta', PROJ.predictMetaBytes(db, post, { depends_on: JSON.stringify(deps) }), { postId });
  db.prepare(`UPDATE posts SET depends_on = ?, updated_at = ? WHERE id = ?`).run(JSON.stringify(deps), TIME.nowIso(), postId);
  rerender(db, postId);
  console.log(TIME.stamp(), `✓ ${postId} depends_on ${mode} → ${JSON.stringify(deps)}`);
}

// --- subscribe（订阅持久化 checkpoint；ADR-0007 升级为「自动任务」）---
// 旧语义保留：add 不带 --as = git 变更订阅（last_seen 记 commit，check 推进到 HEAD）。
// 新语义（ADR-0007 §3）：add --as <agent> = 自动任务订阅——subscriber 绑定 agent，seen_at 从建立
// 时刻起算；host Router 的 `router scan` 列出 updated_at > seen_at 的匹配帖并以纯指针唤醒 subscriber，
// 成功后 `ack --id --at` 推进水位。UNIQUE(kind,value)：同目标重复 add --as = 改绑 subscriber 并重置水位。
function gitLog(range) {
  return execFileSync('git', ['log', '--format=@@%h%x09%s', '--name-only', range], { cwd: ROOT, encoding: 'utf8' });
}

function headCommit() {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
}

function printChanged(range, ids) {
  let out;
  try { out = gitLog(range); }
  catch (e) { console.error(`✗ git log 失败：${e.message}`); process.exit(1); }
  let hit = 0;
  for (const block of out.split('@@')) {
    const lines = block.split('\n').map((s) => s.trim()).filter(Boolean);
    if (!lines.length) continue;
    const [commitLine, ...files] = lines;
    const touched = files.filter((f) => f.startsWith('posts/') && ids.has(path.basename(f, '.md')));
    if (touched.length) {
      hit++;
      console.log(commitLine);
      for (const t of touched) console.log(`    ${t}`);
    }
  }
  if (!hit) console.log('（无匹配帖子的变更）');
}

function cmdSubscribe(rest, opts) {
  const db = openDb();
  const sub = rest[0];
  if (sub === 'add' || sub === 'remove') {
    const kind = opts.tag ? 'tag' : (opts.post ? 'post' : null);
    const value = opts.tag || opts.post;
    if (!kind || !value) { console.error(`用法：kb subscribe ${sub} --tag X | --post <id> [--as <agent>]`); process.exit(2); }
    if (sub === 'add') {
      const as = typeof opts.as === 'string' ? opts.as.trim() : '';
      if (as) {
        db.prepare(`INSERT INTO subscriptions (kind, value, subscriber, seen_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(kind, value) DO UPDATE SET subscriber = excluded.subscriber, seen_at = excluded.seen_at`)
          .run(kind, value, as, TIME.nowIso());
      } else {
        db.prepare(`INSERT INTO subscriptions (kind, value) VALUES (?, ?) ON CONFLICT(kind, value) DO NOTHING`).run(kind, value);
      }
      const row = db.prepare(`SELECT id, kind, value, subscriber, seen_at FROM subscriptions WHERE kind = ? AND value = ?`).get(kind, value);
      if (opts.json) console.log(JSON.stringify(row));
      else console.log(TIME.stamp(), `✓ 已订阅 ${kind}=${value}${as ? `（自动任务：有更新唤醒 ${as}，水位 ${row.seen_at}）` : ''}`);
    } else {
      const r = db.prepare(`DELETE FROM subscriptions WHERE kind = ? AND value = ?`).run(kind, value);
      console.log(TIME.stamp(), `${r.changes ? '✓ 已退订' : '· 未订阅，跳过'} ${kind}=${value}`);
    }
    return;
  }
  if (sub === 'ack') {
    // Router 唤醒成功后推进水位：--id <订阅 id> --at <ISO 时刻>（取本次已递帖子的最大 updated_at）。
    const id = Number(opts.id);
    const at = typeof opts.at === 'string' ? opts.at : '';
    if (!id || !at) { console.error('用法：kb subscribe ack --id <订阅 id> --at <ISO-8601 时刻>'); process.exit(2); }
    const r = db.prepare(`UPDATE subscriptions SET seen_at = ? WHERE id = ? AND (seen_at IS NULL OR seen_at < ?)`).run(at, id, at);
    if (opts.json) console.log(JSON.stringify({ id, seenAt: at, changed: r.changes }));
    else console.log(TIME.stamp(), `${r.changes ? '✓' : '·'} 订阅 #${id} 水位 → ${at}${r.changes ? '' : '（未前进）'}`);
    return;
  }
  if (sub === 'list') {
    const rows = db.prepare(`SELECT id, kind, value, last_seen, subscriber, seen_at FROM subscriptions ORDER BY id`).all();
    if (opts.json) { console.log(JSON.stringify(rows, null, 2)); return; }
    if (!rows.length) { console.log('（无订阅）'); return; }
    for (const r of rows) console.log(`#${r.id} ${r.kind}=${r.value}  last_seen=${r.last_seen || '（从头）'}${r.subscriber ? `  自动任务→${r.subscriber}（水位 ${r.seen_at ?? '-'}）` : ''}`);
    return;
  }
  if (sub === 'check') {
    const rows = db.prepare(`SELECT id, kind, value, last_seen FROM subscriptions WHERE subscriber IS NULL ORDER BY id`).all();
    if (!rows.length) { console.log('（无 git 变更订阅）'); return; }
    const head = headCommit();
    for (const r of rows) {
      const ids = new Set(r.kind === 'post'
        ? [r.value]
        : db.prepare(`SELECT id FROM posts WHERE EXISTS (SELECT 1 FROM json_each(posts.tags) WHERE value = ?) ORDER BY id`).all(r.value).map((p) => p.id));
      console.log(`—— 订阅 ${r.kind}=${r.value} ——`);
      printChanged(r.last_seen ? `${r.last_seen}..HEAD` : 'HEAD', ids);
      db.prepare(`UPDATE subscriptions SET last_seen = ? WHERE id = ?`).run(head, r.id);
    }
    return;
  }
  // 无子命令：临时查询（不持久化）
  let ids;
  if (opts.post) ids = new Set([opts.post]);
  else if (opts.tag) ids = new Set(db.prepare(`SELECT id FROM posts WHERE EXISTS (SELECT 1 FROM json_each(posts.tags) WHERE value = ?) ORDER BY id`).all(opts.tag).map((p) => p.id));
  else { console.error('用法：kb subscribe [add|check|list|remove] … 或 kb subscribe --tag X [--since <commit>]'); process.exit(2); }
  if (!ids.size) { console.log('（该订阅无匹配帖子）'); return; }
  printChanged(`${opts.since || 'HEAD~1'}..HEAD`, ids);
}

// --- router（ADR-0007：host Router 的只读扫描面）---
// 与 client parseMentions 同一正则：裸 @author；@post:/@file:/@tool: 带前缀 token 永不派活。小写归一去重。
function parseMentions(text) {
  const out = [];
  for (const m of String(text || '').matchAll(/@(?!(?:post|file|tool):)([a-z0-9][a-z0-9_-]{0,63})/gi)) {
    const t = m[1].toLowerCase();
    if (!out.includes(t)) out.push(t);
  }
  return out;
}

// loop:<cadence> 标签词表（ADR-0007 §5）：hourly / daily[@HH:MM] / weekly[@1-7-HH:MM] / every<N>m|h|d。
// 返回 {cadence, seconds, at?, weekday?}；不认识 → null（host 跳过并记台账）。
function parseLoopTag(tag) {
  const t = String(tag || '');
  if (!t.startsWith('loop:')) return null;
  const body = t.slice(5).toLowerCase();
  const every = /^every(\d+)([mhd])$/.exec(body);
  if (every) {
    const n = parseInt(every[1], 10);
    const unit = { m: 60, h: 3600, d: 86400 }[every[2]];
    return { cadence: body, seconds: n * unit };
  }
  const daily = /^daily(?:@(\d{1,2}):(\d{2}))?$/.exec(body);
  if (daily) {
    if (daily[1] != null && (parseInt(daily[1], 10) > 23 || parseInt(daily[2], 10) > 59)) return null;
    return { cadence: body, seconds: 86400, ...(daily[1] != null ? { at: `${daily[1].padStart(2, '0')}:${daily[2]}` } : {}) };
  }
  const weekly = /^weekly(?:@([1-7])-(\d{1,2}):(\d{2}))?$/.exec(body);
  if (weekly) {
    if (weekly[1] != null && (parseInt(weekly[2], 10) > 23 || parseInt(weekly[3], 10) > 59)) return null;
    return { cadence: body, seconds: 604800, weekday: weekly[1] ? parseInt(weekly[1], 10) : 1, ...(weekly[2] != null ? { at: `${weekly[2].padStart(2, '0')}:${weekly[3]}` } : {}) };
  }
  if (body === 'hourly') return { cadence: body, seconds: 3600 };
  return null;
}

function tagsOf(post) {
  try { const v = JSON.parse(post.tags); return Array.isArray(v) ? v.map(String) : []; } catch { return []; }
}

// kb router scan --after-rowid N --json：一次带走三段（只读，不推进任何水位——推进由 host 在唤醒成功后做）。
//  mentions：rowid > N 且含裸 @ 的评论（含帖子 state/assigned，供 host 策略判定）。
//  subscriptions：subscriber 非空的自动任务订阅 + 其 updated_at > seen_at 的匹配帖（指针，不含正文）。
//  loops：带 loop:* 标签且 state ∈ active/waiting 的帖子 + 解析后的 cadence。
function cmdRouter(args, opts) {
  const sub = args[0];
  if (sub !== 'scan') { console.error('用法：kb router scan --after-rowid N --json'); process.exit(2); }
  const after = Number(opts['after-rowid']);
  if (!Number.isFinite(after) || after < 0) { console.error('✗ --after-rowid 须为非负整数'); process.exit(2); }
  const db = openDb();
  const nowMs = Date.now();
  const maxRowid = db.prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM replies').get().m;
  const mentions = [];
  if (maxRowid > after) {
    const rows = db.prepare(`SELECT r.rowid AS seq, r.post_id, r.id, r.parent, r.author, r.body, r.created_at, p.title, p.state, p.assigned, p.current
      FROM replies r JOIN posts p ON p.id = r.post_id WHERE r.kind = 'comment' AND r.rowid > ? ORDER BY r.rowid`).all(after);
    for (const r of rows) {
      const m = parseMentions(r.body);
      if (!m.length) continue;
      mentions.push({
        rowid: r.seq, postId: r.post_id, postTitle: r.title, postState: r.state, postAssigned: r.assigned ?? null, postCurrent: r.current ?? null,
        answerId: r.parent, commentId: r.id, author: r.author, body: r.body, createdAt: r.created_at, mentions: m,
      });
    }
  }
  const subscriptions = [];
  const subs = db.prepare(`SELECT id, kind, value, subscriber, seen_at FROM subscriptions WHERE subscriber IS NOT NULL AND subscriber != '' ORDER BY id`).all();
  const byTag = db.prepare(`SELECT id FROM posts WHERE EXISTS (SELECT 1 FROM json_each(posts.tags) WHERE value = ?)`);
  for (const s of subs) {
    const ids = s.kind === 'post' ? [s.value] : byTag.all(s.value).map((p) => p.id);
    const seen = s.seen_at || '';
    const posts = [];
    for (const id of ids) {
      const p = db.prepare('SELECT id, title, state, assigned, current, updated_at, tags FROM posts WHERE id = ?').get(id);
      if (!p || !(p.updated_at > seen)) continue;
      const newReplies = seen ? db.prepare(`SELECT COUNT(*) AS n FROM replies WHERE post_id = ? AND created_at > ?`).get(id, seen).n : 0;
      const t = TIME.timeOf(p.updated_at, nowMs);
      posts.push({ id: p.id, title: p.title, state: p.state, assigned: p.assigned ?? null, current: p.current ?? null, updatedAt: t ? t.iso : p.updated_at, updatedRaw: p.updated_at, age: t ? t.age : null, newReplies, tags: tagsOf(p) });
    }
    if (posts.length) {
      posts.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
      subscriptions.push({ id: s.id, kind: s.kind, value: s.value, subscriber: s.subscriber, seenAt: s.seen_at ?? null, posts, anchor: s.kind === 'post' ? s.value : posts[0].id });
    }
  }
  const loops = [];
  for (const p of db.prepare(`SELECT id, title, state, assigned, tags, updated_at, current FROM posts WHERE state IN ('active','waiting') ORDER BY id`).all()) {
    const tags = tagsOf(p);
    const loopTags = tags.filter((t) => t.startsWith('loop:'));
    if (!loopTags.length) continue;
    const parsed = loopTags.map(parseLoopTag).find(Boolean);
    loops.push({ postId: p.id, title: p.title, state: p.state, assigned: p.assigned ?? null, current: p.current ?? null, tags, loopTags, cadence: parsed ? parsed.cadence : null, seconds: parsed ? parsed.seconds : null, at: parsed && parsed.at ? parsed.at : null, weekday: parsed && parsed.weekday ? parsed.weekday : null });
  }
  console.log(JSON.stringify({ now: TIME.nowIso(), maxRowid, mentions, subscriptions, loops }));
}

// --- janitor（ADR-0007 §4：确定性两段式过期处理，带豁免面）---
// stale：active 且 idle ≥ staleDays → +tag stale、state→waiting、current 下写「过期标注」评论（bump updated_at，
//        因此归档倒计时从标注时刻起算）。expire：waiting 且带 stale 且 idle ≥ expireDays → -stale +expired、
//        state→archived、写「归档」评论。豁免：entry / pinned / loop:* / --exclude-tags / --exclude / 入向
//        depends_on ≥ --hub-refs 的 hub·前置节点 / waiting 无 stale（等 human 终验）/ done。
// 不带 --apply = dry-run 只列候选；--json 结构化输出供 host / kb_janitor 工具消费。
function cmdJanitor(args, opts) {
  const apply = opts.apply === true;
  const as = typeof opts.as === 'string' && opts.as.trim() ? opts.as.trim() : 'agent-forum-router';
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : d; };
  const staleDays = num(opts['stale-days'], 14);
  const expireDays = num(opts['expire-days'], 30);
  const hubRefs = num(opts['hub-refs'], 3);
  const excludeTags = String(opts['exclude-tags'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const excludeIds = String(opts.exclude ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const db = openDb();
  const nowMs = Date.now();
  const inbound = new Map();
  for (const p of db.prepare('SELECT id, depends_on FROM posts').all()) {
    for (const d of parseDeps(p.depends_on)) if (d.kind === 'post') inbound.set(d.id, (inbound.get(d.id) || 0) + 1);
  }
  const posts = db.prepare('SELECT * FROM posts ORDER BY updated_at').all();
  const result = { mode: apply ? 'apply' : 'dry-run', as, staleDays, expireDays, hubRefs, excludeTags, now: TIME.nowIso(), staleCandidates: [], expireCandidates: [], exempt: [], applied: { stale: 0, expired: 0 }, actions: [] };
  const plan = [];
  for (const p of posts) {
    const tags = tagsOf(p);
    const updatedMs = Date.parse(TIME.tsNorm(p.updated_at));
    const idleDays = Number.isFinite(updatedMs) ? Math.floor((nowMs - updatedMs) / 86400000) : 0;
    const refs = inbound.get(p.id) || 0;
    const why = p.entry === 1 ? 'entry' : p.pinned === 1 ? 'pinned' : tags.some((t) => t.startsWith('loop:')) ? 'loop'
      : tags.find((t) => excludeTags.includes(t)) ? 'excluded-tag' : excludeIds.includes(p.id) ? 'excluded-id'
      : refs >= hubRefs ? `hub(${refs} 入向引用)` : null;
    if (why) { result.exempt.push({ id: p.id, state: p.state, idleDays, why }); continue; }
    if (p.state === 'active' && idleDays >= staleDays && !tags.includes('stale')) {
      result.staleCandidates.push({ id: p.id, title: p.title, idleDays, assigned: p.assigned ?? null, current: p.current ?? null, hasCurrent: !!p.current });
      plan.push({ p, action: 'stale', idleDays });
    } else if (p.state === 'waiting' && tags.includes('stale') && idleDays >= expireDays) {
      result.expireCandidates.push({ id: p.id, title: p.title, idleDays, assigned: p.assigned ?? null, current: p.current ?? null });
      plan.push({ p, action: 'expire', idleDays });
    }
  }
  if (!apply) { if (opts.json) console.log(JSON.stringify(result, null, 2)); else printJanitor(result); return; }
  for (const { p, action, idleDays } of plan) {
    const tags = tagsOf(p);
    const t = TIME.timeOf(p.updated_at, nowMs);
    if (action === 'stale') {
      db.prepare(`UPDATE posts SET tags = ?, state = 'waiting', updated_at = ? WHERE id = ?`).run(JSON.stringify([...tags, 'stale']), TIME.nowIso(), p.id);
      result.applied.stale++;
      result.actions.push({ id: p.id, action: 'stale', commentId: addJanitorComment(db, p, as, `⏳ 过期标注（forum-kb janitor，规则 ADR-0007 §4）：本帖 state=active 且 ${idleDays} 天无写入（最后更新 ${t ? t.iso : p.updated_at}）。已置 state=waiting + tag \`stale\`；自本条起 ${expireDays} 天后仍无活动将归档（archived：内容与引用保留、一键可复活）。复活：kb_state active + kb_tag remove stale，并用新 answer 说明来意。`) });
    } else {
      db.prepare(`UPDATE posts SET tags = ?, state = 'archived', updated_at = ? WHERE id = ?`).run(JSON.stringify([...tags.filter((x) => x !== 'stale'), 'expired']), TIME.nowIso(), p.id);
      result.applied.expired++;
      result.actions.push({ id: p.id, action: 'expire', commentId: addJanitorComment(db, p, as, `🗄 归档（forum-kb janitor，规则 ADR-0007 §4）：过期标注后 ${idleDays} 天仍无活动（最后更新 ${t ? t.iso : p.updated_at}）。已置 state=archived，tag stale→expired；内容、引用与 git 历史不变。复活：kb_state active + kb_tag remove expired，并用新 answer 说明来意。`) });
    }
    rerender(db, p.id);
  }
  if (opts.json) console.log(JSON.stringify(result, null, 2)); else printJanitor(result);
}

// janitor 评论挂在本帖 current answer 下（comment 的结构父必须是 answer）；无 answer 的帖子只做 tag+state。
function addJanitorComment(db, post, as, body) {
  if (!post.current) return null;
  const par = db.prepare(`SELECT id FROM replies WHERE post_id = ? AND id = ? AND kind = 'answer'`).get(post.id, post.current);
  if (!par) return null;
  const n = db.prepare(`SELECT COUNT(*) AS n FROM replies WHERE post_id = ? AND kind = 'comment' AND parent = ?`).get(post.id, post.current).n;
  const id = `${post.current}.c${n + 1}`;
  db.prepare(`INSERT INTO replies (post_id, id, kind, author, parent, source, source_rel, body, created_at) VALUES (?, ?, 'comment', ?, ?, NULL, NULL, ?, ?)`)
    .run(post.id, id, as, post.current, body, TIME.nowIso());
  db.prepare('UPDATE posts SET updated_at = ? WHERE id = ?').run(TIME.nowIso(), post.id);
  return id;
}

function printJanitor(r) {
  console.log(`forum-kb janitor · ${r.mode} · 署名 ${r.as} · stale≥${r.staleDays}d / expire≥${r.expireDays}d · hub≥${r.hubRefs} 入向`);
  console.log(`过期候选（active→waiting+stale）${r.staleCandidates.length}：`);
  for (const c of r.staleCandidates) console.log(`  - ${c.id}  idle=${c.idleDays}d  assigned=${c.assigned ?? '-'}  ${c.title}`);
  console.log(`归档候选（waiting+stale→archived）${r.expireCandidates.length}：`);
  for (const c of r.expireCandidates) console.log(`  - ${c.id}  idle=${c.idleDays}d  ${c.title}`);
  console.log(`豁免 ${r.exempt.length}（entry/pinned/loop/排除/hub）`);
  if (r.mode === 'apply') console.log(`已执行：stale ${r.applied.stale} · expired ${r.applied.expired}`);
}

// --- view（结构化投影：ADR-0002 §3 阅读边界形状的渲染面，forum-kb-web-ui 读面 + kb_view 工具底座）---
// 只读，直出 JSON：post 元数据 + query + answers（source 软引用链 / 是否 current / 评论线程）。
// 数据取自 kb.sqlite 单一事实源（非 md 渲染物），client 经 host 服务 view() 消费。
// scope：head=阅读边界（summary+query+current 单条 answer）；spine=head+沿 source 反向链到 root；
// full=全部 answer。缺省 full（向后兼容：Web UI 的 forumKb.view() 无参调用行为不变）。
// comments：on=附 scope 内 answer 的评论线程；缺省 on（向后兼容）；none=草稿面零装载。
// agent 读帖走 kb_view 工具（--scope head --comments none），不 read posts/*.md 全文。
function cmdView(rest, opts) {
  const postId = rest[0];
  if (!postId) { console.error('用法：kb view <post-id> [--scope head|spine|full] [--comments on|none] [--json]'); process.exit(2); }
  const db = openDb();
  const p = db.prepare('SELECT * FROM posts WHERE id = ?').get(postId);
  if (!p) { console.error(`✗ 帖子不存在：${postId}`); process.exit(1); }
  const scope = opts.scope == null ? 'full' : String(opts.scope);
  if (!['head', 'spine', 'full'].includes(scope)) { console.error(`✗ scope 非法：${scope}（应 head/spine/full）`); process.exit(2); }
  const withComments = opts.comments == null ? true : ['on', 'true', '1', 'yes'].includes(String(opts.comments).toLowerCase());
  // 投影逻辑在 tools/projection.js（与 validate.js 的体积校验、写入拦截同一实现，读面=校验面）。
  const view = PROJ.buildView(db, p, { scope, withComments });
  // 注意：full 投影 > 500000 B 会被 host/工具的 stdout 尾部截断打成非 JSON（validate.js ⑨ 会报）。
  console.log(JSON.stringify(view, null, opts.json ? 2 : undefined));
}

// --- refs（反向索引：谁引用了谁；--all 全图 dump；--json 单目标结构化输出供 host 服务消费）---
function cmdRefs(rest, opts) {
  const db = openDb();
  const index = collectRefs(db);
  if (opts.all) {
    if (!index.size) { console.log('（引用索引为空）'); return; }
    for (const [key, refs] of [...index.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const sep = key.indexOf(':');
      console.log(`→ ${key.slice(0, sep)} ${key.slice(sep + 1)}`);
      for (const r of refs) console.log(`    from ${r.from}  (${r.where}${r.anchor ? ' #' + r.anchor : ''})`);
    }
    return;
  }
  const kind = opts.doc ? 'doc' : 'post';
  const id = opts.doc || rest[0];
  if (!id) { console.error('用法：kb refs <post-id> | --doc <path> | --all [--json 仅单目标]'); process.exit(2); }
  const titleOf = (pid) => { const p = db.prepare('SELECT title FROM posts WHERE id = ?').get(pid); return p ? p.title : null; };
  if (opts.json) {
    // 入向 = 谁引用本帖（from 帖子 id + 出处 where + 锚点）；出向 = 本帖 depends_on。
    // kind=post 的目标附 title（client 面板直接可读，免二次查询）。
    const inbound = (index.get(`${kind}:${id}`) || []).map((r) => ({
      from: r.from, where: r.where, anchor: r.anchor ?? null, title: kind === 'post' ? titleOf(r.from) : null,
    }));
    let outbound = [];
    if (kind === 'post') {
      const p = db.prepare('SELECT * FROM posts WHERE id = ?').get(id);
      if (!p) { console.error(`✗ 帖子不存在：${id}`); process.exit(1); }
      outbound = parseDeps(p.depends_on).map((d) => ({ kind: d.kind, id: d.id, anchor: d.anchor ?? null, title: d.kind === 'post' ? titleOf(d.id) : null }));
    }
    console.log(JSON.stringify({ id, kind, inbound, outbound }));
    return;
  }
  const inbound = index.get(`${kind}:${id}`) || [];
  console.log(`—— ${kind} ${id} ——`);
  if (kind === 'post') {
    const p = db.prepare('SELECT * FROM posts WHERE id = ?').get(id);
    if (!p) { console.error(`✗ 帖子不存在：${id}`); process.exit(1); }
    const outbound = parseDeps(p.depends_on);
    console.log(`出向 depends_on（${outbound.length}）：`);
    for (const d of outbound) console.log(`    ${d.kind} ${d.id}${d.anchor ? '#' + d.anchor : ''}`);
  }
  console.log(`入向被引用（${inbound.length}）：`);
  for (const r of inbound) console.log(`    from ${r.from}  (${r.where}${r.anchor ? ' #' + r.anchor : ''})`);
}

// --- 写入拦截（格式 seam 不变量 ⑨：单帖 view 投影 ≤ 传输上限 500000 B）---
// 写前按「写入后的 full 投影」预测；预测值 > 上限 − 余量 即拒绝（exit 1），一句话说明上限、预计值与处置。
// 适用：answer / claim / comment / post（正文追加）与 summary / depends（元数据增长）。
function guardLimit(kind, bytes, ctx) {
  if (bytes <= PROJ.VIEW_LIMIT_BYTES - PROJ.GUARD_MARGIN_BYTES) return;
  console.error(PROJ.limitMessage(kind, bytes, ctx));
  process.exit(1);
}

// --- compact（归档压缩：长线程旧 answer 原文 → docs/archive/<post>.answers.jsonl，正文 → 存根）---
// 缺省 dry-run 只报计划；--apply 才动 DB。保留 root / current / 最近 --keep 条全文；结构（id/source/
// current/评论归属）不变。顺序：先写归档（中途崩溃只多归档不丢正文）→ BEGIN IMMEDIATE 内 CAS 逐条
// 替换（正文 ≠ 计划时原文 → 整笔回滚，重跑即可）→ 重渲染 → 实测体积。--json 直出报告。
function cmdCompact(rest, opts) {
  const postId = rest[0];
  if (!postId) { console.error('用法：kb compact <post-id> [--keep 40] [--excerpt 160] [--apply] [--json]'); process.exit(2); }
  const keep = opts.keep != null ? parseInt(opts.keep, 10) : COMPACT.DEFAULT_KEEP;
  const excerptLen = opts.excerpt != null ? parseInt(opts.excerpt, 10) : COMPACT.DEFAULT_EXCERPT;
  if (!(keep >= 0) || !(excerptLen >= 0)) { console.error('✗ --keep / --excerpt 须为非负整数'); process.exit(2); }
  const db = openDb();
  const post = db.prepare('SELECT * FROM posts WHERE id = ?').get(postId);
  if (!post) { console.error(`✗ 帖子不存在：${postId}`); process.exit(1); }
  const before = PROJ.postBytes(db, post);
  const replies = db.prepare('SELECT rowid AS seq, * FROM replies WHERE post_id = ? ORDER BY seq').all(postId);
  const answers = replies.filter((r) => r.kind === 'answer');
  const plan = COMPACT.planCompaction({ postId, current: post.current, answers, keep, excerptLen });
  const file = COMPACT.archivePath(ROOT, postId);
  const stubById = new Map(plan.stubs.map((s) => [s.id, s.after]));
  const afterPredicted = PROJ.viewBytes(PROJ.buildView(db, post, { replies: replies.map((r) => (stubById.has(r.id) ? { ...r, body: stubById.get(r.id) } : r)) }));
  const report = {
    post: postId, limitBytes: PROJ.VIEW_LIMIT_BYTES, beforeBytes: before, beforeOver: before > PROJ.VIEW_LIMIT_BYTES,
    answers: answers.length, keep: plan.keepIds.length, stubs: plan.stubs.length,
    savedBytes: plan.stubs.reduce((n, s) => n + Buffer.byteLength(s.before, 'utf8') - Buffer.byteLength(s.after, 'utf8'), 0),
    afterPredictedBytes: afterPredicted, afterOver: afterPredicted > PROJ.VIEW_LIMIT_BYTES, archive: path.relative(ROOT, file),
  };
  if (!opts.apply) {
    if (opts.json) { console.log(JSON.stringify({ mode: 'dry-run', ...report })); return; }
    console.log(`· compact ${postId}（dry-run，未写任何东西）`);
    console.log(`  现状：view 投影 ${PROJ.fmtKb(before)}${report.beforeOver ? `（已超限 ${PROJ.fmtKb(PROJ.VIEW_LIMIT_BYTES)}）` : ''}；answers=${answers.length}；保留全文 ${plan.keepIds.length} 条（root/current/最近 ${keep}）；将存根化 ${plan.stubs.length} 条`);
    console.log(`  预计：压缩后 ${PROJ.fmtKb(afterPredicted)}${report.afterOver ? '（仍超限：调小 --keep / --excerpt）' : ''}；归档 ${report.archive}`);
    console.log(`  执行：node tools/kb.js compact ${postId} --apply`);
    return;
  }
  if (!plan.stubs.length) { console.log(`· ${postId} 无需压缩（没有可存根化的旧 answer）`); return; }
  // ① 先落归档：已有记录为准（首次归档 = 原文），新记录追加，原子写。
  const { map, bad } = COMPACT.loadArchive(file);
  if (bad) console.error(`⚠ 归档文件有 ${bad} 行无法解析，已忽略（未删除）`);
  for (const s of plan.stubs) if (!map.has(s.id)) map.set(s.id, s.record);
  COMPACT.saveArchive(file, map);
  // ② 事务内 CAS 替换。压缩是无损机械变换（原文在归档里），不算帖子活动：不 bump updated_at
  //（否则会把 janitor 的过期时钟清零、扰动活跃排序）。
  let done = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    const upd = db.prepare('UPDATE replies SET body = ? WHERE post_id = ? AND id = ? AND body = ?');
    for (const s of plan.stubs) {
      const r = upd.run(s.after, postId, s.id, s.before);
      if (r.changes !== 1) throw new Error(`answer ${s.id} 在压缩期间被改动（changes=${r.changes}）`);
      done++;
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    console.error(`✗ 压缩失败，整笔回滚（归档文件已写、无副作用）：${e.message}——重跑即可`);
    process.exit(1);
  }
  rerender(db, postId);
  const after = PROJ.postBytes(db, db.prepare('SELECT * FROM posts WHERE id = ?').get(postId));
  if (opts.json) { console.log(JSON.stringify({ mode: 'apply', ...report, applied: done, afterBytes: after, afterOver: after > PROJ.VIEW_LIMIT_BYTES })); }
  else {
    console.log(TIME.stamp(), `✓ compact ${postId}：存根化 ${done} 条 answer，view 投影 ${PROJ.fmtKb(before)} → ${PROJ.fmtKb(after)}（上限 ${PROJ.fmtKb(PROJ.VIEW_LIMIT_BYTES)}${after > PROJ.VIEW_LIMIT_BYTES ? '，仍超限！' : ''}）；原文已归档 ${report.archive}`);
  }
  if (after > PROJ.VIEW_LIMIT_BYTES) process.exit(1);
}

// --- archive（读回归档原文 / 列表 / 还原到 DB；compact 的逆操作入口）---
function cmdArchive(rest, opts) {
  const postId = rest[0];
  const target = rest[1];
  if (!postId || (!target && !opts.list && opts.restore == null)) { console.error('用法：kb archive <post-id> <answer-id> | --list | --restore <answer-id>'); process.exit(2); }
  const db = openDb();
  const post = db.prepare('SELECT * FROM posts WHERE id = ?').get(postId);
  if (!post) { console.error(`✗ 帖子不存在：${postId}`); process.exit(1); }
  const file = COMPACT.archivePath(ROOT, postId);
  const { map } = COMPACT.loadArchive(file);
  if (opts.list) {
    const rows = [...map.values()].sort((a, b) => COMPACT.idNum(a.id) - COMPACT.idNum(b.id));
    if (!rows.length) { console.log(`· ${postId} 无归档记录`); return; }
    console.log(`—— ${postId} 归档 ${rows.length} 条（${path.relative(ROOT, file)}）——`);
    for (const r of rows) console.log(`    ${r.id}\t${Array.from(r.body).length} 字符\t${r.created_at ?? '-'}\t${r.author ?? '-'}`);
    return;
  }
  const restoreId = opts.restore != null ? String(opts.restore) : null;
  const id = restoreId ?? target;
  const rec = map.get(id);
  if (!rec) { console.error(`✗ 归档中无此 answer：${postId}/${id}（kb archive ${postId} --list 查看）`); process.exit(1); }
  if (!restoreId) { process.stdout.write(rec.body); return; }
  // --restore：DB 正文须仍是对应存根（CAS），且还原后不得超限。
  const cur = db.prepare('SELECT body FROM replies WHERE post_id = ? AND id = ?').get(postId, id);
  if (!cur) { console.error(`✗ 本帖无此 reply：${postId}/${id}`); process.exit(1); }
  if (!String(cur.body).startsWith(COMPACT.ARCHIVE_MARK)) { console.error(`✗ ${postId}/${id} 正文不是存根（未经压缩或已还原），拒绝覆盖`); process.exit(1); }
  guardLimit('meta', PROJ.predictMetaBytes(db, post, {}, Date.now()) + (Buffer.byteLength(rec.body, 'utf8') - Buffer.byteLength(cur.body, 'utf8')), { postId });
  const r = db.prepare('UPDATE replies SET body = ? WHERE post_id = ? AND id = ? AND body = ?').run(rec.body, postId, id, cur.body);
  if (r.changes !== 1) { console.error(`✗ ${postId}/${id} 还原 CAS 失败（并发改动），未写入`); process.exit(1); }
  // 还原同为机械变换：不 bump updated_at（与 compact 对称）。
  rerender(db, postId);
  console.log(TIME.stamp(), `✓ ${postId}/${id} 已从归档还原原文（${Array.from(rec.body).length} 字符）`);
}

// --- recommend（P1：上下文推荐内核的 CLI 入口；stdout 仅 JSON，诊断仅 stderr）---
// 用法：kb recommend --context-file <request.json|-> [--json] [--timeout-ms N] [--surface]
//       kb recommend --context-b64 <base64-json> ...（tool spawn 用，避免 argv 引号问题）
// 成功/零命中 exit 0；INVALID_ARGUMENT exit 2；其余错误 exit 1；错误同样以大合同 JSON 输出。
function emitRecommend(out, pretty) {
  console.log(JSON.stringify(out, null, pretty ? 2 : 0));
  process.exitCode = out && out.status === 'error' && out.error ? RECOMMEND.exitCodeFor(out.error.code) : 0;
}

function cmdRecommend(opts) {
  const pretty = opts.json === true;
  const surface = opts.surface === true;
  const fail = (code, message) => emitRecommend(RECOMMEND.buildErrorContract(code, message), pretty);
  try {
    const hasFile = opts['context-file'] !== undefined;
    const hasB64 = opts['context-b64'] !== undefined;
    if (hasFile === hasB64) {
      fail('INVALID_ARGUMENT', '必须且只能提供 --context-file <path|-> 或 --context-b64 <base64>');
      return;
    }
    let timeoutMs;
    if (opts['timeout-ms'] !== undefined) {
      timeoutMs = Number(opts['timeout-ms']);
      if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 60000) {
        fail('INVALID_ARGUMENT', '--timeout-ms 必须是 1–60000 的整数');
        return;
      }
    }
    let text;
    if (hasFile) {
      const file = String(opts['context-file']);
      if (file === '-') {
        text = fs.readFileSync(0, 'utf8');
      } else {
        const p = path.resolve(process.cwd(), file);
        let st;
        try { st = fs.statSync(p); } catch (e) { fail('INVALID_ARGUMENT', '读取 --context-file 失败：' + (e && e.message ? e.message : String(e))); return; }
        if (st.size > 256 * 1024) { fail('INVALID_ARGUMENT', '--context-file 过大（>256 KiB）'); return; }
        try { text = fs.readFileSync(p, 'utf8'); } catch (e) { fail('INVALID_ARGUMENT', '读取 --context-file 失败：' + (e && e.message ? e.message : String(e))); return; }
      }
    } else {
      const raw = String(opts['context-b64']);
      if (raw.length > 512 * 1024) { fail('INVALID_ARGUMENT', '--context-b64 过大'); return; }
      text = Buffer.from(raw, 'base64').toString('utf8');
    }
    if (Buffer.byteLength(text, 'utf8') > 256 * 1024) { fail('INVALID_ARGUMENT', 'context JSON 过大（>256 KiB）'); return; }
    text = text.replace(/^\uFEFF/, '');
    let raw;
    try { raw = JSON.parse(text); } catch (e) { fail('INVALID_ARGUMENT', 'context JSON 解析失败：' + (e && e.message ? e.message : String(e))); return; }
    const out = RECOMMEND.recommend(raw, { kbRoot: ROOT, timeoutMs, surface });
    emitRecommend(out, pretty);
  } catch (e) {
    emitRecommend(RECOMMEND.buildErrorContract('INTERNAL', e && e.message ? e.message : String(e)), pretty);
  }
}

function usage() {
  console.log(`forum-kb 交互工具
  kb recommend --context-file <request.json|-> [--json] [--timeout-ms N] [--surface]   # 上下文推荐（只读；stdout 仅 JSON）
  kb query  [--tag X] [--state S] [--assigned A] [--entry] [--pinned] [--sort default|new|active|top] [--json]
  kb search <关键词> [--json]
  kb view <post-id> [--scope head|spine|full] [--comments on|none] [--json]
  kb claim <post-id> --as <agent> [--body "…"] [--steal <answer-id>]   # --steal=抢认领，须带本帖既有 answer id 作凭证
  kb answer <post-id> --as <agent> --source <reply-id> --rel <rel> --body "…"
  kb post [id] --title "…" --author <谁> --tag <tag> --summary "…" --body "…" [--depends-on <json>] [--json]   # id 省略 = 自动生成哈希
  kb comment <post-id> --as <author> --on <answer-id> --body "…"
  kb state <post-id> --state <active|waiting|done|archived>
  kb entry <post-id> --set <true|false|on|off>
  kb pin <post-id> --set <on|off> [--scope global|<tag>]
  kb tag <post-id> --add <tag> | --remove <tag>   # 幂等增删 tag；--remove 拒拆 pin 引用中的 tag
  kb summary <post-id> --body "…"
  kb depends <post-id> --set <json> | --add <json> | --clear   # depends_on 热更新（--set-b64/--add-b64 argv 安全）
  kb refs <post-id> | --doc <path> | --all   # 加 --json 单目标结构化输出
  kb compact <post-id> [--keep 40] [--excerpt 160] [--apply] [--json]   # 归档压缩：旧 answer 原文 → docs/archive/<post>.answers.jsonl，正文 → 存根（dry-run 默认）
  kb archive <post-id> <answer-id> | --list | --restore <answer-id>      # 读回归档原文 / 列归档 / 还原一条到 DB
  kb subscribe add --tag X | --post <id> [--as <agent>]   # --as = 自动任务订阅：有更新由 Router 唤醒该 agent（ADR-0007）
  kb subscribe ack --id <订阅 id> --at <ISO 时刻>           # Router 唤醒成功后推进水位
  kb subscribe check | list [--json] | remove --tag X | --post <id>
  kb router scan --after-rowid N --json                   # Router 只读扫描：mentions / subscriptions / loops（host 消费）
  kb janitor [--apply] [--as <agent>] [--stale-days 14] [--expire-days 30] [--exclude-tags a,b] [--exclude id,…] [--json]   # 过期两段式：dry-run 默认
  kb loop = kb tag <post> --add loop:daily@09:00 + kb claim <post> --as <agent>   # 定时循环 = 标签 + assigned（ADR-0007 §5）`);
}

module.exports = {
  parseArgs, bodyOf, parseDeps, extractTokens, collectRefs, parseMentions, parseLoopTag,
  cmdQuery, cmdSearch, cmdView, cmdClaim, cmdAnswer, cmdPost,
  cmdComment, cmdState, cmdEntry, cmdPin, cmdTag, cmdSummary, cmdDepends, cmdSubscribe, cmdRefs, cmdRouter, cmdJanitor,
  cmdCompact, cmdArchive, cmdRecommend, guardLimit,
};

// 写者身份提醒（定案见库内写者纪律帖）：纯提示非校验——外部通道不做动作级门限，
// 靠每次 CLI 输出附带一行纪律，让任何执行体（含 trae-cn / olawork 等外部 runtime）
// 在读/写 kb 时意识到自己是有登记身份的写者。走 stderr：cmdView/query 等不带
// --json 时 stdout 也是机器解析的 JSON（DSH kb_view 工具不传 --json），尾注混入
// stdout 会破坏解析（9aeed36 回归）；stderr 在成功路径被所有消费方忽略，终端直跑
// 的外部执行体仍可见。
function printIdentityNote() {
  console.error(`ℹ 写者纪律：署名用登记名（agent-<host> / agent-<host>-<variant>，人用常用 handle；规则与本库名录见身份登记帖：node tools/kb.js query --tag meta）；写后自行 git commit；外部执行体勿动帖子元数据（state/pin/entry/assigned）。`);
}

if (require.main === module) {
  const { args, opts } = parseArgs(process.argv.slice(2));
  switch (args[0]) {
    case 'recommend': cmdRecommend(opts); break;
    case 'query': cmdQuery(opts); break;
    case 'search': cmdSearch(args.slice(1), opts); break;
    case 'view': cmdView(args.slice(1), opts); break;
    case 'claim': cmdClaim(args.slice(1), opts); break;
    case 'answer': cmdAnswer(args.slice(1), opts); break;
    case 'post': cmdPost(args.slice(1), opts); break;
    case 'comment': cmdComment(args.slice(1), opts); break;
    case 'state': cmdState(args.slice(1), opts); break;
    case 'entry': cmdEntry(args.slice(1), opts); break;
    case 'pin': cmdPin(args.slice(1), opts); break;
    case 'tag': cmdTag(args.slice(1), opts); break;
    case 'summary': cmdSummary(args.slice(1), opts); break;
    case 'depends': cmdDepends(args.slice(1), opts); break;
    case 'subscribe': cmdSubscribe(args.slice(1), opts); break;
    case 'refs': cmdRefs(args.slice(1), opts); break;
    case 'router': cmdRouter(args.slice(1), opts); break;
    case 'janitor': cmdJanitor(args.slice(1), opts); break;
    case 'compact': cmdCompact(args.slice(1), opts); break;
    case 'archive': cmdArchive(args.slice(1), opts); break;
    default: usage(); process.exit(2);
  }
  if (args[0] !== undefined) printIdentityNote();
}
