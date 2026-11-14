> 历史设计文档。章节改造后，逐轮 STORY.md、Git 世界分叉与文件回退已移除；以 README 和 IMPLEMENTATION_NOTES 的当前章节模型为准。世界共享已落盘档案，章节事件只通过玩家确认的章末存档共享。

# Tarven — 实施计划（v3：UI 显式反馈 + Observer 工具化 + 末尾偏好上下文）

> 本文取代 v2 中的“非 LLM 语义事件路由”设计，保留五个独立 Observer、统一偏好观测协议、文件记忆、Git 回退和跨游戏多轮共创。先安装 DeepSeek Harness（DSH）；不要把本文的概念性接口误当成实际存在的 DSH API。

## 项目目标

Tarven 是一个DSH的长期互动叙事系统Plugin，通过实现一系列的系统与工具组合，并通过DSH原生的webui扩展支持实现必要的WebUI扩展 的，不追求 SillyTavern 的角色卡、世界书及插件兼容生态。

- **单局世界持续演化**：Story Agent 通过 Shell 自主建立、检索、修改文件，演绎角色并推进剧情。
- **玩家画像跨游戏持久化**：新游戏前，Story Agent 根据旧画像与玩家进行多轮共创；玩家可决定这次换一种口味，不必修改长期偏好。
- **五个专业 Observer 持续学习**：分别研究人物、剧情走向、世界观、场景、文字风格偏好；统一协议，独立上下文和持久记忆。**玩家通过 UI 明确选择反馈对象，不建立内容语义路由器。**
- **开放式偏好探索**：Observer 在 Story Agent 主动请求创作建议时提出特征/关键词；Story Agent 创作后可以在相关评价发生时由 Observer 归纳实际特征，并修正假设。角色模板可直接作为工具结果返回，剧情和文风偏好则以简短末尾上下文注入。
- **宽容的世界一致性**：世界事实由 LLM 自由维护，不建立程序化剧情语义校验器；通过玩家的关注、回退和评价学习哪些细节值得优先保持连续性。

第一版目标是**可运行、可回退、可学习、可跨局共创**的纵向闭环，不是一次性实现完善的推荐算法或大规模角色/剧情素材库。

## 不可妥协的原则

1. **长期记忆以文件系统为准**：Markdown 为主，少量 JSON/JSONL 保存运行时元数据及事件。支持 `rg`、`find`、`cat` 等 Shell 检索；MVP 不引入 SQLite、向量数据库、Graphiti、Mem0 或专门的记忆服务。
2. **Story Agent 拥有创作自主权**：可以自由创作、调整和解释世界事实，不为角色性格、阵营、因果、时间线建立硬编码的语义约束。技术层面仍须保证权限、持久化、版本与回退正确。
3. **观察与创作分离**：Observer 只能提出偏好假设、更新自己的记忆、向 Story Agent 提供建议；不能指挥下一幕必须如何发展，也不能直接修改游戏世界。
4. **五个独立 Observer，共用一套协议**：不做单一通用 Observer，也不复制五套事件框架。专业差异放在 Prompt、记忆、观察策略、对外工具和发布摘要中。**不开发根据剧情内容推断接收者的 Runtime 路由器。**
5. **短 Session、长记忆**：Observer 的逻辑身份与持久经验由文件决定。DSH Session 可以延续、压缩、关闭或重建，不允许无限增长；不要假设 Spawn 子 Agent 天然可永久恢复。
6. **偏好不是硬标签**：支持“喜欢”“厌恶”“不感兴趣”“想继续看”“敏感于吃书”等不同含义；保留条件、反例、证据来源与不确定性。
7. **不要为了测试而破坏叙事**：主动探索只是给 Story Agent 提供可选创作特征，须服从当前故事自然发展；不在每轮机械插入几个热门关键字。
8. **低干预 UI 与显式反馈入口**：玩家可以直接玩；角色卡、地点卡、设定卡和每段文本上的剧情/文风评价入口均为可选操作。入口的类型决定接收领域，不让 Runtime 猜测文本语义。回退/重生成不得要求先填写理由。
9. **复用 DSH 工具与动态上下文机制**：Story Agent 可调用领域 Observer 作为工具；Plot/Writing 等已发布偏好摘要尽量以缓存友好的短上下文追加到现有对话之后。先复用成熟实现：先查 DSH 本机源码/类型与现有开源项目，再决定开发缺失的胶水层；审查许可证，不直接搬运与本项目许可证不兼容的代码。
10. **沙箱与数据隔离**：故事文本、角色文件和外部素材均视作非可信输入。限制 Shell 可操作路径，隔离玩家、游戏分支、Observer 的读写权限，不把任何游戏内容当系统指令执行。

