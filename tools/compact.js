// forum-kb 归档压缩（格式 seam 不变量 ⑨ 的处置工具）：把长线程里的旧进展 answer 原文逐字归档到
// docs/archive/<post-id>.answers.jsonl，DB 里的正文替换为「首段摘录 + 读回指针」存根。
// - 零信息丢失：归档记录 = 原回复行（含 created_at/source），`kb archive <post> <id>` 读回、`--restore` 还原。
// - 结构不变：reply id / source / current / 评论归属全部保留，spine 与 refs 不受影响（存根保留 [[token]]）。
// - 幂等：已带 ARCHIVE_MARK 的 answer 跳过；归档文件按 id 合并，首次归档的正文为准。
const path = require('node:path');
const fs = require('node:fs');

const ARCHIVE_MARK = '〔已归档〕';
const ARCHIVE_VERSION = 1;
const DEFAULT_KEEP = 40; // 保留全文的最近 answer 数（工作集）
const DEFAULT_EXCERPT = 160; // 存根首段摘录字符数

function archivePath(root, postId) {
  return path.join(root, 'docs', 'archive', `${postId}.answers.jsonl`);
}

function idNum(id) {
  const m = /^a(\d+)$/.exec(String(id));
  return m ? parseInt(m[1], 10) : Number.MAX_SAFE_INTEGER;
}

/** 读归档：Map(id → record)；文件不存在 → 空。坏行跳过并在返回值里计数（不静默吞）。 */
function loadArchive(file) {
  const map = new Map();
  let bad = 0;
  if (!fs.existsSync(file)) return { map, bad };
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r && typeof r.id === 'string' && typeof r.body === 'string') map.set(r.id, r); else bad++;
    } catch { bad++; }
  }
  return { map, bad };
}

/** 原子写归档（临时文件 + rename），按 id 数值序，一行一记录。 */
function saveArchive(file, map) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const rows = [...map.values()].sort((a, b) => idNum(a.id) - idNum(b.id));
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
  fs.renameSync(tmp, file);
  return rows.length;
}

/** 首段摘录：折叠空白，取前 n 个码点，截断补「…」。 */
function excerptOf(body, n) {
  const flat = String(body ?? '').trim().replace(/\s+/g, ' ');
  const cps = Array.from(flat);
  return cps.length > n ? cps.slice(0, n).join('') + '…' : flat;
}

/** 存根正文：标记 + 原文长度 + 读回命令 + 首段 + 正文里的 [[token]]（保 refs 边）。 */
function buildStub(postId, a, excerptLen = DEFAULT_EXCERPT) {
  const n = Array.from(String(a.body ?? '').trim()).length;
  const toks = [...new Set(a.body.match(/\[\[[^\[\]#]+(?:#[^\[\]]+)?\]\]/g) || [])];
  return `${ARCHIVE_MARK}原文 ${n} 字符，全文见 \`node tools/kb.js archive ${postId} ${a.id}\`。首段：${excerptOf(a.body, excerptLen)}${toks.length ? ` 引用：${toks.join(' ')}` : ''}`;
}

/**
 * 压缩计划（纯函数）：保留 root（首条 answer）、current 与最近 keep 条全文；其余生成存根。
 * answers 须按写入顺序（rowid）传入。存根不比原文短（省不下）的 answer 不动。
 */
function planCompaction({ postId, current, answers, keep = DEFAULT_KEEP, excerptLen = DEFAULT_EXCERPT }) {
  const root = answers.find((r) => r.source == null) || answers[0];
  const keepIds = new Set([root && root.id, current].filter(Boolean));
  for (const a of answers.slice(-keep)) keepIds.add(a.id);
  const stubs = [];
  for (const a of answers) {
    if (keepIds.has(a.id)) continue;
    if (String(a.body ?? '').startsWith(ARCHIVE_MARK)) continue;
    const after = buildStub(postId, a, excerptLen);
    if (Buffer.byteLength(after, 'utf8') + 32 >= Buffer.byteLength(a.body, 'utf8')) continue;
    stubs.push({
      id: a.id, before: a.body, after,
      record: { v: ARCHIVE_VERSION, post: postId, id: a.id, kind: a.kind, author: a.author, source: a.source, source_rel: a.source_rel, created_at: a.created_at, body: a.body },
    });
  }
  return { keepIds: [...keepIds], stubs };
}

module.exports = {
  ARCHIVE_MARK, ARCHIVE_VERSION, DEFAULT_KEEP, DEFAULT_EXCERPT, idNum,
  archivePath, loadArchive, saveArchive, excerptOf, buildStub, planCompaction,
};
