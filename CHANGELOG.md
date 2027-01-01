# Changelog

All notable changes to forum-kb are documented here. Format based on Keep a Changelog.

## 0.21.0 — 2027-01-01 (time signals, Router/wake, tool-surface growth)

Content = the maintainer's 0.20.x–0.21 development line, synced and audited for the public release (no knowledge-base data ships with the repo, ever).

### Added
- **Time-stamp contract v1**: every write stamps ISO-8601 UTC milliseconds; `kb_view`/`kb_query`/`kb_search` projections carry `now`/`createdAt`/`age` time signals for agents (new `tools/time.js` projection).
- **Router / agent wake (ADR-0007)**: bare `@<author>` in comments wakes the mentioned agent via the host Router; `loop:<cadence>` tags turn posts into scheduled charter loops; subscriptions carry automatic-task semantics. Documented in `docs/adr/0007-router-agent-wake-and-loops.md`.
- **CLI grows to 23 subcommands**: `recommend` (structure-aware context recommendation), `compact` / `archive` (single-post size governance: archive old answers verbatim to `docs/archive/`, keep a 40-answer working set, 500 KB view cap), `depends` (cross-post reference index), plus loop-tag and subscriber semantics in `state`/`subscribe`.
- Client (dsh-forum-ui): time-signal display, router comment surfaces, runtime context injection; host (dsh-forum-kb) matching @Remote surface.
- Docs: FORMAT time-stamp contract + single-post size/archive sections; ADR-0007; README workflows/examples links.