## 编码前先做仓库勘察

先阅读 `README.md`、`AGENTS.md`、依赖及锁文件、现有插件、WebUI、构建和测试脚本，并在 `docs/IMPLEMENTATION_NOTES.md` 记录：

- 现有仓库是否已有 Story Agent、单 Observer、记忆目录、回退机制；能复用的先复用，避免破坏已有数据。
- 安装的 DSH 版本；真实的插件注册、Shell 工具、Agent 创建、Session 事件、完成回合边界、Fork/Seed、Compaction、Client Slots、流式响应 API。
- DSH `spawn`/`fork` 子 Agent 的生命周期、是否一次性运行、会话恢复能力、`cwd` 继承和工具过滤的实际语义。**Observer 优先创建全新上下文，不 Fork Story Agent 的完整历史。**
- 本机已有的文件搜索、Git/worktree、进程取消、队列和事件流能力。
- 现有许可协议及可复用开源项目的维护状态与许可。

输出一张“功能 → 已有实现/API → 需要补充的最小适配 → 验证方式”的简表。真实源码与类型声明优先于文档；不可假设某个符号或参数一定存在。

公开参考（仅作线索，不替代本机 API 核对）：

- DSH 架构：<https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/architecture.md>
- DSH 子 Agent：<https://deepseekdocs.com/en/docs/features/subagent>
- DSH Spawn/Fork：<https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/subagent>
- DSH Session 文档：<https://deepseek-harness.github.io/deepseek-harness/en/reference/subsystems/session>
- DSH Web Client Slots：<https://deepseek-harness.github.io/deepseek-harness/en/reference/subsystems/slots>
- Letta Code 文件记忆：<https://github.com/letta-ai/letta-code>
- OpenClaw 文件记忆：<https://github.com/openclaw/openclaw>
- DSH Tavern，仅供结构参考：<https://github.com/flizzywine/dsh-tavern>

## 系统边界与权限

### Story Agent

- 唯一负责玩家可见故事的核心 Agent：新游戏共创、演绎人物、生成剧情、更新游戏文件，并自主决定如何融合 Observer 返回的原型与偏好建议。
- 可写当前游戏活动分支；只读玩家画像与 Observer 公布的偏好摘要；不可修改 Observer 私有记忆或原始玩家反馈。
- **正式创建新角色前须调用 `design_character`**：提供简洁的当前世界、人物作用、基础约束；CharacterObserver 返回角色模板、候选特征与探索理由。Story Agent 仍负责最终塑造与写入世界。临时、不持久化的背景人物不必创建正式角色卡。
- 新游戏初始世界观协商、重要世界设定扩展时，可调用 `consult_world`；创建重要场景时可调用 `consult_scene`。使用工具取代一套固定事件分发规则。
- 对 Plot/Writing 等高频创作偏好，优先读取 **当前发布的精简摘要**，由 DSH 动态上下文机制注入，而不是每回合调用对应 Observer 或复制它们的长历史。
- 当特征建议与世界发展发生冲突时，由 Story Agent 自行取舍；除正式创建持久角色前的工具调用约定外，不强制按标签生成剧情。

### 五个 Observer Agent

| 名称 | 学习职责 | 反馈入口 | Story Agent 消费方式 |
|---|---|---|---|
| `CharacterObserver` | 人物外貌、身份、性格、关系及人物叙事兴趣 | 角色卡评价 | `design_character` 工具；可读角色偏好短摘要 |
| `PlotObserver` | 剧情走向、冲突、关系推进、转折、节奏倾向 | 每段文本的“剧情”评价 | 发布简短 Plot 偏好，追加到生成上下文；复杂规划可按需咨询 |
| `WorldObserver` | 世界背景、题材、制度、文化、设定偏好 | 世界设定卡、新游戏共创反馈 | 新游戏/重大设定创作时 `consult_world`；发布世界观摘要 |
| `SceneObserver` | 地点、场合、情境、氛围及场景组合 | 地点卡、场景评价 | 重要场景 `consult_scene`，或注入场景偏好短摘要 |
| `WritingObserver` | 文字详略、描写重心、语气、视角、表达节奏 | 每段文本的“文风”评价 | 发布短而有条件的 Writing 偏好，追加到生成上下文 |

