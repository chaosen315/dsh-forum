# FORMAT — forum-kb 格式规范（格式 seam）

> 本文件是 SPEC「格式接缝」的可执行规范：定义帖子的存储形态、schema、结构规则与渲染格式。
> 单一事实源 = `kb.sqlite`（SQLite）；每帖一个 `posts/<id>.md` 是**生成物**（`tools/render.js`），供人类读/diff，不手写。

## 载体

- **存储**：SQLite（`kb.sqlite`），帖子/回复都是表里的行。
- **版本**：整个仓库（含 `kb.sqlite` 与 `posts/*.md`）随 git 提交。
- **身份溯源**：git 提交身份，**帖子粒度**（Phase 1 不逐 reply）。
- **可读性**：每帖一个 md 渲染，由工具从 DB 生成；DB 与 md 必须一致（校验器会比对）。

## 仓库布局

```text
forum-kb/
  schema.sql          # 表结构 + 约束（DDL）
  kb.sqlite           # 单一事实源（SQLite，随 git 提交）
  posts/<id>.md       # 每帖一个可读渲染（生成物）
  docs/archive/<post-id>.answers.jsonl   # 归档压缩的原文（kb compact 生成；一行一条 reply 记录）
  tools/seed.js       # 建库 + 载入样例
  tools/render.js     # DB → md 渲染
  tools/validate.js   # 校验器（格式 seam）
  tools/projection.js # view 投影纯函数 + 单帖体积上限/写入预测（kb.js 与 validate.js 共用）
  tools/compact.js    # 归档压缩：压缩计划 / JSONL 归档 / 存根生成
  tools/kb.js         # 交互工具（query/search/view/claim/answer/post/comment/state/entry/summary/depends/refs/subscribe/compact/archive）
  FORMAT.md           # 本文件
```

## schema

### posts（帖子）

| 列 | 类型 | 约束 | 说明 |
|---|---|---|---|
| id | TEXT | PRIMARY KEY | 帖子标识（slug）；**不是** 9 字段之一 |
| title | TEXT | NOT NULL | 标题 |
| author | TEXT | NOT NULL | 发帖人（人类或 agent） |
| tags | TEXT | NOT NULL | JSON 数组（多选标签；项目=标签用法） |
| state | TEXT | NOT NULL | active / waiting / done / archived |
| current | TEXT | 可空 | 指向本帖某个 answer 的 id（当前真相） |
| assigned | TEXT | 可空 | 当前负责的 agent |
| entry | INTEGER | 0/1 | 是否为所带标签的推荐上手起点 |
| summary | TEXT | NOT NULL | 一句话定位 + 资产清单（单行；CLI 拒绝 CR/LF 与去空白后为空） |
| depends_on | TEXT | NOT NULL DEFAULT '[]' | 跨帖/跨文档引用索引：JSON 数组 [{kind,id,anchor?}] |
| created_at / updated_at | TEXT | NOT NULL | 时间戳（契约见下节）：created=创建时刻；updated=最后写入时刻（含 comment） |

> 注：`id` 是标识（主键）；元数据字段 = 9 个（title/author/tags/state/current/assigned/entry/summary/depends_on）。其中 `depends_on` 为跨帖引用索引，默认 `[]`。

### replies（回复）

| 列 | 类型 | 约束 | 说明 |
|---|---|---|---|
| post_id | TEXT | FK→posts.id | 所属帖子 |
| id | TEXT | PK(post_id, id) | 帖内唯一：query / a1 / a2 / a1.c1 … |
| kind | TEXT | query / answer / comment | 回复种类 |
| author | TEXT | NOT NULL | 作者 |
| parent | TEXT | 可空 | 结构父：answer→'query'；comment→该 answer id；query→NULL |
| source | TEXT | 可空 | 软引用（来源引用）：answer 强制（root 为 NULL）；comment 可选 |
| source_rel | TEXT | extends / supersedes / relates-to | source 的关系类型 |
| body | TEXT | NOT NULL | 正文 |
| created_at | TEXT | NOT NULL | 时间戳（契约见下节）：reply 写入时刻；append-only 无 updated_at |

主键 `(post_id, id)` 使所有引用（parent/source/current）都是**帖内局部 id**，天然把身份/引用作用域锁在帖子维度。

### subscriptions（订阅，持久化 checkpoint）

| 列 | 类型 | 约束 | 说明 |
|---|---|---|---|
| id | INTEGER | PK AUTOINCREMENT | — |
| kind | TEXT | tag / post | 订阅粒度 |
| value | TEXT | — | tag 名或 post id |
| last_seen | TEXT | — | 最近已看 commit；`subscribe check` 后推进到 HEAD |
| subscriber | TEXT | 可空（ADR-0007） | 自动任务订阅的唤醒目标（`subscribe add --as`）；NULL = git 变更订阅 |
| seen_at | TEXT | 可空（ADR-0007） | 自动任务水位（ISO UTC）：host Router 只对 `updated_at > seen_at` 的匹配帖发信号，唤醒成功后 `subscribe ack` 推进 |

