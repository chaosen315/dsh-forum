#!/usr/bin/env node
// forum-kb 上下文推荐内核（P2：结构关系 + 词法 + 传统图/内容召回增强；不引入 embedding/LLM/新依赖）。
// 设计（定稿）：docs/forum-context-recommendation/plan.md；P2 验收：p2-acceptance.md
// 原则：只读 kb.sqlite；不写帖子/元数据/FTS；不触发 Router；不调用 LLM/embedding；确定性；输入/输出合同不变。
// 召回主干 = forum 结构（绑定帖/已加载来源/提及的帖-tag-doc/[[...]] 种子 → 出向/入向/depends_on/共享 doc/tag
// entry-hub 展开）；P2 增强 = 有界 2-hop/PPR 图扩散、共引/共同引用、tag 共现、hub/authority 加权，
// fielded BM25 + 短语/proximity + 查询词权重 + 实体/别名归一（工具名/路径/ADR/tag）。
// 图扩展候选仍须文本/证据闸门；不引入协同过滤/点击/热度/引用数作为收益；排序仍是可解释线性权重（无训练）。
'use strict';

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA_VERSION = 1;
const POLICY_VERSION = 'rec-v2';
const INDEX_VERSION = 'head-struct-v2';
const ESTIMATOR = 'forum-kb-token-v1';
const MAX_CONTEXT_BYTES = 16 * 1024;
const MAX_OBSERVATIONS = 16;
const MAX_TAGS = 32;
const MAX_KNOWN_SOURCES = 16;
const DEFAULT_TIMEOUT_MS = 5000;
const FIELD_NAMES = ['title', 'tags', 'summary', 'current', 'query'];

const LIMITS = {
  max_clues: { def: 3, min: 1, max: 8 },
  token_budget: { def: 1000, min: 100, max: 2000 },
};

// 可调 policy（版本随输出 snapshot.policy_version 一起冻结；P4 按样本校准）。
const POLICY = {
  fields: { title: 3.0, tags: 2.2, summary: 2.0, current: 2.0, query: 1.4 },
  maxFieldWeight: 3.0,
  text: {
    maxQueryTerms: 32,
    maxDfRatio: 0.30,
    // P2：高 df 词不再直接丢弃，降权保留用于覆盖度/门限；稀有词/长词不受影响。
    highDfFactor: 0.35,
    cjk2: 0.35,
    cjk3: 1.0,
    cjk4: 0.6,
    compoundPart: 0.55,
    compoundBase: 0.7,
    phraseBonus: 0.05,
    phraseBonusMax: 0.15,
    // 标题命中加权（区分"标题直答"与"正文偶发"）；文本分允许 ≤1.15 以让 phrase/proximity/title 起排序区分作用。
    titleBonus: 0.06,
    maxText: 1.15,
    // query-term 证据门限（P2）：稀有词计数 + 匹配词数 + 单强词
    sigIdf: 0.35,
    strongIdf: 0.75,
    // fielded BM25（字段内长度归一；按字段权重加权并归一到 [0,1]）
    bm25: { k1: 1.2, b: 0.75 },
    // 查询词 proximity：相邻查询词（非重叠）在同字段窗口内共现的小幅加分
    proximity: { maxDist: 24, bonus: 0.035, maxBonus: 0.10, maxPairs: 8, adjacentGap: 6, occurrenceCap: 8 },
  },
  // 实体/别名归一（工具名/路径/ADR 编号/项目 tag/skill）：查询侧与索引侧都归一到 ent:* 词项。
  entities: {
    weight: { adr: 1.5, doc: 1.4, path: 1.35, tool: 1.4, skill: 1.3, tag: 0.9 },
    maxQueryEntityTerms: 12,
    maxPaths: 90,
  },
  struct: {
    // 种子自身
    self: { binding: 1.0, mention: 1.0, ref: 1.0, known: 0.9, knownUpdated: 0.9 },
    // 普通结构边
    edge: { outboundDeps: 0.8, outboundInline: 0.75, inbound: 0.55, doc: 0.45, tagEntry: 0.5, tagPinned: 0.45, tagHub: 0.4, sameTag: 0.18 },
    // 软种子展开（伪相关反馈）
    soft: { outbound: 0.65, inbound: 0.15, doc: 0.25, sameTag: 0.06 },
    hubMinInbound: 3,
    // P2 seedless 校准：近并列 Top-1/Top-2 不再直接放弃软种子；短上下文仅在强命中且明确领先时启用 top-1。
    softSeed: {
      max: 2,
      minText: 0.42,
      minContextChars: 12,
      shortContextMinChars: 6,
      shortMinText: 0.62,
      shortDominance: 1.25,
      relative: 0.82,
      selfPrior: 0.55,
      maxPrior: 0.65,
      restart: 0.5,
    },
    tagSeed: { entry: 0.55, pinned: 0.5, hub: 0.45, sameTag: 0.2, filterWeight: 0.7 },
    docSeed: { ref: 0.55 },
    rarityFloor: 0.5,
  },
  // P2 图召回：有界 2-hop/PPR + 共引/共同引用 + tag 共现 + hub/authority 加权。
  // 所有图扩展候选 cap 在 maxPrior（< strongStruct），必须过文本/证据闸门。
  graph: {
    maxHops: 2,
    maxIterations: 2,
    damping: 0.5,
    maxNodes: 256,
    maxEdges: 4096,
    maxOutPerNode: 32,
    minSignal: 0.015,
    maxPrior: 0.42,
    // 图增益只作用于没有直接 1-hop 结构信号（P1 self/struct/tag/doc）的候选；已有直接结构者保持 P1 结构顺序不被图扩散翻转。
    minText: 0.24,
    ppr: { scale: 2.4, cap: 0.26, outWeight: 1.0, inlineWeight: 0.85, inWeight: 0.6, docWeight: 0.8 },
    coCitation: { base: 0.34, cap: 0.34, maxCiting: 4 },
    sharedRef: { base: 0.30, cap: 0.34, maxRefs: 6 },
    tagCooc: { multiBase: 0.28, multiCap: 0.32, coocBase: 0.18, minCooc: 2, minRatio: 0.25, coTagMaxPosts: 15, maxCoTags: 4, softFactor: 0.7 },
    authority: { boost: 0.35, iterations: 2 },
  },
  score: {
    textWeight: 0.6,
    structWeight: 0.4,
    strongStruct: 0.65,
    minScoreStrong: 0.18,
    minScore: 0.20,
    minText: 0.12,
    state: { archived: 0.55, stale: 0.85, waiting: 0.95, noCurrent: 0.85 },
    maxCandidates: 60,
  },
  // P2 多样性校准：同主 tag 超过上限的弱/图候选改乘 penalty（软约束），主题集中时仍可召回；强结构候选不受限。
  diversity: { maxPerPrimaryTag: 2, penalty: 0.78, nearDupTitle: 0.85, nearDupExcerpt: 80 },
  excerpt: {
    maxChars: 180,
    minChars: 60,
    titleMax: 120,
    reasonMax: 180,
    applicabilityMax: 160,
    // P2 摘录证据：在命中词/短语出现位置附近评估窗口，取加权命中覆盖最大的窗口（并列取最早/字段优先）。
    anchorOccurrences: 8,
    maxAnchorCandidates: 160,
    phraseCoverage: 0.05,
  },
  trim: [
    { excerpt: 100, reason: 110, applicability: 110 },
    { excerpt: 60, reason: 80, applicability: 80 },
  ],
};

const STOP_TERMS = new Set([
  // 英文功能词
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'are', 'was', 'were', 'be', 'been', 'to', 'of', 'in', 'on', 'at', 'by', 'as', 'or', 'is', 'it', 'its', 'an', 'a', 'if', 'then', 'else', 'not', 'no', 'but', 'so', 'can', 'will', 'would', 'should', 'could', 'has', 'have', 'had', 'do', 'does', 'did', 'into', 'about', 'than', 'too', 'very', 'we', 'you', 'they', 'he', 'she', 'them', 'us', 'our', 'your', 'their',
  // 中文功能词 / 常见泛词（2–4 字）
  '的', '了', '是', '在', '和', '与', '及', '为', '把', '被', '对', '从', '到', '中', '上', '下', '这', '那', '我', '你', '它', '们', '一', '个', '可', '以', '或', '也', '就', '都', '要', '会', '能', '将', '按', '让', '给', '用', '于', '之', '其', '等', '更', '再', '又', '很', '最', '并', '且', '而', '但', '所', '者', '时', '后', '前', '内', '外', '里', '即', '需', '应', '该', '不', '没', '有', '无', '吗', '呢', '吧', '啊', '嘛', '哦', '嗯', '他', '她',
  '上下', '下文', '文中', '文的', '的文', '这个', '那个', '一个', '一种', '一些', '我们', '你们', '他们', '可以', '需要', '进行', '通过', '使用', '采用', '以及', '或者', '并且', '但是', '因为', '所以', '如果', '虽然', '然后', '之后', '之前', '目前', '现在', '当前', '本次', '这次', '一样', '这样', '那样', '这种', '那种', '什么', '怎么', '如何', '为什么', '是否', '能否', '其中', '其他', '其它', '时候', '的话', '东西', '部分', '相关', '有关', '基于', '根据', '按照', '对于', '关于', '由于', '为了', '以便', '从而', '因此', '然而', '不过', '只是', '还是', '同时', '另外', '此外', '最后', '首先', '其次', '接着', '每个', '各个', '所有', '任何', '已经', '正在', '将要', '可能', '应该', '必须', '不能', '不会', '没有', '不是', '就是', '这些', '那些', '这里', '那里', '多少', '一次', '每次', '每次', '一个', '一种', '以及', '通过', '进行', '以及', '对于', '关于', '如何', '什么', '需要', '可以',
]);

// 口语问题框架/元指令词：保留（可作弱证据）但显著降权，避免盖过主题词（如“怎么判断/返回来源/建议读法”）。
const LOW_INFO_TERMS = new Map([
  ['有人', 0.05], ['讨论', 0.15], ['工作', 0.35], ['别把', 0.05], ['接手', 1.0], ['知道', 0.08], ['判断', 0.06], ['解决', 0.08], ['拿到', 0.08], ['避免', 0.08], ['继续', 0.1], ['最新', 0.15],
  ['以前', 0.08], ['后来', 0.08], ['只能', 0.08], ['应该', 0.08], ['需要', 0.1], ['可以', 0.1], ['可能', 0.1],
  ['已经', 0.1], ['正在', 0.1], ['现在', 0.1], ['目前', 0.1], ['当前', 0.15], ['什么', 0.08], ['哪些', 0.08],
  ['怎么', 0.08], ['如何', 0.08], ['为什么', 0.08], ['是否', 0.08], ['帮助', 0.08], ['告诉', 0.08], ['一下', 0.08],
  ['看看', 0.08], ['说说', 0.08], ['查询', 0.12], ['返回', 0.08], ['来源', 0.12], ['建议', 0.08], ['读法', 0.12],
  ['线索', 0.15], ['记忆', 0.15], ['相关', 0.12], ['历史', 0.15], ['查找', 0.12], ['获取', 0.12], ['提供', 0.12],
  ['回答', 0.08], ['问题', 0.12], ['情况', 0.12], ['方法', 0.12], ['办法', 0.12], ['东西', 0.08], ['整个', 0.12],
  ['之前', 0.15], ['之后', 0.15], ['昨天', 0.12], ['今天', 0.12], ['明天', 0.12], ['please', 0.08], ['show', 0.08],
  ['find', 0.12], ['get', 0.12], ['return', 0.08], ['source', 0.12], ['suggestion', 0.08], ['memory', 0.15], ['clue', 0.12],
]);

// 常见双语/域内同义别名：查询词命中时以低权重补入索引侧同义 token（KB 混用中英文，如 评论/comment、更新/updated_at）。
const QUERY_ALIASES = new Map([
  ['评论', ['comment']],
  ['更新', ['updated_at', 'updatedat', 'updated']],
  ['时间', ['time']],
  ['帖子', ['post', 'posts']],
  ['回答', ['answer']],
  ['论坛', ['forum']],
  ['同步', ['sync']],
  ['文档', ['doc', 'docs']],
  ['命令', ['command', 'cli']],
  ['路径', ['path']],
  ['配置', ['config']],
  ['版本', ['version']],
  ['历史', ['history']],
  ['全部', ['全文']],
]);

// 口语/领域短语扩展：把常见任务说法映射到 KB 实际使用的词（保持低权重，仅补召回）。
const QUERY_PHRASE_HINTS = [
  [/接手|上手/, ['接手', '上手']],
  [/电脑|换一台|另一台/, ['宿主', '本机', '机器']],
  [/库|数据库|sqlite/, ['数据库', 'sqlite', 'db']],
  [/读帖|读帖子|读进来|读哪|全文阅读/, ['阅读', '全文']],
  [/全部|全文/, ['全文']],
];

function lowInfoFactor(term) {
  return LOW_INFO_TERMS.get(term) || 1;
}

/** 由功能字拼出的 CJK 查询 n-gram/跨词片段：保留参与弱匹配，但不计入“内容证据词”。 */
function isNoisyCjkTerm(term) {
  if (!/^[\u3400-\u4dbf\u4e00-\u9fff]+$/.test(term)) return false;
  for (const ch of term) if (CJK_FUNC_CHARS.includes(ch) || CJK_PARTICLE_CHARS.includes(ch)) return true;
  return false;
}

const ASCII_SEQ_RE = /[a-z0-9][a-z0-9_./-]*/g;
const POST_TOKEN_RE = /[a-z0-9][a-z0-9-]*/g;
const REF_RE = /\[\[([^\[\]#]+)(?:#([^\[\]]+))?\]\]/g;
const PHRASE_RE = /「([^」]{2,60})」|“([^”]{2,60})”|"([^"]{2,60})"|`([^`]{2,60})`/g;
const CJK_PARTICLE_CHARS = '的了是吗呢吧啊嘛哦嗯呀啦';
const CJK_FUNC_CHARS = '的了是与和及为把被对这那可也就会能将按让给于之其等更再又很最并且而但所者即需应该不没有无一个吗呢吧啊嘛哦嗯怎么还只刚上下';
// 兼容旧行为（索引侧 / 小语料 / 绑定帖查询）：沿用 P1/P2 的 CJK 功能字过滤，保持既有图与结构排序稳定。
const CJK_LEGACY_FUNC_CHARS = '的了是与和及为把被对这那可也就会能将按让给于之其等更再又很最并且而但所者即需应该不没有无一个吗呢吧啊嘛哦嗯';
const CJK_WORD_SEGMENTER = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter('zh', { granularity: 'word' }) : null;
const PATH_RE = /(?:[a-z0-9_.-]+\/)+[a-z0-9_.-]+\.(?:md|js|cjs|mjs|json|sql|ts|tsx|yml|yaml|py|sh|html)\b/g;
const ADR_RE = /adr[\s_-]?0*(\d{1,4})(?!\d)/g;
const GENERIC_DOC_STEMS = new Set(['context', 'index', 'report', 'results', 'package', 'readme', 'changelog']);

// 实体/别名归一表（P2）：工具名、CLI 子命令、skill、常见代码路径、项目 tag 的中英文/空格/连字符变体。
const CURATED_TOOL_ALIASES = {
  kb_recommend: ['kb_recommend', 'kb recommend', 'kb-recommend', '推荐 tool', '推荐工具', 'recommend tool', '推荐内核'],
  kb_router_status: ['kb_router_status', 'kb router status', 'kb router', 'kb-router-status'],
};
const CORE_TOOL_NAMES = [
  'kb_view', 'kb_query', 'kb_search', 'kb_post', 'kb_answer', 'kb_comment', 'kb_state', 'kb_entry',
  'kb_pin', 'kb_tag', 'kb_summary', 'kb_claim', 'kb_depends', 'kb_refs', 'kb_compact', 'kb_archive',
  'kb_subscribe', 'kb_janitor', 'kb_router_status',
];
const CURATED_SKILLS = [
  { key: 'skill:forum-kb-read', kind: 'skill', display: 'forum-kb-read', aliases: ['forum-kb-read', 'forum kb read', 'forum-read', 'forum read'] },
  { key: 'skill:forum-kb-work', kind: 'skill', display: 'forum-kb-work', aliases: ['forum-kb-work', 'forum kb work'] },
];
const CURATED_TAG_ALIASES = {
  'ola-safety-2mini-migration': ['2.0-mini', '2.0 mini', '2mini', 'ola 2.0-mini'],
  'aiwork4translator-v2': ['aiwork4translator', 'aiwork4translator v2'],
  'ticket-automation': ['工单自动化'],
};
const CORE_PATHS = [
  'tools/kb.js', 'tools/recommend.js', 'tools/validate.js', 'tools/render.js', 'schema.sql',
  'tests/recommend.test.cjs', 'tests/recommend.real.cjs', 'tests/recommend.p2.test.cjs', 'tests/recommend.p2.real.cjs',
  'dsh/dsh-tool-forum-kb/lib/index.js', 'dsh/dsh-forum-kb/src/index.ts',
];

class RecommendError extends Error {
  constructor(code, message, retryable = false) {
    super(message);
    this.name = 'RecommendError';
    this.code = code;
    this.retryable = retryable;
  }
}

function invalid(message) { return new RecommendError('INVALID_ARGUMENT', message, false); }
function isPlainObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function sha256(text) { return 'sha256:' + crypto.createHash('sha256').update(String(text), 'utf8').digest('hex'); }

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

function isCjkCodePoint(cp) {
  return (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x4e00 && cp <= 0x9fff)
    || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0x3040 && cp <= 0x30ff)
    || (cp >= 0xac00 && cp <= 0xd7af) || (cp >= 0x20000 && cp <= 0x2a6df);
}

/** 确定性保守 token 估算（forum-kb-token-v1）：CJK 字符计 1，其余 4 字符≈1 token；不是精确 tokenizer。 */
function estimateTokens(text) {
  let cjk = 0;
  let other = 0;
  for (const ch of String(text ?? '')) {
    if (isCjkCodePoint(ch.codePointAt(0))) cjk += 1;
    else other += 1;
  }
  return cjk + Math.ceil(other / 4);
}

function truncateText(text, max) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  if (max <= 1) return s.slice(0, max);
  return s.slice(0, max - 1) + '…';
}

