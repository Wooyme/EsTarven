> Observer 持久化现以 README 的「Observer 持久化」及 AGENTS.md 第 5 节为准。下文涉及 AGENT.md、宿主重建记忆及全局共享画像的描述为历史方案。

# 当前章节模型

> 更新日期：2026-11-16。本节记录主体与 EventLog 重构后的实现；下方历史实施记录不代表当前接口和存储布局。

章节原生会话绑定由 `ChapterStore` 管理；`StoryStore` 负责主体、事件、原文快照、事件转移及归档发布；`SceneStore` 管理空间树和各章位置。主体、章节、事件和空间状态共用 `games/<gameId>/chapters.json` 作为结构化提交点。世界设定、人物 Markdown 档案和轮次证据仍保存在 `games/<gameId>/world/`。

主线与单元剧各自串行、彼此并行。单元剧固定已有角色和一个地点，可以记录事件，但不能新增、更新主体或转移其事件，也不能发布设定变更。玩家主体及所选地点的已有归属可以参与单元剧事件。

## 2026-11-16：主体与 EventLog 归档重构

### 设计决定与数据模型

归档从独立章节总结改为“有效原文快照 → EventLog → 章节／主体视图”。人物或其他具有能动性的存在成为显式 owner，主体身份不再要求先拥有完整人物档案。

| 数据 | 当前字段与含义 |
| --- | --- |
| `Subject` | 仅 `id`、`name`、`kind`、`knownFacts` 四个字段 |
| 描述粒度 | 简单主体仅需称呼、类型和已有描述，不设置身份待确认或解锁状态；人物档案按主体 ID 直接查找，不另存关联字段；其他主体无需追求人物档案化 |
| `EventLog` | `id`、`chapterId`、`text`、非空 `ownerIds`、可选 `participantIds`、非空 `sourceRanges`；事件顺序由章节中的数组顺序保存 |
| 原文引用 | `sourceRanges` 为 `{ startLine, endLine }` 数组，支持不连续范围；行号从 1 开始，两端均包含，界面显示如 `310:360` |
| 章节归档 | 保存 `sourceId`、`events`、简短 `continuation` 和主线 `changes`；新归档不再另外生成一篇可独立编辑的 Markdown 总结 |

一条事件可由多个主体共同拥有，各主体视图读取同一记录。owner 根据叙述主体确定，包括主动者或被动句中的受事；参与者不自动成为 owner。整理 prompt 要求把传闻、猜测保留为说话者的说法，而非已确认事实。

简单主体是以简短描述或标签记录的角色、群体或其他具有能动性的存在，身份可以明确。例如“城镇门口一个胖胖的男人”可以只有一句描述，以及玩家与其挑选水果的小互动；整理章节即可把他登记为事迹的 owner，无需先调用人物设计。主体可以长期保持简单，也可能永远不再出现。收录的作用是给后续章节提供灵感与事实约束，不是要求安排再次出场、成长或身份揭晓。该例仅用于解释概念，不作为运行时预设模板。**本次未加入数量预算、新增比例、增长监控或定期收束机制。**

玩家使用稳定主体 `protagonist`，资料仍由玩家直接维护；人物设计与章节主体变更不能代替玩家修改资料。

### 简单主体语义修订（2026-11-16）

本次修订把描述粒度与身份认知分开：主体不再携带 `status` 身份状态字段，场景提案与章节整理 schema 同步移除该字段。读取既有主体时忽略旧状态字段，保留 ID、描述和事迹，不删除故事数据。当前进一步简化的转移行为见下文。

Story 明确区分未具名背景人物与具名角色：前者可简短互动，后者首次登场前须调用人物设计；已有简单人物需要命名或展开独立性格、背景时也须调用。整理者只登记原文事实，不承担设计。UI 移除特殊轮廓标记，未关联人物档案的条目显示“主体资料”，不展示待解锁或待深化进度。是否再次出现或深化由剧情和玩家行动决定。

### Story 与设计者分工（2026-11-16）

最新游戏的主线会话在玩家选择与少女交谈后，直接写出莉赛尔的姓名、教会身份和个人经历，调用记录仅有世界、场景顾问。旧 prompt 与工具描述把“重要角色并建立完整档案”作为门槛，未给出明确的具名人物设计边界。