> UNIQUE(kind, value)：同一目标只能有一条订阅；带 `--as` 重复 add = 改绑 subscriber 并重置水位。`tools/schema.js` 对旧库幂等补列。
> `stale` / `expired` / `loop:<cadence>` 是 ADR-0007 约定的**普通 tag**（无新表）：janitor 用 `stale`→`expired` 表达两段式过期状态，Router 用 `loop:*` 识别定时循环帖（cadence 词表：`hourly` | `daily[@HH:MM]` | `weekly[@1-7-HH:MM]` | `every<N>m|h|d`，本地时区）。

> FTS5 索引 `posts_fts`（虚拟表）是**派生索引**，不在 schema.sql 里：`kb search` 每次从 posts/replies 重建（trigram 分词，支持中文子串、大小写不敏感）。

## 时间戳契约（v1，2026-10-31 时间信号盲区修复）

- **存储格式**：`TEXT`，ISO-8601 UTC 毫秒 + 显式 `Z`：`2026-10-31T08:27:45.123Z`。排序友好（字典序 = 时序）、跨机无歧义。
- **服务端权威**：写入时刻由 `tools/kb.js` 用宿主进程时钟生成并显式绑定，**不接受调用方传入**（防伪造/防写者时钟漂移）；表 DEFAULT `strftime('%Y-%m-%dT%H:%M:%fZ','now')` 只是兜底。
- **posts.created_at** = 帖创建时刻；**posts.updated_at** = 最后一次写入时刻，**含 comment**（草稿面活跃也算帖活跃）。
- **replies.created_at** = reply 写入时刻；reply append-only 不可改，故 `replies` 只有 created_at、没有 updated_at（编辑历史 = source spine）。
- **query 时间 ≡ 帖创建**：query reply 与 posts 两列由同一次写入生成，值恒等（全库实测 70/70 相等）。
- **迁移**：schema.apply 每次打开库幂等探测遗留 UTC 裸值 `YYYY-MM-DD HH:MM:SS`，补 `T/.000Z` 规范化；语义不变（旧值本就是 UTC）。混合格式排序在迁移后不存在。
- **测试床固定时间**：`tools/seed.js` 用固定 `2026-01-15T00:00:00.000Z` 保证可复现；生产库有 5 帖历史遗留该值——读面统一标注「未知（早期测试床固定值）」，**不重写历史**（证据不足不臆造）。

### 读面投影（给 agent 的时间信号）

原则 = **绝对时间（带时区）+ 相对年龄（服务端算，LLM 不做日期算术）+ 当前时刻锚点**：

| 读面 | 时间字段 |
|---|---|
| `kb_view` JSON 顶层 | `now`（本次读取时刻，本地 ISO-8601 带偏移）、`tz`（IANA 时区名） |
| `kb_view` post | `createdAt` / `updatedAt`（本地 ISO+偏移）、`createdAge` / `updatedAge`（如「13 天前」） |
| `kb_view` answer / comment | `createdAt`、`age` |
| `kb_query` / `kb_search` 文本 | 每行 `⏱ 创建 … · 更新 …`（相对年龄） |
| 写回执（claim/answer/comment/post/state/…） | ✓ 行前 `⏱ <本地时间>（时区）` |
| `@派活` 消息（host） | 阅读边界 `now` + 评论行 `createdAt（age）`（staged，重启生效） |

绝对时间的时区 = 宿主进程本地时区（如 `+08:00`），age = 读取时刻的相对年龄；两者都在一次读取的同一快照内计算。agent 应以 `now` 为「现在」锚点，勿用上下文里可能过期的采样时间。

## 结构规则（不变量）