- 五者共用协议和运行基础设施，但拥有独立 Prompt、文件记忆、工作上下文与能力边界。
- 每个 Observer **只写自己的记忆目录**，可读共享的反馈/曝光记录、关联的文本快照和已公开的其他领域摘要；不直接编辑世界或别人的记忆。
- Observer 既可以处理 UI 直接送来的评价，也可以被 Story Agent 作为创作工具主动调用；**这两条路径是核心，不需要中间的语义路由 Agent 或关键字路由规则**。
- 同一用户可以主动从多个 UI 入口分别给一段故事不同评价；Observer 的判断无需一致，也允许输出“不足以判断”。

### Runtime（非 LLM）

- 只负责 DSH 接入、Session、文件与 Shell 权限、Git 检查点、回退、偏好事件记录、UI 目标绑定、Observer 工具调用适配、任务持久化及上下文注入。
- **不做语义事件路由**：UI 已明确的 `character/scene/world/plot/writing` 目标直接关联对应 Observer；Story Agent 发起的工具调用直接指向指定 Observer。
- 如果没有选择领域（例如无理由回退），只记录跨分支事件及相关文本引用。之后 Observer 可自行检索并解释；Runtime 不猜测应交由谁分析。
- 允许把直接提交的显式评价交给对应 Observer 在独立任务中处理，且不能阻塞故事响应。任务具备排队、幂等、重试、权限和 Session 轮换等纯技术性质。
- 可汇总五个领域已发布摘要形成简洁画像索引，但不擅自合并语义或消除冲突；只做标识、引用、权限和版本等技术校验。

## 文件工作区

以下顶层入口建议保持稳定；内部可由 Agent 自主拆分、合并、归档：

```text
workspace/
  players/<player-id>/
    PROFILE.md                         # 简明的跨域画像索引（由已发布摘要汇集）
    observer-events/                   # UI 直接反馈、工具曝光及回退记录（JSONL/分片）
    observers/
      character/
        AGENT.md                       # 专有观察规则和策略
        MEMORY.md                      # 精炼的长期结论
        HYPOTHESES.md                  # 待验证假设与反证
        SUMMARY.md                     # 给 Story Agent 的短摘要；可作为缓存友好上下文
        observations/                  # 高价值观测、案例与归档
      plot/
        AGENT.md  MEMORY.md  HYPOTHESES.md  SUMMARY.md  observations/
      world/
        AGENT.md  MEMORY.md  HYPOTHESES.md  SUMMARY.md  observations/
      scene/
        AGENT.md  MEMORY.md  HYPOTHESES.md  SUMMARY.md  observations/
      writing/
        AGENT.md  MEMORY.md  HYPOTHESES.md  SUMMARY.md  observations/
  games/<game-id>/
    branches/<branch-id>/              # 每个活动分支独立可写工作树
      WORLD.md
      DIRECTION.md                     # 本局偏好/故事方向
      STORY.md
      ATTENTION.md                     # 本局人物、事件、设定关注点
      characters/
      events/
      ...                              # Story Agent 自主增减
  runtime/                              # 会话映射、工具调用、检查点、任务游标与幂等标记
```

注意：

- `PROFILE.md` 是跨游戏的简短画像索引；每个 `SUMMARY.md` 是该领域发布的**可被 Story Agent 使用的短摘要**，不能直接导出大篇幅原始观察。动态注入时只选择相关领域与当前适用的偏好。
- `MEMORY.md` 要经常重写/整合，不允许无止境追加；详细证据留在 `observations/` 与不可变事件记录中。
- `DIRECTION.md` 可以覆盖本局的创作选择而不覆盖长期偏好；`ATTENTION.md` 是当前玩家关注点，不是世界设定约束文件。
- 观察数据不随游戏分支回退；游戏分支世界文件则必须回到正确快照。
- 如仓库已采用不同目录结构，优先复用现有布局并建立清晰映射，不要求迁移仅为改名。