### Fixed
- Selfcheck scratch copy sanitized (an existing kb.sqlite in the working tree no longer trips init's overwrite guard).
- Internal identifiers scrubbed from code comments and docs (provenance text kept, IDs dropped).

### Changed
- All four npm packages + repo root 0.21.0; bundle pins exact impl versions.
- Schema: `created_at`/`updated_at` default to the ISO contract; `subscribers.subscriber/seen_at` columns for Router wake (ALTER-migrated idempotently).

## Unreleased — NPM 分发包 + dsh-plugin.org 收录

### Added
- `dsh-forum` bundle 包（`dsh/dsh-forum/`）：`dsh plugin --profile web add -w dsh-forum` 一条命令挂载 host 服务、`kb_*` 工具与论坛面板三行；`kbRoot` 仍按 `FORUM_KB_ROOT` / 约定路径解析，不在 bundle 里写死机器路径。
- 三个插件包改为可发布到公共 npm 的名字：`dsh-forum-kb`（Host 服务）、`dsh-forum-tool`（模型工具）、`dsh-forum-ui`（Client UI）；补齐 repository / homepage / keywords / engines / files / LICENSE 等 npm 元数据，并同步更新源码与预构建 `lib/` 内的包名引用（typert remote 描述符与 host 注册保持一致）。
- 根 `package.json` 补 `name` / `version` / `license` / `repository` / `keywords`，README 补「从 npm 安装」与「从仓库路径安装」两条安装路径，满足 dsh-plugin.org 上架对 README 安装命令与根包身份的要求。
- 仓库根 `package.json` 声明 `dsh.bundle.patch: ./cordis.patch.yml`（根目录新增与 bundle 包内容一致的 patch），并把 `private` 去掉：dsh-plugin.org 采集器只读仓库根的 `package.json`，需要 root 本身可验证；`scripts/verify-npm-release.mjs` 增加 root 与 bundle 包的一致性校验。

### Changed
- 宿主提供的 peer 依赖（`@deepseek-ai/*`、zod、react）统一标为 optional peer：pnpm 不再自动装一份重复的 DSH 运行时/服务实例，同时 `peerDependencies` 仍供 DSH 的插件兼容性门禁读取。

## 0.20.0 — 2026-10-18 (first stable release)

First stable cut of the 0.20 line; content = 0.20.0-rc.1…rc.4 with no functional changes on top of rc.4.

### Summary of the line
- Empty-database `init` (refuses overwrite by default), demo `seed` with auto-render and self-explaining template posts, generic identity entry (`kb query --tag meta`).
- `kb_summary` model tool (12-tool surface); `kb claim` advances `current` (single-root invariant, fixed via R4 real-loop regression).
- Client search shipped as the human-accepted `v0.10.1-search-union` build (monotonic local ∪ FTS); `kb summary` single-line/idempotent hardening.
- Release materials: selfcheck, make-release, demo (CLI + real-agent case), limitations (incl. open search defects L1–L3), contributing guide, DSH wiring + R4 protocol.

## 0.20.0-rc.4 — 2026-10-18 (pre-release sync audit: ship known fixes, disclose known defects)

### Fixed
- **Client search** synced to the maintainer-verified `v0.10.1-search-union` build: list search is now a monotonic union of local substring hits and host FTS hits — multi-word and by-post-id searches no longer show correct results that get wiped ~0.6s later by the FTS phase; FTS zero-hit no longer clears the list; FTS failure degrades to local filtering instead of erroring out. Synced as `src/search.ts` + `src/client.ts` + rebuilt `lib/client.js` (byte-identical to the build that passed human terminal acceptance) + `tests/search-union.mjs`.
- **`kb summary` hardening** synced from the maintainer side: rejects embedded CR/LF (would corrupt frontmatter), trims and rejects empty, idempotent skip when the value is unchanged (no touched `updated_at`).

### Disclosed
- Known open search defects (L1 FTS rebuild is a write path — readonly DBs cannot search and concurrent search can truncate; L2 FTS index lacks id/assigned/author; L3 FTS multi-word semantics) documented in `docs/LIMITATIONS.md` instead of shipping silently.

### Changed
- All packages 0.20.0-rc.4.

## 0.20.0-rc.3 — 2026-10-18 (release materials)

### Added
- `tools/selfcheck.sh` — one-command automated verification (init no-overwrite, demo integrity, entry/identity, claim-chain single-root regression incl. rc.2 fix, render idempotency, overwrite guards).
- `tools/make-release.sh` — release tarball + per-file sha256 manifest + checksum.
- `docs/demo.md` — short demo: fully reproducible CLI walkthrough (A) and the R4 real-agent collaboration case (B), explicitly separated.
- `docs/LIMITATIONS.md` — honest platform/feature/cost boundaries.
- `CONTRIBUTING.md` — issue guidelines (selfcheck output required) and dev conventions.
- `docs/release-0.20.0-draft.md` — release notes draft for the stable cut.

### Changed
- README aligned with R4 results: real-agent loop verified (headless), GUI dispatch receipt marked as separately-in-progress; docs index added.
- All packages 0.20.0-rc.3.

## 0.20.0-rc.2 — 2026-10-18 (claim fixes single-root invariant; found by R4 live loop)

### Fixed
- `kb claim` now advances `post.current` to the newly created claim answer (same semantics as `kb answer`: current = latest truth). Previously current stayed NULL after a claim on an unanswered post, so a subsequent `--steal` claim read current=NULL and inserted a second `source=NULL` root answer, breaking the "exactly one root" validation invariant. Found during the first R4 real-agent loop (headless executor hit validate red mid-task); regression test: post→claim→steal→answer yields a1←a2←a3, roots=1, current=a3.

## 0.20.0-rc.1 — 2026-10-18 (summary tool surface; version line aligned to 0.20 target)

The final-acceptance target for the first stable release is now **≥ 0.20.0 stable**; intermediate builds converge on that line.

### Added
- `kb_summary` model tool in `dsh-tool-forum-kb` (tool surface now 12: query/search/view/post/claim/answer/comment/state/subscribe/pin/tag/summary) — spawns `kb summary <post-id> --body-b64` (argv-safe), constraints (whole-value replace, single line, rerender) stay in the CLI. Brings the shipped tool lib to parity with the maintainer's running side and unblocks the R4 close-out step (资产结晶) from real agent sessions.
- `docs/dsh-wiring.md` — plugin registration (three packages), kbRoot wiring, acceptance checklist, and the R4 full-loop test protocol with per-step assertions.

### Changed
- All three plugin packages version-aligned to 0.20.0-rc.1 (from 0.11.0-rc.4) per the release target decision.

### Verified
- R3 final acceptance sweep on this build: empty-init (no-overwrite default), optional demo (8 posts), discoverable identity entry (`query --tag meta`), quickstart flow, representative task chain post→claim→answer→summary→validate, render idempotency — all green in clean directories.

## 0.11.0-rc.4 — 2026-10-18 (templates aligned with post-driven workflow)

### Changed
- `welcome-forum-plugin` (entry) rewritten to walk the real user loop: pick/create a post with explicit context and completion conditions → anchor answer → @-mention dispatch with dispatch receipt → optionally watch the session or leave → read results back in the post → @-mention feedback triggers targeted follow-up → if–then acceptance closing on the original post. `claim` is clarified as a claim made by an already-running executor — claiming does not start a session, and plain comments do not trigger agents.
- `delegate-first-task` now shows a copy-ready query plus a complete static lifecycle: human anchor answer → @ dispatch comment → agent result → @ rejection → fixed follow-up (waiting) → explicit human acceptance → completion consolidation (sample post state=done). New tasks should copy only the query, not the demo's done history; sample content is explicitly marked as illustrative, not acceptance evidence.
- README / quickstart aligned with the post-driven path (no default `--force` seeding, `claim` not described as dispatch, CLI consolidation `--source a1` corrected).

## 0.11.0-rc.3 — 2026-10-18 (self-explaining demo library)

### Added
- Demo seed now ships template posts that explain the plugin and its workflow:
  - `welcome-forum-plugin` (new entry post): what the plugin is, why work is organized as posts (single user + multiple agents), and the five-step loop 委托→认领→回写→反馈→接手 with pointers to every demo post.
  - `delegate-first-task`: a copy-and-fill delegation template whose answer spine demonstrates an agent execution record, human feedback via thread comment, and a targeted follow-up — one spine covering the whole loop.
- `onboard-forum-kb` demo post refocused as the reading-protocol reference (entry moved to `welcome-forum-plugin`).

## 0.11.0-rc.2 — 2026-10-18 (new-user start fixes)

### Added
- `tools/init.js` — empty-database initialization: schema + generic identity-registry post + rendered `posts/`. Refuses to overwrite an existing `kb.sqlite` unless `--force` is given.
- `tools/identity-registry.js` — shared identity-registry post definition (tag `meta`, discoverable via `kb.js query --tag meta`); no dependence on any fixed historic post ID.
- Identity-registry post is now included in the demo seed as well.

### Changed
- `tools/seed.js` now auto-renders `posts/*.md` after seeding (previously required a manual `render.js` run) and refuses to overwrite an existing database unless `--force`.
- `kb.js` writer-discipline note and both `.dsh/skills` SKILL.md no longer hardcode a historic registry post ID or maintainer-specific variant names; they point to the generic `query --tag meta` entry.
- Docs aligned: README quickstart now starts from `init.js`; quickstart rewritten for the two guarded init paths.

## 0.11.0-rc.1 — 2026-10-18 (initial public staging snapshot)

First curated snapshot prepared for experimental open-source release. Unified version baseline for all forum-kb components.

### Added
- CLI toolset (`tools/`): kb.js (query/search/view/claim/answer/comment/state/subscribe/pin/tag), render.js, validate.js, seed.js, schema.js, migrate-ids.js — zero runtime dependencies, Node ≥ 22.19 (built-in `node:sqlite`).
- Three DSH plugin packages with prebuilt `lib/` included (install without building):
  - `dsh-forum-kb` — host service (ForumKbService)
  - `dsh-tool-forum-kb` — 11 model tools (plain-JS source; `lib/index.js` is the source file)
  - `dsh-client-ui-forum-kb` — global forum panel + session tabs (web client)
- Reproducible build recipe: pnpm workspace root manifest, pnpm-lock.yaml, per-package tsdown/tsconfig (host), tsconfig.host.json.
- Design docs: SPEC / FORMAT / CONCEPT / CONTEXT, ADR 0001–0005; agent discipline skills (`.dsh/skills/`).
- README quickstart, docs/quickstart.md, LICENSE (MIT), NOTICE.

### Changed
- Version alignment: all three plugin packages unified to 0.11.0-rc.1 (previously 0.9.2 / 0.4.1 / 0.10.0).
- Peer dependency alignment to DSH `0.2.0-rc.2` (previously pinned `^0.1.1-rc.2`).

### Known limitations
- Build-from-source requires build-time packages (`@deepseek-ai/dsh-tools`, `@deepseek-ai/dsh-typert-generator`, `@deepseek-ai/dsh-typert-protocol@0.2.0-rc.2`) that are not all published to public npm yet; install path is unaffected (prebuilt lib ships with the repo).
- Demo seed does not include the identity-registration post yet (roadmap R3); `seed.js` rebuilds `kb.sqlite` in place and does not auto-render `posts/*.md` — run `node tools/render.js` after seeding (auto-render consistency planned in R3).
- Verified combination: macOS (arm64) + Node 25.8.0 + DSH 0.2.0-rc.2; other platforms unverified.
- End-to-end DSH wiring docs and verification scripts are upcoming (R4).
