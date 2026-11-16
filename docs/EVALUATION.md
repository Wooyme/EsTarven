# 首轮工具注入修复验证（2026-11-16）

最新 Story 会话的初始 `request/header` 未包含工具，第二轮才补入 9 个正文工具。原因是插件在 `agent/pre-step` 中解除初始空工具限制，而 DSH 在此之前已经完成工具解析与提示词组装。

改为创建 Agent 时设置稳定的 Tarven 工具范围，并通过工具注册的 `when` 条件，在原生工具解析阶段读取会话绑定、区分共创与正文；未绑定会话和子 Agent 不启用这些全局工具。新增测试使用真实 DSH Agent Loop 和离线模型适配器，旧代码可复现首轮空工具列表，修复后验证首轮工具齐全、第二轮无工具补入、创建后绑定有效及归档后的共创会话仍保持隔离。`pnpm test` 共 **148 项通过、0 项失败**；类型检查、构建和差异格式检查通过。

# 移除世界构思工具验证（2026-11-16）

已移除 `consult_world` 的注册、世界顾问 preset、模型选项、生成与解析实现、候选卡片及旧开局路径中的自动提案。世界设定由共创对话直接确认和保存，世界偏好 Observer 保留。旧世界构思审核记录保留在磁盘，但不再显示待确认交互或允许发布。

`pnpm test` 共 **147 项通过、0 项失败**；`pnpm lint`、`pnpm build` 和 `git diff --check` 通过。回归覆盖共创原生工具直接保存与归档、工具和界面入口移除，以及旧审核记录的隔离。删除了已移除功能的测试，因此测试总数较此前下降。

`pnpm evaluate` 离线 fixture 评估通过，记录 8 个纯对话回合、2 个主动工具调用回合和 7 次显式反馈；新局创建不再计作世界工具调用。下方 Stage F 数字保留为历史记录，不能作为当前实现的测量结果。

# 2026-11-16 主体与 EventLog 重构验证记录