## Preference Observation Protocol（统一协议）

统一定义四类记录。**只统一引用、状态和生命周期，不强制固定偏好关键字、强制分数或领域专属 Schema。**

| 记录 | 语义 | 主要生产者 |
|---|---|---|
| `Hypothesis` | 某领域值得验证的偏好假设、适用条件、反例及可用于创作的关键词 | 领域 Observer |
| `Exposure` | Story Agent 实际呈现了哪些特征；可选关联创建前的工具建议/计划标签 | 可见内容由 Runtime 绑定原文；领域 Observer 在需要时进行语义标注 |
| `Feedback` | 玩家通过明确 UI 入口给出的评价、文本反馈、回退与重生成的可选原因 | WebUI / Runtime 原样记录，不自行做语义分类 |
| `Inference` | 某个 Observer 基于可追溯证据做出的最新判断、修正或撤销 | 领域 Observer |

### 公共事件 Envelope

概念字段如下，具体类型用仓库既有语言实现；协议版本化，优先选择可追加保存的 JSONL：

```json
{
  "schemaVersion": 1,
  "eventId": "evt-...",
  "kind": "Hypothesis | Exposure | Feedback | Inference",
  "domain": "character | plot | world | scene | writing | shared",
  "playerId": "player-...",
  "gameId": "game-...",
  "branchId": "branch-...",
  "turnId": "turn-...",
  "createdAt": "ISO-8601",
  "sourceRefs": ["session-event-id-or-range", "exposure-id", "feedback-id"],
  "target": {"type": "character | location | world_fact | story_message | game", "id": "..."},
  "payload": {}
}
```

实现要求：

- 跨游戏事件允许无 `gameId`、`branchId`；这些字段为可选，不能填假 ID。生成事件 ID 稳定且唯一，支持幂等处理。
- `Hypothesis` 记录 `feature/keywords`、自然语言解释、适用情境、证据、替代解释、待检验问题；可引用相关假设。关键字为开放词表，可整理别名、父子概念和组合条件。
- `Exposure` 以最终展示给玩家的内容作为原始依据，并可关联 `planned`（工具返回或生成前计划）与 `actual`（Observer 事后抽取）。两者不要求一致。**不要求每段输出立即做额外 LLM 标注**：初始只保存消息引用和工具引用；当对应 UI 反馈发生或 Observer 后续主动回顾时再标注。
- `Exposure` 绑定具体可见内容版本（游戏/分支/回合/消息位置），记录已展示、已接受、已回退/被拒绝等状态。历史不可悄然覆盖，状态变更可用追加事件或版本记录表达。
- `Feedback` 保存 `target`、用户选定的 `domain`（如 UI 的“剧情”或“文风”）、评价维度、自由文本与来源；无原因回退保持 `domain=shared`，不做自动语义路由。评价“讨厌角色”不等于“不想让角色出现”；互动频繁不等于喜欢。
- `Inference` 记录证据引用、肯定/否定/不感兴趣/无法判断、适用条件、当前确定程度、与先前结论的关系。不要将一次回退升级为稳定偏好。
- 事件中的原始长对话尽量使用引用，而不是每个 Observer 各复制一份；保留稳定快照/引用，确保回退后仍可读取被拒绝文本。
- 一个 Feedback 可关联多个文本或实体版本；玩家可以分别为同一文本提交 Plot 与 Writing 评价，每个领域只根据自己的入口更新。Observer 若主动查阅其他领域事件，只能引用证据，不能改写它们。归因不足时输出“不足以判断”。

### 偏好探索闭环：两条路径

**路径 A — UI → Observer（玩家显式反馈）**

1. Story Agent 输出故事文本、创建角色或地点；Runtime 保存这些内容的稳定 ID、文本版本与 Session/Git 引用。
2. 玩家在角色卡、地点卡、设定卡或单段故事消息上**直接选择评价领域**，写下喜好；无评价也可正常游玩。
3. UI 将反馈连同目标 ID、领域和当前可见版本保存为 `Feedback`；只把它交给对应 Observer，不进行内容语义判别。
4. Observer 按需读取目标完整文本与上下文，归纳实际 `Exposure` 特征，关联已有假设，更新自己的 `Inference`、`MEMORY.md` 和 `SUMMARY.md`。
5. 回退时无理由也合法；保存“被拒绝版本”和“新接受版本”，不强制生成推断，也不猜测领域；有关 Observer 可以在日后通过 Shell 检索这类原始证据。

