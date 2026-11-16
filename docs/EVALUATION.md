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
