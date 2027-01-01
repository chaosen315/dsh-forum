// forum-kb view 投影（纯函数）+ 单帖体积上限（格式 seam 不变量 ⑨）。
// kb.js cmdView / validate.js / 写入拦截 共用同一实现，保证「校验器量到的」=「host 读到的」。
//
// 为什么要有上限：host（dsh/dsh-forum-kb/src/index.ts runKb）与 DSH 工具
// （dsh/dsh-tool-forum-kb/lib/index.js）都以 `stdout: { maxBytes: 500000 }`（无 spill）采集
// `kb view` 的 JSON；DSH subprocess 语义 = 超限保留尾部、丢弃头部 → JSON.parse 必失败 →
// GUI 退回「markdown 回退」纯文本、kb_view scope=full 报「返回非 JSON」。host 从不传 --json，
// 故按紧凑 JSON 计量（+1 是 console.log 的换行）。
const TIME = require('./time.js');

const VIEW_LIMIT_BYTES = 500000; // 传输面上限：投影字节数严格大于它即渲染失败
const WARN_RATIO = 0.8; // validate.js 告警阈值（非致命）
const GUARD_MARGIN_BYTES = 256; // 写入拦截安全余量（age 标签/时间字串的微小时长差）

function parseDeps(raw) {
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v : []; } catch { return []; }
}

/**
 * 投影一帖（与 cmdView 输出逐字节同构）。
 * - replies 缺省从 db 读；可传入（含假想追加的 reply，seq 须递增）做写入前预测。
 * - nowMs 同一快照传入保证一屏内时间信号一致。
 */
function buildView(db, post, { scope = 'full', withComments = true, nowMs = Date.now(), replies } = {}) {
  const rs = replies ?? db.prepare('SELECT rowid AS seq, * FROM replies WHERE post_id = ? ORDER BY seq').all(post.id);
  const byId = new Map(rs.map((r) => [r.id, r]));
  const query = rs.find((r) => r.kind === 'query');
  let answers = rs.filter((r) => r.kind === 'answer');
  if (scope !== 'full') {
    const curRow = post.current != null ? byId.get(post.current) : null;
    if (scope === 'head') {
      answers = curRow && curRow.kind === 'answer' ? [curRow] : [];
    } else {
      // spine：从 current 沿 source 反向回溯到 root（仅 answer→answer 链，防环）
      const chain = [];
      const seen = new Set();
      let cur = curRow && curRow.kind === 'answer' ? curRow : null;
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        chain.unshift(cur);
        const next = cur.source != null ? byId.get(cur.source) : null;
        cur = next && next.kind === 'answer' ? next : null;
      }
      answers = chain;
    }
  }
  const nowFace = TIME.nowFace(nowMs);
  const postCreated = TIME.timeOf(post.created_at, nowMs);
  const postUpdated = TIME.timeOf(post.updated_at, nowMs);
  return {
    id: post.id,
    title: post.title,
    author: post.author,
    tags: JSON.parse(post.tags),
    state: post.state,
    current: post.current ?? null,
    assigned: post.assigned ?? null,
    entry: post.entry ? 1 : 0,
    pinned: post.pinned ? 1 : 0,
    pinnedScope: post.pinned_scope ?? null,
    summary: post.summary ?? '',
    dependsOn: parseDeps(post.depends_on),
    // 时间信号（契约 v1）：now/tz 锚点 + 帖级绝对时间/相对年龄。query 时间 ≡ 帖创建（全库实测相等）。
    now: nowFace.now,
    tz: nowFace.tz,
    createdAt: postCreated ? postCreated.iso : null,
    createdAge: postCreated ? postCreated.age : null,
    updatedAt: postUpdated ? postUpdated.iso : null,
    updatedAge: postUpdated ? postUpdated.age : null,
    query: query ? query.body : null,
    scope,
    answers: answers.map((a) => {
      const t = TIME.timeOf(a.created_at, nowMs);
      return {
        id: a.id,
        author: a.author,
        body: a.body,
        source: a.source ?? null,
        sourceRel: a.source_rel ?? null,
        current: post.current != null && post.current === a.id,
        createdAt: t ? t.iso : null,
        age: t ? t.age : null,
        comments: withComments
          ? rs.filter((r) => r.kind === 'comment' && r.parent === a.id).map((c) => {
              const ct = TIME.timeOf(c.created_at, nowMs);
              return { id: c.id, author: c.author, body: c.body, createdAt: ct ? ct.iso : null, age: ct ? ct.age : null };
            })
          : [],
      };
    }),
  };
}