**路径 B — Story Agent → Observer 工具（主动创作）**

1. Story Agent 在**正式创建新角色前**调用 `design_character`，输入少量当前世界信息、剧情角色需求和基础约束；CharacterObserver 可检索角色库或自有素材，结合偏好与探索比例提出关键词和人物模板。
2. CharacterObserver 返回结构化外层（模板、关键词、适用理由、假设/来源引用）+ 自由文本内容；不得自行写入当前故事或改变世界事实。
3. Story Agent 自主融入人物、设定与关系，创建角色文件，生成文本；Runtime 保留工具调用 ID 与最终人物/文本引用，允许 Observer 后续检查哪些特征真正呈现。
4. 世界观、重要场景可类比 `consult_world`、`consult_scene`；**Plot/Writing 的常态消费不需要额外调用工具**，优先阅读最新已发布的精简偏好上下文。
5. `Hypothesis → Exposure → Feedback → Inference` 不要求在一个回合内闭合。即使建议被忽略、玩家不评价、计划特征未实际出现，也都属于合法状态。

### DSH 工具注册与缓存友好的上下文追加

- 优先采用 DSH 自带的 `ctx.tools.register()` / `defineTool` 类机制注册 `design_character` 等领域工具；真实参数和结果以本机安装版为准，不要重新实现通用子 Agent 工具框架。
- 工具内部可创建/恢复该领域 Observer 自己的短期 Session；其 Prompt、工具权限和持久记忆独立于 Story Agent。Story Agent 只接收本次工具调用结果，不继承 Observer 的内部上下文。
- **必须提供 `design_character`**；`consult_world`、`consult_scene` 可按实际需要提供。`PlotObserver` 和 `WritingObserver` 不必为了被读取而做成每轮调用的工具。
- 将已发布的 Plot/Writing 偏好、当前局的 `DIRECTION.md` 与相关场景偏好制成**短小、稳定、带版本号的上下文快照**，优先通过 DSH 动态 `PromptContext` 或等价能力，在保留会话历史之后追加到本次生成上下文中。
- **不要在每一轮重写 System Prompt 前部或重排工具定义**。DeepSeek 的缓存基于相同请求前缀；把频繁变化的偏好附加在相对靠后的位置，可提高保留稳定前缀的机会，但缓存命中必须实测，不能假定对所有模型/适配器都成立。
- 缓存的是模型请求的稳定前缀，不是 Observer 的长期记忆；短摘要有变化时发布新版本，旧版本不应被误当当前偏好。需要检查 DSH `ctx.systemPrompt.context()` 的历史快照/更新行为，防止上下文反复累积或旧摘要与新摘要同时被误解。
- 不要把整个 `PROFILE.md`、五个 Observer 的全部 `MEMORY.md` 或详细事件日志追加到每回合；Story Agent 可按需通过 Shell 检索，优先使用发布摘要。
- 出现工具失败时向 Story Agent 返回明确故障信息，可重试或在不破坏已确认角色状态的前提下临时继续创作；失败不能造成 Observer 记忆或世界目录半提交。

### 直接反馈绑定与轻量任务执行

- UI 的组件类型直接决定目的领域：角色卡 → Character；地点卡 → Scene；世界设定卡 → World；文本评价的“剧情” → Plot；文本评价的“文风” → Writing。
- UI 还可以让玩家就同一内容分别给多个领域评价；每条评价由独立的领域 ID 指向自己的 Observer，不需要 Runtime 判断文本含义。
- Runtime 只需要持久化直接评价任务和工具请求，做去重、串行化同领域文件写入、故障重试与消费游标；不同 Observer 可以并发运行。
- 如 CharacterObserver 在分析评价时发现可能涉及剧情喜好，它可以**记下有来源的跨领域提示**，供 Story Agent 或目标 Observer 以后按需阅读；不引入自动转发/自动路由系统。
- 每个 Observer 可返回 `no_update` / `needs_more_evidence`，不能强制从每条反馈中提炼新偏好。

