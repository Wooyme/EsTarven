# Tarven — DeepSeek Harness (DSH) 互动叙事与多维偏好学习插件 (v3)

Tarven 是构建在 **DeepSeek Harness (`@deepseek-ai/dsh@0.2.2-rc.2`)** 之上的互动文字游戏与可继承阅读偏好插件。本项目严格遵循《Tarven — 实施计划（v3：UI 显式反馈 + Observer 工具化 + 末尾偏好上下文）》，**直接在 DSH 原生 WebUI 的客户端插槽体系 (`@deepseek-ai/dsh-client-ui-slots`) 上扩展交互界面**，不建立脱离 DSH 的独立 WebUI。

---

## 1. 核心特性与架构亮点

1. **基于 DSH 原生 WebUI 插槽扩展 (Zero Standalone WebUI)**
   - `conversation.chat.assistant-actions`：在 DSH 聊天流每条助手消息操作栏直接挂载 **「剧情评价」** (`PlotObserver`)、**「文风评价」** (`WritingObserver`) 与 **章节操作入口**。
   - `conversation.view`：在与原生「对话」「轨迹」同级的顶部视图中挂载 **「设定集」**、**「故事脉络」**、**「阅读偏好」**，使用完整工作区阅读长文本与管理设定。
   - `sidebar.panellist`：左侧 **「开启新篇」** 可选择继承已有游戏的阅读偏好，再创建独立的共创会话，继续使用 DSH 原生 Chat；正式正文使用另一个独立会话。
   - 共创设定归档后，明确点击 **「开启第一幕」** 才创建正文会话；已有正文时显示 **「进入故事」** 并复用该会话。刷新、轮询或重进历史会话不会创建、绑定或自动跳转；未绑定会话允许直接报错。
   - 「情节感受」「文笔感受」使用轻量弹窗；设定集偏好在完整视图中编辑。这些反馈均提供可选文字输入，供玩家补充具体感受。
