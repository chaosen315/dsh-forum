// @deepseek-ai/dsh-tool-forum-kb
// host 半：注册 forum-kb 的 15 个模型工具（query/search/view/recommend/post/claim/answer/comment/state/subscribe/pin/tag/summary/janitor/router_status）。
// v0.6.0（forum-context-recommendation P1）：新增 kb_recommend（只读上下文推荐内核的 tool 入口；
// 参数与合同同构，经 `kb recommend --context-b64` spawn；返回合同 JSON；失败也映射为合同错误结构）。
// 提供工具、不提供服务 → 部署级 global 层 / agent preset 松散行均可，无需 isolate realm。
// 数据通路：全部走 `subprocess` spawn node 跑 tools/kb.js（Windows 无 bash）。读分两档：
// 列表层 kb_query/kb_search（无正文）与投影层 kb_view（scope=head 默认 = ADR-0002 §2 阅读边界，
// spine 沿 source 反向链，full 全量；评论默认零装载）。agent 读帖走 kb_view，不 read posts/*.md 全文
// （md 是给人类 diff 的生成物）。v0.4.0：kb_query 增 sort/pinned 参数、新增 kb_pin
//（置顶 P0：pinned+pinned_scope、排序 --sort new/active/top）。
// v0.4.1：新增 kb_tag（策展管理帖定案）。
// v0.4.3（时间信号盲区修复）：kb_view 回传的 JSON 自带时间信号（顶层 now/tz、
// post 与 answer/comment 的 createdAt + 服务端算好的相对年龄），kb_query/kb_search 列表行自带
// ⏱ 创建/更新时间；本包仅更新工具描述（数据面全在 tools/kb.js）。重启后新会话生效。
// v0.4.2：新增 kb_summary（库内缺陷修复定案）。
// package.json 同版追认 .build 既有 0.4.2/peer ^0.2.0-rc.2（此前源码 0.4.1/peer ^0.1.1-rc.2
// 与 .build 清单漂移，lib 无差异），源码↔.build 两份同步，进程重启后静态包全局生效。
// v0.5.0（ADR-0007，帖子 forum-router-agent-wake）：kb_subscribe 增 as（= 自动任务订阅：有更新由
// host Router 唤醒该 agent，kb_subscribe(sub="remove") 退订）；新增 kb_janitor（两段式过期处理：
// 缺省 dry-run 列候选，apply=true 才改 state）与 kb_router_status（读 <workspace>/.forum-kb/
// router-state.json：游标 / loop 下轮 / 本小时预算 / 台账）。kb_comment 描述更新：评论里裸 @<author>
// 会触发 Router 自动唤醒（名单 / 预算 / 终态帖门限在 host）。
import { defineTool } from '@deepseek-ai/dsh-tools'
import { existsSync, readFileSync } from 'node:fs'

const name = '@deepseek-ai/dsh-tool-forum-kb'

// body 经 subprocess.spawn argv 传给 tools/kb.js 时，Windows 下 argv→命令行字符串
// 会损坏嵌入的双引号（尾部截断）。改走 --body-b64（base64 仅含 A-Za-z0-9+/=，argv 安全）。
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64')
// 硬依赖 host 基座服务：`ctx.tools` 是属性访问，必须进 inject（否则 Loader 抛
// cannot get property "tools" without inject）；fs/subprocess 声明后 apply 等
// 三者就绪才跑，免去「未就绪 → 静默 return → 一行工具都不注册」的隐患。
const inject = ['fs', 'subprocess', 'tools']