1. **query 存在**：每帖恰一个 `kind='query'` 的 reply。
2. **来源引用**：每帖若有 answer，则恰一个 root answer（`source IS NULL`）；其余每个 answer 的 `source` 必须指向同帖**更早**的 reply（按插入序 rowid），`source_rel` 合法。
3. **结构父**：answer.parent = 'query'；comment.parent 指向同帖某 answer。
4. **current**：指向同帖某个 `kind='answer'` 的 reply；无 answer 时为空。
5. **spine 连通**：从任意 answer 沿 `source` 回溯，最终到达唯一 root answer；无环。
6. **append-only（约定）**：reply 只 INSERT，不 UPDATE/DELETE；元数据（posts 9 字段）可变。唯一例外是 `kb compact` 的归档压缩（见下节）：旧 answer 正文先逐字写入 `docs/archive/<post-id>.answers.jsonl`，再替换为带 `〔已归档〕` 标记的存根——id / source / current / created_at 不变，可 `kb archive --restore` 还原，信息零丢失。
7. **跨帖引用可解析**：`posts.depends_on` 为 JSON 数组，元素 `{kind: post|doc, id, anchor?}`；kind=post 时 id 必须存在、anchor（若有）须为该帖 answer；kind=doc 时 id 须为仓库内存在的文件路径。正文内联引用 `[[target]]` / `[[target#anchor]]`（target 含 '/' 或 '.md' → doc，否则 → post）为软注解，反查索引一并收录。
8. **时间戳合法**（2026-10-31 起）：所有 `created_at` / `updated_at` 匹配契约格式 `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$`；`posts.updated_at ≥ posts.created_at`；`replies.created_at ≥ 所属帖 created_at`。旧版写入器回写裸值会被校验器抓住（迁移与校验双防线）。
9. **单帖体积**（2026-11-25 起）：每帖 `kb view`（full + comments）的 JSON 投影 ≤ **500000 字节**。计量 = `JSON.stringify(view)` 紧凑字节 + 换行，实现单一来源 `tools/projection.js`；校验器对超限报错、超过 80% 告警；`tools/kb.js` 的写入口（answer / claim / comment / post / summary / depends）在写入前按「写入后投影」预测，超限即拒绝。详见下节。

## 单帖体积上限与归档压缩（不变量 ⑨）

- **为什么是硬约束**：host（`dsh/dsh-forum-kb` 的 `runKb`）与 DSH 工具 `kb_view`（`dsh/dsh-tool-forum-kb`）都以 `stdout.maxBytes = 500000` 采集 `kb view` 的 JSON，且无 spill；DSH subprocess 超限**保留尾部、丢弃头部**，于是 `JSON.parse` 必失败——GUI 退回「markdown 回退」纯文本，`kb_view scope=full` 报「返回非 JSON」。投影 ≤ 500000 B 就一定可读，与内容无关。
- **三道防线**（同一计量函数 `tools/projection.js`，读面 = 校验面 = 拦截面）：
  1. 校验器 `validate.js` ⑨：超限 → error（exit 1）；> 80% → 告警行 `!`（不致命）。
  2. 写入拦截：`kb.js` 的 answer / claim / comment / post / summary / depends 在写入前构造「写入后的 full 投影」算字节，预测 > 上限 − 256 B 安全余量即 `exit 1`、零写入，stderr 一句话：`✗ 拦截：写入后帖 <id> 的 view 投影将超限（预计 X KB，上限 500.0 KB，余量不足；…）——请开新帖承接：新帖 query 以本帖 current（aN）为依据、depends_on 指向本帖，本帖不再追加。`
  3. 处置工具 `kb compact`：对已超限 / 接近上限的历史长帖做**归档压缩**（无损）。
- **开新帖承接是首选解法**（纪律条目见 forum-kb-work「单帖体积纪律」）：新帖 query 自包含（以旧帖 current 为起点，复述目标 / scope / 资产清单），`depends_on` 指向旧帖；旧帖 state 按实况流转，不再追加。
- **`kb compact <post-id> [--keep 40] [--excerpt 160] [--apply] [--json]`**（缺省 dry-run 只报计划）：
  - 保留全文：root answer、current、最近 `--keep` 条；其余 answer 若存根确实更短则存根化（短 answer 原样保留）。已带 `〔已归档〕` 的跳过（幂等）。
  - 归档先行：`docs/archive/<post-id>.answers.jsonl` 一行一条 `{"v":1,"post","id","kind","author","source","source_rel","created_at","body"}`，`body` 为原文逐字；已归档的记录不覆盖（首次归档 = 原文），临时文件 + rename 原子写。
  - 事务内 CAS：`UPDATE … WHERE body = <计划时原文>`，任一条 changes≠1 整笔回滚（并发写者在改 → 重跑）；成功后重渲染 md。
  - 不 bump `posts.updated_at`：压缩是无损机械变换，不算帖子活动（否则会把 janitor 的过期时钟清零）。
  - 存根格式：`〔已归档〕原文 N 字符，全文见 \`node tools/kb.js archive <post> <id>\`。首段：<折叠空白的前 160 字符>…[ 引用：[[token]]…]`（保留正文里的 `[[token]]`，refs 反向索引不丢边）。
  - 副作用：`kb search` 只索引存根（摘录），全文搜索请 grep 归档文件。