/** 投影字节数 = cmdView 实际写出的 stdout 字节（紧凑 JSON + 换行）。 */
function viewBytes(view) {
  return Buffer.byteLength(JSON.stringify(view), 'utf8') + 1;
}

/** 一帖当前的 full 投影字节数。 */
function postBytes(db, post) {
  return viewBytes(buildView(db, post));
}

/**
 * 写入前预测：向 post 追加一条 reply 后的 full 投影字节数。
 * reply 形状对齐 replies 行：{ id, kind, author, parent, source, source_rel, body, created_at }。
 * answer 会成为 current（与 cmdAnswer/cmdClaim 同语义）。
 */
function predictReplyBytes(db, post, reply, nowMs = Date.now()) {
  const rs = db.prepare('SELECT rowid AS seq, * FROM replies WHERE post_id = ? ORDER BY seq').all(post.id);
  const maxSeq = rs.length ? rs[rs.length - 1].seq : 0;
  const post2 = reply.kind === 'answer' ? { ...post, current: reply.id } : post;
  return viewBytes(buildView(db, post2, { nowMs, replies: [...rs, { ...reply, seq: maxSeq + 1 }] }));
}

/** 元数据写（summary / depends_on）后的 full 投影字节数。 */
function predictMetaBytes(db, post, patch, nowMs = Date.now()) {
  return viewBytes(buildView(db, { ...post, ...patch }, { nowMs }));
}

// 十进制 KB（500000 B → "500.0 KB"），与 host 侧 maxBytes 配置口径一致，不做 1024 换算。
const fmtKb = (b) => (b / 1000).toFixed(1) + ' KB';

/** 一句话拦截提示（含上限、预计值与解决方案）。kind ∈ reply | post | meta。
 *  拦截阈值 = 上限 − 安全余量，故预计值可能略小于上限：文案写「余量不足」而非「>」，不说假话。 */
function limitMessage(kind, bytes, ctx = {}) {
  const est = `预计 ${fmtKb(bytes)}，上限 ${fmtKb(VIEW_LIMIT_BYTES)}，余量不足`;
  if (kind === 'post') {
    return `✗ 拦截：新帖 view 投影将超限（${est}；超限帖在 GUI/kb_view 会渲染失败）——请精简 query 正文：大块证据放仓内文件，query 只写路径 + 一句结论。`;
  }
  if (kind === 'meta') {
    return `✗ 拦截：写入后帖 ${ctx.postId} 的 view 投影将超限（${est}；GUI/kb_view 会渲染失败）——请先开新帖承接（新帖 query 以本帖 current 为依据、depends_on 指向本帖），不要继续加剧本帖。`;
  }
  return `✗ 拦截：写入后帖 ${ctx.postId} 的 view 投影将超限（${est}；GUI/kb_view 会渲染失败）——请开新帖承接：新帖 query 以本帖 current（${ctx.current ?? '-'}）为依据、depends_on 指向本帖，本帖不再追加。`;
}

module.exports = {
  VIEW_LIMIT_BYTES, WARN_RATIO, GUARD_MARGIN_BYTES,
  parseDeps, buildView, viewBytes, postBytes, predictReplyBytes, predictMetaBytes, limitMessage, fmtKb,
};
