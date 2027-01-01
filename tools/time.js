// forum-kb 时间戳契约 v1（时间信号盲区修复，2026-10-31）——kb.js / render.js / validate.js 共用单一实现。
//
// 存储（kb.sqlite）：ISO-8601 UTC，毫秒精度，显式 Z：'2026-10-31T08:27:45.123Z'
//   - 排序友好（字典序 = 时序）、跨机无歧义、不依赖宿主时区；
//   - 写入时刻由 kb.js 用宿主进程时钟生成（服务端权威，不接受调用方传入，防伪造/漂移）。
//
// 读面（给 agent 的时间信号，三件缺一不可）：
//   ① 绝对时间：本地时区 ISO-8601 带 UTC 偏移（如 '2026-10-31T16:27:45.123+08:00'）；
//   ② 相对年龄：服务端算好（'4 分钟前'）——LLM 不做日期算术，避免把 4m 读成 4 months；
//   ③ now 锚点：本次读取时刻（agent 上下文里的时间可能是若干轮前的采样）。
//
// 兼容：迁移前遗留值为 'YYYY-MM-DD HH:MM:SS'（UTC 语义但无时标），tsNorm 在读面兜底，
// schema.apply 做一次性幂等规范化（补 .000Z）。新写入不再产生遗留格式。

const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
// 遗留裸值（无时标）；也容忍秒级 ISO 无 Z 的手改值。
const LEGACY_SPACE_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const ISO_NO_Z_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?$/;

const TZ_NAME = (() => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
})();

/** 当前时刻（存储格式）：ISO-8601 UTC 毫秒 + Z。 */
function nowIso() {
  return new Date().toISOString();
}

/** 严格判定：是否契约存储格式（校验器用）。 */
function isStoredTs(v) {
  return typeof v === 'string' && TS_RE.test(v);
}

/** 规范化任意时间值为契约存储格式：遗留裸值补 T/毫秒/Z；已是 ISO 的补 Z；空值返回 null。 */
function tsNorm(v) {
  if (v == null) return null;
  const s = String(v).trim();
  if (!s) return null;
  if (TS_RE.test(s)) return s;
  if (LEGACY_SPACE_RE.test(s)) return s.replace(' ', 'T') + '.000Z';
  const m = ISO_NO_Z_RE.exec(s);
  if (m) return s.replace(/\.\d{1,3}$/, '') + '.000Z';
  return s;
}

/** 本地时区 ISO-8601（带 UTC 偏移）——与 agent 上下文时间同区，可直接比较。 */
function localIso(ts) {
  const d = new Date(tsNorm(ts));
  if (Number.isNaN(d.getTime())) return null;
  const offMin = -d.getTimezoneOffset();
  const sign = offMin >= 0 ? '+' : '-';
  const abs = Math.abs(offMin);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** 相对年龄（中文、无歧义、非负）：'刚刚' / '42 秒前' / '5 分钟前' / '3 小时前' / '13 天前' / '2 个月前' / '1 年前'。 */
function ageOf(ts, nowMs = Date.now()) {
  const t = new Date(tsNorm(ts)).getTime();
  if (Number.isNaN(t)) return '未知';
  let s = Math.floor((nowMs - t) / 1000);
  if (s < 0) s = 0; // 时钟倒退/未来值：钳到"刚刚"，不产生负年龄
  if (s < 10) return '刚刚';
  if (s < 60) return s + ' 秒前';
  const m = Math.floor(s / 60);
  if (m < 60) return m + ' 分钟前';
  const h = Math.floor(m / 60);
  if (h < 24) return h + ' 小时前';
  const d = Math.floor(h / 24);
  if (d < 60) return d + ' 天前';
  const mo = Math.floor(d / 30);
  if (mo < 24) return mo + ' 个月前';
  return Math.floor(mo / 12) + ' 年前';
}

// 早期 seed 测试床固定时间（2026-01-15 方案）：生产库有 5 帖的 created_at 也落了这个值（历史遗留，
// 非真实创建时刻）。读面诚实标注「未知」而不是展示一个假年龄；不重写历史数据（证据不足，不臆造）。
const SEED_FIXED_TS = '2026-01-15T00:00:00.000Z';

/** 年龄标签：seed 固定值 → 诚实标注；其余走相对年龄。 */
function ageLabel(ts, nowMs = Date.now()) {
  const n = tsNorm(ts);
  if (!n) return '未知';
  if (n === SEED_FIXED_TS) return '未知（早期测试床固定值）';
  return ageOf(n, nowMs);
}

/** 读面统一时间投影：{ iso（本地带偏移）, age }；空值返回 null。nowMs 同一快照传入保证一屏内一致。 */
function timeOf(ts, nowMs = Date.now()) {
  const n = tsNorm(ts);
  if (!n) return null;
  const iso = localIso(n);
  if (!iso) return null;
  return { iso, age: ageLabel(n, nowMs) };
}

/** 当前时刻读面锚点：{ now（本地带偏移）, tz（IANA 时区名） }。 */
function nowFace(nowMs = Date.now()) {
  return { now: localIso(new Date(nowMs).toISOString()), tz: TZ_NAME };
}

/** 写回执用一行时点：'⏱ 2026-10-31T16:27:45.123+08:00'（Asia/Singapore）。 */
function stamp(ts = nowIso()) {
  return '⏱ ' + (localIso(ts) || ts) + '（' + TZ_NAME + '）';
}

module.exports = {
  TS_RE, TZ_NAME, SEED_FIXED_TS,
  nowIso, isStoredTs, tsNorm, localIso, ageOf, ageLabel, timeOf, nowFace, stamp,
};