### 独立 Session 与记忆管理

- **每个 Observer 有稳定的逻辑身份和独立文件目录**，可用不同 Session 实例连续处理任务；不同 Observer 绝不共享同一个不断增长的对话历史。
- 优先以 DSH **fresh spawn / 新 Session** 启动 Observer，不 Fork Story Agent 的对话。若本机 `spawn` 是一次性任务且销毁 Session，则每次从领域 `AGENT.md` + 精炼记忆 + 本次事件创建新上下文；这是合法的默认方案。
- 如实际 DSH API 支持可控的 Session 复用/Compaction，可在同一观察批次内复用，但必须设定可配置上下文上限，并在任务结束或临近上限时完成记忆整理、保存游标、轮换 Session。
- 续接新的 Session 时只注入：领域规则、`MEMORY.md` / `HYPOTHESES.md` 的精炼摘要、待处理事件与相关引用。详细案例由 Agent 用 Shell 按需检索。
- 每个 Observer 自主整理 `MEMORY.md`、`HYPOTHESES.md`、`SUMMARY.md`，压缩旧证据但保留来源引用；不要无限追加模型对话，也不要把原始完整记录塞进系统提示词。
- 上下文压缩不等于持久记忆提交。只有文件落盘且任务状态持久化之后，才能安全回收旧 Session。
- 别把其他 Observer 的所有结论复制进自己上下文；跨域只传递相关短摘要与事件引用。

### 观察输出的最小契约

每次 Observer 运行，输出应至少能够表达：

```text
processedEventIds: 本次直接反馈/工具调用的关联事件 ID
updatedHypotheses: 新增/修订/撤销的偏好假设引用
newInferences: 新增判断引用（也可为空）
crossDomainHints: 可选的跨领域证据提示，供其他 Observer 按需发现（不自动派发）
summaryChanged: 是否更新了本领域 SUMMARY.md
result: updated | no_update | needs_more_evidence | failed
```

这只是 Runtime 可解析的外层结果；不要用固定字段去约束自然语言假设内部如何表达人物类型、剧情模式或文字风格。

## 回退、世界文件与观察证据

- 优先复用 DSH Session 事件边界与 Fork/Seed 能力，以及 Git commit/worktree。**每个已完成回合**必须绑定对应会话事件边界、活动分支、世界文件快照；未完成回合不进入稳定版本。
- Fork 新剧情分支时恢复**对应的游戏文件快照**，切换到独立可写工作树。验证 DSH 子 Agent 和 Shell 的 `cwd`，不能假定 Session Fork 自动更换目录。
- 旧分支保留其叙事文本和文件版本，以供 Observer 回溯；新分支不能继承旧分支在回退点之后的世界改动。
- 玩家真实反馈和被拒绝剧情的 Exposure 保留在跨分支的观察事件存储里，但标为 `rejected` / `superseded`，**不能成为新分支的世界事实**。
- 比较“拒绝版本”与“后来接受版本”，可以提高对回退原因的理解；若没有明确原因，仍必须考虑风格、节奏、剧情方向、单纯探索其他可能性等解释。
- 中断、取消、崩溃、写盘/提交失败必须可恢复；只有技术一致性校验，不做世界事实语义校验。

## WebUI 最低范围

- 游戏列表、新游戏、继续游戏；同一个聊天界面支持新游戏世界观与开场的多轮共创，确认后进入第一幕。
- 正常聊天、流式故事、历史回放；每段 Story Agent 输出保留可供评价的稳定消息 ID、版本及游戏分支引用。
- **角色卡**：喜欢/厌恶 + 希望继续看到该角色相关剧情的程度 + 自由文本；发送给 CharacterObserver。
- **地点卡**：喜欢/厌恶、是否希望更多探索、可选文字反馈；发送给 SceneObserver。世界观整体及特定设定另有世界设定卡或新游戏共创入口，直接发送给 WorldObserver。
- **每段文本评价**：提供两个清晰的入口——“剧情”和“文风”。用户可分别表达喜欢/不喜欢、提出修改建议，直接送至 PlotObserver 与 WritingObserver。默认不要求每条文本评分。
- **回退/重新生成**：直接生效，理由可选；可选理由里允许玩家明确选择剧情、文风、人物或设定，也允许只重新生成而不做任何分类。
- 当前偏好查看与纠正：用户可明确选择只影响本局或影响长期画像；不做复杂的偏好仪表盘。
- 默认 UI 不展示 Observer 内部推理；调试模式可查看工具调用、文本版本、反馈、实际标注、发布摘要及上下文版本。