function collapseWhitespace(text) { return String(text ?? '').replace(/\s+/g, ' ').trim(); }

// ---------------------------------------------------------------------------
// 输入校验
// ---------------------------------------------------------------------------

function optString(value, field) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw invalid(`${field} 必须是字符串`);
  return value;
}

function stringArray(value, field, maxItems, { trim = true, dedupe = false } = {}) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw invalid(`${field} 必须是字符串数组`);
  if (value.length > maxItems) throw invalid(`${field} 最多 ${maxItems} 项`);
  const out = [];
  const seen = new Set();
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (typeof item !== 'string') throw invalid(`${field}[${i}] 必须是字符串`);
    const s = trim ? item.trim() : item;
    if (dedupe) {
      if (!s || seen.has(s)) continue;
      seen.add(s);
    }
    out.push(s);
  }
  return out;
}

function normalizeKnownSources(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw invalid('context.known_sources 必须是数组');
  if (value.length > MAX_KNOWN_SOURCES) throw invalid(`context.known_sources 最多 ${MAX_KNOWN_SOURCES} 项`);
  const out = [];
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (!isPlainObject(item)) throw invalid(`context.known_sources[${i}] 必须是对象`);
    if (typeof item.post_id !== 'string' || !item.post_id.trim()) throw invalid(`context.known_sources[${i}].post_id 必须是非空字符串`);
    const entry = { post_id: item.post_id.trim() };
    if (item.answer_id !== undefined && item.answer_id !== null) {
      if (typeof item.answer_id !== 'string') throw invalid(`context.known_sources[${i}].answer_id 必须是字符串或 null`);
      entry.answer_id = item.answer_id;
    }
    if (item.revision !== undefined && item.revision !== null) {
      if (typeof item.revision !== 'string') throw invalid(`context.known_sources[${i}].revision 必须是字符串或 null`);
      entry.revision = item.revision;
    }
    out.push(entry);
  }
  return out;
}

function normalizeLimits(value) {
  const limits = { max_clues: LIMITS.max_clues.def, token_budget: LIMITS.token_budget.def };
  if (value === undefined || value === null) return limits;
  if (!isPlainObject(value)) throw invalid('limits 必须是对象');
  if (value.max_clues !== undefined) {
    if (!Number.isInteger(value.max_clues) || value.max_clues < LIMITS.max_clues.min || value.max_clues > LIMITS.max_clues.max) {
      throw invalid(`limits.max_clues 必须是 ${LIMITS.max_clues.min}–${LIMITS.max_clues.max} 的整数`);
    }
    limits.max_clues = value.max_clues;
  }
  if (value.token_budget !== undefined) {
    if (!Number.isInteger(value.token_budget) || value.token_budget < LIMITS.token_budget.min || value.token_budget > LIMITS.token_budget.max) {
      throw invalid(`limits.token_budget 必须是 ${LIMITS.token_budget.min}–${LIMITS.token_budget.max} 的整数`);
    }
    limits.token_budget = value.token_budget;
  }
  return limits;
}

function normalizeRequest(raw) {
  if (!isPlainObject(raw)) throw invalid('request 必须是 JSON 对象');
  if (raw.schema_version !== undefined && raw.schema_version !== SCHEMA_VERSION) {
    throw invalid(`schema_version 仅支持 ${SCHEMA_VERSION}`);
  }
  if (!isPlainObject(raw.context)) throw invalid('context 必须是对象');
  const c = raw.context;
  const context = {
    goal: optString(c.goal, 'context.goal'),
    query: optString(c.query, 'context.query'),
    state_summary: optString(c.state_summary, 'context.state_summary'),
    observations: stringArray(c.observations, 'context.observations', MAX_OBSERVATIONS),
    post_id: optString(c.post_id, 'context.post_id').trim(),
    tags: stringArray(c.tags, 'context.tags', MAX_TAGS, { dedupe: true }),
    known_sources: normalizeKnownSources(c.known_sources),
  };
  if (!context.goal.trim() && !context.query.trim()) {
    throw invalid('context.goal / context.query 至少一项非空');
  }
  const contextJson = canonicalJson(context);
  const contextBytes = Buffer.byteLength(contextJson, 'utf8');
  if (contextBytes > MAX_CONTEXT_BYTES) {
    throw invalid(`context 超过 ${MAX_CONTEXT_BYTES} 字节上限（${contextBytes} B）`);
  }
  if (raw.request_id !== undefined && raw.request_id !== null) {
    if (typeof raw.request_id !== 'string') throw invalid('request_id 必须是字符串');
    if (raw.request_id.length > 128) throw invalid('request_id 最长 128 字符');
  }
  const limits = normalizeLimits(raw.limits);
  const contextFingerprint = sha256(contextJson);
  const rawRequestId = typeof raw.request_id === 'string' ? raw.request_id.trim() : '';
  const requestId = rawRequestId || ('rec-' + contextFingerprint.slice('sha256:'.length, 'sha256:'.length + 12));
  return { schemaVersion: SCHEMA_VERSION, requestId, context, limits, contextFingerprint };
}

// ---------------------------------------------------------------------------
// tokenizer / anchors
// ---------------------------------------------------------------------------

function addTerm(map, term, weight) {
  if (!term || STOP_TERMS.has(term)) return;
  map.set(term, (map.get(term) || 0) + weight);
}

function addRawCount(counts, term) {
  if (!term || STOP_TERMS.has(term)) return;
  counts.set(term, (counts.get(term) || 0) + 1);
}

/**
 * 分词（确定性）：ASCII 标识符/单词 + 复合拆词 + CJK 2/3/4-gram。
 * 返回 { weighted, counts }：weighted 为 P1 词项权重（查询/兼容用），counts 为 raw tf（fielded BM25 用）。
 */
function tokenizeField(text, { query = false, segment = true } = {}) {
  const weighted = new Map();
  const counts = new Map();
  const asciiTokens = new Set();
  if (!text) return { weighted, counts, asciiTokens: [] };
  const lower = String(text).toLowerCase();
  ASCII_SEQ_RE.lastIndex = 0;
  let m;
  while ((m = ASCII_SEQ_RE.exec(lower)) !== null) {
    let tok = m[0].replace(/[._/-]+$/g, '');
    if (tok.length < 2) continue;
    if (tok.length > 80) tok = tok.slice(0, 80);
    asciiTokens.add(tok);
    if (/[./_-]/.test(tok)) {
      addTerm(weighted, tok, 1.0); addRawCount(counts, tok);
      const parts = tok.split(/[./_-]+/).filter(p => p.length >= 2);
      for (const p of parts) { addTerm(weighted, p, POLICY.text.compoundPart); addRawCount(counts, p); }
      if (tok.includes('/')) {
        const base = tok.split('/').pop();
        if (base && base.length >= 2 && base !== tok) { addTerm(weighted, base, POLICY.text.compoundBase); addRawCount(counts, base); }
        const stem = base ? base.replace(/\.[a-z0-9]+$/g, '') : '';
        if (stem && stem.length >= 2 && stem !== base) { addTerm(weighted, stem, POLICY.text.compoundBase); addRawCount(counts, stem); }
      }
    } else {
      addTerm(weighted, tok, 1.0); addRawCount(counts, tok);
    }
  }
  const cjkRuns = lower.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+/g) || [];
  const queryWords = new Set();
  for (const run of cjkRuns) {
    // Query mode: clean word terms via Intl.Segmenter (zh) + low-weight n-grams for phrase/compound recall.
    if (query && segment && CJK_WORD_SEGMENTER) {
      for (const part of CJK_WORD_SEGMENTER.segment(run)) {
        if (!part.isWordLike) continue;
        const word = part.segment;
        if (word.length < 2 || STOP_TERMS.has(word)) continue;
        const w = word.length === 2 ? 0.8 : (word.length <= 4 ? 1.0 : 0.9);
        queryWords.add(word);
        addTerm(weighted, word, w); addRawCount(counts, word);
        if (word.length > 4) {
          for (let n = 2; n <= 4; n++) {
            for (let i = 0; i + n <= word.length; i++) addTerm(weighted, word.slice(i, i + n), 0.3); 
          }
        }
      }
    }
    for (let n = 2; n <= 4; n++) {
      const baseW = n === 2 ? POLICY.text.cjk2 : n === 3 ? POLICY.text.cjk3 : POLICY.text.cjk4;
      const w = query && segment && CJK_WORD_SEGMENTER ? baseW * (n === 2 ? 0.5 : 0.18) : baseW;
      for (let i = 0; i + n <= run.length; i++) {
        const gram = run.slice(i, i + n);
        if (query && segment) {
          if (n === 2) {
            if (CJK_PARTICLE_CHARS.includes(gram[0]) || CJK_PARTICLE_CHARS.includes(gram[1])) continue;
          } else if (CJK_FUNC_CHARS.includes(gram[0]) || CJK_FUNC_CHARS.includes(gram[gram.length - 1])) {
            continue;
          }
        } else {
          if (n === 2) {
            if (CJK_LEGACY_FUNC_CHARS.includes(gram[0]) || CJK_LEGACY_FUNC_CHARS.includes(gram[1])) continue;
          } else if (CJK_LEGACY_FUNC_CHARS.includes(gram[0]) || CJK_LEGACY_FUNC_CHARS.includes(gram[gram.length - 1])) {
            continue;
          }
        }
        addTerm(weighted, gram, w); addRawCount(counts, gram);
      }
    }
  }
  return { weighted, counts, asciiTokens: asciiTokens.size ? [...asciiTokens] : [], ngrams: query ? [...counts.keys()].filter(t => /[\u3400-\u4dbf\u4e00-\u9fff]/.test(t) && t.length >= 2 && t.length <= 4) : [], queryWords: query ? [...queryWords] : [] };
}

function tokenizeText(text) {
  return tokenizeField(text).weighted;
}

function tokenizeQueryField(text, segment = true) {
  return tokenizeField(text, { query: true, segment });
}

function containsTag(haystackLower, tagLower) {
  const ascii = /^[a-z0-9]/.test(tagLower);
  let idx = haystackLower.indexOf(tagLower);
  while (idx !== -1) {
    const before = idx === 0 ? '' : haystackLower[idx - 1];
    const after = haystackLower[idx + tagLower.length] || '';
    const okBefore = !ascii || !/[a-z0-9]/.test(before);
    const okAfter = !ascii || !/[a-z0-9]/.test(after);
    if (okBefore && okAfter) return true;
    idx = haystackLower.indexOf(tagLower, idx + 1);
  }
  return false;
}

function containsAlias(haystackLower, aliasLower) {
  if (aliasLower.includes('/') || aliasLower.includes('.') || aliasLower.includes(' ')) {
    return haystackLower.includes(aliasLower);
  }
  if (!/^[a-z0-9]/.test(aliasLower)) return haystackLower.includes(aliasLower);
  let idx = haystackLower.indexOf(aliasLower);
  while (idx !== -1) {
    const before = idx === 0 ? '' : haystackLower[idx - 1];
    const after = haystackLower[idx + aliasLower.length] || '';
    if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) return true;
    idx = haystackLower.indexOf(aliasLower, idx + 1);
  }
  return false;
}

function docAliases(doc) {
  const lower = String(doc).toLowerCase();
  const out = new Set([lower]);
  const base = lower.split('/').pop();
  if (base) {
    out.add(base);
    const stem = base.replace(/\.[a-z0-9]+$/g, '');
    if (stem) out.add(stem);
  }
  const m = /(?:^|\/)adr\/(\d+)-/.exec(lower);
  if (m) {
    out.add('adr-' + m[1]);
    out.add('adr' + m[1]);
    out.add('adr ' + m[1]);
  }
  return [...out].filter(a => a.length >= 4);
}

function adrNumber(raw) {
  return String(parseInt(raw, 10)).padStart(4, '0');
}

/**
 * P2 实体/别名词表：从 KB 的 doc 引用、代码路径、工具/CLI/skill 名与 tag 词表确定性构建。
 * 查询侧和索引侧都归一到 `ent:<key>` 词项（如 ADR 2 / ADR-0002 / docs/adr/0002-*.md → ent:doc:...）。
 */
