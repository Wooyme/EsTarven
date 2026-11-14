# 当前章节模型

世界与档案管理位于 `src/tarven/world-store.ts`；轮次引用与曝光证据位于 `src/tarven/turn-store.ts`；章节绑定与发布仍由 `ChapterStore` 管理。旧 Git 世界管理模块、空 Git 初始化函数、分支元数据和分支切换／回退服务均已删除。现有 `branches/main` 仅保留物理存储位置，读取接口不再接收分支参数。

主线与单元剧各自串行、彼此并行。章节原生会话绑定由 `ChapterStore` 管理，章节操作位于原生故事脉络 Tab。单元剧固定已有角色和一个地点，档案写入文件即可用于选择，无需等待来源主线结束。

世界背景、共享档案、章节开篇和章末存档分离。`STORY.md` 不再生成或注入。章节整理使用 `tarven-archive` 原生受管理任务，读取有效原始对话，排除撤回的对话；草稿由玩家编辑确认，发布状态原子写入 `chapters.json`，正文另存 Markdown。主线设定修订随确认纪要发布，由文件读取层叠加；单元剧仅发布总结。

`sessionEdit` 使用原生 Session surface replacement 保留同一个 session ID 和不可变原始证据。撤回无偏好反馈；重新生成先运行所选领域 Observer，再注入结果并发送原操作。运行时 Git 提交与文件回退已经删除。旧世界分叉接口不再向客户端暴露。`branches/main` 仅保留为共享设定存储目录。

验证：`pnpm test`、`pnpm run lint`、`pnpm run build`。原生 Session 测试覆盖撤回及重新生成顺序；独立章节测试覆盖类型限制、候选校验、草稿隔离和确认发布。

## 历史实施记录（以下描述旧模型，不代表当前行为）

> 当前架构：独立服务器与模型代理已删除。Host、Client、Remote 构建入口为 `scripts/build-plugin.ts`；原生启动入口为 `scripts/start-dsh.ts`。本文旧阶段评估数据保留供参考。

# Tarven — DSH 仓库勘察与实施笔记 (`IMPLEMENTATION_NOTES.md`)

## 1. 仓库现状与 DSH 安装版本核对