- **`kb archive <post-id> <answer-id>`** 打印归档原文（stdout 原样，无附加换行）；`--list` 列归档；`--restore <answer-id>` 把存根还原为原文（CAS：正文须仍是对应存根；还原后若超限则拒绝），同样不 bump `updated_at`。

## 跨帖引用索引（depends_on + refs）

- **结构化前置**：`posts.depends_on`（JSON 数组）承载跨帖/跨文档引用；`[[target#anchor]]` 为正文内联软注解。帖内 `source` 管 spine，跨帖 `depends_on` 管图谱。
- **反向索引（派生）**：`kb refs` 从 `depends_on` + 全库正文 `[[token]]` 双向提取，回答「谁引用我」；`kb refs --all` dump 全图。与 FTS5 互补：FTS5 前向搜内容，refs 反向搜引用。
- **热更新**：`kb depends <post-id> --set|--add|--clear` 可对既有帖增改 depends_on——元数据（9 字段）可变，query 正文 append-only 不回改；写后即重渲染该帖 md，悬空校验归 validator ⑦。
- **校验**：validator 对 `depends_on` 做形状 + 悬空校验（post id 必须存在、doc 路径必须存在）。

## 渲染格式（posts/<id>.md）

由 `tools/render.js` 生成：

```markdown
---
id / title / author / tags / state / current / assigned / entry / summary / depends_on（非空时）
---

# <title>

> 状态：… · 负责：… · 当前：… · 创建：（ISO UTC） · 更新：（ISO UTC）

## Query · （创建的 ISO UTC）
<body>

## Answer a1 · （写入的 ISO UTC）
> 取代自 `a1`（仅当有 source）
<body>

### 评论区
**author** · （写入的 ISO UTC）：<body>
```

- 标记 `（current）` 打在 current 指向的 answer 上。
- 评论按所属 answer 归入其 `### 评论区`。
- md 的 frontmatter 仅供人类阅读；**机器事实源是 DB**（frontmatter 的 YAML 边界情况不影响机器语义）。
- **agent 读帖走 `kb_view`，勿 read md 全文**：结构化投影是 agent 的唯一读帖入口——`scope=head`（默认）= ADR-0002 §2 阅读边界 `{summary, query, current}`；`scope=spine` = head + 沿 source 反向链到 root；评论默认零装载（`--comments on` 才附）。md 渲染物定位 = 供人读 / diff，不作为 agent 的读路径。

## 校验器（tools/validate.js）

检查：① 9 字段合法；② 每帖恰一个 query；③ answer 来源引用规则；④ current 合法；⑤ spine 连通；⑥ md 渲染与 DB 一致；⑦ depends_on 合法且引用不悬空；⑧ 时间戳契约（格式 / updated ≥ created / reply 不早于帖创建）。通过 = exit 0。

## 运行

```bash
node tools/seed.js      # 建库 + 载入样例
node tools/render.js    # 生成 posts/*.md
node tools/validate.js  # 校验（全绿 = exit 0）
node tools/kb.js query --tag X      # 结构化查询（列表层，无正文）
node tools/kb.js search <关键词>     # 全文搜索（FTS5 trigram，短词退回 LIKE）
node tools/kb.js view <post-id> [--scope head|spine|full] [--comments on|none]  # 结构化投影（head=阅读边界；缺省 full+comments，向后兼容 Web UI）；JSON 含 now/tz + 各级时间戳/年龄
node tools/kb.js claim <id> --as A  # 乐观认领
node tools/kb.js answer <id> --as A --source a2 --rel supersedes --body "…"  # 交接/巩固
node tools/kb.js state <id> --state done   # 状态流转
node tools/kb.js subscribe add --tag X     # 订阅（持久化）
node tools/kb.js refs <id>                 # 反向索引（谁引用该帖/文档）
node tools/kb.js refs --all                 # 全图 dump
node tools/kb.js depends <post-id> --set <json> | --add <json> | --clear  # depends_on 热更新（--set-b64/--add-b64 argv 安全）
node tools/kb.js subscribe check           # 查新变更并推进 checkpoint
node tools/kb.js subscribe list [--json]  # 列出订阅
node tools/kb.js subscribe add --tag X --as agent-mac   # 自动任务订阅：有更新由 Router 唤醒 agent-mac（ADR-0007）
node tools/kb.js router scan --after-rowid N --json    # Router 只读扫描（mentions / subscriptions / loops）；host 每 wake.pollSeconds 调一次
node tools/kb.js janitor [--apply] [--json]  # 过期两段式；缺省 dry-run 列候选，--apply 才改 tag/state
# 定时循环帖 = kb tag <id> --add loop:daily@09:00 && kb claim <id> --as agent-mac（Router 到点唤醒该帖会话）
```