function buildEntityDictionary(posts, docIndex, tagVocab) {
  const list = [];
  const byKey = new Map();
  const adrByNumber = new Map();
  const add = (key, kind, display, aliases) => {
    if (byKey.has(key)) return byKey.get(key);
    const uniq = [];
    const seen = new Set();
    for (const a of aliases) {
      const s = String(a || '').toLowerCase().trim();
      if (s.length < 2 || seen.has(s)) continue;
      seen.add(s);
      uniq.push(s);
    }
    // 长 alias 优先匹配（仅用于可读性；匹配是集合语义，不依赖顺序）
    uniq.sort((a, b) => b.length - a.length || (a < b ? -1 : 1));
    const ent = { key, term: 'ent:' + key, kind, display, aliases: uniq };
    list.push(ent);
    byKey.set(key, ent);
    return ent;
  };

  // 1) doc 引用（depends_on / [[doc]]）：ADR 编号 + 路径 + basename（+ 特定 stem）
  for (const doc of [...docIndex.keys()].sort()) {
    const lower = String(doc).toLowerCase();
    const base = lower.split('/').pop();
    const stem = base.replace(/\.[a-z0-9]+$/g, '');
    const adr = /(?:^|\/)adr\/(\d+)-/.exec(lower);
    const aliases = [lower, base];
    if (adr) {
      const num = adrNumber(adr[1]);
      aliases.push(stem, 'adr-' + num, 'adr ' + num, 'adr' + num);
      const ent = add('doc:' + lower, 'adr', 'ADR-' + num, aliases);
      ent.doc = doc;
      ent.adrNumber = num;
      if (!adrByNumber.has(num)) adrByNumber.set(num, ent);
    } else {
      if (stem.length >= 4 && stem !== base && !GENERIC_DOC_STEMS.has(stem)) aliases.push(stem);
      const ent = add('doc:' + lower, 'doc', doc, aliases);
      ent.doc = doc;
    }
  }

  // 2) 代码路径：来自 KB 文本里出现的路径 + 核心仓内路径（basename 唯一时也作为 alias）
  const pathCounts = new Map();
  for (const post of posts) {
    for (const f of FIELD_NAMES) {
      const text = post.fieldLower[f] || '';
      PATH_RE.lastIndex = 0;
      let m;
      while ((m = PATH_RE.exec(text)) !== null) {
        const p = m[0].replace(/[.,;:]+$/, '');
        if (p.length < 6 || p.length > 120 || p.includes('..')) continue;
        pathCounts.set(p, (pathCounts.get(p) || 0) + 1);
      }
    }
  }
  for (const p of CORE_PATHS) if (!pathCounts.has(p)) pathCounts.set(p, 0);
  const pathList = [...pathCounts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, POLICY.entities.maxPaths)
    .map(x => x[0]);
  const baseCounts = new Map();
  for (const p of pathList) {
    const b = p.split('/').pop();
    baseCounts.set(b, (baseCounts.get(b) || 0) + 1);
  }
  for (const p of pathList) {
    if (docIndex.has(p)) continue;
    const base = p.split('/').pop();
    const aliases = [p];
    if (base.length >= 5 && baseCounts.get(base) === 1) aliases.push(base);
    add('path:' + p, 'path', base, aliases);
  }

  // 3) 工具/CLI 命令
  const toolNames = [];
  for (const name of CORE_TOOL_NAMES) toolNames.push(name);
  if (!toolNames.includes('kb_recommend')) toolNames.push('kb_recommend');
  for (const name of toolNames.sort()) {
    const sub = name.slice('kb_'.length);
    const defs = CURATED_TOOL_ALIASES[name] || [name, 'kb ' + sub, 'kb-' + sub];
    add('tool:' + name, 'tool', name, defs);
  }

  // 4) skill 名
  for (const s of CURATED_SKILLS) add(s.key, s.kind, s.display, s.aliases);

  // 5) tag 词表（含连字符→空格变体与少量人工别名）
  for (const tag of [...tagVocab.keys()].sort()) {
    const lower = tag.toLowerCase();
    const aliases = [lower];
    if (lower.includes('-')) aliases.push(lower.replace(/-/g, ' '));
    for (const extra of (CURATED_TAG_ALIASES[lower] || [])) aliases.push(extra);
    const ent = add('tag:' + lower, 'tag', tag, aliases);
    ent.tag = tag;
  }

  // alias → 实体 倒排（索引侧实体检测用）：纯 ASCII token 型 alias 走 token/边界匹配，其余（含中文/空格/符号）走文本包含匹配。
  const aliasMap = new Map();
  for (const ent of list) {
    for (const alias of ent.aliases) {
      let arr = aliasMap.get(alias);
      if (!arr) { arr = []; aliasMap.set(alias, arr); }
      if (!arr.includes(ent)) arr.push(ent);
    }
  }
  const plainAliases = [];
  for (const alias of aliasMap.keys()) {
    if (!/^[a-z0-9][a-z0-9_./-]*$/.test(alias)) plainAliases.push(alias);
  }
  plainAliases.sort((a, b) => b.length - a.length || (a < b ? -1 : 1));

  return { list, byKey, adrByNumber, aliasMap, plainAliases };
}

/** 在已小写文本中匹配实体（alias 命中 + ADR 动态编号，如 "ADR 2" / "adr-2"）。 */
function matchEntitiesInLower(lower, entities) {
  const out = new Set();
  if (!lower || !entities || !entities.list.length) return out;
  for (const ent of entities.list) {
    for (const alias of ent.aliases) {
      if (containsAlias(lower, alias)) { out.add(ent); break; }
    }
  }
  ADR_RE.lastIndex = 0;
  let m;
  while ((m = ADR_RE.exec(lower)) !== null) {
    const start = m.index;
    if (start > 0 && /[a-z0-9]/.test(lower[start - 1])) continue;
    const ent = entities.adrByNumber.get(adrNumber(m[1]));
    if (ent) out.add(ent);
  }
  return out;
}

/** 索引侧字段级实体检测（token/边界 + 非 token alias + ADR 动态编号），避免 O(实体数 × 全文字符) 扫描。 */
function entitiesInField(lower, asciiTokens, entities) {
  const out = new Set();
  if (!lower || !entities || !entities.aliasMap) return out;
  const { aliasMap, plainAliases, adrByNumber } = entities;
  for (const tok of (asciiTokens || [])) {
    const direct = aliasMap.get(tok);
    if (direct) for (const ent of direct) out.add(ent);
    if (tok.indexOf('-') === -1 && tok.indexOf('_') === -1 && tok.indexOf('.') === -1 && tok.indexOf('/') === -1) continue;
    // 以分隔符为边界枚举 token 内所有子片段（对齐 containsAlias 的 ASCII 词边界语义）：
    // 如 users/bytedance/forum-kb-release → forum-kb；Doubao-Seed-2.0-mini → 2.0-mini；.dsh/skills/forum-kb-read/SKILL.md → forum-kb-read。
    const starts = [0];
    const ends = [tok.length];
    for (let i = 0; i < tok.length; i++) {
      const ch = tok[i];
      if (ch !== '-' && ch !== '_' && ch !== '.' && ch !== '/') continue;
      if (i > 0) ends.push(i);
      if (i + 1 < tok.length) starts.push(i + 1);
    }
    for (const s of starts) {
      for (const e of ends) {
        if (e <= s) continue;
        if (s === 0 && e === tok.length) continue;
        const list = aliasMap.get(tok.slice(s, e));
        if (list) for (const ent of list) out.add(ent);
      }
    }
  }
  for (const alias of (plainAliases || [])) {
    if (containsAlias(lower, alias)) {
      const ents = aliasMap.get(alias);
      if (ents) for (const ent of ents) out.add(ent);
    }
  }
  if (adrByNumber && adrByNumber.size > 0) {
    ADR_RE.lastIndex = 0;
    let m;
    while ((m = ADR_RE.exec(lower)) !== null) {
      const start = m.index;
      if (start > 0 && /[a-z0-9]/.test(lower[start - 1])) continue;
      const ent = adrByNumber.get(adrNumber(m[1]));
      if (ent) out.add(ent);
    }
  }
  return out;
}

/** 判断单个实体是否出现在已小写文本中（用于 post 级预筛后的字段归属判定）。 */
function entityPresentInLower(ent, lower) {
  if (!lower || !ent) return false;
  for (const alias of ent.aliases) {
    if (containsAlias(lower, alias)) return true;
  }
  if (ent.kind === 'adr' && ent.adrNumber) {
    ADR_RE.lastIndex = 0;
    let m;
    while ((m = ADR_RE.exec(lower)) !== null) {
      const start = m.index;
      if (start > 0 && /[a-z0-9]/.test(lower[start - 1])) continue;
      if (adrNumber(m[1]) === ent.adrNumber) return true;
    }
  }
  return false;
}

/** 对 context entries 做实体匹配：entity key -> {entity, weight}（取最高 entry 权重）。 */
function matchEntriesEntities(entries, entities) {
  const out = new Map();
  if (!entities || !entities.list.length) return out;
  for (const e of entries) {
    if (!e.text) continue;
    const lower = e.lower || String(e.text).toLowerCase();
    for (const ent of matchEntitiesInLower(lower, entities)) {
      const cur = out.get(ent.key);
      if (!cur || e.weight > cur.weight) out.set(ent.key, { entity: ent, weight: e.weight });
    }
  }
  return out;
}

function contextEntries(context) {
  const hasQuery = !!String(context.query || '').trim();
  const goalDiffers = hasQuery && String(context.goal || '').trim() !== String(context.query || '').trim();
  const entries = [
    { name: 'goal', text: context.goal, weight: goalDiffers ? 0.55 : 1.0 },
    { name: 'query', text: context.query, weight: 1.0 },
    { name: 'state_summary', text: context.state_summary, weight: 0.6 },
  ];
  for (const obs of context.observations) entries.push({ name: 'observation', text: obs, weight: 0.5 });
  return entries;
}

function extractAnchors(context, index) {
  const hasQuery = !!String(context.query || '').trim();
  const entries = contextEntries(context)
    .filter(e => e.text && !(hasQuery && e.name === 'goal'))
    .map(e => ({ ...e, lower: e.text.toLowerCase() }));
  const posts = new Map(); // id -> {id, weight, via:Set, anchor}
  const tags = new Map(); // tag -> {tag, weight}
  const docs = new Map(); // doc -> {doc, weight}
  const phrases = new Map(); // lower phrase -> weight

  // 提及的帖子 id（token 精确匹配）
  for (const e of entries) {
    POST_TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = POST_TOKEN_RE.exec(e.lower)) !== null) {
      const tok = m[0];
      if (!index.byId.has(tok)) continue;
      const cur = posts.get(tok) || { id: tok, weight: 0, via: new Set(), anchor: null };
      cur.weight = Math.max(cur.weight, e.weight);
      cur.via.add('mention');
      posts.set(tok, cur);
    }
  }

  // [[post]] / [[post#a3]] / [[docs/...]]
  for (const e of entries) {
    REF_RE.lastIndex = 0;
    let m;
    while ((m = REF_RE.exec(e.lower)) !== null) {
      const target = m[1].trim();
      const anchor = m[2] ? m[2].trim() : null;
      if (!target) continue;
      const isDoc = target.includes('/') || target.endsWith('.md');
      if (isDoc) {
        const cur = docs.get(target) || { doc: target, weight: 0 };
        cur.weight = Math.max(cur.weight, e.weight);
        docs.set(target, cur);
      } else if (index.byId.has(target)) {
        const cur = posts.get(target) || { id: target, weight: 0, via: new Set(), anchor: null };
        cur.weight = Math.max(cur.weight, e.weight);
        cur.via.add('ref');
        if (anchor) cur.anchor = anchor;
        posts.set(target, cur);
      }
    }
  }

  // tag 提及（词表内）
  for (const tag of index.tagVocab.keys()) {
    const tagLower = tag.toLowerCase();
    let best = 0;
    for (const e of entries) if (containsTag(e.lower, tagLower)) best = Math.max(best, e.weight);
    if (best > 0) tags.set(tag, { tag, weight: best });
  }

  // doc 路径/别名
  for (const [doc, aliases] of index.docAliases) {
    let best = 0;
    for (const e of entries) {
      if (aliases.some(a => containsAlias(e.lower, a))) { best = Math.max(best, e.weight); break; }
    }
    if (best > 0) docs.set(doc, { doc, weight: best });
  }

  // P2 实体/别名归一：把工具有/路径/ADR 编号/tag 变体（如 "ADR 2" / "2.0-mini" / "论坛..."）也映射到 tag/doc 种子
  if (index.entities) {
    const matchedEntities = matchEntriesEntities(entries, index.entities);
    for (const { entity, weight } of matchedEntities.values()) {
      if (entity.kind === 'tag' && entity.tag && index.tagIndex.has(entity.tag)) {
        const cur = tags.get(entity.tag);
        if (!cur || weight > cur.weight) tags.set(entity.tag, { tag: entity.tag, weight });
      } else if (entity.doc && index.docIndex.has(entity.doc)) {
        const cur = docs.get(entity.doc);
        if (!cur || weight > cur.weight) docs.set(entity.doc, { doc: entity.doc, weight });
      }
    }
  }

  // 引号/反引号短语
  for (const e of entries) {
    PHRASE_RE.lastIndex = 0;
    let m;
    while ((m = PHRASE_RE.exec(e.text)) !== null) {
      const phrase = (m[1] || m[2] || m[3] || m[4] || '').trim().toLowerCase();
      if (phrase.length < 2) continue;
      phrases.set(phrase, Math.max(phrases.get(phrase) || 0, e.weight));
    }
  }

  return {
    posts,
    tags,
    docs,
    phrases: [...phrases.entries()].map(([text, weight]) => ({ text, weight })).sort((a, b) => b.weight - a.weight || (a.text < b.text ? -1 : 1)).slice(0, 8),
  };
}

// ---------------------------------------------------------------------------
// 索引构建
// ---------------------------------------------------------------------------

function parseJsonArray(raw) {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}

function parseTags(raw) {
  return parseJsonArray(raw).filter(x => typeof x === 'string' && x.trim()).map(x => x.trim());
}

function parseDeps(raw) {
  return parseJsonArray(raw).filter(d => isPlainObject(d) && typeof d.kind === 'string' && typeof d.id === 'string')
    .map(d => ({ kind: d.kind, id: d.id, anchor: typeof d.anchor === 'string' && d.anchor ? d.anchor : null }));
}

function extractInlineRefs(body) {
  const out = [];
  if (!body) return out;
  REF_RE.lastIndex = 0;
  let m;
  while ((m = REF_RE.exec(body)) !== null) {
    const target = m[1].trim();
    if (!target) continue;
    const anchor = m[2] ? m[2].trim() : null;
    const isDoc = target.includes('/') || target.endsWith('.md');
    out.push({ kind: isDoc ? 'doc' : 'post', id: target, anchor });
  }
  return out;
}

function sourceRevision(post) {
  return sha256(canonicalJson({
    id: post.id,
    title: post.title,
    tags: post.tags,
    state: post.state,
    current: post.current,
    assigned: post.assigned,
    entry: post.entry,
    pinned: post.pinned,
    pinnedScope: post.pinnedScope,
    summary: post.summary,
    dependsOn: post.dependsOn,
    query: post.queryBody,
    currentAnswer: post.currentBody && post.current ? { id: post.current, body: post.currentBody } : null,
  }));
}