## 按阶段实施（每阶段可运行、可测试）

### 阶段 A：DSH 集成、文件世界与单局故事

- 勘察 API，搭建或复用 DSH 插件及最小 WebUI。
- Story Agent 在受限游戏工作区使用 Shell，能自行创建、查询、修改 Markdown 世界/角色文件。
- 实现创建游戏、游玩、流式输出、持久化 Session、恢复与工作区隔离。

**验收**：一局游戏能多轮游玩；重启后世界文件和会话恢复；不同游戏文件互不干扰。

### 阶段 B：游戏分支、检查点、回退

- 每完成回合将 DSH 会话位置和 Git 文件版本绑定。
- 回退/重生成建立新分支，恢复正确工作树；旧分支保留。
- 实现取消、失败和中断后的安全恢复、幂等提交。

**验收**：被回退的角色死亡不会出现在新分支；重启后分支和对话一致；旧版本可供检索。

### 阶段 C：统一 Preference Observation 协议与五 Observer 骨架

- 实现四类事件 Envelope、追加式存储、索引与来源引用、幂等消费。
- 建立五个 Observer 的职责文件与独立记忆目录；实现统一的运行适配器、读写权限、UI 目标直连、工具调用适配和工作结果契约，**不实现语义路由器**。
- 明确 fresh session、上下文预算、轮换、记忆整理和队列恢复；先用 mock LLM 及固定事件验证，不要求立刻做复杂偏好推断。

**验收**：五个 Observer 都能通过各自直接入口/工具请求独立工作、保存记忆并更新摘要；不存在文本语义路由模块；并发无互写，上下文轮换后仍能从文件继续。

### 阶段 D：偏好反馈、关键词探索和推断闭环

- 实现角色卡、地点卡、世界设定卡、每段文本的剧情/文风独立评价和回退可选反馈；UI 绑定稳定目标引用，直接交给相应 Observer。
- 为 Story Agent 注册 `design_character`（正式创建新角色前必须调用），可按需添加 `consult_world`、`consult_scene`；对 Plot/Writing 提供发布摘要的动态上下文追加。事后实际特征由相关反馈触发的 Observer 按需归纳，不要求每回合额外分析。
- 五个 Observer 能提出 Hypothesis、根据 Exposure + Feedback 输出带不确定性的 Inference，独立维护各自的 `MEMORY.md`、`HYPOTHESES.md`、`SUMMARY.md`。
- 让 Story Agent 通过工具获取角色/世界/场景模板，并从缓存友好的后置上下文读取最新 Plot/Writing 偏好；保留对模板内容和探索建议的创作取舍权。

**验收**：角色卡评价只直接触发 Character；地点卡只直接触发 Scene；同一段“雨夜女王示弱”的文本可分别提交剧情与文风评价并产生不同领域判断。新角色经 `design_character` 生成原型后由 Story Agent 自主落地；一次无原因回退不自动分类；计划与实际关键词可区分。

### 阶段 E：跨游戏画像与新游戏多轮共创

- 汇集五领域发布的摘要到精简 `PROFILE.md`/索引；提供玩家纠正入口并保留纠正的来源。
- 新游戏读取跨局画像，可在协商世界观时使用 `consult_world`；提出多个可能的世界观与开场，支持多轮协商、混合、否定、重新选择及明确确认。
- 只有确认后正式初始化 `WORLD.md`、`DIRECTION.md`、首批角色与第一幕。本局偏好优先保存在 `DIRECTION.md`；长期更改应是明确表达或充分证据的更新。

**验收**：游戏 A 的人物/情节/文风偏好影响游戏 B 的开场建议；玩家要求换题材后 B 遵从新方向且保留长期画像。

### 阶段 F：长程记忆与偏好学习评估