当前 Story prompt 与 `design_character` 工具描述共用出场规则：具名新角色首次登场前必须设计；具名包含个人姓名或专属称号，职业称呼不算。已有档案直接复用，玩家自身资料由玩家维护。世界提案中的人物定位不能替代人物设计。Story 演绎行动与对白，设计者负责人物设定，整理者记录事实，Observer 维护偏好；人物、世界设计 preset 不再拼接 Observer 的职责说明。移除了 Story 中的身份转移存储细节、重复的主体生命周期说明，以及每章开头必须调用世界或场景顾问的规则，改为按缺失设定委托。

### 主体创建与人物衔接

- Story 调用 `consult_scene` 只提供名称、空间类型、父空间及可选物理约束，不提供 `owner`、`ownerId` 或 `newSubject`。场景顾问依据世界观、已知人物与简单主体自行决定归属，返回 `structure`、`atmosphere`，以及 `ownerId` 或 `newSubject` 二选一。新归属主体随场景候选一起接受，空间、归属主体和进入位置在同一次账本提交中保存；拒绝、重试或位置版本冲突不会发布候选主体。顾问不设计线索或幕后剧情。
- 主线整理根据原文中的描述和互动登记简单主体、补充已知信息或将简单主体事迹转给已有角色，随章节确认发布。描述相似不构成同一主体的证据，不补造背景、动机与未来用途。
- 未具名背景人物的简短互动无需调用人物设计。具名新角色首次登场前，以及简单人物需要命名或展开独立性格、背景时，Story 调用 `design_character`；已有简单主体传 `subjectId`，未登记者通过 `constraints` 保留已有描写。宿主注入其已知信息与已归档事迹；接受后创建独立角色 ID，把简单主体的全部事件引用转到该 ID，并删除原简单主体。候选保存前检查主体快照，主体已变化时拒绝覆盖。
- 人物设计仍从同一个资料人物获取素材，但以故事中已知事实优先，补充空缺并调整冲突。此调整属于 prompt 约束，不是宿主对人物语义的一致性判定。
- 原文明确表明简单主体属于已有角色时，不再次设计人物；整理确认后直接改写全部相关 EventLog 的 owner 与参与者引用，去重并移除原简单主体。事件正文及原文行号不变，不保存身份映射或此前称呼列表。
- 组织、自然意志等使用主体档案表达，不强制套入人物性别、外貌和性格模板。本次未泛化人物资料检索工具来设计这些主体。

### 场景归属决策修订（2026-11-16）

归属选择从 Story 输入移至场景顾问输出。宿主提供已确认世界观、世界设定条目、主体资料和人物档案；顾问可使用 `read_scene_context` 读取最新资料，读取范围由原生子会话的 `parentSession` 绑定到当前故事。场景偏好仍只影响空间和氛围，不决定归属。重试上下文包含上次场景与归属提案及玩家修改意见。

场景 preset 只开放 `read_scene_context` 和 activation 提供的 `structured_output`，不开放 `design_character`、写文件、Story 操作或其他 Agent 委派。新主体只允许 `name`、`kind`、`knownFacts`；解析器及保存边界拒绝 `characterId`、完整人物设定等额外字段。已有 `ownerId` 必须直接存在于当前游戏的主体目录。简单主体事件转给角色时，相关场景的归属同步改为目标角色 ID 与名称。新主体 ID 由宿主生成，接受前不写入账本；保存只使用顾问输出，不从 Story 输入回填归属。

本次回归共 **152 项通过、0 项失败**，覆盖只读权限、父会话作用域、资料可见性、引用已有简单主体、接受后创建简单主体、非法归属及完整人物提案拒绝。类型检查与构建通过；尚未进行真实模型长剧情验收。

### 直接转移事件修订（2026-11-16）

`Subject` 只保留四个基础字段。移除 `characterId`、`mergedInto` 及其运行时别名解析、别名目录和沿革展示。角色在主体目录中的 ID 与人物档案 ID 相同，读取时直接按 ID 查找，不保存额外关联。

已有简单主体需要设计为人物时，设计请求仍携带 `subjectId` 以读取描述和事迹作为约束；接受后创建新的角色 ID，批量重写原主体的事件归属与参与者引用，同时移除简单主体。已有完整角色不能作为转移来源，避免把角色间合并重新引入本功能。