本次实现验证与下方 Stage F 历史评估分开记录。详细改动、接口与清理范围见 [实施笔记](IMPLEMENTATION_NOTES.md#当前章节模型)。

| 检查 | 本次结果 |
| --- | --- |
| `pnpm test` | 145 项通过，0 项失败 |
| `pnpm lint` | 通过 |
| `pnpm build` | 通过 |
| `git diff --check` | 通过 |
| EsTarven 重启检查 | 认证页面 HTTP 200；游戏、构思审核和游戏工作区记录已清空 |

回归测试覆盖简单主体与人物档案衔接、多个 owner 共享事件、身份归并、固定行号原文快照、内容完整性、草稿隔离、版本冲突、场景与主体原子发布，以及原生工具 schema 和设定集事迹渲染。没有加入主体增长控制。

这些结果来自本次代码实现阶段的检查，不是本次文档编辑重新运行的结果。尚未进行真实模型长剧情验收或浏览器视觉验收，也未重新运行下方 Stage F 长程偏好评估；其历史指标不能作为本次重构效果的证据。

## 简单主体语义修订验证（2026-11-16）

移除主体身份状态字段后，`pnpm test` 共 **148 项通过、0 项失败**；`pnpm lint`、`pnpm build` 和 `git diff --check` 通过。新增测试验证简单描述及其事迹在后续章节仍可读取且无需人物档案，旧身份状态字段被忽略但主体与章节数据保留，以及 Story／整理 prompt 不再把简单主体设定为待揭晓或必须深化的对象。

场景和整理工具 schema 不再要求主体身份状态；人物设计仍保留已有主体 ID 和事实约束。真实模型叙事风格与长剧情表现尚未重新验收。

## 场景归属决策修订验证（2026-11-16）

`pnpm test` 共 **152 项通过、0 项失败**；`pnpm lint`、`pnpm build` 和 `git diff --check` 通过。新增测试验证 Story 输入不提供归属、场景顾问读取世界观／人物／简单主体、查询受父故事范围约束、权限中不包含人物设计、返回归属必须二选一，以及新的简单主体只在接受后保存。含完整人物字段或无效主体 ID 的提案被拒绝。

此处为工具与业务回归结果，未新增真实模型长剧情评估。

## 简单主体直接转移事件修订验证（2026-11-16）

`pnpm test` 共 **154 项通过、0 项失败**。新增覆盖一次性转移操作直接改写多个章节的 owner／参与者 ID、同步场景归属、移除原简单主体、去重、增加受影响章节版本，以及保留事件正文和原文引用。角色设计接受流程也验证新角色承接原简单主体的事迹。

主体不再保存角色关联字段或别名映射。下方和此前各阶段提及的身份归并、保留原身份等验证描述属于当时实现，不代表当前直接转移行为。

---

> 本页记录历史评估；全局 players、AGENT.md 与宿主记忆压缩已经移除。当前行为由按游戏持久化与原生文件编辑测试覆盖，旧指标不代表本次实现。

# Tarven DSH Plugin v3 — 长程记忆与偏好学习评估报告 (Stage F Evaluation)

> 历史评估记录：以下数字保留原评估结果，不代表当前版本重新测量的数据。

> 当前 Story Agent 的系统规则以代码中的 `STORY_AGENT_SYSTEM_PROMPT` 为准，不再创建或读取 `story-agent/AGENT.md`；下表中的文件注入方式属于历史实现。

本报告基于 `pnpm run evaluate` 与 `pnpm test` (`tests/tarven.test.ts`) 的真实运行数据生成，评估 Tarven DSH Plugin（v3：UI 显式反馈 + Observer 工具化 + 末尾偏好上下文）在长程多回合、跨局开局共创下的表现。

---

## 1. 核心架构指标汇总

运行 `pnpm run evaluate`（模拟 2 局游戏、10+ 回合叙事推进、8 次跨五域显式 UI 反馈与 3 次主动工具调用）实测指标如下：

| 评估维度 | 实测指标 | 结果说明 |
| :--- | :--- | :--- |
| **普通对话回合数 (Low-Cost Path)** | `8` 回合 | 均不触发任何后台 Observer LLM 调用（0 额外开销） |
| **主动工具调用回合 (`design_character` / `consult_world`)** | `3` 回合 | 新角色创建前强制经过 `design_character`；新局共创经过 `consult_world` |
| **UI 显式反馈事件数** | `8` 次 | 涵盖角色卡、单段剧情按钮、单段文风按钮、带分类回退，直达目标 Observer（零语义路由器） |
| **POP v1 协议事件总数 (`events.jsonl`)** | `56` 条 | 含 `Hypothesis`、`Exposure`、`Feedback`、`Inference`，全部通过幂等与 Schema 校验 |
| **Prompt Cache 稳定前缀 Token 数** | `294` tokens | `story-agent/AGENT.md` 与稳定系统规则通过 `ctx.systemPrompt.section` 注入 |
| **动态末尾偏好快照 Token 数** | `216` tokens | `Plot` + `Writing` + `Scene` 摘要与 `DIRECTION.md` 通过 `ctx.systemPrompt.context` 末尾追加 |
| **累计命中缓存 Token (`prompt_cache_hit_tokens`)** | `7,577` tokens | 即使 `PlotObserver` / `WritingObserver` 更新了 `SUMMARY.md`，稳定系统前缀依然 100% 命中 |
| **累计未命中 Token (`prompt_cache_miss_tokens`)** | `1,656` tokens | 仅首回合冷启动与每回合末尾增量 `PromptContext` 产生未命中 |
| **整体前缀缓存命中率 (`cacheHitRatio`)** | **82.06%** | 证明末尾动态 `PromptContext` 注入显著保护了长程叙事的 Prompt Cache |

---

## 2. 五域独立 Observer 会话轮转与记忆体积监控

在设定 `maxTurnsPerSession = 4`、`maxContextBytes = 8192` 的压测条件下，五个独立领域 Observer 的运行状态如下：

| 领域 Observer | 当前会话代数 (`generation`) | 当前代内已处理轮次 | 累计安全轮转次数 (`rotations`) | `MEMORY.md` 字节数 | `SUMMARY.md` 行数 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **CharacterObserver** (`character`) | Gen 2 | 0 | 1 | `972 B` | 2 行 |
| **PlotObserver** (`plot`) | Gen 2 | 2 | 1 | `2,724 B` | 4 行 |
| **WorldObserver** (`world`) | Gen 1 | 3 | 0 | `351 B` | 1 行 |
| **SceneObserver** (`scene`) | Gen 1 | 0 | 0 | `368 B` | 1 行 |
| **WritingObserver** (`writing`) | Gen 1 | 1 | 0 | `639 B` | 2 行 |

**关键验证结论**：
1. **记忆有界性**：当 `CharacterObserver` 与 `PlotObserver` 达到阈值触发轮转时，系统先将旧明细归档至 `observers/<domain>/observations/compaction-gen-*.md`，并对 `MEMORY.md` 执行压缩重写（控制在 1KB ~ 2.7KB 内），随后切换至全新 `sessionId`，不携带膨胀历史对话。
2. **故障隔离**：单域模拟故障（如 `SceneObserver` 报错）仅返回该域 `result: 'failed'`，完全不阻塞 Story Agent 叙事主循环及其他 4 个 Observer。

---

## 3. 偏好归因与闭环案例验证

1. **“讨厌角色为人” vs “喜欢戏剧张力”**：
   - 在对角色「沈夜 (Shen Ye)」提交 `polarity: 'dislike'`（讨厌其上位者冷酷傲慢）但同时勾选 `continueSeeingRating: 'high'` 时，`CharacterObserver` 准确归因为 `judgment: 'want_more'`，并在 `SUMMARY.md` 中注明“保留其宿敌/反派张力，切勿删减戏份或强行洗白”。
2. **计划特征 (`plannedKeywords`) vs 实际落地特征 (`actualKeywords`)**：
   - `design_character` 给出的探索特征 `脆弱感流露` 若在正文中未被 Story Agent 实际采用，当玩家对该角色卡片提交评价时，Observer 惰性提取正文实际特征（`高位者反差`、`克制守礼`）并据此更新假设，绝不因未落地的计划标签误判玩家口味。
3. **跨局画像 (`PROFILE.md`) 与本局特调 (`DIRECTION.md`) 隔离**：
   - 在第二局「星海孤航：静默黎明」开局共创中，玩家提出“本局换口味尝试轻松太空日常”，系统将其写入 本局的 `DIRECTION.md`，同时验证 `players/default-player/PROFILE.md` 字节级保持不变。
