// schema 应用与存量库列迁移（三方共用：kb.js / validate.js / render.js）。
// schema.sql 全部幂等语句（CREATE … IF NOT EXISTS），每次打开重放：新库建全量，老库 no-op。
// 列迁移：CREATE TABLE IF NOT EXISTS 不会给已存在的表加列（置顶 pinned/pinned_scope 为 P0 增列），
// 故按 PRAGMA table_info 探测、缺列才 ALTER TABLE ADD COLUMN（带常量 DEFAULT，存量行安全）。
//
// 时间戳迁移（2026-10-31 时间信号盲区修复）：老库的值是 datetime('now') 产出的 UTC 裸值
// 'YYYY-MM-DD HH:MM:SS'（无时标）。契约 v1 要求 ISO-8601 UTC 毫秒 + 显式 Z。这里做一次性
// 幂等规范化：仅当探测到遗留格式时才开写事务（GLOB 精确匹配，绝不误伤 ISO 值），追加 .000Z。
// 迁移不改变时间语义（旧值本就是 UTC），只补时标与精度；语义判据由 validate.js 的不变量兜底。
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.resolve(__dirname, '..');

// 遗留裸值：'YYYY-MM-DD HH:MM:SS'（GLOB 字符类精确匹配，避免把 ISO 值误判为遗留）。
const LEGACY_GLOB = '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9] [0-9][0-9]:[0-9][0-9]:[0-9][0-9]';

function hasLegacyTimestamp(db) {
  const probe = (table, col) =>
    db.prepare(`SELECT 1 AS x FROM ${table} WHERE ${col} IS NOT NULL AND ${col} GLOB ? LIMIT 1`).get(LEGACY_GLOB);
  return Boolean(probe('posts', 'created_at') || probe('posts', 'updated_at') || probe('replies', 'created_at'));
}

function migrateTimestamps(db) {
  if (!hasLegacyTimestamp(db)) return false;
  const fix = (table, col) =>
    `UPDATE ${table} SET ${col} = replace(${col}, ' ', 'T') || '.000Z'
       WHERE ${col} IS NOT NULL AND ${col} GLOB '${LEGACY_GLOB}'`;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(fix('posts', 'created_at'));
    db.exec(fix('posts', 'updated_at'));
    db.exec(fix('replies', 'created_at'));
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return true;
}

function apply(db) {
  db.exec(fs.readFileSync(path.join(ROOT, 'schema.sql'), 'utf8'));
  const cols = new Set(db.prepare('PRAGMA table_info(posts)').all().map((r) => r.name));
  if (!cols.has('pinned')) db.exec(`ALTER TABLE posts ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0`);
  if (!cols.has('pinned_scope')) db.exec(`ALTER TABLE posts ADD COLUMN pinned_scope TEXT`);
  // ADR-0007：订阅升级为「自动任务」——subscriber = 有更新时被 Router 唤醒的 agent（NULL = 旧语义
  // 的 git 变更订阅，Router 不处理）；seen_at = ISO 水位（订阅建立时刻起算；Router 每次唤醒后 ack）。
  const subCols = new Set(db.prepare('PRAGMA table_info(subscriptions)').all().map((r) => r.name));
  if (!subCols.has('subscriber')) db.exec(`ALTER TABLE subscriptions ADD COLUMN subscriber TEXT`);
  if (!subCols.has('seen_at')) db.exec(`ALTER TABLE subscriptions ADD COLUMN seen_at TEXT`);
  migrateTimestamps(db);
}

module.exports = { apply, migrateTimestamps, hasLegacyTimestamp, LEGACY_GLOB };