简单主体被明确归到已有角色时，整理草稿可提交一次性 `eventTransfers: [{ fromSubjectId, toCharacterId }]` 操作。目标必须是已有角色，确认前不改动已发布数据；确认后原地修改所有章节的相关事件引用并去重，同步修改场景归属，再删除原简单主体。原文快照、事件文本与行号不变。此操作不作为关系表或章节字段持久保存；原生整理会话仍保留提交与确认记录。

受影响的历史章节增加版本，旧编辑请求会被拒绝；整个批次校验成功后一次性提交。重复来源、非法目标、角色来源或不存在的主体使整个批次失败。单元剧不允许提交此操作。

本次回归为 **154 项通过、0 项失败**，覆盖新角色接受后的事迹转移、跨章节引用改写、场景归属同步、去重、原文不变和过期编辑拒绝。

### 原文快照与确认发布

`chapterTranscript` 根据 DSH 持久事件和有效对话规则导出真实玩家文本，以及每个已完成轮次的最后一条 Agent 回复中的文本块。工具调用、工具结果、推理、注入消息、压缩摘要、已撤回内容和工具前的中间回复不进入原文；中断轮次的 Agent 回复不导出。筛选依赖事件结构，不根据正文关键词猜测。

快照保存于 `games/<gameId>/chapters/<chapterId>/<sourceId>.txt`；同名 `.json` 保存总行数、说话者与消息行范围。文本采用 UTF-8、LF，保留文本内部换行，消息间追加两个换行符。`sourceId` 是文本的 SHA-256，读取时验证文本完整性；这些内部路径和标识不作为玩家界面内容。

结束章节时在原生维护操作内生成快照并绑定 `sourceId`。整理 Agent 每次读取 200 行，草稿留在原生整理会话，包含事件、主体变更、设定变更和接续状态。只有玩家确认最新草稿，才发布到账本。

发布校验章节版本、草稿对应的故事版本、原文版本、主体引用、转移来源与目标、重复转移和原文范围。同步事务先在内存修改完整账本，校验成功后写临时文件并原子替换；失败不会只发布部分主体或事件。重复确认已归档章节返回现有结果。这里不宣称提供多个宿主进程间的文件写锁。

取消整理会恢复正文会话；再次结束时重新生成并绑定对应原文快照，旧整理会话不能提交。原文不因归档后编辑而改变。归档后可逐条增删事件、修改正文、已有 owner 和原文范围，并修改接续状态；使用章节版本检查拒绝过期保存。

主线设定修订仍通过归档覆盖层读取。`sessionEdit` 继续通过原生 Session surface replacement 保留会话 ID 与持久证据；撤回不产生偏好反馈，重新生成先执行所选领域 Observer。对话撤回不删除已经接受的世界档案。

### 工具与 Remote 接口

| 接口 | 变化与用途 |
| --- | --- |
| `consult_scene` | 输入仅包含空间需求；顾问输出 `structure`、`atmosphere` 与二选一的 `ownerId`／`newSubject`，归属随结果返回 Story |
| 场景顾问的 `read_scene_context` | `section` 为 `world`、`subjects` 或 `subject`；目录通过 `offset` 每页读取 20 项，详情使用 `subjectId`。故事范围由原生父会话确定，不能指定其他游戏 |
| `design_character` | 新增可选 `subjectId`，衔接需要完整人物档案的已有简单主体；已有完整人物档案不重复设计 |
| `set_chapter_archive` | 替代整理 Agent 的 `set_chapter_summary`；提交 `sourceId`、`events`，以及可选的 `subjects`、`eventTransfers`、`changes`、`continuation` |
| 整理会话的 `read_chapter_source` | `offset` 表示起始行，首次为 1；返回原文行、主体目录、设定与下一页位置 |
| Story 的 `read_chapter_source` | 使用 `archiveId`、可选 `startLine`，分页读取已归档原文 |
| `read_subject` | 使用 `subjectId`，按 ID 直接读取主体资料；已移除的简单主体不再可查询 |
| `read_event_logs` | 按可选 `subjectId`、`archiveId` 筛选；`offset` 为事件偏移，每页 20 条 |
| `read_chapter_archive` | 返回章节标题、事件和接续状态，而非独立总结文本 |
| `/archives/edit` | 接收 `gameId`、`chapterId`、`revision`、完整 `events` 数组及 `continuation` |
| `/archives/source` | 使用 `gameId`、`chapterId` 读取已归档原文与消息映射，供界面定位 |