function buildIndex(db, clock) {
  let postsRows;
  let queryRows;
  let currentRows;
  let answerRows;
  try {
    postsRows = db.prepare('SELECT id,title,author,tags,state,current,assigned,entry,pinned,pinned_scope,summary,depends_on,created_at,updated_at FROM posts ORDER BY id').all();
    queryRows = db.prepare("SELECT post_id, body FROM replies WHERE kind = 'query'").all();
    currentRows = db.prepare("SELECT r.post_id, r.id, r.body FROM replies r JOIN posts p ON p.id = r.post_id AND p.current = r.id WHERE r.kind = 'answer'").all();
    answerRows = db.prepare("SELECT post_id, id, source FROM replies WHERE kind = 'answer'").all();
  } catch (e) {
    throw new RecommendError('INDEX_UNAVAILABLE', '读取 kb.sqlite 失败：' + (e && e.message ? e.message : String(e)), false);
  }
  clock.check('read');

  const queryByPost = new Map();
  for (const r of queryRows) queryByPost.set(r.post_id, r.body || '');
  const currentByPost = new Map();
  for (const r of currentRows) currentByPost.set(r.post_id, r);
  const answerMeta = new Map();
  for (const r of answerRows) {
    let m = answerMeta.get(r.post_id);
    if (!m) { m = new Map(); answerMeta.set(r.post_id, m); }
    m.set(r.id, r.source || null);
  }

  const posts = [];
  const byId = new Map();
  for (const row of postsRows) {
    const tags = parseTags(row.tags);
    const dependsOn = parseDeps(row.depends_on);
    const queryBody = queryByPost.get(row.id) || '';
    const cur = currentByPost.get(row.id);
    const currentAnswerId = cur ? cur.id : null;
    const currentBody = cur ? (cur.body || '') : '';
    const meta = answerMeta.get(row.id) || new Map();
    const spineSet = new Set();
    if (currentAnswerId) {
      let curId = currentAnswerId;
      const seen = new Set();
      while (curId && !seen.has(curId) && meta.has(curId)) {
        seen.add(curId);
        spineSet.add(curId);
        curId = meta.get(curId) || null;
      }
    }
    const title = row.title || '';
    const summary = row.summary || '';
    const fields = {
      title,
      tags: tags.join(' '),
      summary,
      query: queryBody,
      current: currentBody,
    };
    const fieldLower = {};
    const fieldTerms = {};
    const fieldTf = {};
    const fieldAscii = {};
    for (const f of FIELD_NAMES) {
      fieldLower[f] = fields[f].toLowerCase();
      const tk = tokenizeField(fields[f]);
      fieldTerms[f] = tk.weighted;
      fieldTf[f] = tk.counts;
      fieldAscii[f] = tk.asciiTokens;
    }
    const post = {
      id: row.id,
      title,
      author: row.author || '',
      tags,
      tagSet: new Set(tags),
      state: row.state || 'active',
      current: row.current || null,
      currentAnswerId,
      currentBody,
      assigned: row.assigned || null,
      entry: row.entry ? 1 : 0,
      pinned: row.pinned ? 1 : 0,
      pinnedScope: row.pinned_scope || null,
      summary,
      dependsOn,
      createdAt: row.created_at || null,
      updatedAt: row.updated_at || null,
      queryBody,
      fields,
      fieldLower,
      fieldTerms,
      fieldTf,
      fieldAscii,
      fieldLen: null,
      answerMeta: meta,
      spineSet,
      outEdges: [],
      inEdges: [],
      docRefs: [],
      docs: new Set(),
    };
    post.revision = sourceRevision(post);
    posts.push(post);
    byId.set(post.id, post);
  }

  // 结构边：depends_on + query/current 内联引用
  const docIndex = new Map(); // doc -> { count, posts:Set }
  const tagIndex = new Map(); // tag -> Set(postId)
  const tagVocab = new Map(); // tag -> count
  const docAliasesMap = new Map(); // doc -> aliases

  function addDocRef(post, doc, via, anchor) {
    let existing = post.docRefs.find(d => d.doc === doc);
    if (!existing) {
      existing = { doc, via, anchor: anchor || null };
      post.docRefs.push(existing);
    } else {
      if (via === 'depends_on') existing.via = 'depends_on';
      if (anchor && !existing.anchor) existing.anchor = anchor;
    }
    post.docs.add(doc);
  }

  function addOutEdge(post, to, via, anchor) {
    let e = post.outEdges.find(x => x.to === to);
    if (!e) {
      e = { to, via, anchor: anchor || null };
      post.outEdges.push(e);
    } else {
      if (via === 'depends_on') e.via = 'depends_on';
      if (anchor && !e.anchor) e.anchor = anchor;
    }
  }

  for (const post of posts) {
    for (const dep of post.dependsOn) {
      if (dep.kind === 'post') {
        if (byId.has(dep.id) && dep.id !== post.id) addOutEdge(post, dep.id, 'depends_on', dep.anchor);
      } else if (dep.kind === 'doc') {
        addDocRef(post, dep.id, 'depends_on', dep.anchor);
      }
    }
    for (const body of [post.queryBody, post.currentBody]) {
      for (const ref of extractInlineRefs(body)) {
        if (ref.kind === 'post') {
          if (byId.has(ref.id) && ref.id !== post.id) addOutEdge(post, ref.id, 'inline', ref.anchor);
        } else {
          if (ref.id) addDocRef(post, ref.id, 'inline', ref.anchor);
        }
      }
    }
    for (const tag of post.tags) {
      if (!tag) continue;
      tagVocab.set(tag, (tagVocab.get(tag) || 0) + 1);
      let set = tagIndex.get(tag);
      if (!set) { set = new Set(); tagIndex.set(tag, set); }
      set.add(post.id);
    }
    for (const d of post.docRefs) {
      let info = docIndex.get(d.doc);
      if (!info) { info = { count: 0, posts: new Set() }; docIndex.set(d.doc, info); }
      if (!info.posts.has(post.id)) { info.posts.add(post.id); info.count += 1; }
      if (!docAliasesMap.has(d.doc)) docAliasesMap.set(d.doc, docAliases(d.doc));
    }
  }

  // 入向索引
  for (const post of posts) {
    for (const e of post.outEdges) {
      const target = byId.get(e.to);
      if (!target) continue;
      let incoming = target.inEdges.find(x => x.from === post.id);
      if (!incoming) {
        incoming = { from: post.id, via: e.via, anchor: e.anchor || null };
        target.inEdges.push(incoming);
      } else {
        if (e.via === 'depends_on') incoming.via = 'depends_on';
        if (e.anchor && !incoming.anchor) incoming.anchor = e.anchor;
      }
    }
  }

  // P2 实体/别名归一：索引侧把工具名/路径/ADR/tag/skill 变体归一为 ent:* 词项；并记录字段长度供 fielded BM25。
  // 字段级检测走 token/边界匹配 + 少量非 token alias（中文/空格），避免按完整实体表逐字符扫描全文。
  const entities = buildEntityDictionary(posts, docIndex, tagVocab);
  for (const post of posts) {
    for (const f of FIELD_NAMES) {
      const lower = post.fieldLower[f] || '';
      if (!lower) continue;
      const matched = entitiesInField(lower, post.fieldAscii[f], entities);
      for (const ent of matched) {
        post.fieldTerms[f].set(ent.term, 1.0);
        post.fieldTf[f].set(ent.term, 1);
      }
    }
    const lens = {};
    for (const f of FIELD_NAMES) {
      let n = 0;
      for (const c of post.fieldTf[f].values()) n += c;
      lens[f] = n;
    }
    post.fieldLen = lens;
  }
  const avgFieldLen = {};
  for (const f of FIELD_NAMES) {
    let sum = 0;
    for (const post of posts) sum += post.fieldLen[f];
    avgFieldLen[f] = Math.max(1, sum / Math.max(1, posts.length));
  }

  // P2 图数据：tag 共现、共享引用目标、authority（HITS-lite，仅用引用结构，不用热度/点击/引用数作收益）。
  const tagCooc = new Map(); // tag -> Map(coTag -> count)
  for (const post of posts) {
    const uniq = [...new Set(post.tags)];
    for (let i = 0; i < uniq.length; i++) {
      for (let j = i + 1; j < uniq.length; j++) {
        const a = uniq[i], b = uniq[j];
        if (!tagCooc.has(a)) tagCooc.set(a, new Map());
        if (!tagCooc.has(b)) tagCooc.set(b, new Map());
        tagCooc.get(a).set(b, (tagCooc.get(a).get(b) || 0) + 1);
        tagCooc.get(b).set(a, (tagCooc.get(b).get(a) || 0) + 1);
      }
    }
  }
  const refTargets = new Map(); // target post id -> sorted post ids referencing it
  for (const post of posts) {
    for (const e of post.outEdges) {
      if (!byId.has(e.to)) continue;
      if (!refTargets.has(e.to)) refTargets.set(e.to, new Set());
      refTargets.get(e.to).add(post.id);
    }
  }
  for (const [k, set] of refTargets) refTargets.set(k, [...set].sort());
  const authority = computeAuthority(posts);
  const hubPosts = new Set(posts.filter(p => p.inEdges.length >= POLICY.struct.hubMinInbound).map(p => p.id));

  // df（含实体词项）
  const df = new Map();
  for (const post of posts) {
    const seen = new Set();
    for (const f of FIELD_NAMES) for (const t of post.fieldTerms[f].keys()) seen.add(t);
    for (const t of seen) df.set(t, (df.get(t) || 0) + 1);
  }

  const memoryRevision = sha256(canonicalJson({
    index: INDEX_VERSION,
    posts: posts.map(p => ({ id: p.id, revision: p.revision })),
  }));

  return {
    posts,
    byId,
    df,
    tagVocab,
    tagIndex,
    docIndex,
    docAliases: docAliasesMap,
    entities,
    avgFieldLen,
    tagCooc,
    refTargets,
    authority,
    hubPosts,
    memoryRevision,
  };
}

/**
 * P2 hub/authority：HITS-lite（固定 2 次迭代；只使用引用结构，不把引用数当收益）。
 * authority(p) = 被高 hub 帖子引用；hub(p) = 引用了高 authority 帖子。结果归一到 [0,1]。
 */
function computeAuthority(posts) {
  const auth = new Map();
  let hub = new Map();
  for (const p of posts) { auth.set(p.id, 1); hub.set(p.id, 1); }
  const iters = POLICY.graph.authority.iterations;
  for (let it = 0; it < iters; it++) {
    const newAuth = new Map();
    const newHub = new Map();
    for (const p of posts) { newAuth.set(p.id, 0); newHub.set(p.id, 0); }
    for (const p of posts) {
      const hp = hub.get(p.id) || 0;
      for (const e of p.outEdges) {
        if (!auth.has(e.to)) continue;
        newAuth.set(e.to, (newAuth.get(e.to) || 0) + hp);
        newHub.set(p.id, (newHub.get(p.id) || 0) + (auth.get(e.to) || 0));
      }
    }
    let maxA = 0;
    let maxH = 0;
    for (const v of newAuth.values()) if (v > maxA) maxA = v;
    for (const v of newHub.values()) if (v > maxH) maxH = v;
    const nextHub = new Map();
    for (const p of posts) {
      auth.set(p.id, maxA > 0 ? newAuth.get(p.id) / maxA : 0);
      nextHub.set(p.id, maxH > 0 ? (newHub.get(p.id) || 0) / maxH : 0);
    }
    hub = nextHub;
  }
  return auth;
}

// ---------------------------------------------------------------------------
// 查询特征 / 文本打分
// ---------------------------------------------------------------------------

function buildQueryFeatures(context, index) {
  const entries = contextEntries(context).filter(e => e.text);
  const rawWeights = new Map();
  const ngramTerms = new Set();
  const queryWordTerms = new Set();
  // 小语料（fixture / 验收小库）保持原 n-gram 词法，避免分词器把稀有复合词拆散；
  // 真实规模 KB（≥50 帖）才启用词级查询 token 与跨边界 n-gram 清洗。
  const useQuerySegmentation = index.posts.length >= 50 && !context.post_id;
  const tokenizedEntries = entries.map(e => ({ e, tf: tokenizeQueryField(e.text, useQuerySegmentation) }));
  for (const { tf } of tokenizedEntries) {
    for (const term of tf.ngrams) ngramTerms.add(term);
    for (const term of (tf.queryWords || [])) queryWordTerms.add(term);
  }
  // 查询侧 n-gram 清洗：词级 token（分词器产出的词）始终保留；跨词边界的 n-gram 只有
  // 在语料支持度 ≥2（小语料 ≥1）时保留，避免“怎么判/人补”这类噪声主导排序。
  // 小语料（fixture/SMALL KB）沿用低阈值，避免把稀有但真实的复合词丢掉。
  const minNgramDf = useQuerySegmentation ? 2 : 1;
  for (const { e, tf } of tokenizedEntries) {
    for (const [term, w] of tf.weighted) {
      if (useQuerySegmentation && ngramTerms.has(term) && !queryWordTerms.has(term) && (index.df.get(term) || 0) < minNgramDf) continue;
      rawWeights.set(term, (rawWeights.get(term) || 0) + w * e.weight * lowInfoFactor(term));
    }
  }
  for (const [a, b] of [['markdown', 'md'], ['md', 'markdown']]) {
    if (rawWeights.has(a) && !rawWeights.has(b)) rawWeights.set(b, rawWeights.get(a) * 0.9);
  }
  const hasQueryEntry = entries.some(e => e.name === 'query');
  const cjkCount = (t) => (String(t || '').match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g) || []).length;
  const queryEntry = entries.find(e => e.name === 'query');
  const allowAliases = !context.post_id;
  const aliasEntries = !allowAliases
    ? []
    : (hasQueryEntry
      ? (queryEntry && cjkCount(queryEntry.text) >= 8 ? [queryEntry] : [])
      : entries.filter(e => e.name === 'goal'));
  const aliasWeights = new Map();
  for (const e of aliasEntries) {
    const tf = tokenizeQueryField(e.text);
    for (const [term, w] of tf.weighted) aliasWeights.set(term, (aliasWeights.get(term) || 0) + w * e.weight);
  }
  for (const [term, w] of aliasWeights) {
    for (const alias of (QUERY_ALIASES.get(term) || [])) {
      if (!rawWeights.has(alias)) rawWeights.set(alias, w * 0.85);
    }
  }
  for (const e of aliasEntries) {
    const lower = String(e.text || '').toLowerCase();
    for (const [re, additions] of QUERY_PHRASE_HINTS) {
      if (!re.test(lower)) continue;
      for (const term of additions) {
        if (!rawWeights.has(term)) rawWeights.set(term, 0.65 * e.weight);
      }
    }
  }
  // 显式引号短语（“评论 唤醒” / `query`）：视为用户强调的焦点子查询，优先于同句中的操作指令/元词。
  const focusTexts = [];
  for (const e of entries) {
    PHRASE_RE.lastIndex = 0;
    let fm;
    while ((fm = PHRASE_RE.exec(String(e.text || ''))) !== null) {
      const ph = (fm[1] || fm[2] || fm[3] || fm[4] || '').trim();
      if (ph.length >= 2 && !focusTexts.includes(ph)) focusTexts.push(ph);
      if (focusTexts.length >= 3) break;
    }
  }
  const focusTerms = new Set();
  if (focusTexts.length) {
    for (const ph of focusTexts) {
      const tf = tokenizeQueryField(ph, useQuerySegmentation);
      for (const [term, w] of tf.weighted) {
        rawWeights.set(term, (rawWeights.get(term) || 0) + w * 2.2);
        focusTerms.add(term);
      }
    }
    if (focusTerms.size) {
      for (const [term, w] of [...rawWeights.entries()]) {
        if (!focusTerms.has(term)) rawWeights.set(term, w * 0.05);
      }
    }
  }
  // P2：查询侧实体/别名归一（ent:* 词项 + 显示名/搜索别名）
  const entityTerms = new Map();
  if (index.entities) {
    const matchedEntities = matchEntriesEntities(entries, index.entities);
    for (const { entity, weight } of matchedEntities.values()) {
      const kw = (POLICY.entities.weight[entity.kind] || 1) * weight;
      rawWeights.set(entity.term, Math.max(rawWeights.get(entity.term) || 0, kw));
      entityTerms.set(entity.term, entity);
    }
  }
  const N = index.posts.length;
  const selected = [];
  if (N > 0) {
    for (const [term, raw] of rawWeights) {
      const df = index.df.get(term) || 0;
      if (df === 0) continue;
      const ent = entityTerms.get(term) || null;
      // P2：高 df 词不再直接丢弃：按 highDfFactor 降权保留（用于覆盖度/证据/邻近），稀有词与长词保持原权重。
      const highDf = N >= 12 && df / N > POLICY.text.maxDfRatio && (term.length < 5 || (ent && ent.kind === 'tag'));
      const idf = Math.log(1 + N / (1 + df)) / Math.log(1 + N);
      const weight = raw * idf * (highDf ? POLICY.text.highDfFactor : 1);
      if (weight <= 0) continue;
      selected.push({
        term, raw, df, idf, weight, highDf,
        entity: !!ent,
        display: ent ? ent.display : term,
        search: ent ? ent.aliases : [term],
      });
    }
  }
  selected.sort((a, b) => b.weight - a.weight || (a.term < b.term ? -1 : 1));
  // 控制 query term 上限（总 32，实体词最多 maxQueryEntityTerms）
  const queryTerms = [];
  let entityCount = 0;
  for (const t of selected) {
    if (queryTerms.length >= POLICY.text.maxQueryTerms) break;
    if (t.entity) {
      if (entityCount >= POLICY.entities.maxQueryEntityTerms) continue;
      entityCount += 1;
    }
    queryTerms.push(t);
  }
  const totalWeight = queryTerms.reduce((s, t) => s + t.weight, 0);
  const phrases = [];
  const seenPhrase = new Set();
  for (const e of entries) {
    PHRASE_RE.lastIndex = 0;
    let m;
    while ((m = PHRASE_RE.exec(e.text)) !== null) {
      const phrase = (m[1] || m[2] || m[3] || m[4] || '').trim().toLowerCase();
      if (phrase.length < 2 || seenPhrase.has(phrase)) continue;
      seenPhrase.add(phrase);
      phrases.push({ text: phrase });
      if (phrases.length >= 8) break;
    }
    if (phrases.length >= 8) break;
  }
  const proximityPairs = buildProximityPairs(entries, queryTerms);
  // P2 查询概念单元（ASCII 词 / CJK 连续段）：用于低证据候选的概念覆盖闸门（只保留在 KB 中有词项的单元）。
  const unitEntries = entries.filter(e => e.name === 'query');
  const unitSource = buildQueryUnits(unitEntries.length ? unitEntries : entries);
  for (const ph of focusTexts) {
    const low = ph.toLowerCase();
    if (!unitSource.some(u => u.text === low)) unitSource.unshift({ text: low });
  }
  const units = unitSource.map(unit => ({
    text: unit.text,
    terms: queryTerms.filter(t => !t.entity && unit.text.includes(t.term)).map(t => t.term),
  })).filter(u => u.terms.length > 0).slice(0, 16);
  return { queryTerms, totalWeight, phrases, proximityPairs, units };
}