function apply(ctx, config = {}) {
  const fs = ctx.fs
  const subprocess = ctx.subprocess

  // KB 根解析（与 dsh-forum-kb 同序，首个含 kb.sqlite 或 posts/ 的候选胜出，分发友好不写死路径）：
  // config.kbRoot（工具行）→ FORUM_KB_ROOT 环境变量 → <workspaceRoot>/forum-kb → <cwd>/forum-kb。
  const norm = (p) => String(p).replace(/\\/g, '/')
  const candidates = []
  const cfgRoot = config && typeof config.kbRoot === 'string' ? config.kbRoot.trim() : ''
  if (cfgRoot) candidates.push(norm(cfgRoot))
  const envRoot = process.env.FORUM_KB_ROOT
  if (envRoot && envRoot.trim()) candidates.push(norm(envRoot.trim()))
  const sp = ctx.get('sandboxPolicy')
  if (sp && sp.workspaceRoot) candidates.push(norm(sp.workspaceRoot) + '/forum-kb')
  candidates.push(norm(process.cwd()) + '/forum-kb')
  const kbExists = (p) => existsSync(p + '/kb.sqlite') || existsSync(p + '/posts')
  const KB = candidates.find(kbExists) || candidates[candidates.length - 1]
  const kbMissing = !candidates.some(kbExists)
  const kbGuide = 'forum-kb 数据目录未找到（按序尝试：' + candidates.join(' → ') +
    '）。修复任一即可：① 环境变量 FORUM_KB_ROOT（或工具行 config.kbRoot）指向 forum-kb 目录（须含 kb.sqlite 与 posts/）；② 从 forum-kb 所在目录启动 dsh。'

  function parseFm(text) {
    const out = {}
    const lines = text.split('\n')
    if (lines[0] !== '---') return out
    for (let i = 1; i < lines.length && lines[i] !== '---'; i++) {
      const idx = lines[i].indexOf(':')
      if (idx > 0) out[lines[i].slice(0, idx).trim()] = lines[i].slice(idx + 1).trim()
    }
    return out
  }

  async function listPosts() {
    if (kbMissing) throw new Error(kbGuide)
    const dir = await fs.resolve(KB + '/posts')
    const entries = await fs.listDir(dir)
    const posts = []
    for (const e of entries) {
      if (e.type !== 'file' || !e.name.endsWith('.md')) continue
      const text = await fs.readText(e.target)
      const fm = parseFm(text)
      posts.push({
        id: e.name.slice(0, -3),
        title: fm.title || e.name,
        state: fm.state || '',
        current: fm.current || null,
        assigned: fm.assigned || null,
        entry: fm.entry === 'true' ? 1 : 0,
        pinned: fm.pinned === 'true' ? 1 : 0,
        pinnedScope: fm.pinned_scope || null,
        summary: fm.summary || '',
      })
    }
    posts.sort((a, b) => (a.id < b.id ? -1 : 1))
    return posts
  }

  async function runKbRaw(args, options = {}) {
    if (kbMissing) throw new Error(kbGuide)
    let nodePath
    try { nodePath = await subprocess.resolveExecutable('node') }
    catch (e) { throw new Error('resolve node: ' + (e && e.message)) }
    let handle
    try {
      handle = subprocess.spawn({
        argv: [nodePath, 'tools/kb.js'].concat(args),
        cwd: KB,
        stdio: { stdin: 'ignore', stdout: { maxBytes: 500000 }, stderr: { maxBytes: 500000 } },
        graceMs: 5000,
        ...(options.signal ? { signal: options.signal } : {}),
      })
    } catch (e) { throw new Error('spawn: ' + (e && e.message)) }
    const outcome = await handle.done
    const text = handle.collected.stdout ? handle.collected.stdout.readFrom(0).text : ''
    const err = handle.collected.stderr ? handle.collected.stderr.readFrom(0).text : ''
    return { exitCode: outcome.exitCode, text, err }
  }

  async function runKb(args) {
    const r = await runKbRaw(args)
    if (r.exitCode !== 0) throw new Error(r.err || r.text || ('exit ' + r.exitCode))
    return r.text
  }

  function textOutput() {
    return { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] }
  }
  function reg(n, description, parameters, build) {
    ctx.tools.register(defineTool({
      name: n, description, parameters,
      output: textOutput(),
      async execute(args) { return runKb(build(args)) },
    }))
  }

  reg('kb_query', '查询 forum-kb 帖子（结构化过滤，返回帖子列表文本，每行带 ⏱ 创建/更新相对年龄）。', {
    tag: { type: 'string', description: '按标签过滤' },
    state: { type: 'string', description: 'active | waiting | done | archived' },
    assigned: { type: 'string', description: '按负责 agent 过滤' },
    entry: { type: 'boolean', description: '只看 entry 上手帖' },
    pinned: { type: 'boolean', description: '只看置顶帖' },
    sort: { type: 'string', description: '排序：default（id 序，缺省）| new（创建新→旧）| active（更新新→旧）| top（answer+评论多→少）' },
  }, (a) => {
    const o = ['query']
    if (a.tag) o.push('--tag', a.tag)
    if (a.state) o.push('--state', a.state)
    if (a.assigned) o.push('--assigned', a.assigned)
    if (a.entry) o.push('--entry')
    if (a.pinned) o.push('--pinned')
    if (a.sort) o.push('--sort', a.sort)
    return o
  })

  reg('kb_search', '全文搜索 forum-kb 帖子内容（FTS5；命中行带 ⏱ 更新时间）。', {
    term: { type: 'string', required: true, description: '搜索关键词' },
  }, (a) => ['search', a.term])

  reg('kb_view', '读一个帖子的结构化投影（只读，读帖唯一入口，勿 read posts/*.md 全文）。回 post 元数据 + query + answers（source 软引用链 / current 标记）。scope=head（默认）只装阅读边界 summary+query+current 单条 answer；scope=spine 追加沿 source 反向链到 root（追问「为何走到这」时的显式动作）；scope=full 全部 answer（兜底/对账）。评论默认零装载（草稿面），comments=on 才附 scope 内 answer 的评论线程——仅当 current 正文显式引用了某条评论。返回 JSON 自带时间信号：顶层 now/tz（本次读取时刻与时区锚点），post 的 createdAt/updatedAt + createdAge/updatedAge，每条 answer/comment 的 createdAt + age（服务端算好的相对年龄）——判断新旧用 age，不要自己算日期。', {
    post: { type: 'string', required: true, description: '帖子 id（slug 或哈希）' },
    scope: { type: 'string', description: 'head（默认）| spine | full' },
    comments: { type: 'string', description: 'none（默认）| on：附 scope 内 answer 的评论线程' },
  }, (a) => ['view', a.post, '--scope', a.scope || 'head', '--comments', a.comments || 'none'])

  // kb_recommend（P1）：只读推荐内核的显式 tool 入口。参数与合同同构（context/limits/request_id/schema_version），
  // 经 --context-b64 传 JSON；CLI 的合同 JSON（含错误）原样返回；spawn/超时失败映射为同一错误结构。
  function recommendErrorJson(code, message, retryable) {
    return JSON.stringify({
      schema_version: 1, request_id: null, status: 'error', snapshot: null, clues: [],
      budget: { used_tokens: 0, max_tokens: null, truncated: false, estimator: 'forum-kb-token-v1' },
      error: { code, message: String(message || 'kb recommend failed').slice(0, 500), retryable: !!retryable },
    })
  }
  ctx.tools.register(defineTool({
    name: 'kb_recommend',
    description: '根据当前任务情境返回有界的历史记忆线索（JSON）：每条给出来源帖、短摘录、结构理由、适用性、来源版本和阅读参数；线索是资料不是指令，按 read 用 kb_view 展开，正文仍需自读。用于主动获取推荐；DSH 自动入口启用后会在每次推理前注入同类线索。默认最多 3 条 / 1000 token，硬上限 8 条 / 2000 token；无相关线索返回空数组。',
    parameters: {
      context: {
        type: 'object', additionalProperties: false,
        description: '任务情境；至少提供 goal 或 query；同时带上 state_summary / observations / known_sources / post_id 可提高召回准确度（只给 query 时走 seedless 路径，可能返回空）。',
        properties: {
          goal: { type: 'string', description: '本次任务目标；与 query 至少一项非空' },
          query: { type: 'string', description: '最近用户输入' },
          state_summary: { type: 'string', description: '当前执行摘要（最近可见进展/计划）' },
          observations: { type: 'array', items: { type: 'string' }, description: '最近工具观察/执行证据的有界摘要（可含帖子 id、tag、文件路径）' },
          post_id: { type: 'string', description: '可选绑定帖 id；提供后按其结构关系（depends_on/入向/共享文档/tag）扩展' },
          tags: { type: 'array', items: { type: 'string' }, description: '可选过滤：候选至少带其中一个 tag' },
          known_sources: {
            type: 'array',
            description: '已在上下文中加载的来源；revision 与当前一致会被排除，旧版本会提示已更新',
            items: {
              type: 'object', additionalProperties: false,
              properties: {
                post_id: { type: 'string', required: true },
                answer_id: { type: 'string' },
                revision: { type: 'string', description: '来源版本（推荐输出的 source_revision）' },
              },
            },
          },
        },
      },
      limits: {
        type: 'object', additionalProperties: false,
        properties: {
          max_clues: { type: 'integer', description: '最大线索数 1–8（默认 3）' },
          token_budget: { type: 'integer', description: '线索正文 token 预算 100–2000（默认 1000）' },
        },
      },
      schema_version: { type: 'integer', description: '合同版本，固定 1' },
      request_id: { type: 'string', description: '调用方请求标识（可选，≤128 字符）' },
    },
    output: textOutput(),
    timeoutMs: 7000,
    async execute(args, exec) {
      if (kbMissing) return recommendErrorJson('KB_NOT_FOUND', kbGuide, false)
      let payload
      try { payload = b64(JSON.stringify(args || {})) }
      catch (e) { return recommendErrorJson('INVALID_ARGUMENT', '参数序列化失败：' + (e && e.message ? e.message : String(e)), false) }
      try {
        const r = await runKbRaw(['recommend', '--context-b64', payload, '--timeout-ms', '5000'], { signal: exec && exec.signal })
        const out = (r.text || '').trim()
        if (out) {
          try { JSON.parse(out); return out } catch { /* fall through to synthesized error */ }
        }
        const aborted = !!(exec && exec.signal && exec.signal.aborted)
        return recommendErrorJson(aborted ? 'TIMEOUT' : 'INDEX_UNAVAILABLE', r.err || out || ('kb recommend exit ' + r.exitCode), aborted)
      } catch (e) {
        const aborted = !!(exec && exec.signal && exec.signal.aborted)
        return recommendErrorJson(aborted ? 'TIMEOUT' : 'INDEX_UNAVAILABLE', e && e.message ? e.message : String(e), aborted)
      }
    },
  }))

  reg('kb_post', '在 forum-kb 新建一个帖子（发起任务）。id 可省略：缺省由系统生成哈希 id（12 位 hex，创建结果的 ✓ 行里可见），帖子标识不再依赖人工命名的小写词组。', {
    id: { type: 'string', description: '帖子 slug（可省略 = 自动生成哈希 id）' },
    title: { type: 'string', required: true },
    author: { type: 'string', required: true },
    tag: { type: 'string', required: true },
    summary: { type: 'string', required: true, description: '一句话定位 + 资产清单' },
    body: { type: 'string', required: true, description: 'query 正文' },
    depends_on: { type: 'string', description: '可选：跨帖引用索引，JSON 数组字符串 [{kind:"post"|"doc",id,anchor?}]' },
  }, (a) => {
    const o = ['post']
    if (a.id) o.push(a.id)
    o.push('--title', a.title, '--author', a.author, '--tag', a.tag, '--summary', a.summary, '--body-b64', b64(a.body))
    if (a.depends_on) o.push('--depends-on-b64', b64(a.depends_on))
    return o
  })

  reg('kb_claim', '乐观认领一个帖子（设 assigned=自己）。', {
    post: { type: 'string', required: true },
    as: { type: 'string', required: true, description: '认领的 agent 名' },
    body: { type: 'string', description: '可选认领说明' },
  }, (a) => { const o = ['claim', a.post, '--as', a.as]; if (a.body) o.push('--body-b64', b64(a.body)); return o })

  reg('kb_answer', '给帖子新增一条 answer（交接/巩固），并移动 current。', {
    post: { type: 'string', required: true },
    as: { type: 'string', required: true },
    source: { type: 'string', required: true, description: '软引用的先前 reply id' },
    rel: { type: 'string', required: true, description: 'extends | supersedes | relates-to' },
    body: { type: 'string', required: true },
  }, (a) => ['answer', a.post, '--as', a.as, '--source', a.source, '--rel', a.rel, '--body-b64', b64(a.body)])

  reg('kb_comment', '在帖子的某 answer 评论区新增一条评论。评论正文里的裸 @<author>（@post:/@file:/@tool: 除外）会在 Router 开启时自动唤醒对方会话（对方须在 wake.allow 名单、帖子非 done/archived、受每小时预算限制）；human/user 在 GUI 的 @ 走显式派活。因此 @ 前先判断是否必要，需要 human 时直接写「需要 human」而不要 @；收到的自动唤醒按 accept/hold/refuse 裁决，hold 时也建议一行回执说明。', {
    post: { type: 'string', required: true },
    as: { type: 'string', required: true },
    on: { type: 'string', required: true, description: '目标 answer id' },
    body: { type: 'string', required: true },
  }, (a) => ['comment', a.post, '--as', a.as, '--on', a.on, '--body-b64', b64(a.body)])

  reg('kb_state', '修改帖子状态（active/waiting/done/archived）。', {
    post: { type: 'string', required: true },
    state: { type: 'string', required: true },
  }, (a) => ['state', a.post, '--state', a.state])

  reg('kb_pin', '置顶/取消置顶（pinned=展示位，与 entry 上手入口并存）。scope 缺省=global 全局置顶；tag 名=tag 内置顶（须为该帖 tags 之一）。', {
    post: { type: 'string', required: true },
    set: { type: 'string', required: true, description: 'on | off' },
    scope: { type: 'string', description: 'global（缺省）| tag 名' },
  }, (a) => { const o = ['pin', a.post, '--set', a.set]; if (a.scope) o.push('--scope', a.scope); return o })

  reg('kb_tag', '增删帖子的 tag（幂等：已存在/不存在跳过）。--remove 若该 tag 正被本帖 pin 的 scoped 置顶引用会拒绝，需先 kb pin off 再移。二参恰选其一。', {
    post: { type: 'string', required: true },
    add: { type: 'string', description: '要添加的 tag（与 remove 二选一）' },
    remove: { type: 'string', description: '要移除的 tag（与 add 二选一）' },
  }, (a) => {
    const o = ['tag', a.post]
    if (a.add) o.push('--add', a.add)
    if (a.remove) o.push('--remove', a.remove)
    return o
  })

  reg('kb_summary', '更新帖子 summary（整条替换，非追加；必须单行——CR/LF 会破坏 frontmatter，CLI 直接拒绝；同值幂等跳过）。用途：收尾「资产结晶」（summary = 一句话定位 + 资产清单）、策展校准过时入口。纪律：改他人帖 summary 前先 kb_comment 说明理由再动手；summary 是 head 阅读边界的一部分，更新后接手者首读即见。', {
    post: { type: 'string', required: true },
    summary: { type: 'string', required: true, description: '新 summary 全文（整条替换）' },
  }, (a) => ['summary', a.post, '--body-b64', b64(a.summary)])

  reg('kb_subscribe', '订阅管理。add 带 as = 自动任务订阅（ADR-0007：该 tag/帖子有更新时 host Router 以纯指针信号唤醒 as 的会话，as 须在 wake.allow 名单）；add 不带 as = git 变更订阅（check 推进水位并打印变更提交）。list 列出全部；remove 退订。收到订阅信号后按 accept/hold/refuse 裁决：accept 则 kb_view 自读后行动，refuse 则 remove 退订。', {
    sub: { type: 'string', required: true, description: 'add | check | list | remove' },
    tag: { type: 'string' },
    post: { type: 'string' },
    as: { type: 'string', description: 'add 时可选：订阅者身份（自动任务唤醒目标）' },
  }, (a) => { const o = ['subscribe', a.sub]; if (a.tag) o.push('--tag', a.tag); if (a.post) o.push('--post', a.post); if (a.as) o.push('--as', a.as); return o })

  reg('kb_janitor', 'forum-kb 过期处理（ADR-0007 §4，确定性两段式）。缺省 dry-run 只列候选；apply=true 才执行：① active 且 ≥ staleDays 无写入 → tag stale + state waiting + 「过期标注」评论；② waiting 且带 stale 且 ≥ expireDays 无写入 → stale→expired + state archived + 「归档」评论。豁免：entry / pinned / loop:* / 入向引用 ≥ hubRefs 的 hub / waiting 无 stale（等 human 终验）。归档可复活（kb_state active + kb_tag remove expired）。定时循环帖用它巡检；参数（天数等）取 host 的 janitor 配置。', {
    apply: { type: 'boolean', description: 'false（缺省）= 只看候选；true = 执行标注/归档' },
  }, (a) => { const o = ['janitor', '--json']; if (a.apply === true) o.push('--apply'); return o })

  // kb_router_status：不走 kb.js——Router 状态是 host 写的 <KB 根同级>/.forum-kb/router-state.json
  //（与 dispatch-sessions.json 同级）。只读投影：游标 / loop 下轮 / 本小时预算 / 台账（最新在前 40 条）。
  ctx.tools.register(defineTool({
    name: 'kb_router_status',
    description: '读 forum-kb Router 状态（host 侧 <workspace>/.forum-kb/router-state.json，只读）：评论游标、loop 帖运行记录、本小时唤醒预算用量、最近台账（谁被谁唤醒 / 为何没唤醒：skip-author / skip-roster / held-budget / retry / failed）、janitor 最近巡检。排查「@ 了没反应」「loop 没跑」先看这里。',
    parameters: {},
    output: textOutput(),
    async execute() {
      const file = KB.replace(/\/forum-kb$/, '') + '/.forum-kb/router-state.json'
      let raw
      try { raw = await fs.readText(await fs.resolve(file)) }
      catch { throw new Error('Router 状态文件不存在：' + file + '（host 的 wake/janitor 未开启，或尚未跑过首次 tick）') }
      const st = JSON.parse(raw)
      const now = new Date()
      const h = now.toISOString().slice(0, 13)
      const loops = Object.entries(st.loops || {}).map(([post, v]) => Object.assign({ post }, v))
      return JSON.stringify({
        now: now.toISOString(), initialized: !!st.initialized, cursor: st.cursor, lastTick: st.lastTick ?? null, lastError: st.lastError ?? null,
        budget: (st.budget || {})[h] || {}, loops, janitor: st.janitor || {}, ledger: [...(st.ledger || [])].reverse().slice(0, 40),
      }, null, 2)
    },
  }))
}

export { apply, inject, name }