Story 上下文包含主体目录和上一同类型已归档章节的接续状态，详细事迹和原文按需读取，不将完整历史正文自动复制进上下文。

### 原生 UI

继续使用 DSH 同级「设定集」「故事脉络」Tab。设定集的登场人物区域容纳简单主体及已有完整人物档案的主体，在详情中二级展开事迹；转移完成后直接展示目标角色的事迹，不展示别名或归并沿革；玩家主体仅在「我的角色」中展示，从事件点击玩家主体也跳转该页；登场人物排除地点和世界设定类型的主体，并保留尚未登记到主体目录的已有完整人物档案。场景归属者仍可作为人物或群体主体收录，空间本身不得充当归属者。

故事脉络按章节展示事件，owner 可跳转至设定集；事件可逐条编辑、增删和调整引用范围。“查看原文”在工作区内打开带行号的文本，定位并高亮引用行。长文本阅读和编辑不使用 Modal，既有偏好反馈保留可选输入框。

### 验证记录与边界

EventLog 初次实现完成时，`pnpm test` 共 **145 项通过、0 项失败**；`pnpm lint`、`pnpm build` 与 `git diff --check` 通过。

新增或调整的回归覆盖：多 owner 共享事件、转移后的归属查询及去重、原文行号与内容完整性、非法范围拒绝、过期保存拒绝、场景与主体原子发布、依据简单主体已知事实创建人物档案并转移事迹、原生工具 schema、整理会话草稿隔离，以及设定集的主体事迹渲染。主要入口为 `tests/story-store.test.ts`、`tests/chapters.test.ts`、`tests/consultation-review.test.ts` 和 `tests/event-client.test.ts`。

简单主体语义修订后，测试增至 **148 项通过、0 项失败**，类型检查、构建与差异格式检查通过；新增覆盖跨章节保持简单描述、忽略旧身份状态且保留数据，以及 prompt 和工具 schema 的语义边界。

EsTarven 重启后确认认证页面 HTTP 200。UI 回归使用组件测试；本次尚未完成真实模型长剧情验收，不将这些结果视为长期叙事一致性或浏览器视觉验收结论。

### 本次旧档清理

按用户授权，本次未把旧总结转换为 EventLog。停止 EsTarven 后，在本机 `~/.dsh/profiles/EsTarven/` 清理了 **2 个旧游戏、28 个关联会话和 2 个游戏工作区记录**，同时清理游戏内偏好、构思审核记录及对应会话投影缓存；保留 **2 个未判定为关联数据的会话**。

profile 配置、模型配置、凭据和角色资料库保留。重启检查确认游戏目录为空、构思审核记录为 0、游戏工作区记录为 0。此清理是本次实施操作，不是插件启动时自动执行的删除逻辑。

## 历史实施记录（以下描述旧模型，不代表当前行为）

> 当前架构：独立服务器与模型代理已删除。Host、Client、Remote 构建入口为 `scripts/build-plugin.ts`；原生启动入口为 `scripts/start-dsh.ts`。本文旧阶段评估数据保留供参考。

# Tarven — DSH 仓库勘察与实施笔记 (`IMPLEMENTATION_NOTES.md`)

## 1. 仓库现状与 DSH 安装版本核对