2. **连续世界、独立章节与确认存档**
   - `WorldStore` 负责世界设定和共享人物／地点档案，`ChapterStore` 负责章节生命周期与发布，`TurnStore` 只保存轮次引用及 Observer 证据。
   - 每个世界最多同时有一个主线章节和一个单元剧，各自结束存档后才能开启同类型下一章。每章绑定独立原生 Story session。
   - 世界背景只保存世界设定；人物、地点为共享文件档案。单元剧开章多选人物、选择一个地点，整个章节固定参与范围，不能创建新档案。
   - 主体身份独立于人物档案；简单主体用简短描述或标签记录人物、群体和其他意志，可长期保持简单，也可能不再出现。已有描述和事迹为后续章节提供灵感与事实约束；不设置数量预算或新增比例。实现细节、接口和验证记录见 [当前章节模型](docs/IMPLEMENTATION_NOTES.md#当前章节模型)。
   - 章节结束时从原生会话导出有效玩家文本与每轮最终正文，排除工具、注入、压缩摘要和撤回内容。不可变原文及说话者映射保存在章节目录，行号从 1 开始。
   - 整理任务生成带 `ownerIds` 和原文行号范围的 EventLog；多个主体共享事件。新主体、简单主体事迹向角色的转移及主线设定变更与事件一起确认发布，单元剧不修改主体与设定。
   - `chapters.json` 是章节、主体、事件与空间归属的原子提交点。归档后可逐条编辑事件及接续状态，原文不变；主体事迹与章节视图读取同一组记录。
   - 具名新角色首次登场前调用 `design_character`；已有简单人物需要命名或展开独立性格、背景时同样调用，未具名背景人物的简短互动可直接叙述。已有简单主体传 `subjectId`，尚未登记者通过 `constraints` 提供已有描写；设计保留已知事实，接受后把全部事迹转到新角色并删除简单主体；若明确属于已有角色，在章节整理确认时直接转移事迹。不保存主体到角色的关联字段或别名关系。
   - 已确认事件和原文通过分页工具按需读取，下一轮即可发现新增存档，不将完整正文复制进上下文。旧档不迁移。
   - 撤回只撤销最后一轮有效对话，不触发 Observer。重新生成须先选择反馈领域，可填写原因，等待 Observer 分析后再生成。两种操作都不修改人物、地点或世界文件。
   - 共享设定和轮次证据存放在 `games/<gameId>/world/`，章节目录与存档保存在同一游戏目录下。运行时仅使用此布局，不自动迁移旧数据。
3. **五个独立领域 Observer 与零语义路由器 (`src/tarven/observers.ts` & `protocol-store.ts`)**
   - 五个独立 Observer：`CharacterObserver`、`PlotObserver`、`WorldObserver`、`SceneObserver`、`WritingObserver`，各自拥有独立的 `MEMORY.md`、`HYPOTHESES.md`、`SUMMARY.md` 与 `observations/`。
   - **彻底取消语义路由器**：UI 入口直接决定目标 Observer（角色卡→Character、地点卡→Scene、设定卡→World、消息剧情按钮→Plot、消息文风按钮→Writing；未分类回退保持 `domain: 'shared'`，绝不猜测归因）。
   - **主动工具调用 (`ctx.tools`)**：注册 `design_character`（创建正式角色前强制调用）、`consult_scene`（正文阶段）。
   - **前缀缓存友好的动态偏好注入 (`ctx.systemPrompt.context`)**：将 `Plot`、`Writing`、`Scene` 的精炼摘要与本局 `DIRECTION.md` 组装为短结构化快照追加在生成上下文末尾，使稳定系统指令前缀保持高缓存命中率。

---

## 2. 快速运行与验证命令

环境要求：Node.js >= 24.9、pnpm 12.16.1。本项目通过 pnpm workspace 链接插件，并使用相邻的 `../deepseek-harness` 源码仓库作为 DSH 宿主；不再维护 Bun/npm 锁文件。`pnpm-lock.yaml` 是唯一依赖锁文件。

```bash
# 1. 安装并构建本地 DSH（首次运行或宿主源码更新后执行）
pnpm --dir ../deepseek-harness install --frozen-lockfile
pnpm --dir ../deepseek-harness run build

# 2. 安装本项目依赖、检查并构建
pnpm install --frozen-lockfile
pnpm run lint
pnpm test
pnpm run build

# 3. 可选：使用显式测试驱动运行 Stage F 离线评估
pnpm run evaluate

# 4. 配置 DeepSeek 模型密钥，再启动 DSH 原生 WebUI
cp .env.example .env
# 编辑 .env，填写自己的 DEEPSEEK_API_KEY
pnpm start
```

在 DSH 左侧「插件」页面中打开 `dsh-tarven-plugin` 的详情，可以通过按供应商分组的下拉菜单，为以下 10 个角色分别选择模型：开篇共创、故事正文、章节整理、人物设计、场景构思，以及人物、情节、世界、场景、文笔五类偏好分析。列表复用 DSH 原生模型目录，读取已配置供应商提供的模型；可点击「刷新模型列表」重新读取。密钥在 DSH 提供方设置中管理。

配置保存到当前 profile，重启后保留，无需手工修改配置文件。共创、正文和整理会话从下一轮对话开始使用新配置；构思 SubAgent 在下次调用时读取配置，重新打开的构思会话也会在下一轮读取配置；偏好分析从下一次分析开始生效。选择「沿用默认」分别沿用当前会话、父会话或 DSH 默认模型；清空已有会话的覆盖后会沿用该会话当前选中的模型，也可通过原生模型选择器调整。

共创、Story 和 SubAgent 通过 DSH 原生 Agent 执行；UI 反馈触发的偏好分析也通过 DSH LLM 提供方调用，不再固定为 `deepseek-chat`。密钥缺失、请求失败或响应无效时直接报错，不切换模型，也不生成本地替代内容。测试与离线评估显式注入固定测试驱动，不调用模型 API。

启动使用 DSH 原生全局 home（默认 `~/.dsh`），自动创建 `~/.dsh/profiles/EsTarven/`，按顺序加载 DSH Base、Web App 和 Tarven 插件。可用 `TARVEN_PROFILE` 选择其他 profile，用 `DSH_HOME` 覆盖全局 home；路径解析遵循 DSH 原生规则，支持 `~`，相对路径以启动进程的当前目录为基准，空值按未设置处理。当前 profile 的数据分别存放在：

- `workspace/`：故事、章节、玩家偏好，也是 DSH 原生会话的默认工作目录。
- `sessions/`：DSH 聊天记录。
- `storages/`：工作区登记与会话投影缓存。

启动器根据项目所在位置重新生成 `tarven-runtime.patch.yml` 中的目录配置，并使用相对路径链接插件；用户的 `cordis.patch.yml` 保留。无需 `xdg-user-dir` 脚本或旧环境中的固定目录。

**不兼容或自动迁移旧数据。** 原项目根目录的 `workspace/`、`.dsh-home/sessions/`、`.dsh-home/storages/` 和旧 profile 数据保留原处，新 profile 不会读取它们。如需继续使用，由用户自行拷贝到当前 profile 的相应目录；拷贝不会自动重写旧聊天记录中保存的绝对路径。

运行 `pnpm start` 后，打开 DSH 打印的带 token 启动链接，完成原生认证。默认端口 3000，可用 `PORT` 调整；不再运行 Express、反向代理或本地模型协议代理。`pnpm dev` 与 `pnpm start` 均启动原生 DSH，修改插件源码后先执行 `pnpm build` 并重启。

插件在宿主进程内持有 Tarven Runtime；前端通过 DSH 原生 Remote 操作世界、章节和反馈，工具直接调用本地业务服务。共创只归档设定，第一幕在独立 Story 会话生成。

`TARVEN_PERSONA_CAPS_DIR` 配置角色灵感目录，默认 `../AniGamePersonaCaps`，相对路径以项目目录为准，也支持绝对路径与 `~`。独立 Character Agent 使用 DSH 原生只读 shell 检索资料库；路径无效、检索持续失败或设计超时会报错，不退回无检索设计。角色只借鉴抽象灵感，不复制姓名、作品设定和原文。

每次 `design_character` 使用 DSH 原生 `spawn` 创建受管理子会话，独立的 `tarven-character` preset 保留检索权限与提示词，结果通过 `structured_output` 返回 Story。查看设计过程：在 Story 页头打开子 Agent 菜单，点击「角色设计：…」进入该子会话，再切换顶部「轨迹」；右侧打开按钮可并排查看聊天记录。父子关系和检索记录由 DSH 持久化，重启后仍可查看；接入前创建的旧设计记录不会自动补登到菜单中。

世界设定由开篇共创 Agent 与玩家直接对话确认，通过 `save_co_creation_draft` 保存，并由 `complete_co_creation` 归档移交正文；这两个数据操作不创建子 Agent。

`consult_scene` 使用原生子会话，菜单中显示「场景构思：…」。只有当前会话实际创建子会话后，原生页头才显示子 Agent 入口。Story 仅提交空间需求，不传归属。场景顾问依据宿主提供的已确认世界观、人物档案和简单主体，自行返回已有主体引用或新的简单主体提案；还可通过限定在当前故事内的 `read_scene_context` 只读查询资料。独立的 `tarven-scene` preset 只提供 `structured_output` 与上述只读工具，不继承 Story 的操作工具。场景顾问不能调用 `design_character`，不能创建完整人物档案。人物与场景构思统一使用 `delivery: 'caller'` 返回结果，失败不回退到独立 HTTP 推理。

人物与场景构思工具会先在当前聊天中展示候选卡片，并在原生输入区等待「接受 / 重试 / 拒绝」。只有接受才保存设定。可选偏好会随决定返回主 Agent，并进入长期阅读偏好分析。重试携带先前版本和偏好重新生成；拒绝不会保存候选。浏览器刷新可恢复当前确认，服务重启后未完成的确认标记为中断。

Linux 需要可用的 DSH 只读沙箱（Bubblewrap 或 Landlock）。源码宿主若未构建 Landlock，可在具备 `musl-gcc` 的环境运行 `pnpm --dir ../deepseek-harness/native/system build:native`，或安装对应版本的官方平台预编译包；后端不可用时保留报错，不放宽资料库权限。检索使用管道和内存筛选，不依赖临时文件。

人物 Hypothesis 区分外貌／穿搭与其他特征（性格、身份、背景等），不迁移或兼容历史未分类记录。成功设计保存人物档案，并在原生回合结束后展示姓名、性别、外貌和性格卡片；历史卡片仅依赖原生回放，完整档案始终在设定集查看。

模型密钥通过环境变量或本机 `.env` 配置；启动 WebUI 不要求配置密钥，真实模型生成需填写有效密钥。不要提交 `.env` 或 DSH home 中的用户数据。

更多关于 `@deepseek-ai/dsh` 源码接口映射与实测数据，请参阅：
- [`docs/IMPLEMENTATION_NOTES.md`](./docs/IMPLEMENTATION_NOTES.md)
- [`docs/EVALUATION.md`](./docs/EVALUATION.md)

### Observer 持久化

每个游戏的阅读偏好存放在 `workspace/games/<gameId>/player/`。五个领域的原生 Observer 使用自己的目录作为 cwd，通过 DSH 的 bash、read、write、edit、apply_patch 直接维护三份偏好文档；代码中的 prompt 是唯一规则来源。

新篇继承复制 PROFILE.md 及五个领域的 SUMMARY.md、MEMORY.md、HYPOTHESES.md。事件、快照、归档、游标及会话状态重新初始化，后续各局独立积累。旧 players 数据在启动时按同一白名单迁移，全部成功后删除旧目录；无法归属的数据保留并报告。迁移不保留旧 Observer 日志。

Observer 完成后返回的结构化分析仅用于四类 events 日志。宿主仅在摘要改变后汇总画像，不重建偏好文档。默认超时 600000 毫秒，可配置 `observerTimeoutMs`；失败保留已经落盘的编辑。