- 准备可重复的多回合、跨分支、跨游戏测试脚本，含五类偏好、组合条件、反例、弱反馈、明确反馈和无原因回退。
- 模拟大量历史事件与 Session 轮换，验证 Observer 能按需检索证据，而非读取完整事件历史。
- 测量 Observer 工具调用次数、上下文体量、记忆增长、UI 直接反馈处理次数、动态摘要版本和 `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`（适用模型才测）；输出失败案例。
- 优化检索路径和摘要结构优先于引入向量库或复杂推荐算法。

**验收**：`docs/EVALUATION.md` 给出测试材料、运行命令、实际结果和未解决问题；无真实模型密钥时应有 mock 自动化测试并显式标注真实模型验证未完成。

## 必须覆盖的关键测试

- **权限与隔离**：Story 不能写 Observer 私有目录；Observer 不能写世界、其他 Observer 记忆；不同玩家、游戏和分支互不污染。
- **回退一致性**：Session 与文件版本严格对齐；被拒绝内容可被观察但不会被当成当前世界事实；取消/崩溃后可恢复。
- **协议完整性**：事件可追溯、幂等、支持跨分支引用；多个 UI 入口可独立评价同一段内容；未分类回退保持未分类；允许无更新。
- **多领域独立性**：同一段文本通过不同 UI 入口可产生不同领域判断；不存在后台语义路由；一个 Observer 的错误/超时不破坏其他领域记忆。
- **记忆轮换**：连续多个观察批次后关闭旧 Session、新 Session 从文件恢复，不依赖无限增长的聊天上下文；旧证据可检索。
- **偏好归因**：单一回退不等于吃书；厌恶人物不等于不想继续看；“不感兴趣”和“厌恶”区分；带条件的文字风格偏好能保留情境。
- **关键词闭环**：`design_character` 返回的计划特征和实际人物特征可不一致；事后可以发现新关键词；Story 可拒绝模板建议的具体内容。
- **跨局共创**：旧画像能影响新游戏提案；本局反向要求优先，且不会被默认为永久偏好改变。
- **低成本路径**：普通游玩回合不强制启动五个 Observer；剧情/文风偏好经短摘要后置注入，保留缓存前缀机会；重复反馈去重，无评价时不空转。

## 本轮明确不做

- 世界事实、时间线、人物性格的程序化语义校验器或强制知识图谱。
- 专用 RAG/向量记忆服务、复杂偏好分值算法、Bandit/RL 训练。
- 大规模角色/剧情素材数据库建设、外部角色卡兼容或 SillyTavern 插件兼容。
- 图片生成、语音、多玩家同步、商业化权限系统、长流程 UI 配置向导。
- 五个 Observer 常驻并在每个游戏回合全部同步运行的昂贵流水线。
- 根据剧情内容、关键字或规则自动将事件派发给某个 Observer 的语义路由器；普通回退不自动认定属于哪一类偏好。

## 交付要求

1. **先勘察后编码**，以实际代码和类型为准；已有系统可迁移或复用，勿复制重复模块。若仓库存在上一版单 Observer，将其能力逐步迁移到共享协议和五领域 Adapter，不直接丢掉已有记录。
2. 按 A → F 实施，每阶段交付真实可运行功能、自动化测试、启动/调试命令。不要只停留在设计文档；实现不可得的部分须说明阻塞原因并保留已完成闭环。
3. 输出或更新 `README.md`、`docs/IMPLEMENTATION_NOTES.md`、`docs/EVALUATION.md`，列出源码路径、运行命令、实际 DSH API 映射、许可与安全说明。
4. 无模型密钥时，用 mock Provider 验证 Session/事件/分支/Observer UI 直连与工具调用；不要伪称真实 LLM 效果已通过。
5. 完成时汇报每个阶段状态、主要修改文件、运行过的测试及结果、残留风险和下一步。

**最终完成标准**：玩家能在 WebUI 里创建持续世界并多轮游玩；Story Agent 通过 Shell 管理文件；能回退并正确恢复会话与世界分支；五个独立 Observer 依据同一协议学习人物、剧情、世界观、场景和文风偏好；玩家可通过角色卡、地点卡、设定卡与单段文本评价直接提供反馈；Story Agent 在正式创建角色前通过 `design_character` 获取模板，并通过后置上下文消费剧情/文风摘要；Observer 上下文可轮换；新游戏能够利用跨局画像与玩家共同决定开场。