/** 查询概念单元：按空白/标点切出的 ASCII 词 + CJK 连续段（停用词/单字忽略）。 */
function buildQueryUnits(entries) {
  const units = [];
  const seen = new Set();
  const add = (text) => {
    const low = String(text || '').toLowerCase();
    if (low.length < 2 || STOP_TERMS.has(low) || seen.has(low)) return;
    seen.add(low);
    units.push({ text: low });
  };
  for (const e of entries) {
    const lower = e.lower || String(e.text).toLowerCase();
    ASCII_SEQ_RE.lastIndex = 0;
    let m;
    while ((m = ASCII_SEQ_RE.exec(lower)) !== null) {
      const tok = m[0].replace(/[._/-]+$/g, '');
      if (tok.length >= 2) add(tok);
    }
    const runs = lower.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+/g) || [];
    for (const run of runs) if (run.length >= 2) add(run);
  }
  return units;
}

/** 查询中相邻（非重叠、间隔 ≤ adjacentGap）的查询词对——用于文档内 proximity 加分。 */
function buildProximityPairs(entries, queryTerms) {
  const byTerm = new Map(queryTerms.filter(t => !t.entity).map(t => [t.term, t]));
  const pairs = new Map(); // key -> {a, b, weight}
  const maxGap = POLICY.text.proximity.adjacentGap;
  for (const e of entries) {
    const lower = e.lower || String(e.text).toLowerCase();
    const positioned = [];
    for (const [term, info] of byTerm) {
      const pos = lower.indexOf(term);
      if (pos >= 0) positioned.push({ term, pos, end: pos + term.length, weight: info.weight });
    }
    positioned.sort((a, b) => a.pos - b.pos || (a.term < b.term ? -1 : 1));
    for (let i = 0; i < positioned.length; i++) {
      const a = positioned[i];
      for (let j = i + 1; j < positioned.length; j++) {
        const b = positioned[j];
        if (b.pos < a.end) continue; // 重叠 n-gram（同一短语内部）
        if (b.pos - a.end > maxGap) break;
        const key = a.term < b.term ? a.term + '\u0000' + b.term : b.term + '\u0000' + a.term;
        const w = Math.min(a.weight, b.weight);
        if (!pairs.has(key) || w > pairs.get(key).weight) pairs.set(key, { a: a.term, b: b.term, weight: w });
      }
    }
  }
  return [...pairs.values()].sort((a, b) => b.weight - a.weight || (a.a < b.a ? -1 : 1)).slice(0, POLICY.text.proximity.maxPairs);
}

function occurrenceIndices(hay, needle, limit) {
  const out = [];
  if (!needle) return out;
  let idx = hay.indexOf(needle);
  while (idx !== -1 && out.length < limit) {
    out.push(idx);
    idx = hay.indexOf(needle, idx + 1);
  }
  return out;
}

/** 有界最小间距：a/b 在窗口 maxDist 内的最小字符间距（不重叠计），找不到返回 Infinity。 */
function minTermDistance(hay, termA, termB, maxDist) {
  if (!hay || !termA || !termB) return Infinity;
  let a = termA, b = termB;
  if (a.length < b.length) { const t = a; a = b; b = t; }
  const cap = POLICY.text.proximity.occurrenceCap;
  const ia = occurrenceIndices(hay, a, cap);
  if (!ia.length) return Infinity;
  let best = Infinity;
  for (const i of ia) {
    const from = Math.max(0, i - maxDist - b.length);
    let j = hay.indexOf(b, from);
    let tries = 0;
    while (j !== -1 && j <= i + maxDist && tries < cap * 2) {
      tries += 1;
      let d;
      if (j >= i + a.length) d = j - (i + a.length);
      else if (i >= j + b.length) d = i - (j + b.length);
      else d = 0; // 重叠（不同长度词）
      if (d < best) best = d;
      if (best === 0) return 0;
      j = hay.indexOf(b, j + 1);
    }
  }
  return best;
}

/**
 * P2 文本证据门：
 * - 强词（稀有长词/实体词）直接通过；
 * - 否则要求 ≥2 个匹配词且至少 1 个稀有词，并且满足概念覆盖之一：
 *   a) 查询概念单元全部命中（含高 df 词的概念不会被漏）；或
 *   b) 某一个概念单元内有 ≥2 个匹配词（短语/复合概念命中，如"评论唤醒"）。
 * 这样保留高 df 词带来的召回（如"评论 唤醒"），又避免"高 df 词 + 单个稀有词"跨概念偶发共现的噪音。
 */
function hasTextEvidence(ti) {
  if (!ti) return false;
  if (ti.hasStrongTerm) return true;
  if (ti.matchedCount < 2 || ti.sigMatched < 1) return false;
  if (!ti.unitCount) return ti.sigMatched >= 2;
  if (ti.unitCount === 1 && !ti.hasStrongTerm && ti.matchedCount < 3) return false;
  if (ti.matchedUnitCount >= ti.unitCount) return true;
  if (ti.unitMultiMatched === true) return true;
  // 口语长 query：别名/词级扩展会补充单元外证据；只要覆盖绝大多数单元且命中词足够多，仍视为有证据。
  return ti.matchedUnitCount >= Math.max(1, ti.unitCount - 1) && ti.matchedCount >= 4 && ti.sigMatched >= 1;
}