- **包管理与本地宿主**：默认使用 `pnpm@12.16.1`，插件纳入 `pnpm-workspace.yaml`，只维护 `pnpm-lock.yaml`。`@deepseek-ai/dsh` 链接到 `../deepseek-harness/apps/cli`，插件的工具 API 链接到同一宿主源码包，避免重复安装 DSH 引发服务身份冲突。安装、构建与启动命令以 [README](../README.md#2-快速运行与验证命令) 为准。
- **Profile 目录隔离**：`scripts/start-dsh.ts` 以脚本位置解析项目根目录，`src/tarven/dsh-profile.ts` 直接调用 DSH 的 `resolveDshHome()`，沿用全局 home（默认 `~/.dsh`，可由 `DSH_HOME` 覆盖）。为当前 `TARVEN_PROFILE`（默认 `EsTarven`）生成运行时 overlay，将 JSON 存储、会话持久化与默认 cwd 定位到 profile 内。插件通过 `workspaceRegistry.initializeDefault()` 登记同一个 `workspace/`，不依赖系统 Documents 路径或 `xdg-user-dir` shim。旧的工作区登记和 Session header 会保留历史绝对 cwd，单改启动 cwd 无法修复；本次不提供兼容或自动迁移，旧文件由用户自行拷贝。
- **开发 profile**：启动服务自动创建全局 DSH home 下的 `profiles/EsTarven/`，加载 Base、Web App 与 Tarven bundle；重启保留已有用户配置，更新插件链接和运行时目录 overlay。模型密钥通过环境或 `.env` 配置。
- **启动兼容修正**：Host 插件通过 Cordis 的服务名称数组声明 `tools`、`systemPrompt`、`agents`、`workspaceRegistry`、`typert`、`subagents` 依赖；旧 `{ optional: [...] }` 写法会被解释成等待名为 `optional` 的服务。服务接收 SIGINT/SIGTERM 后终止 DSH 子进程并退出，以便重启释放端口。
- **原生 Character 子会话**：`design_character` 将当前执行 Agent 传给 `ctx.subagents.startActivation()`，使用 `spawn`、独立 `tarven-character` preset 与 `delivery: 'caller'`。原生管理器记录父会话 catalog、子会话 lineage 和 preset，提供 `structured_output` 捕获及生命周期清理；超时或父调用取消时释放 activation。Character preset 在创建/恢复时安装只读 shell、检索先决条件与结构化结果校验。Tarven 的共创绑定、Story prompt、归档及输入栏排除原生子会话。可从 DSH 页头子 Agent 菜单进入子会话再查看「轨迹」，无需另建日志 UI。
- **会话导航回归修复**：删除依赖 `game.phase` 从共创变为正文的前端自动跳转 effect；初次加载的空状态和已完成篇章之间的切换不能视为“刚完成共创”。移除 Host 的未绑定会话自动建篇与默认共创 prompt，状态刷新不再调用 `/bind`；绑定只发生在用户明确创建会话后、打开和发送首条消息之前。完成共创保留原会话，按钮明确进入正文并优先复用章节已有的原生会话。
- **场景原生子会话**：`consult_scene` 通过 `ConsultationRunners` 接入原生 `spawn`，与角色设计共用 `managed-task.ts` 的父会话校验、超时、取消及释放流程。场景顾问接收空间请求、实时空间状态、已确认归属资料及场景偏好；独立 preset 仅提供 `read_scene_context` 和 activation 内的 `structured_output`。世界设定由共创对话直接确认与保存，不创建世界顾问。原生调用失败不降级到 HTTP driver。UI 反馈分析没有改成 Story 工具子会话。

- **仓库初始状态**：初始仓库为空白模板（无历史单 Observer 或旧版记忆目录），因此可直接建立符合 PLAN v3 规范的 `workspace/` 目录结构，无旧数据兼容包袱。
- **已安装 DSH 版本**：`@deepseek-ai/dsh@0.2.2-rc.2`（包含 `@deepseek-ai/dsh-base@0.2.2-rc.2`、`@deepseek-ai/dsh-web-app@0.2.2-rc.2`、`@deepseek-ai/dsh-web-frontend@0.2.2-rc.2`、`@deepseek-ai/dsh-client-ui-slots@0.2.2-rc.2`、`@deepseek-ai/dsh-tools@0.2.2-rc.2`、`@deepseek-ai/dsh-system-prompt@0.2.2-rc.2`、`@deepseek-ai/dsh-session@0.2.2-rc.2`、`@deepseek-ai/dsh-agent@0.2.2-rc.2`、`@deepseek-ai/dsh-subagent@0.2.2-rc.2`、`@deepseek-ai/dsh-llm@0.2.2-rc.2`、`@deepseek-ai/cordis@4.1.0`）。
- **本机系统工具**：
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
- **权限守卫**：`ctx.tools.guard((exec) => ToolGuardDenial | undefined)` 可在任意工具（包括 `bash`、`read_file`、`write_file`、`design_character`、`consult_scene`）执行前校验调用方身份与目标路径，阻止 Story Agent 写 Observer 私有目录，阻止 Observer 修改游戏世界或其他 Observer 记忆。

### 2.3 动态上下文与缓存友好注入 (`@deepseek-ai/dsh-system-prompt`)
- **真实 API**：
  - `ctx.systemPrompt.section({ name, order, text: (context) => string, interpolate: false })`：注册静态稳定的 System Prompt 前缀（Node 0），避免每轮变动。
  - `ctx.systemPrompt.context({ name, order, text: (context) => string, interpolate: false, required: true })`：DSH 原生的缓存安全动态上下文结构（`PromptContext`）。Agent Loop 仅在完整当前快照（版本号）发生变化或被压缩移除时，将其作为 user-role 快照追加在保留的模型历史之后，从而保护前部 System Prompt 与历史对话的 KV Cache 前缀。
  - `LlmResolvedModelInfo.systemPromptUpdate = 'in-history'`：声明模型支持在历史序列中追加更新。

### 2.4 Session、完成回合边界与 Fork (`@deepseek-ai/dsh-session` & `@deepseek-ai/dsh-agent`)
- **真实事件**：`ctx.on('session/event', (session, event) => ...)`，其中：
  - `event.type === 'user/message'`：用户消息入列。
  - `event.type === 'assistant/message'`：助手完成消息落盘（含稳定 `event.data.id` 和 `event.seq`）。

### 2.5 Observer 独立会话与上下文轮换 (`@deepseek-ai/dsh-agent` / Fresh Session Runner)
- **勘察结论**：DSH 的 `subagent_fork` 会继承父 Agent 完整历史，不适合 Observer；DSH 的 `ctx.agents.create({ sessionId, meta: { origin: 'subagent', delegationDepth: 1, cwd }, setup })` 或基于 `ctx.llm.stream()` 的独立短期 Observer Session 可以完全脱离 Story Agent 历史。
- **实施方案**：每个 Observer（`character`、`plot`、`world`、`scene`、`writing`）维护独立的逻辑身份、专属文件目录（`AGENT.md`、`MEMORY.md`、`HYPOTHESES.md`、`SUMMARY.md`、`observations/`）和短期 Session 实例（记录 `sessionId`、`turnCount`、`contextBytes`）。当超过可配置上下文预算（如 `maxTurnsPerSession` 或 `maxContextBytes`）或批次结束时，先将整理后的 `MEMORY.md` / `HYPOTHESES.md` / `SUMMARY.md` 原子落盘并提交任务游标，再轮换到全新 Session，续接时仅注入 `AGENT.md` + 精炼记忆摘要 + 待处理事件引用。

### 2.6 DSH Web Client Slots (`@deepseek-ai/dsh-client-ui-slots`)
- 在 DSH 原生 WebUI 的基础上通过 `ctx.slots.inject(key, () => ctx.slots.register(options, Component))` 扩展：
  1. `conversation.chat.assistant-actions`（`scope: 'session'`, `ownerProps: { messageId }`）：在每条 Story Agent 回复下方挂载显式 **「剧情评价」**（直连 `PlotObserver`）、**「文风评价」**（直连 `WritingObserver`）与 **「回退/重生成」**（无理由直接生效，或可选勾选领域原因）按钮。
  4. `conversation.view`（`scope: 'session'`）：在 DSH 会话视图标签栏（紧邻原生 `Chat` 与 `Trajectory`）注册四个原生扩展视图：
     - `tarven:preferences`（**偏好摘要与画像纠正**）：查看五领域 `SUMMARY.md`、跨局 `PROFILE.md`、本局 `DIRECTION.md`，并提交明确区分「仅影响本局」或「影响长期画像」的偏好纠正。
     - `tarven:debug`（**调试观测器**）：按需开启，查看 `design_character` / `consult_scene` 工具调用、`Hypothesis` / `Exposure`（区分 `planned` 与 `actual` 关键词）/ `Feedback` / `Inference` 事件流、Observer Session 轮换记录与 `PromptContext` 缓存命中统计。

---

## 3. 功能 → 已有实现/API → 需要补充的最小适配 → 验证方式

| 功能模块 | DSH 已有实现 / 本机能力 | 需要补充的最小适配 (`dsh-tarven-plugin`) | 验证方式 |
|---|---|---|---|
| **DSH 宿主与 WebUI 启动** | `@deepseek-ai/dsh` (`dsh --profile EsTarven`), `@deepseek-ai/dsh-host-webserver`, `@deepseek-ai/dsh-client-connection` | 编写 `dsh-tarven-plugin` 包与 `cordis.patch.yml`；启动准备脚本直接启动 DSH，浏览器使用原生启动链接与 Cookie 认证；插件通过 Typert Remote 提供业务服务 | 浏览器打开 `http://localhost:3000` 验证渲染原生 DSH WebUI 及 Tarven Slot 扩展 |
| **五个独立 Observer 与 Session 轮换** | `@deepseek-ai/dsh-llm`, `@deepseek-ai/dsh-agent` | 为 `character`、`plot`、`world`、`scene`、`writing` 建立独立目录（`AGENT.md`, `MEMORY.md`, `HYPOTHESES.md`, `SUMMARY.md`, `observations/`）、串行同域任务队列、可配置上下文预算与 Session 轮换器 | 单元测试验证五领域并发隔离、无语义路由器、超过阈值自动整理记忆并轮换新 Session |
| **Observer 创作工具化** | `@deepseek-ai/dsh-tools` (`defineTool`, `ctx.tools.register`) | 注册 `design_character`（创建正式角色前必调）、`consult_scene`；返回结构化模板 + 候选关键词 + 探索假设引用，并记录 `planned` Exposure | 单元测试与 E2E 验证 `design_character` 返回模板、Story Agent 自主取舍、事后反馈归纳 `actual` 关键词 |
| **末尾偏好动态上下文** | `@deepseek-ai/dsh-system-prompt` (`ctx.systemPrompt.context`) | 将已发布 `plot/SUMMARY.md`、`writing/SUMMARY.md`、`scene/SUMMARY.md` 与本局 `DIRECTION.md` 组装为带版本号的短快照追加到会话末尾，保持 Node 0 System Prompt 不变 | 单元测试与评估脚本验证 `PromptContext` 版本更新与 `prompt_cache_hit_tokens` 命中率 |
| **WebUI 显式反馈入口** | `@deepseek-ai/dsh-client-ui-slots` (`ctx.slots.register`) | 在 `conversation.chat.assistant-actions`、`conversation.input.dock`、`conversation.view` 注册角色卡、地点卡、设定卡、单段文本「剧情/文风」双入口、无理由/可选理由回退、本局/长期偏好纠正与调试面板 | Playwright 浏览器快照与截图验证所有入口直接绑定对应 Observer，无后台语义路由 |
| **跨局画像与新游戏多轮共创** | DSH 聊天流 + `PROFILE.md` | 新游戏处于 `co-creation` 阶段时读取跨局 `PROFILE.md` 协商世界观与开场；支持本局反向口味写入 `DIRECTION.md` 而不污染长期画像；玩家点击确认后初始化第一幕 | 单元测试与 Playwright E2E 验证跨游戏画像继承、本局口味覆盖与确认进入第一幕 |


### 历史 Scene 空间模型（主体与 EventLog 重构之前）

`consult_scene` 只创建能够容纳角色活动的空间。Story 提供名称、空间类型、父空间 ID（顶层为 null）、归属名字与可选物理约束；场景顾问只输出 structure 和 atmosphere。保留 SceneObserver 偏好摘要和本次修改意见，不提供剧情、人物或整份世界文档。顾问使用独立规约，不复用 Observer 的分析指令。

> 此处为旧布局记录；当前场景归属使用主体引用，空间状态已纳入 `chapters.json`，见本文「当前章节模型」。

`world/scenes.json` 保存单父级空间树和各章位置。接受构思同时保存空间并进入，重复接受幂等，过期位置拒绝提交；`enter_scene` 读取已有空间并移动。新主线继承上一主线位置，单元剧限定所选地点。撤回恢复该轮之前的位置，已接受档案保留。章节归档对空间只更新结构与氛围。设定集用层级目录与路径导航展示空间，浏览不移动角色。

故事格式为 2，无旧故事迁移。EsTarven 旧故事与可确定关联的会话已清理；跨故事偏好与模型设置保留。