- **包管理与本地宿主**：默认使用 `pnpm@12.16.1`，插件纳入 `pnpm-workspace.yaml`，只维护 `pnpm-lock.yaml`。`@deepseek-ai/dsh` 链接到 `../deepseek-harness/apps/cli`，插件的工具 API 链接到同一宿主源码包，避免重复安装 DSH 引发服务身份冲突。安装、构建与启动命令以 [README](../README.md#2-快速运行与验证命令) 为准。
- **Profile 目录隔离**：`scripts/start-dsh.ts` 以脚本位置解析项目根目录，`src/tarven/dsh-profile.ts` 直接调用 DSH 的 `resolveDshHome()`，沿用全局 home（默认 `~/.dsh`，可由 `DSH_HOME` 覆盖）。为当前 `TARVEN_PROFILE`（默认 `EsTarven`）生成运行时 overlay，将 JSON 存储、会话持久化与默认 cwd 定位到 profile 内。插件通过 `workspaceRegistry.initializeDefault()` 登记同一个 `workspace/`，不依赖系统 Documents 路径或 `xdg-user-dir` shim。旧的工作区登记和 Session header 会保留历史绝对 cwd，单改启动 cwd 无法修复；本次不提供兼容或自动迁移，旧文件由用户自行拷贝。
- **开发 profile**：启动服务自动创建全局 DSH home 下的 `profiles/EsTarven/`，加载 Base、Web App 与 Tarven bundle；重启保留已有用户配置，更新插件链接和运行时目录 overlay。模型密钥通过环境或 `.env` 配置。
- **启动兼容修正**：Host 插件通过 Cordis 的服务名称数组声明 `tools`、`systemPrompt`、`agents`、`workspaceRegistry`、`typert`、`subagents` 依赖；旧 `{ optional: [...] }` 写法会被解释成等待名为 `optional` 的服务。服务接收 SIGINT/SIGTERM 后终止 DSH 子进程并退出，以便重启释放端口。
- **原生 Character 子会话**：`design_character` 将当前执行 Agent 传给 `ctx.subagents.startActivation()`，使用 `spawn`、独立 `tarven-character` preset 与 `delivery: 'caller'`。原生管理器记录父会话 catalog、子会话 lineage 和 preset，提供 `structured_output` 捕获及生命周期清理；超时或父调用取消时释放 activation。Character preset 在创建/恢复时安装只读 shell、检索先决条件与结构化结果校验。Tarven 的共创绑定、Story prompt、归档及输入栏排除原生子会话。可从 DSH 页头子 Agent 菜单进入子会话再查看「轨迹」，无需另建日志 UI。
- **会话导航回归修复**：删除依赖 `game.phase` 从共创变为正文的前端自动跳转 effect；初次加载的空状态和已完成篇章之间的切换不能视为“刚完成共创”。移除 Host 的未绑定会话自动建篇与默认共创 prompt，状态刷新不再调用 `/bind`；绑定只发生在用户明确创建会话后、打开和发送首条消息之前。完成共创保留原会话，按钮明确进入正文并优先复用分支已有的原生会话。
- **世界与场景原生子会话**：`consult_world` / `consult_scene` 通过 `ConsultationRunners` 接入原生 `spawn`；与角色设计共用 `managed-task.ts` 的父会话校验、超时、取消及释放流程。`TarvenService` 注入当前分支故事、设定集与正确的玩家标识，Observer 再补领域摘要。独立 preset 禁用继承工具，只保留 activation 内的 `structured_output`，在提交时校验必填字段。工具返回形状不变；直接 HTTP driver 留给独立运行路径与测试，原生调用失败不降级。UI 反馈分析没有改成 Story 工具子会话。
- **本地数据修复**：现有 `game-1/main` 缺少 `.tarven-branch.json`，已根据游戏 ID 与原始创建时间补齐主线元数据，保留已有故事文件。

- **仓库初始状态**：初始仓库为空白模板（无历史单 Observer 或旧版记忆目录），因此可直接建立符合 PLAN v3 规范的 `workspace/` 目录结构，无旧数据兼容包袱。
- **已安装 DSH 版本**：`@deepseek-ai/dsh@0.2.2-rc.2`（包含 `@deepseek-ai/dsh-base@0.2.2-rc.2`、`@deepseek-ai/dsh-web-app@0.2.2-rc.2`、`@deepseek-ai/dsh-web-frontend@0.2.2-rc.2`、`@deepseek-ai/dsh-client-ui-slots@0.2.2-rc.2`、`@deepseek-ai/dsh-tools@0.2.2-rc.2`、`@deepseek-ai/dsh-system-prompt@0.2.2-rc.2`、`@deepseek-ai/dsh-session@0.2.2-rc.2`、`@deepseek-ai/dsh-agent@0.2.2-rc.2`、`@deepseek-ai/dsh-subagent@0.2.2-rc.2`、`@deepseek-ai/dsh-llm@0.2.2-rc.2`、`@deepseek-ai/cordis@4.1.0`）。
- **本机系统工具**：
  - `git` (`/usr/bin/git`)：支持完整的 Git 仓库初始化、`git commit` 检查点、`git worktree add` / `git checkout -b` 独立分支工作树管理。
  - `find` (`/usr/bin/find`)、`grep`、`cat`、`sed`、`awk`：支持 Shell 检索；提供 `rg` 兼容脚本或 `grep -rnE` 供 Story Agent 与 Observer 在受限路径内检索 Markdown 与 JSONL 文件。
- **开源项目与许可证核查**：
  - `@deepseek-ai/dsh*`：BSD-3-Clause / MIT，完全兼容。
  - `flizzywine/dsh-tavern`：仅勘察其 `package.json` 的 `dsh.bundle.patch` / `dsh.client` 声明结构及 `window.__ModuleLoader__.load` 打包约定，不搬运其代码。

---

## 2. 真实 DSH API 勘察细节

### 2.1 插件与 Profile 组装 (`@deepseek-ai/dsh-app-boot` & `@deepseek-ai/dsh-client-modules`)
- DSH Profile 通过 `package.json` 中的 `dsh.profile.bundles`（如 `["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-tarven-plugin"]`）按顺序叠加 `cordis.patch.yml`。
- 插件包 `dsh-tarven-plugin` 在 `package.json` 中声明：
  - `"exports": { ".": "./lib/index.js", "./client": "./lib/client.js", "./package.json": "./package.json" }`
  - `"dsh": { "bundle": { "patch": "./cordis.patch.yml" }, "client": { "platform": "web", "inject": ["@deepseek-ai/dsh-client-ui-slots", "@deepseek-ai/dsh-client-ui-conversation", "@deepseek-ai/dsh-client-ui-chat", "@deepseek-ai/dsh-client-ui-session"] } }`
- **Host 侧**：Cordis 加载 `./lib/index.js` 的 `apply(ctx)`，注入 `llm`、`tools`、`systemPrompt`、`session`、`agent`、`webServer`、`agentDefaultModel`。
- **Client 侧**：`@deepseek-ai/dsh-client-modules` 自动扫描激活的 Loader 条目，把 `./lib/client.js` 注入 `window.__DSH_BOOT__` 并在浏览器端通过 `window.__ModuleLoader__.load({ id: 'dsh-tarven-plugin', factory(require) { ... } })` 挂载到 DSH 原生 WebUI 的 Cordis 客户端实例。

### 2.2 工具注册与权限守卫 (`@deepseek-ai/dsh-tools`)
- **真实 API**：`ctx.tools.register(defineTool({ name, description, parameters, output: { schema, render }, execute(args, exec) }))`。
- **调用上下文**：`exec.agent?.session?.id` 提供发起调用的 Session ID，`exec.signal` 提供 `AbortSignal`。
- **权限守卫**：`ctx.tools.guard((exec) => ToolGuardDenial | undefined)` 可在任意工具（包括 `bash`、`read_file`、`write_file`、`design_character`、`consult_world`、`consult_scene`）执行前校验调用方身份与目标路径，阻止 Story Agent 写 Observer 私有目录，阻止 Observer 修改游戏世界或其他 Observer 记忆。

### 2.3 动态上下文与缓存友好注入 (`@deepseek-ai/dsh-system-prompt`)
- **真实 API**：
  - `ctx.systemPrompt.section({ name, order, text: (context) => string, interpolate: false })`：注册静态稳定的 System Prompt 前缀（Node 0），避免每轮变动。
  - `ctx.systemPrompt.context({ name, order, text: (context) => string, interpolate: false, required: true })`：DSH 原生的缓存安全动态上下文结构（`PromptContext`）。Agent Loop 仅在完整当前快照（版本号）发生变化或被压缩移除时，将其作为 user-role 快照追加在保留的模型历史之后，从而保护前部 System Prompt 与历史对话的 KV Cache 前缀。
  - `LlmResolvedModelInfo.systemPromptUpdate = 'in-history'`：声明模型支持在历史序列中追加更新。

### 2.4 Session、完成回合边界与 Fork (`@deepseek-ai/dsh-session` & `@deepseek-ai/dsh-agent`)
- **真实事件**：`ctx.on('session/event', (session, event) => ...)`，其中：
  - `event.type === 'user/message'`：用户消息入列。
  - `event.type === 'assistant/message'`：助手完成消息落盘（含稳定 `event.data.id` 和 `event.seq`）。
  - `event.type === 'turn/end'`：完成回合边界（包含 `turn` 编号与 `seq`）。只在此边界提交 Git 检查点并绑定 `(gameId, branchId, turnId, sessionSeq, gitCommitHash)`。
- **Fork / Seed**：`ctx.sessions.fork(sourceSession, boundarySeq?, childSessionId?)` 复制精确的前缀事件并闭合未完成步骤；同时支持通过 Git Worktree 恢复对应回合的分支目录快照。

### 2.5 Observer 独立会话与上下文轮换 (`@deepseek-ai/dsh-agent` / Fresh Session Runner)
- **勘察结论**：DSH 的 `subagent_fork` 会继承父 Agent 完整历史，不适合 Observer；DSH 的 `ctx.agents.create({ sessionId, meta: { origin: 'subagent', delegationDepth: 1, cwd }, setup })` 或基于 `ctx.llm.stream()` 的独立短期 Observer Session 可以完全脱离 Story Agent 历史。
- **实施方案**：每个 Observer（`character`、`plot`、`world`、`scene`、`writing`）维护独立的逻辑身份、专属文件目录（`AGENT.md`、`MEMORY.md`、`HYPOTHESES.md`、`SUMMARY.md`、`observations/`）和短期 Session 实例（记录 `sessionId`、`turnCount`、`contextBytes`）。当超过可配置上下文预算（如 `maxTurnsPerSession` 或 `maxContextBytes`）或批次结束时，先将整理后的 `MEMORY.md` / `HYPOTHESES.md` / `SUMMARY.md` 原子落盘并提交任务游标，再轮换到全新 Session，续接时仅注入 `AGENT.md` + 精炼记忆摘要 + 待处理事件引用。

### 2.6 DSH Web Client Slots (`@deepseek-ai/dsh-client-ui-slots`)
- 在 DSH 原生 WebUI 的基础上通过 `ctx.slots.inject(key, () => ctx.slots.register(options, Component))` 扩展：
  1. `conversation.chat.assistant-actions`（`scope: 'session'`, `ownerProps: { messageId }`）：在每条 Story Agent 回复下方挂载显式 **「剧情评价」**（直连 `PlotObserver`）、**「文风评价」**（直连 `WritingObserver`）与 **「回退/重生成」**（无理由直接生效，或可选勾选领域原因）按钮。
  2. `conversation.input.dock`（`scope: 'session'`）：在输入框上方挂载 **新游戏多轮共创控制栏**（共创阶段：召唤 `consult_world`、设置本局口味 `DIRECTION.md`、一键确认进入第一幕）与 **游戏状态/快捷反馈条**（游玩阶段：当前游戏与分支切换、快捷打开角色卡/地点卡/设定卡评价）。
  3. `conversation.session.header.utilities`（`scope: 'session'`）：在会话顶部挂载当前游戏/分支标识与快捷抽屉入口。
  4. `conversation.view`（`scope: 'session'`）：在 DSH 会话视图标签栏（紧邻原生 `Chat` 与 `Trajectory`）注册四个原生扩展视图：
     - `tarven:cards`（**角色 / 地点 / 世界设定卡**）：浏览当前分支世界文件并对角色卡（→ `CharacterObserver`）、地点卡（→ `SceneObserver`）、世界设定卡（→ `WorldObserver`）提交显式反馈。
     - `tarven:preferences`（**偏好摘要与画像纠正**）：查看五领域 `SUMMARY.md`、跨局 `PROFILE.md`、本局 `DIRECTION.md`，并提交明确区分「仅影响本局」或「影响长期画像」的偏好纠正。
     - `tarven:branches`（**Git 分支与时间线回退**）：查看每个已完成回合绑定的 Session Seq 与 Git Commit 快照，支持任意回合无理由或带可选原因回退/分叉。
     - `tarven:debug`（**调试观测器**）：按需开启，查看 `design_character` / `consult_world` / `consult_scene` 工具调用、`Hypothesis` / `Exposure`（区分 `planned` 与 `actual` 关键词）/ `Feedback` / `Inference` 事件流、Observer Session 轮换记录与 `PromptContext` 缓存命中统计。

---

## 3. 功能 → 已有实现/API → 需要补充的最小适配 → 验证方式

| 功能模块 | DSH 已有实现 / 本机能力 | 需要补充的最小适配 (`dsh-tarven-plugin`) | 验证方式 |
|---|---|---|---|
| **DSH 宿主与 WebUI 启动** | `@deepseek-ai/dsh` (`dsh --profile EsTarven`), `@deepseek-ai/dsh-host-webserver`, `@deepseek-ai/dsh-client-connection` | 编写 `dsh-tarven-plugin` 包与 `cordis.patch.yml`；启动准备脚本直接启动 DSH，浏览器使用原生启动链接与 Cookie 认证；插件通过 Typert Remote 提供业务服务 | 浏览器打开 `http://localhost:3000` 验证渲染原生 DSH WebUI 及 Tarven Slot 扩展 |
| **受限 Shell 与文件世界** | `@deepseek-ai/dsh-tool-bash`, Node `fs`, `child_process`, `/usr/bin/git`, `find`, `grep` | 沙箱化路径校验器（限制在当前分支 `workspace/games/<id>/branches/<branch>/` 可写，`players/<id>/PROFILE.md` 与 `SUMMARY.md` 只读，禁止写 Observer 私有目录） | 单元测试验证越权写拦截；集成测试验证 Story Agent 读写世界文件 |
| **回合检查点与 Git 分支回退** | `ctx.on('session/event')` (`turn/end`), `ctx.sessions.fork()`, `/usr/bin/git` | 在 `turn/end` 将活动分支目录提交 Git Commit 并绑定 Session `seq` + `messageId`；回退时从目标 Commit 检出新分支目录并标记旧分支后续 `Exposure` 为 `rejected` | 单元测试与 E2E 验证角色死亡回退后新分支不保留死亡状态，且旧 Exposure 保留在 `observer-events/` |
| **统一偏好观测协议 (POP v1)** | JSONL 文件追加存储 | 实现 `Hypothesis`、`Exposure`、`Feedback`、`Inference` 四类版本化 Envelope、幂等 `eventId`、稳定消息/工具引用及跨分支状态追踪 | 单元测试验证四类记录读写、幂等去重、跨分支引用与 `rejected` 状态转换 |
| **五个独立 Observer 与 Session 轮换** | `@deepseek-ai/dsh-llm`, `@deepseek-ai/dsh-agent` | 为 `character`、`plot`、`world`、`scene`、`writing` 建立独立目录（`AGENT.md`, `MEMORY.md`, `HYPOTHESES.md`, `SUMMARY.md`, `observations/`）、串行同域任务队列、可配置上下文预算与 Session 轮换器 | 单元测试验证五领域并发隔离、无语义路由器、超过阈值自动整理记忆并轮换新 Session |
| **Observer 创作工具化** | `@deepseek-ai/dsh-tools` (`defineTool`, `ctx.tools.register`) | 注册 `design_character`（创建正式角色前必调）、`consult_world`、`consult_scene`；返回结构化模板 + 候选关键词 + 探索假设引用，并记录 `planned` Exposure | 单元测试与 E2E 验证 `design_character` 返回模板、Story Agent 自主取舍、事后反馈归纳 `actual` 关键词 |
| **末尾偏好动态上下文** | `@deepseek-ai/dsh-system-prompt` (`ctx.systemPrompt.context`) | 将已发布 `plot/SUMMARY.md`、`writing/SUMMARY.md`、`scene/SUMMARY.md` 与本局 `DIRECTION.md` 组装为带版本号的短快照追加到会话末尾，保持 Node 0 System Prompt 不变 | 单元测试与评估脚本验证 `PromptContext` 版本更新与 `prompt_cache_hit_tokens` 命中率 |
| **WebUI 显式反馈入口** | `@deepseek-ai/dsh-client-ui-slots` (`ctx.slots.register`) | 在 `conversation.chat.assistant-actions`、`conversation.input.dock`、`conversation.view` 注册角色卡、地点卡、设定卡、单段文本「剧情/文风」双入口、无理由/可选理由回退、本局/长期偏好纠正与调试面板 | Playwright 浏览器快照与截图验证所有入口直接绑定对应 Observer，无后台语义路由 |
| **跨局画像与新游戏多轮共创** | DSH 聊天流 + `PROFILE.md` + `consult_world` | 新游戏处于 `co-creation` 阶段时读取跨局 `PROFILE.md` 协商世界观与开场；支持本局反向口味写入 `DIRECTION.md` 而不污染长期画像；玩家点击确认后初始化第一幕 | 单元测试与 Playwright E2E 验证跨游戏画像继承、本局口味覆盖与确认进入第一幕 |