function computeTextScores(index, qf, clock) {
  const out = new Map();
  const terms = qf.queryTerms;
  const totalQ = qf.totalWeight;
  const { k1, b } = POLICY.text.bm25;
  const maxField = POLICY.maxFieldWeight;
  for (const post of index.posts) {
    clock.check('score');
    let weighted = 0;
    let sigMatched = 0;
    let contentSigMatched = 0;
    let hasStrongTerm = false;
    let matchedCount = 0;
    const fieldScores = { title: 0, tags: 0, summary: 0, current: 0, query: 0 };
    const matched = [];
    let titleWeight = 0;
    for (const t of terms) {
      let fieldSum = 0;
      let any = false;
      for (const f of FIELD_NAMES) {
        const tf = post.fieldTf[f].get(t.term) || 0;
        if (tf > 0) {
          any = true;
          const avg = index.avgFieldLen[f] || 1;
          const dl = Math.max(1, post.fieldLen[f]);
          // BM25 tf 饱和；归一到“tf=1 且字段长度≈均值”为 1（长字段/长 current 衰减，重复出现饱和）。
          const bm = (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (dl / avg)));
          const normSat = Math.min(1, bm);
          fieldSum += POLICY.fields[f] * normSat;
          fieldScores[f] += t.weight * Math.min(1, (POLICY.fields[f] * normSat) / maxField);
          if (f === 'title') titleWeight += t.weight * normSat;
        }
      }
      if (any) {
        weighted += t.weight * Math.min(1, fieldSum / maxField);
        matched.push(t);
        matchedCount += 1;
        if (t.idf >= POLICY.text.sigIdf) sigMatched += 1;
        if (t.idf >= POLICY.text.sigIdf && !LOW_INFO_TERMS.has(t.term) && !isNoisyCjkTerm(t.term)) contentSigMatched += 1;
        if (t.idf >= POLICY.text.strongIdf && (t.term.length >= 4 || /[a-z0-9]/.test(t.term))) hasStrongTerm = true;
      }
    }
    const coverage = totalQ > 0 ? weighted / totalQ : 0;
    let text = coverage;
    if (totalQ > 0) for (const f of FIELD_NAMES) fieldScores[f] = fieldScores[f] / totalQ;
    // 标题命中加权：query 权重中命中标题的比例
    const titleCov = totalQ > 0 ? titleWeight / totalQ : 0;
    text += POLICY.text.titleBonus * Math.min(1, titleCov);

    // 引号短语 bonus
    let phraseBonus = 0;
    let phraseMatched = 0;
    for (const ph of qf.phrases) {
      let best = 0;
      for (const f of FIELD_NAMES) {
        if (post.fieldLower[f].includes(ph.text)) best = Math.max(best, POLICY.fields[f]);
      }
      if (best > 0) { phraseBonus += POLICY.text.phraseBonus * (best / maxField); phraseMatched += 1; }
    }
    text += Math.min(POLICY.text.phraseBonusMax, phraseBonus);

    // 查询词 proximity bonus（仅当两词都匹配；窗口内最小间距；取最佳字段）
    let proximityBonus = 0;
    let proximityMatched = 0;
    if (matchedCount > 0 && qf.proximityPairs.length > 0) {
      const matchedSet = new Set(matched.map(t => t.term));
      for (const pair of qf.proximityPairs) {
        if (!matchedSet.has(pair.a) || !matchedSet.has(pair.b)) continue;
        let bestFactor = 0;
        for (const f of FIELD_NAMES) {
          if (!post.fieldTf[f].has(pair.a) || !post.fieldTf[f].has(pair.b)) continue;
          const dist = minTermDistance(post.fieldLower[f], pair.a, pair.b, POLICY.text.proximity.maxDist);
          if (dist <= POLICY.text.proximity.maxDist) {
            const factor = (POLICY.fields[f] / maxField) * (1 - (dist / (POLICY.text.proximity.maxDist + 1)) * 0.5);
            if (factor > bestFactor) bestFactor = factor;
          }
        }
        if (bestFactor > 0) {
          proximityBonus += POLICY.text.proximity.bonus * bestFactor;
          proximityMatched += 1;
        }
      }
    }
    text += Math.min(POLICY.text.proximity.maxBonus, proximityBonus);
    text = Math.min(POLICY.text.maxText, text);

    // 概念单元覆盖（低证据闸门用）：单元全部命中，或某单元内有 ≥2 个匹配词
    let matchedUnitCount = 0;
    let unitMultiMatched = false;
    if (qf.units && qf.units.length > 0 && matchedCount > 0) {
      const matchedSet = new Set(matched.map(t => t.term));
      for (const u of qf.units) {
        let n = 0;
        for (const term of u.terms) if (matchedSet.has(term)) n += 1;
        if (n > 0) {
          matchedUnitCount += 1;
          if (n >= 2) unitMultiMatched = true;
        }
      }
    }

    matched.sort((a, b2) => b2.weight - a.weight || (a.term < b2.term ? -1 : 1));
    out.set(post.id, {
      text,
      coverage,
      titleCov,
      fieldScores,
      matched: matched.slice(0, 16),
      sigMatched,
      contentSigMatched,
      hasStrongTerm,
      matchedCount,
      proximityMatched,
      phraseMatched,
      unitCount: qf.units ? qf.units.length : 0,
      matchedUnitCount,
      unitMultiMatched,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 种子 / 结构先验
// ---------------------------------------------------------------------------

function tagRarity(count, N) {
  if (!N || !count) return 0;
  return Math.log(1 + N / (1 + count)) / Math.log(1 + N);
}

function docRarity(count, N) {
  return tagRarity(count, N);
}

function seedLabel(seed, context) {
  if (seed.id === context.post_id) return '绑定帖 ' + seed.id;
  if (seed.kinds.has('knownUpdated')) return '已加载来源 ' + seed.id + '（已更新）';
  if (seed.kinds.has('known')) return '已加载来源 ' + seed.id;
  if (seed.kinds.has('ref')) return '上下文引用 ' + seed.id;
  return '提及帖 ' + seed.id;
}

function buildSeeds(context, anchors, index) {
  const postSeeds = new Map(); // id -> {id, weight, kinds:Set, anchor?}
  const addPostSeed = (id, weight, kind, anchor) => {
    if (!index.byId.has(id)) return;
    let s = postSeeds.get(id);
    if (!s) { s = { id, weight: 0, kinds: new Set(), anchor: null }; postSeeds.set(id, s); }
    if (weight > s.weight) { s.weight = weight; s.kind = kind; }
    s.kinds.add(kind);
    if (anchor && !s.anchor) s.anchor = anchor;
  };
  for (const [id, a] of anchors.posts) addPostSeed(id, Math.max(0.85, a.weight), a.via.has('ref') ? 'ref' : 'mention', a.anchor);
  if (context.post_id) addPostSeed(context.post_id, POLICY.struct.self.binding, 'binding');
  for (const ks of context.known_sources) {
    const post = index.byId.get(ks.post_id);
    if (!post) continue;
    if (ks.revision && ks.revision !== post.revision) addPostSeed(ks.post_id, POLICY.struct.self.knownUpdated, 'knownUpdated');
    else addPostSeed(ks.post_id, POLICY.struct.self.known, 'known');
  }
  const tagSeeds = new Map(); // tag -> {tag, weight, kind}
  for (const [tag, a] of anchors.tags) tagSeeds.set(tag, { tag, weight: a.weight, kind: 'mention' });
  for (const tag of context.tags) {
    if (!index.tagIndex.has(tag)) continue;
    if (!tagSeeds.has(tag)) tagSeeds.set(tag, { tag, weight: POLICY.struct.tagSeed.filterWeight, kind: 'filter' });
  }
  const docSeeds = new Map();
  for (const [doc, a] of anchors.docs) {
    if (index.docIndex.has(doc)) docSeeds.set(doc, { doc, weight: a.weight, kind: 'mention' });
  }
  return { posts: postSeeds, tags: tagSeeds, docs: docSeeds };
}

function applyStructuralPrior(index, context, seeds, textInfo, clock) {
  const priorMap = new Map(); // id -> {sum, p1Sum, graphSum, signals:[]}
  const add = (id, weight, signal) => {
    if (!index.byId.has(id) || !(weight > 0)) return;
    let e = priorMap.get(id);
    if (!e) { e = { sum: 0, p1Sum: 0, graphSum: 0, signals: [] }; priorMap.set(id, e); }
    e.sum = Math.min(1, e.sum + weight);
    e.p1Sum += weight;
    if (signal && signal.text && !e.signals.some(s => s.text === signal.text)) e.signals.push(signal);
  };
  const N = index.posts.length;

  function expandTag(tag, factor, sourceLabel, soft, isSeedTag) {
    const info = index.tagIndex.get(tag);
    if (!info) return;
    const rarity = tagRarity(info.size, N);
    const f = POLICY.struct.rarityFloor + (1 - POLICY.struct.rarityFloor) * rarity;
    for (const pid of info) {
      const cand = index.byId.get(pid);
      if (!cand) continue;
      if (soft) {
        add(pid, POLICY.struct.soft.sameTag * f, { weight: POLICY.struct.soft.sameTag * f, type: 'soft', text: '同 tag「' + tag + '」（由 ' + sourceLabel + ' 展开）' });
        continue;
      }
      if (isSeedTag) {
        if (cand.entry) add(pid, POLICY.struct.tagSeed.entry * f, { weight: POLICY.struct.tagSeed.entry * f, type: 'tag', text: 'tag「' + tag + '」的 entry 帖' });
        else if (cand.pinned) add(pid, POLICY.struct.tagSeed.pinned * f, { weight: POLICY.struct.tagSeed.pinned * f, type: 'tag', text: 'tag「' + tag + '」的置顶帖' });
        else if (cand.inEdges.length >= POLICY.struct.hubMinInbound) add(pid, POLICY.struct.tagSeed.hub * f, { weight: POLICY.struct.tagSeed.hub * f, type: 'tag', text: '同 tag「' + tag + '」的 hub 帖' });
        else add(pid, POLICY.struct.tagSeed.sameTag * f, { weight: POLICY.struct.tagSeed.sameTag * f, type: 'tag', text: '同 tag「' + tag + '」' });
      } else {
        if (cand.entry) add(pid, POLICY.struct.edge.tagEntry * f, { weight: POLICY.struct.edge.tagEntry * f, type: 'struct', text: 'tag「' + tag + '」的 entry 帖' });
        else if (cand.pinned) add(pid, POLICY.struct.edge.tagPinned * f, { weight: POLICY.struct.edge.tagPinned * f, type: 'struct', text: 'tag「' + tag + '」的置顶帖' });
        else if (cand.inEdges.length >= POLICY.struct.hubMinInbound) add(pid, POLICY.struct.edge.tagHub * f, { weight: POLICY.struct.edge.tagHub * f, type: 'struct', text: '同 tag「' + tag + '」的 hub 帖' });
        else add(pid, POLICY.struct.edge.sameTag * f, { weight: POLICY.struct.edge.sameTag * f, type: 'struct', text: '同 tag「' + tag + '」' });
      }
    }
  }

  // 显式帖子种子 + 软种子
  for (const seed of seeds.posts.values()) {
    const post = index.byId.get(seed.id);
    if (!post) continue;
    clock.check('expand');
    const soft = seed.kinds.size === 1 && seed.kinds.has('soft');
    const label = soft ? '高置信命中帖 ' + seed.id : seedLabel(seed, context);
    if (!soft) {
      const selfText = seed.kinds.has('binding') || seed.id === context.post_id ? '绑定帖 ' + seed.id
        : seed.kinds.has('knownUpdated') ? '已加载来源已更新（旧 revision 与当前不一致）'
          : seed.kinds.has('known') ? '已加载来源 ' + seed.id
            : seed.kinds.has('ref') ? '上下文引用 ' + seed.id + (seed.anchor ? '#' + seed.anchor : '')
              : '上下文提及 ' + seed.id;
      add(seed.id, seed.weight, { weight: seed.weight, type: 'self', text: selfText, anchor: seed.anchor || null, anchorPost: seed.anchor ? seed.id : null });
    }
    // 出向
    for (const e of post.outEdges) {
      const strong = e.via === 'depends_on';
      const weight = soft ? POLICY.struct.soft.outbound : (strong ? POLICY.struct.edge.outboundDeps : POLICY.struct.edge.outboundInline);
      const text = soft
        ? '由' + label + ' 的' + (strong ? ' depends_on ' : '正文') + '引用展开'
        : label + (strong ? ' 的 depends_on 引用' : ' 的正文引用');
      add(e.to, weight, { weight, type: soft ? 'soft' : 'struct', text, anchor: e.anchor || null, anchorPost: e.anchor ? e.to : null, from: seed.id });
    }
    // 入向（候选引用了种子）
    for (const e of post.inEdges) {
      const weight = soft ? POLICY.struct.soft.inbound : POLICY.struct.edge.inbound;
      const text = soft ? '由' + label + ' 的入向引用展开' : '引用了 ' + label;
      add(e.from, weight, { weight, type: soft ? 'soft' : 'struct', text, from: seed.id });
    }
    // 共享 doc
    for (const d of post.docRefs) {
      const info = index.docIndex.get(d.doc);
      if (!info) continue;
      const rarity = docRarity(info.count, N);
      const factor = POLICY.struct.rarityFloor + (1 - POLICY.struct.rarityFloor) * rarity;
      const base = soft ? POLICY.struct.soft.doc : POLICY.struct.edge.doc;
      const weight = base * factor;
      for (const pid of info.posts) {
        if (pid === seed.id) continue;
        add(pid, weight, { weight, type: soft ? 'soft' : 'struct', text: soft ? '由' + label + ' 的共享文档 ' + d.doc + ' 展开' : '与' + label + ' 共享文档 ' + d.doc, from: seed.id, doc: d.doc });
      }
    }
    // 同 tag（软种子只给很弱的同 tag）
    for (const tag of post.tags) expandTag(tag, 1, label, soft, false);
  }

  // tag 种子
  for (const seed of seeds.tags.values()) {
    clock.check('expand');
    expandTag(seed.tag, 1, '上下文提及 tag「' + seed.tag + '」', false, true);
  }

  // doc 种子
  for (const seed of seeds.docs.values()) {
    const info = index.docIndex.get(seed.doc);
    if (!info) continue;
    const rarity = docRarity(info.count, N);
    const factor = POLICY.struct.rarityFloor + (1 - POLICY.struct.rarityFloor) * rarity;
    const weight = POLICY.struct.docSeed.ref * factor * (seed.weight || 1);
    for (const pid of info.posts) {
      add(pid, weight, { weight, type: 'doc', text: '上下文提及文档 ' + seed.doc, doc: seed.doc });
    }
  }

  // 软种子：取高置信文本命中（跳过已是显式种子的帖）。
  // P2 校准：近并列 Top-1/Top-2 不再直接放弃扩展（长上下文取相对阈值内的 top-1/top-2）；
  // 短上下文（6–11 字符）仅在强证据且 top-1 明确领先时启用 top-1，避免短/泛 query 放大噪音。
  const softCfg = POLICY.struct.softSeed;
  const softMinText = context.post_id ? softCfg.minText : Math.min(softCfg.minText, 0.30);
  const contextChars = (context.goal || '').length + (context.query || '').length + (context.state_summary || '').length
    + (context.observations || []).reduce((n, x) => n + (x || '').length, 0);
  const shortContext = contextChars >= softCfg.shortContextMinChars && contextChars < softCfg.minContextChars;
  const softCandidates = [];
  if (contextChars >= softCfg.shortContextMinChars) {
    const minText = shortContext ? softCfg.shortMinText : softMinText;
    for (const post of index.posts) {
      if (seeds.posts.has(post.id)) continue;
      const ti = textInfo.get(post.id);
      if (!ti || ti.text < minText) continue;
      if (!hasTextEvidence(ti)) continue;
      if (context.post_id) { if (!(ti.sigMatched >= 2 || ti.hasStrongTerm)) continue; }
      else if (!(ti.contentSigMatched >= 2 || ti.hasStrongTerm)) continue;
      softCandidates.push({ id: post.id, text: ti.text });
    }
  }
  softCandidates.sort((a, b) => b.text - a.text || (a.id < b.id ? -1 : 1));
  let softSeeds = [];
  if (softCandidates.length > 0) {
    const top = softCandidates[0];
    if (shortContext) {
      const second = softCandidates[1];
      if (!second || top.text >= second.text * softCfg.shortDominance) softSeeds = [top];
    } else {
      const floor = Math.max(softMinText, top.text * softCfg.relative);
      softSeeds = softCandidates.filter(c => c.text >= floor).slice(0, softCfg.max);
    }
  }
  const softIds = new Set(softSeeds.map(s => s.id));
  for (const s of softSeeds) {
    const seed = { id: s.id, weight: 0.6, kinds: new Set(['soft']), anchor: null };
    seeds.posts.set(s.id, seed);
  }
  // 对软种子做展开（只展开一次，前面循环未包含它们）
  for (const s of softSeeds) {
    const post = index.byId.get(s.id);
    if (!post) continue;
    const label = '高置信命中帖 ' + s.id;
    add(s.id, POLICY.struct.softSeed.selfPrior, { weight: POLICY.struct.softSeed.selfPrior, type: 'soft', text: '' });
    for (const e of post.outEdges) {
      const strong = e.via === 'depends_on';
      const weight = POLICY.struct.soft.outbound;
      add(e.to, weight, { weight, type: 'soft', text: '由' + label + ' 的' + (strong ? ' depends_on ' : '正文') + '引用展开', anchor: e.anchor || null, anchorPost: e.anchor ? e.to : null, from: s.id });
    }
    for (const e of post.inEdges) {
      add(e.from, POLICY.struct.soft.inbound, { weight: POLICY.struct.soft.inbound, type: 'soft', text: '由' + label + ' 的入向引用展开', from: s.id });
    }
    for (const d of post.docRefs) {
      const info = index.docIndex.get(d.doc);
      if (!info) continue;
      const rarity = docRarity(info.count, N);
      const factor = POLICY.struct.rarityFloor + (1 - POLICY.struct.rarityFloor) * rarity;
      const weight = POLICY.struct.soft.doc * factor;
      for (const pid of info.posts) {
        if (pid === s.id) continue;
        add(pid, weight, { weight, type: 'soft', text: '由' + label + ' 的共享文档 ' + d.doc + ' 展开', from: s.id, doc: d.doc });
      }
    }
    for (const tag of post.tags) {
      const info = index.tagIndex.get(tag);
      if (!info) continue;
      const rarity = tagRarity(info.size, N);
      const factor = POLICY.struct.rarityFloor + (1 - POLICY.struct.rarityFloor) * rarity;
      for (const pid of info) {
        if (pid === s.id) continue;
        add(pid, POLICY.struct.soft.sameTag * factor, { weight: POLICY.struct.soft.sameTag * factor, type: 'soft', text: '同 tag「' + tag + '」（由 ' + label + ' 展开）', from: s.id });
      }
    }
  }

  return { priorMap, softSeedIds: softIds };
}

// ---------------------------------------------------------------------------
// P2 图召回：有界 2-hop/PPR + 共引/共同引用 + tag 共现 + hub/authority 加权
// ---------------------------------------------------------------------------

function isGraphSignal(signal) {
  return !!signal && (signal.type === 'graph' || signal.type === 'tagco');
}

function addGraphPrior(priorMap, index, id, weight, signal) {
  if (!index.byId.has(id) || !(weight > 0)) return;
  let e = priorMap.get(id);
  if (!e) { e = { sum: 0, p1Sum: 0, graphSum: 0, signals: [] }; priorMap.set(id, e); }
  e.sum = Math.min(1, e.sum + weight);
  e.graphSum = (e.graphSum || 0) + weight;
  if (signal && signal.text && !e.signals.some(s => s.text === signal.text)) e.signals.push(signal);
}

function isSoftSeed(seed) {
  return seed.kinds.size === 1 && seed.kinds.has('soft');
}

function seedCoarseLabel(seed, context) {
  if (isSoftSeed(seed)) return '高置信命中帖 ' + seed.id;
  return seedLabel(seed, context);
}

/** 构造种子周边有界子图（post↔post 引用/被引、post↔doc）；BFS 最多 maxHops 跳，节点/边/出度均有硬上限。 */
function buildGraphAdjacency(index, seedIds, clock) {
  const cfg = POLICY.graph;
  const adj = new Map();
  const dist = new Map();
  const queue = [];
  let edgeCount = 0;
  const ensure = (node) => { if (!adj.has(node)) adj.set(node, new Map()); };
  const addEdge = (u, v, w) => {
    if (!(w > 0) || u === v) return;
    ensure(u); ensure(v);
    const m = adj.get(u);
    if (!m.has(v)) {
      if (edgeCount >= cfg.maxEdges) return;
      edgeCount += 1;
    }
    if (!m.has(v) || w > m.get(v)) m.set(v, w);
  };
  const neighborsOfPost = (post) => {
    const seen = new Map();
    const push = (node, w) => {
      if (node === post.id) return;
      const cur = seen.get(node);
      if (cur === undefined || w > cur) seen.set(node, w);
    };
    for (const e of [...post.outEdges].sort((a, b) => (a.to < b.to ? -1 : 1))) {
      if (index.byId.has(e.to)) push(e.to, e.via === 'depends_on' ? cfg.ppr.outWeight : cfg.ppr.inlineWeight);
    }
    for (const e of [...post.inEdges].sort((a, b) => (a.from < b.from ? -1 : 1))) {
      if (index.byId.has(e.from)) push(e.from, cfg.ppr.inWeight);
    }
    for (const d of [...post.docRefs].sort((a, b) => (a.doc < b.doc ? -1 : 1))) {
      if (index.docIndex.has(d.doc)) push('doc:' + d.doc, cfg.ppr.docWeight);
    }
    return [...seen.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).slice(0, cfg.maxOutPerNode);
  };
  const neighborsOfDoc = (node) => {
    const doc = node.slice(4);
    const info = index.docIndex.get(doc);
    if (!info) return [];
    return [...info.posts].sort().slice(0, cfg.maxOutPerNode).map(pid => [pid, cfg.ppr.docWeight]);
  };
  const expand = (u) => {
    const src = u.startsWith('doc:') ? neighborsOfDoc(u) : (index.byId.has(u) ? neighborsOfPost(index.byId.get(u)) : []);
    return src;
  };
  for (const sid of [...seedIds].sort()) {
    if (!index.byId.has(sid)) continue;
    if (!dist.has(sid)) { dist.set(sid, 0); queue.push(sid); }
  }
  let frontier = queue.slice();
  for (let hop = 1; hop <= cfg.maxHops && frontier.length > 0; hop++) {
    const nextFrontier = [];
    for (const u of frontier) {
      clock.check('graph');
      for (const [v, w] of expand(u)) {
        if (dist.has(v)) {
          // 已访问节点（种子/同层/下一层）之间的边都保留，避免多父节点的 hop-2 只记录首条入边。
          addEdge(u, v, w);
          continue;
        }
        if (dist.size >= cfg.maxNodes) continue;
        dist.set(v, hop);
        nextFrontier.push(v);
        addEdge(u, v, w);
      }
    }
    frontier = nextFrontier;
  }
  return { adj, dist, nodeCount: dist.size, edgeCount };
}

/**
 * P2 图先验：在 P1 1-hop 先验之上叠加有界 2-hop/PPR 扩散、共引/共同引用、tag 共现。
 * 图信号 type ∈ {graph, tagco}，在排序阶段单独 cap 到 graph.maxPrior 且不能单独触发 strong 结构通道；
 * 因此扩展候选必须过文本/证据闸门（避免 hub/同 tag 放大噪音）。
 */
function applyGraphPrior(index, context, seeds, priorMap, clock) {
  const cfg = POLICY.graph;
  const N = index.posts.length;
  const authorityFactor = (id) => 1 + cfg.authority.boost * ((index.authority && index.authority.get(id)) || 0);
  const explicitSeeds = [...seeds.posts.values()]
    .filter(s => !isSoftSeed(s) && index.byId.has(s.id))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const softSeeds = [...seeds.posts.values()]
    .filter(s => isSoftSeed(s) && index.byId.has(s.id))
    .sort((a, b) => (a.id < b.id ? -1 : 1));

  // --- 1) 有界 2-hop / 个性化 PageRank（2 次迭代；restart=种子） ---
  const seedWeight = new Map();
  for (const seed of seeds.posts.values()) {
    if (!index.byId.has(seed.id)) continue;
    const w = isSoftSeed(seed) ? POLICY.struct.softSeed.restart : Math.max(0.5, Math.min(1, seed.weight || 1));
    seedWeight.set(seed.id, Math.max(seedWeight.get(seed.id) || 0, w));
  }
  const graphSeedIds = [...seedWeight.keys()].sort();
  const { adj, dist, nodeCount } = buildGraphAdjacency(index, graphSeedIds, clock);
  const totalSeedW = [...seedWeight.values()].reduce((s, x) => s + x, 0);
  const restart = new Map();
  if (totalSeedW > 0) for (const [id, w] of seedWeight) restart.set(id, w / totalSeedW);
  const damping = cfg.damping;
  let cur = new Map(restart);
  let pred = new Map();
  const nodeList = [...dist.keys()].sort();
  for (let it = 0; it < cfg.maxIterations; it++) {
    clock.check('graph');
    const next = new Map();
    for (const sid of graphSeedIds) next.set(sid, (1 - damping) * (restart.get(sid) || 0));
    const last = new Map();
    const lastPred = new Map();
    for (const u of nodeList) {
      const su = cur.get(u) || 0;
      if (!su) continue;
      const nb = adj.get(u);
      if (!nb || nb.size === 0) continue;
      let outSum = 0;
      for (const w of nb.values()) outSum += w;
      if (!(outSum > 0)) continue;
      for (const [v, w] of [...nb.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
        const c = damping * su * (w / outSum);
        if (!(c > 0)) continue;
        next.set(v, (next.get(v) || 0) + c);
        if (c > (last.get(v) || 0)) { last.set(v, c); lastPred.set(v, u); }
      }
    }
    for (const [v, u] of lastPred) pred.set(v, u);
    cur = next;
  }
  const seedSet = new Set(graphSeedIds);
  for (const id of nodeList) {
    if (!index.byId.has(id) || seedSet.has(id)) continue;
    const d = dist.get(id);
    if (d === undefined || d < 2) continue;
    const raw = cur.get(id) || 0;
    let w = Math.min(cfg.ppr.cap, cfg.ppr.scale * raw);
    if (w < cfg.minSignal) continue;
    w = Math.min(cfg.ppr.cap, w * authorityFactor(id));
    if (w < cfg.minSignal) continue;
    const p = pred.get(id);
    const via = p ? (p.startsWith('doc:') ? p.slice(4) : p) : null;
    addGraphPrior(priorMap, index, id, w, {
      weight: w, type: 'graph', graphKind: 'ppr',
      text: '结构图 2-hop 扩散（PPR' + (via ? '，经 ' + via : '') + '）',
      from: via,
    });
  }

  // --- 2) 共引（与种子同被某帖引用） ---
  for (const seed of explicitSeeds) {
    const seedPost = index.byId.get(seed.id);
    const label = seedLabel(seed, context);
    const citing = seedPost.inEdges.map(e => e.from).filter(id => index.byId.has(id)).sort();
    let used = 0;
    for (const x of citing) {
      if (used >= cfg.coCitation.maxCiting) break;
      const xp = index.byId.get(x);
      const outs = xp.outEdges.slice().sort((a, b) => (a.to < b.to ? -1 : 1));
      if (outs.length < 2) continue;
      used += 1;
      const discount = 1 / (1 + Math.log(1 + outs.length));
      for (const e of outs) {
        if (e.to === seed.id) continue;
        const t = index.byId.get(e.to);
        if (!t) continue;
        const w = Math.min(cfg.coCitation.cap, cfg.coCitation.base * discount * authorityFactor(t.id));
        if (w < cfg.minSignal) continue;
        addGraphPrior(priorMap, index, t.id, w, {
          weight: w, type: 'graph', graphKind: 'coCitation',
          text: '与' + label + ' 同被 ' + x + ' 引用（共引）',
          from: x, seed: seed.id,
        });
      }
    }
  }

  // --- 3) 共同引用（书目光耦合：种子与候选引用同一 post；共享 doc 已由 P1 处理） ---
  for (const seed of explicitSeeds) {
    const seedPost = index.byId.get(seed.id);
    const label = seedLabel(seed, context);
    const seedDeg = Math.max(1, seedPost.outEdges.length + seedPost.docRefs.length);
    const discount = 1 / (1 + Math.log(1 + seedDeg));
    let used = 0;
    for (const e of seedPost.outEdges.slice().sort((a, b) => (a.to < b.to ? -1 : 1))) {
      if (used >= cfg.sharedRef.maxRefs) break;
      const refs = index.refTargets.get(e.to) || [];
      if (refs.length < 2) continue;
      used += 1;
      const rarity = tagRarity(refs.length, N);
      const factor = POLICY.struct.rarityFloor + (1 - POLICY.struct.rarityFloor) * rarity;
      for (const tid of refs) {
        if (tid === seed.id) continue;
        const t = index.byId.get(tid);
        if (!t) continue;
        const w = Math.min(cfg.sharedRef.cap, cfg.sharedRef.base * factor * discount * authorityFactor(tid));
        if (w < cfg.minSignal) continue;
        addGraphPrior(priorMap, index, tid, w, {
          weight: w, type: 'graph', graphKind: 'sharedRef',
          text: '与' + label + ' 共同引用 ' + e.to,
          from: e.to, seed: seed.id,
        });
      }
    }
  }

  // --- 4) tag 共现：多 tag 重叠 + 共现 tag 扩散（仅向小众共现 tag 扩散，避免 hub tag 放大） ---
  const tagCfg = cfg.tagCooc;
  const expandCoTags = (seedTags, seedId, factor) => {
    const own = new Set(seedTags);
    for (const tag of [...new Set(seedTags)].sort()) {
      const coMap = index.tagCooc.get(tag);
      if (!coMap) continue;
      const countT = index.tagVocab.get(tag) || 0;
      const cands = [];
      for (const [u, cooc] of coMap) {
        if (own.has(u) || cooc < tagCfg.minCooc) continue;
        const countU = index.tagVocab.get(u) || 0;
        if (!countU || countU > tagCfg.coTagMaxPosts) continue;
        const ratio = cooc / Math.max(1, Math.min(countT, countU));
        if (ratio < tagCfg.minRatio) continue;
        cands.push({ tag: u, cooc, ratio });
      }
      cands.sort((a, b) => b.cooc - a.cooc || b.ratio - a.ratio || (a.tag < b.tag ? -1 : 1));
      for (const c of cands.slice(0, tagCfg.maxCoTags)) {
        const info = index.tagIndex.get(c.tag);
        if (!info) continue;
        const f = POLICY.struct.rarityFloor + (1 - POLICY.struct.rarityFloor) * tagRarity(c.cooc, N);
        const w = Math.min(cfg.maxPrior, tagCfg.coocBase * f * Math.min(1, c.ratio * 2) * factor);
        if (w < cfg.minSignal) continue;
        for (const pid of [...info].sort()) {
          if (pid === seedId) continue;
          addGraphPrior(priorMap, index, pid, w, {
            weight: w, type: 'tagco', graphKind: 'tagCooc',
            text: 'tag「' + tag + '」与「' + c.tag + '」共现（' + c.cooc + ' 帖）',
            from: tag, seed: seedId,
          });
        }
      }
    }
  };
  for (const seed of explicitSeeds) {
    const seedPost = index.byId.get(seed.id);
    if (seedPost.tags.length >= 2) {
      const seedTags = new Set(seedPost.tags);
      for (const t of index.posts) {
        if (t.id === seed.id || t.tags.length < 2) continue;
        const shared = t.tags.filter(x => seedTags.has(x));
        if (shared.length < 2) continue;
        let raritySum = 0;
        for (const x of shared) raritySum += tagRarity(index.tagVocab.get(x) || 0, N);
        const factor = 0.6 + 0.4 * (raritySum / shared.length);
        const w = Math.min(cfg.maxPrior, tagCfg.multiBase * factor);
        if (w < cfg.minSignal) continue;
        addGraphPrior(priorMap, index, t.id, w, {
          weight: w, type: 'tagco', graphKind: 'tagMulti',
          text: '与' + seedLabel(seed, context) + ' 共享 ' + shared.length + ' 个 tag：' + shared.sort().join('、'),
          seed: seed.id,
        });
      }
    }
    expandCoTags(seedPost.tags, seed.id, 1);
  }
  for (const seed of softSeeds) {
    const seedPost = index.byId.get(seed.id);
    expandCoTags(seedPost.tags, seed.id, tagCfg.softFactor);
  }
  for (const seed of [...seeds.tags.values()].sort((a, b) => (a.tag < b.tag ? -1 : 1))) {
    const tag = seed.tag;
    if (!index.tagIndex.has(tag)) continue;
    expandCoTags([tag], null, 1);
  }

  return { graphSeeds: graphSeedIds.length, nodeCount, pprSeed: graphSeedIds, priorMap };
}

// ---------------------------------------------------------------------------
// 线索生成
// ---------------------------------------------------------------------------

function extractWindow(text, pos) {
  const raw = String(text ?? '');
  if (!raw.trim()) return '';
  const maxChars = POLICY.excerpt.maxChars;
  if (raw.length <= maxChars) return collapseWhitespace(raw);
  let start = Math.max(0, pos - 40);
  for (let i = pos - 1; i >= start; i--) {
    if ('。！？!?.\n；;'.includes(raw[i])) { start = i + 1; break; }
  }
  let end = Math.min(raw.length, start + maxChars);
  for (let i = end; i < Math.min(raw.length, end + 80); i++) {
    if ('。！？!?.\n；;'.includes(raw[i])) { end = i + 1; break; }
  }
  if (end - start < POLICY.excerpt.minChars && start > 0) {
    start = Math.max(0, end - Math.max(POLICY.excerpt.minChars, maxChars));
  }
  let out = collapseWhitespace(raw.slice(start, end));
  if (start > 0) out = '…' + out;
  if (end < raw.length) out = out + '…';
  return out;
}

/** 摘录窗口内的加权命中覆盖：不同 matched term 的 query 权重之和 + 短语小幅加分（确定性）。 */
function excerptCoverageScore(excerptLower, matched, phrases) {
  let score = 0;
  for (const t of matched) {
    for (const s of (t.search || [t.term])) {
      if (s && excerptLower.includes(s)) { score += (t.weight || 0) + 1e-6; break; }
    }
  }
  for (const ph of (phrases || [])) {
    if (ph && ph.text && excerptLower.includes(ph.text)) score += POLICY.excerpt.phraseCoverage;
  }
  return score;
}

/** 候选窗口锚点：0 + 命中词/短语在字段内的出现位置（每个 search 最多 anchorOccurrences 次，总量有界）。 */
function excerptAnchorPositions(lower, matched, phrases) {
  const positions = new Set([0]);
  const maxOcc = POLICY.excerpt.anchorOccurrences;
  const add = (needle) => {
    if (!needle) return;
    let idx = lower.indexOf(needle);
    let n = 0;
    while (idx !== -1 && n < maxOcc) {
      positions.add(idx);
      idx = lower.indexOf(needle, idx + 1);
      n += 1;
    }
  };
  for (const t of matched) for (const s of (t.search || [t.term])) add(s);
  for (const ph of (phrases || [])) add(ph.text);
  return [...positions].sort((a, b) => a - b).slice(0, POLICY.excerpt.maxAnchorCandidates);
}

/** 单字段最佳窗口：按加权命中覆盖取最大；并列保留最早锚点（positions 升序 + 严格大于）。 */
function bestFieldExcerpt(raw, matched, phrases) {
  const lower = raw.toLowerCase();
  const positions = excerptAnchorPositions(lower, matched, phrases);
  let bestPos = positions.length ? positions[0] : 0;
  let bestExcerpt = extractWindow(raw, bestPos);
  let bestCov = excerptCoverageScore(bestExcerpt.toLowerCase(), matched, phrases);
  for (const pos of positions) {
    if (pos === bestPos) continue;
    const excerpt = extractWindow(raw, pos);
    const cov = excerptCoverageScore(excerpt.toLowerCase(), matched, phrases);
    if (cov > bestCov + 1e-9) {
      bestPos = pos;
      bestExcerpt = excerpt;
      bestCov = cov;
    }
  }
  return { excerpt: bestExcerpt, coverage: bestCov };
}

function pickExcerpt(post, textInfo, qf) {
  const matched = textInfo.matched || [];
  const phrases = qf.phrases || [];
  // P1 字段先验：无文本覆盖时沿用原逻辑（current/summary/query 最高 fieldScore，再回退 summary→current→query→title）
  let fallbackField = null;
  let bestFieldScore = 0;
  for (const f of ['current', 'summary', 'query']) {
    if (!post.fields[f]) continue;
    const score = textInfo.fieldScores[f] || 0;
    if (score > bestFieldScore) { bestFieldScore = score; fallbackField = f; }
  }
  if (!fallbackField) fallbackField = ['summary', 'current', 'query', 'title'].find(f => post.fields[f]) || 'title';

  // P2：在 head 可见字段中选"窗口内加权命中覆盖最大"的摘录；并列按字段优先级（current > summary > query > title）。
  // 只在同字段能同时包含更多/更高权重命中词时切换；excerpt_from 与 answer_id 语义保持不变（current 才带 answer_id）。
  if (matched.length > 0) {
    let best = null;
    for (const f of ['current', 'summary', 'query', 'title']) {
      const raw = post.fields[f] || '';
      if (!raw) continue;
      const win = bestFieldExcerpt(raw, matched, phrases);
      if (!best || win.coverage > best.coverage + 1e-9) {
        best = { field: f, excerpt: win.excerpt, coverage: win.coverage };
      }
    }
    if (best && best.coverage > 0) {
      return {
        field: best.field,
        excerpt: best.excerpt,
        answer_id: best.field === 'current' && post.current ? post.current : null,
        excerpt_from: best.field,
      };
    }
  }
  const raw = post.fields[fallbackField] || '';
  const win = matched.length > 0 ? bestFieldExcerpt(raw, matched, phrases) : { excerpt: extractWindow(raw, 0), coverage: 0 };
  return {
    field: fallbackField,
    excerpt: win.excerpt,
    answer_id: fallbackField === 'current' && post.current ? post.current : null,
    excerpt_from: fallbackField,
  };
}

function chooseAnchor(post, prior) {
  if (!prior || !prior.signals.length) return null;
  const signals = [...prior.signals].sort((a, b) => (b.weight || 0) - (a.weight || 0));
  for (const s of signals) {
    if (!s.anchor) continue;
    if (s.anchorPost && s.anchorPost !== post.id) continue;
    if (!post.answerMeta.has(s.anchor)) continue;
    return s.anchor;
  }
  return null;
}

function buildClue(cand, context, index, qf) {
  const post = cand.post;
  const textInfo = cand.textInfo;
  const ex = pickExcerpt(post, textInfo, qf);
  const anchor = chooseAnchor(post, cand.prior);
  let scope = 'head';
  if (anchor && anchor !== post.current) {
    if (post.spineSet.has(anchor)) scope = 'spine';
    else if (post.answerMeta.has(anchor)) scope = 'full';
    else scope = 'head';
  }
  const signals = (cand.prior && cand.prior.signals ? cand.prior.signals : [])
    .slice().sort((a, b) => (b.weight || 0) - (a.weight || 0));
  const parts = [];
  for (const s of signals) {
    if (parts.length >= 2) break;
    if (s.text && !parts.includes(s.text)) parts.push(s.text);
  }
  const edgeBad = '的了是为把被对从这那可也就会能将按让给于之其等更再又很最并且而但所者即需应该不没有无一个吗呢吧啊嘛哦嗯';
  const isCleanCjk = (term) => {
    if (!/^[\u3400-\u9fff]+$/.test(term)) return false;
    return term.length >= 3 && !edgeBad.includes(term[0]) && !edgeBad.includes(term[term.length - 1]);
  };
  const displayOf = (t) => t.display || t.term;
  const isTwoCharCjk = (s) => /^[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]{2}$/.test(s);
  const dedupeDisplay = (arr) => {
    const seen = new Set();
    return arr.filter(t => {
      const d = displayOf(t);
      if (seen.has(d)) return false;
      seen.add(d);
      return true;
    });
  };
  // 证据展示优先级：① ASCII/长 CJK clean 词；② 原 fallback（ASCII 或 len≥3）；③ 2 字 CJK 命中词（按查询出现顺序，最多补满 2 个）。
  // 2 字 CJK 词在短 query（如「评论 唤醒」）里常是唯一可核对证据；此前会被 displayTerms 过滤掉。
  const contextLower = [context.goal, context.query, context.state_summary, ...(context.observations || [])]
    .filter(Boolean).join('\n').toLowerCase();
  let displayTerms = dedupeDisplay(textInfo.matched.filter(t => /[a-z0-9]/.test(displayOf(t)) || isCleanCjk(displayOf(t)))).slice(0, 2);
  if (!displayTerms.length) {
    displayTerms = dedupeDisplay(textInfo.matched.filter(t => /[a-z0-9]/.test(displayOf(t)) || displayOf(t).length >= 3)).slice(0, 2);
  }
  if (displayTerms.length < 2) {
    const used = new Set(displayTerms.map(displayOf));
    const twoChar = textInfo.matched.filter(t => !used.has(displayOf(t)) && isTwoCharCjk(displayOf(t)));
    twoChar.sort((a, b) => {
      const pa = contextLower.indexOf(displayOf(a));
      const pb = contextLower.indexOf(displayOf(b));
      const na = pa === -1 ? Number.MAX_SAFE_INTEGER : pa;
      const nb = pb === -1 ? Number.MAX_SAFE_INTEGER : pb;
      if (na !== nb) return na - nb;
      if ((b.idf || 0) !== (a.idf || 0)) return (b.idf || 0) - (a.idf || 0);
      if ((b.weight || 0) !== (a.weight || 0)) return (b.weight || 0) - (a.weight || 0);
      return displayOf(a) < displayOf(b) ? -1 : 1;
    });
    displayTerms = displayTerms.concat(twoChar.slice(0, 2 - displayTerms.length));
  }
  if (displayTerms.length) parts.push('命中「' + displayTerms.map(displayOf).join('、') + '」');
  parts.push('摘录自 ' + ex.excerpt_from + (ex.answer_id ? ' ' + ex.answer_id : ''));
  let reason = truncateText(parts.join('；'), POLICY.excerpt.reasonMax);
  if (!reason) reason = '与当前情境相关';

  const applicabilityParts = ['state=' + post.state, post.current ? 'current=' + post.current : '尚无 current（仅 query/summary）'];
  if (post.state === 'archived') applicabilityParts.push('已归档：仅作历史参考');
  if (post.tags.includes('stale')) applicabilityParts.push('已标 stale：需核对是否过期');
  if (post.state === 'waiting') applicabilityParts.push('waiting：待 human 终验');
  if (anchor && anchor !== post.current) applicabilityParts.push('引用锚点 ' + anchor + ' 非 current，需核对');
  applicabilityParts.push('适用性以 kb_view head 的 current 为准');
  const applicability = truncateText(applicabilityParts.join('；'), POLICY.excerpt.applicabilityMax);

  return {
    post_id: post.id,
    answer_id: ex.answer_id,
    source_revision: post.revision,
    title: truncateText(post.title, POLICY.excerpt.titleMax),
    excerpt: ex.excerpt,
    excerpt_from: ex.excerpt_from,
    reason,
    applicability,
    read: { post: post.id, scope, comments: 'none' },
  };
}

function renderClueBlock(clue) {
  return [
    '- [' + clue.post_id + '] ' + clue.title,
    '  why: ' + clue.reason,
    '  excerpt(' + clue.excerpt_from + (clue.answer_id ? ' ' + clue.answer_id : '') + '): "' + clue.excerpt + '"',
    '  applicability: ' + clue.applicability,
    '  read: ' + JSON.stringify(clue.read),
    '  rev: ' + clue.source_revision,
  ].join('\n');
}

function trimClue(clue, level) {
  const t = POLICY.trim[Math.min(level, POLICY.trim.length - 1)];
  return {
    ...clue,
    excerpt: truncateText(clue.excerpt, t.excerpt),
    reason: truncateText(clue.reason, t.reason),
    applicability: truncateText(clue.applicability, t.applicability),
  };
}

/** P2 近似重复校准：仅对非强结构候选做标题 bigram Jaccard 去重（阈值较高，避免误伤“实现 + 复核”类双帖）。 */
function normalizedTitle(text) {
  return String(text || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function titleBigramSimilarity(a, b) {
  const A = normalizedTitle(a);
  const B = normalizedTitle(b);
  if (!A || !B) return 0;
  if (A === B) return 1;
  const grams = (s) => {
    const set = new Set();
    for (let i = 0; i + 1 < s.length; i++) set.add(s.slice(i, i + 2));
    if (set.size === 0) set.add(s);
    return set;
  };
  const ga = grams(A);
  const gb = grams(B);
  let inter = 0;
  for (const g of ga) if (gb.has(g)) inter += 1;
  const union = ga.size + gb.size - inter;
  return union > 0 ? inter / union : 0;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

function resolveKbRoot(options = {}) {
  // 显式 kbRoot 是权威（CLI/调用方已确认根）；缺失即 KB_NOT_FOUND，不静默退回模块旁的真实库。
  if (options && typeof options.kbRoot === 'string' && options.kbRoot.trim()) {
    const root = path.resolve(options.kbRoot);
    if (fs.existsSync(path.join(root, 'kb.sqlite'))) return { root, tried: [root] };
    return { root: null, tried: [root] };
  }
  const tried = [];
  if (process.env.FORUM_KB_ROOT && process.env.FORUM_KB_ROOT.trim()) tried.push(path.resolve(process.env.FORUM_KB_ROOT));
  tried.push(path.resolve(__dirname, '..'));
  const seen = new Set();
  for (const root of tried) {
    if (seen.has(root)) continue;
    seen.add(root);
    if (fs.existsSync(path.join(root, 'kb.sqlite'))) return { root, tried: [...seen] };
  }
  return { root: null, tried: [...seen] };
}

function openReadOnlyDb(kbRoot) {
  const dbPath = path.join(kbRoot, 'kb.sqlite');
  if (!fs.existsSync(dbPath)) throw new RecommendError('KB_NOT_FOUND', '未找到 kb.sqlite：' + dbPath, false);
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try { db.exec('PRAGMA busy_timeout = 5000'); } catch { /* best effort */ }
    return db;
  } catch (e) {
    const code = e && (e.code === 'EACCES' || e.code === 'EPERM') ? 'ACCESS_DENIED' : 'INDEX_UNAVAILABLE';
    throw new RecommendError(code, '打开 kb.sqlite 失败：' + (e && e.message ? e.message : String(e)), false);
  }
}

function makeClock(timeoutMs, signal, startedAt) {
  const started = startedAt === undefined ? performance.now() : startedAt;
  return {
    elapsed() { return performance.now() - started; },
    check(stage) {
      if (signal && signal.aborted) throw new RecommendError('TIMEOUT', '推荐检查已取消或超时', true);
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || performance.now() - started > timeoutMs) {
        throw new RecommendError('TIMEOUT', '推荐检查超时' + (stage ? '（' + stage + '）' : '') + '（>' + timeoutMs + 'ms）', true);
      }
    },
  };
}

function buildErrorContract(code, message, opts = {}) {
  const errCode = typeof code === 'string' ? code : 'INTERNAL';
  const msg = truncateText(String(message ?? 'unknown error'), 500);
  const retryable = opts.retryable === true;
  return {
    schema_version: SCHEMA_VERSION,
    request_id: opts.requestId || null,
    status: 'error',
    snapshot: null,
    clues: [],
    budget: {
      used_tokens: 0,
      max_tokens: opts.maxTokens === undefined ? null : opts.maxTokens,
      truncated: false,
      estimator: ESTIMATOR,
    },
    error: { code: errCode, message: msg, retryable },
  };
}

function exitCodeFor(code) {
  return code === 'INVALID_ARGUMENT' ? 2 : 1;
}

function runRecommendation(normalized, index, clock, options) {
  const context = normalized.context;
  if (context.post_id && !index.byId.has(context.post_id)) {
    throw invalid('context.post_id 不存在：' + context.post_id);
  }
  const qf = buildQueryFeatures(context, index);
  const textInfo = computeTextScores(index, qf, clock);
  const anchors = extractAnchors(context, index);
  const seeds = buildSeeds(context, anchors, index);
  const { priorMap } = applyStructuralPrior(index, context, seeds, textInfo, clock);
  applyGraphPrior(index, context, seeds, priorMap, clock);
  clock.check('rank');

  // known_sources：同版本排除；旧版本优先提示已更新
  const knownExcluded = new Set();
  for (const ks of context.known_sources) {
    const post = index.byId.get(ks.post_id);
    if (!post) continue;
    if (ks.revision && ks.revision === post.revision) knownExcluded.add(post.id);
  }
  const tagFilter = new Set(context.tags);

  const ranked = [];
  for (const post of index.posts) {
    const ti = textInfo.get(post.id);
    const prior = priorMap.get(post.id) || { sum: 0, p1Sum: 0, graphSum: 0, signals: [] };
    if (context.post_id && post.id === context.post_id) continue;
    if (knownExcluded.has(post.id)) continue;
    if (post.tags.includes('expired')) continue;
    if (tagFilter.size > 0 && !post.tags.some(t => tagFilter.has(t))) continue;

    // P2：P1 信号与图信号分开累计。图扩展最多加 graph.maxPrior（< strongStruct），且不能单独触发 strong 通道；
    // 因此 graph/soft 混合候选仍必须过文本/证据闸门（避免 hub/同 tag 噪音）。
    const p1Signals = prior.signals.filter(s => !isGraphSignal(s));
    const directP1 = p1Signals.filter(s => s.type !== 'soft');
    const p1Sum = prior.p1Sum || 0;
    const graphSum = prior.graphSum || 0;
    const p1Struct = directP1.length === 0 ? Math.min(p1Sum, POLICY.struct.softSeed.maxPrior) : Math.min(1, p1Sum);
    const p1Strong = p1Struct >= POLICY.score.strongStruct;
    // 图增益：只补给尚未达到强结构（P1 结构 < strongStruct）的候选（含纯图候选与弱结构候选）；
    // 已达强结构的 P1 依赖/共享 doc 候选保持原结构顺序，避免图扩散翻转直接依赖。
    const graphEffective = p1Struct < POLICY.score.strongStruct ? Math.min(POLICY.graph.maxPrior, graphSum) : 0;
    const struct = Math.min(1, p1Struct + graphEffective);
    const graphExpanded = graphEffective > 0 && directP1.length === 0;

    let stateFactor = 1;
    if (post.tags.includes('stale')) stateFactor *= POLICY.score.state.stale;
    if (post.state === 'archived') stateFactor *= POLICY.score.state.archived;
    if (post.state === 'waiting') stateFactor *= POLICY.score.state.waiting;
    if (!post.current) stateFactor *= POLICY.score.state.noCurrent;
    const base = POLICY.score.textWeight * ti.text + POLICY.score.structWeight * struct;
    const score = Math.min(1, base * stateFactor);
    // 绑定帖/结构请求沿用 P1/P2 阈值；seedless 口语查询使用校准后的宽松阈值。
    const thresholds = context.post_id
      ? { strong: 0.22, min: 0.26, text: 0.18 }
      : { strong: 0.18, min: 0.20, text: 0.12 };
    if (p1Strong) {
      if (score < thresholds.strong) continue;
    } else {
      const minText = graphExpanded ? POLICY.graph.minText : thresholds.text;
      if (ti.text < minText || score < thresholds.min) continue;
      // 文本信息量门限：强词，或 ≥2 个匹配词且至少 1 个稀有词（避免单字/泛词/纯高 df 词命中）
      if (!hasTextEvidence(ti)) continue;
    }
    ranked.push({
      post, score, textScore: ti.text, struct, prior, textInfo: ti,
      strong: p1Strong, graphExpanded,
      features: {
        text: ti.text, p1Struct, graphPrior: graphEffective,
        stateFactor, sigMatched: ti.sigMatched, hasStrongTerm: ti.hasStrongTerm,
        matchedCount: ti.matchedCount, proximityMatched: ti.proximityMatched,
      },
    });
  }
  ranked.sort((a, b) => b.score - a.score || (a.post.id < b.post.id ? -1 : 1));
  // P2 多样性软约束：按当前顺序统计主 tag；超过 maxPerPrimaryTag 的非强结构候选乘罚分，再重排。
  // （P1 的硬上限在 forum-kb 这类主题集中语料上会把同主题好结果截断；软约束保留召回，同时让异 tag 候选可插队。）
  const tagSeen = new Map();
  for (const cand of ranked) {
    const tag = cand.post.tags[0] || '';
    if (!tag) continue;
    const n = (tagSeen.get(tag) || 0) + 1;
    tagSeen.set(tag, n);
    if (!cand.strong && n > POLICY.diversity.maxPerPrimaryTag) cand.score *= POLICY.diversity.penalty;
  }
  ranked.sort((a, b) => b.score - a.score || (a.post.id < b.post.id ? -1 : 1));
  const capped = ranked.slice(0, POLICY.score.maxCandidates);

  const maxClues = normalized.limits.max_clues;
  const tokenBudget = normalized.limits.token_budget;
  const clues = [];
  const blocks = [];
  let usedTokens = 0;
  let truncated = false;
  const usedExcerpts = new Set();
  const selected = [];

  for (const cand of capped) {
    if (clues.length >= maxClues) break;
    const clue = buildClue(cand, context, index, qf);
    const excerptKey = collapseWhitespace(clue.excerpt).slice(0, 100);
    if (excerptKey && usedExcerpts.has(excerptKey)) continue;
    // P2 近似标题去重：仅约束弱候选；强结构候选保留（避免丢显式依赖）。
    if (!cand.strong && selected.some(s => titleBigramSimilarity(cand.post.title, s.title) >= POLICY.diversity.nearDupTitle)) continue;
    const block = renderClueBlock(clue);
    const tokens = estimateTokens(block);
    let selectedClue = null;
    let selectedBlock = null;
    let selectedTokens = 0;
    if (usedTokens + tokens <= tokenBudget) {
      selectedClue = clue; selectedBlock = block; selectedTokens = tokens;
    } else {
      for (let lvl = 0; lvl < POLICY.trim.length; lvl++) {
        const trimmed = trimClue(clue, lvl);
        const tb = renderClueBlock(trimmed);
        const tt = estimateTokens(tb);
        if (usedTokens + tt <= tokenBudget) {
          selectedClue = trimmed; selectedBlock = tb; selectedTokens = tt;
          truncated = true;
          break;
        }
      }
      if (!selectedClue) { truncated = true; continue; }
    }
    clues.push(selectedClue);
    blocks.push(selectedBlock);
    usedTokens += selectedTokens;
    if (excerptKey) usedExcerpts.add(excerptKey);
    selected.push({ postId: cand.post.id, title: cand.post.title });
  }

  const result = {
    schema_version: SCHEMA_VERSION,
    request_id: normalized.requestId,
    status: 'ok',
    snapshot: {
      policy_version: POLICY_VERSION,
      memory_revision: index.memoryRevision,
      context_fingerprint: normalized.contextFingerprint,
      generated_at: new Date().toISOString(),
    },
    clues,
    budget: {
      used_tokens: usedTokens,
      max_tokens: tokenBudget,
      truncated,
      estimator: ESTIMATOR,
    },
    error: null,
  };
  if (options && options.surface) result.surface = blocks.join('\n');
  return result;
}

/**
 * 入口：请求 -> 合同结果；永不抛异常（错误也返回合同 JSON）。
 * @param {unknown} rawRequest 合同输入
 * @param {{kbRoot?:string, timeoutMs?:number, signal?:AbortSignal, surface?:boolean}} [options]
 */
function recommend(rawRequest, options = {}) {
  const started = performance.now();
  let rawRequestId = null;
  if (isPlainObject(rawRequest) && typeof rawRequest.request_id === 'string' && rawRequest.request_id.length <= 128) {
    rawRequestId = rawRequest.request_id.trim() || null;
  }
  let normalized = null;
  try {
    normalized = normalizeRequest(rawRequest);
    const timeoutMs = options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : options.timeoutMs;
    const clock = makeClock(timeoutMs, options.signal, started);
    clock.check('start');
    const resolved = resolveKbRoot(options);
    if (!resolved.root) {
      throw new RecommendError('KB_NOT_FOUND', '未找到 forum-kb 数据目录（尝试：' + resolved.tried.join(' → ') + '）', false);
    }
    const db = openReadOnlyDb(resolved.root);
    try {
      const index = buildIndex(db, clock);
      clock.check('index');
      return runRecommendation(normalized, index, clock, options);
    } finally {
      try { db.close(); } catch { /* ignore */ }
    }
  } catch (e) {
    if (e instanceof RecommendError) {
      return buildErrorContract(e.code, e.message, {
        requestId: normalized ? normalized.requestId : rawRequestId,
        maxTokens: normalized ? normalized.limits.token_budget : undefined,
        retryable: e.retryable,
      });
    }
    return buildErrorContract('INTERNAL', e && e.message ? e.message : String(e), {
      requestId: normalized ? normalized.requestId : rawRequestId,
      maxTokens: normalized ? normalized.limits.token_budget : undefined,
      retryable: false,
    });
  }
}

module.exports = {
  SCHEMA_VERSION,
  POLICY_VERSION,
  ESTIMATOR,
  POLICY,
  LIMITS,
  DEFAULT_TIMEOUT_MS,
  MAX_CONTEXT_BYTES,
  RecommendError,
  estimateTokens,
  canonicalJson,
  recommend,
  buildErrorContract,
  exitCodeFor,
  // exported for tests / future host adapter
  sourceRevision,
  tokenizeText,
  validateRequest: normalizeRequest,
  // internals exported for tests / calibration
  buildIndex,
  buildQueryFeatures,
  computeTextScores,
  extractAnchors,
  buildSeeds,
  applyStructuralPrior,
  // P2 internals exported for tests / calibration
  tokenizeField,
  buildEntityDictionary,
  matchEntitiesInLower,
  entitiesInField,
  entityPresentInLower,
  matchEntriesEntities,
  buildProximityPairs,
  buildQueryUnits,
  minTermDistance,
  hasTextEvidence,
  applyGraphPrior,
  buildGraphAdjacency,
  computeAuthority,
  isGraphSignal,
  titleBigramSimilarity,
};
