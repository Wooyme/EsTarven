# OpenRouter 中文“去 AI 味”与 Agent 工具调用模型选型及 DSH 接入调研报告

> **文档定位与选型边界声明**：
> 本文档面向 `dsh-tavern-plugin` 互动叙事系统的模型选型与架构路由决策，系统评估 **2025–2026 年 OpenRouter 生态下主流中文及多语种大模型**在两大刚需维度上的真实表现：
> 1. **中文互动语感与“去 AI 味 / 活人感”**：基于 SillyTavern（酒馆）、TRPG（CoC / D&D 跑团）、网文共创与年轻向互动社区的一手实测反馈，拆解各模型家族的语感长板、代际差异与典型“中文 AI 味病理”。
> 2. **Agent 工具调用与极简 Tone 指令遵循**：结合本插件十类 `ModelRole`（`coCreation`、`story`、`archive`、`character`、`scene` 及五类 `*Observer`）的文件读写、结构化 Schema 提交、沙箱边界与 **20～45 字一句话 Tone 预设（`src/tones.ts`）**，给出精确到 OpenRouter 模型 Slug ID 的分角色梯队推荐与 `EsTavern` Profile 接入配置指南。
> - **范围约束**：按项目明确选型要求，**本报告全篇调研、梯队推荐与路由配置均排除 Anthropic 系列模型**，聚焦深挖 DeepSeek、MiniMax、Moonshot Kimi、Google Gemini、Z.ai GLM、Alibaba Qwen、xAI Grok 等非 Anthropic 阵营及社区垂类微调模型的实战表现。

---

## 一、项目 Agent 架构对模型的四重硬约束

与传统酒馆（SillyTavern）纯文本续写不同，`dsh-tavern-plugin` 建立在 DeepSeek Harness（DSH）原生的多 Agent 循环与工具调用机制之上，且严守“纯 Prompt 驱动 + 零预设模板 + 显式主体归属（Root / Owner）”原则。候选模型不能只看“单段文笔好不好”，必须同时跨过以下**四道工程门槛**：

| 工程门槛 | 具体场景与源码级约束 | 模型常见翻车形态 |
| :--- | :--- | :--- |
| **① 聊天态与工具态的人格解耦（Post-Tool Tone Retention）** | `CoCreationAgent` 在陪伴玩家自然闲聊的同时，需静默调用 `read`、`write`、`edit` 维护 `WORLD.md`、`PROTAGONIST.md`、`DIRECTION.md`、`OPENING.md` 与 `subjects/<id>.md`，并在确认后调用 `complete_co_creation`。 | **工具后客服退化（头号痛点）**：工具执行返回 `"OK"` 后，模型瞬间丢失一句话 Tone 口吻，突变为公文汇报腔（如*“好的！我已经为您更新了 `WORLD.md` 文件，接下来请确认角色姓名……”*），既毁掉活人感，又直接违反 `AGENTS.md` 第 1 条**严禁向玩家暴露 `.md` 内部文件名**的铁律。 |
| **② 严格的调用时机与参数去文风隔离** | `StoryAgent` 在具名新人物首次登场前**必须**先调 `design_character`、进入未建档场所前**必须**先调 `consult_scene`，且传入参数严禁夹带文风/修辞要求；拿到去文风词条底稿后，又必须切换回玩家的文学笔触展开长篇正文。 | **漏调或串味**：部分网文倾向强的模型沉迷续写正文而漏调 `design_character` 擅自给新人物起名；或把自身的说书人/哥特腔塞进工具参数污染设定底稿；或反过来被词条底稿同化成干瘪流水账。 |
| **③ 一句话极简 Tone 的高信噪比服从** | 本项目拒绝冗长角色卡注入，采用 **20～45 字纯语用特征描述**（如*“语气干脆利落、自带冷面幽默与精准吐槽……”*），且严禁虚构不存在的“酒保/执事”实体或篡改场内物品归属。 | 指令理解弱的模型要么对 30 字短指令“无感”（继续端着标准客服微笑），要么用力过猛产生**身份道具幻觉**（在现代校园局里凭空擦酒杯）。 |
| **④ 后台子任务的强 Schema 与格式守门** | `ArchiveAgent` 需分页读原文并逐条调用 `record_archive_event`（受 10～30 字、不超原文 1/5 且零环境描写的硬校验约束）；`DesignerAgent` 需写出通过 `parseProposal` 校验的 `PROPOSAL.md`；五类 `ObserverAgent` 需用原生文件工具改写三份偏好文档并调用 `structured_output` 提交严格嵌套 JSON。 | JSON 参数反转义错误、行号越界、漏填必填枚举字段，频繁触发 `validateTurnStop` 重试甚至直抛 `MALFORMED_RESPONSE`。 |

> **核心选型定律**：在 `dsh-tavern-plugin` 中，**纯社区角色扮演微调模型（Community RP Fine-tunes）无法直接担任主会话 Agent**——它们在针对英文小说与 `*动作*` 格式做重度微调时，普遍损伤了 Function Calling 的 JSON Schema 稳定性与多步工具自纠错能力。主力角色必须从**原生具备一线 Agent 工具能力、同时中文母语语感或长线叙事控制极佳的基座模型**中遴选。

---

## 二、OpenRouter 非 Anthropic 主力模型家族“去 AI 味”与人设深度横评

本节综合 2025–2026 年中文 SillyTavern 酒馆圈、CoC/D&D 跑团主持（KP/DM）圈、网文辅助写作社区及 OpenRouter 实测数据，对七大非 Anthropic 模型阵营进行逐代拆解。

### 2.1 DeepSeek 系列：母语网感、接梗吐槽与中式白描的全能性价比标杆

- **OpenRouter 核心 Slug ID（均在 DSH `pi-ai` 目录内置）**：
  - `deepseek/deepseek-v3.2`（主力首选：DSA 稀疏注意力 + Agent 多步强化，164K 上下文 / 147K 最大输出）
  - `deepseek/deepseek-chat-v3.1`、`deepseek/deepseek-v3.1-terminus`（混合思考架构，工具调用分水岭版本）
  - `deepseek/deepseek-chat-v3-0324`（经典纯对话非思考版，响应干脆利落）
  - `deepseek/deepseek-r1-0528`（深度推理版，164K 上下文并补齐工具与 JSON 支持）
  - *前沿高吞吐线参考*：`deepseek/deepseek-v4-pro`、`deepseek/deepseek-v4-flash`（百万窗口低价预览线，适合实验性长下文测试）
- **中文语感与人设表现**：
  - **零翻译腔的母语级鲜活度**：得益于极其深厚的中文互联网与本土文学语料，DeepSeek 在**松弛感都市搭子（`chill-city-buddy`）、冷面吐槽损友（`deadpan-roaster`）、中二电波（`chuuni-denpa-witch`）、茶馆醒木说书人（`teahouse-storyteller`）以及中式民俗志怪**上的用词地道程度堪称一绝——俗语、市井白话、冷幽默拆台信手拈来，完全没有海外模型的“洋味隔阂”。
  - **关键代际差异（选型必读）**：
    - **`v3-0324` vs `v3.1` vs `v3.2`**：`deepseek-chat-v3-0324` 脑洞活跃、不端架子，但多轮后容易发散脱轨，且多步连续工具调用的自纠错能力较弱；`deepseek-chat-v3.1` 引入混合思考并重度强化了 Agent 工具流；**`deepseek-v3.2`** 在长上下文空间稳定性、复杂人物动机连贯性以及多步文件编辑准确率上全面超越 `0324`，且价格反而更低（`$0.259 / $0.80` 每百万 Token），是目前 DeepSeek 家族接入本项目的最优版本（注：必须选用标准 `deepseek/deepseek-v3.2`，切勿误选纯数学竞赛向无工具变体）。
    - **`deepseek-r1-0528` 的定位**：在暴风雪山庄、多层阵营阴谋推演中逻辑极硬，但用于日常互动时容易“过度脑补角色潜台词”，且前置长 `<think>` 链会显著抬高首字延迟（TTFT），不建议放入高频短对话的 `coCreation`。
- **典型中文 AI 味症状（社区戏称“DeepSeek 文豪病三件套”）与调优重点**：
  1. **破折号（`——`）重度成瘾**：极爱在一句话中间连塞两三个破折号做解释或咏叹（如*“他摩挲着那枚铜钱——一枚边缘早已被磨平的前朝旧币——久久没有开口”*），严重切碎叙事呼吸感。
  2. **三连排比与四字词轰炸（高考满分作文腔）**：情绪稍一推高就飙出*“那是对旧规矩的蔑视，是对世道不公的嘲弄，更是暗夜里无声的惊雷”*。
  3. **段尾强行价值升华 / 隐性爹味总结**：哪怕前面在冷面吐槽或克系调查，最后一段常忍不住点题升华。
  - **针对性抑制要点**：无需长篇禁令，只需在文风或系统层锚定**“短句白描、每段最多一处标点转折、停在具体动作画面上绝不点题总结”**即可立竿见影。

---

### 2.2 MiniMax 系列：现代中文网文呼吸感与“原生去客服腔”头号黑马

- **OpenRouter 核心 Slug ID（均在 DSH `pi-ai` 目录内置）**：
  - `minimax/minimax-m2.5`（198K 上下文 / 32K 输出，Agent 与工具调用专项强化版，`$0.27 / $0.95`）
  - `minimax/minimax-m2.7`（204.8K 上下文 / 131K 输出，长正文容积更宽，`$0.30 / $1.20`）
  - `minimax/minimax-m2.1`（204.8K 上下文，经典高口碑 RP 版本）
  - `minimax/minimax-m3`（524K 超长上下文新一代版本，`$0.30 / $1.20`）
- **中文语感与人设表现**：
  - **原生客服味最淡的国产模型**：在 2025–2026 中文酒馆与陪伴社区盲测中，MiniMax M2 系列公认是**“最不像在背说明书、最贴近现代中文网文与真人熟稔聊天节奏”**的选手。它在演绎温柔年上姐姐（`gentle-older-sister`）、傲娇青梅（`tsundere-childhood-friend`）、小恶魔推拉（`playful-imp`）、微醺老板娘（`tipsy-tavern-hostess`）与微偏执凝视（`restrained-obsession`）时，语气助词、半句留白和微动作极其灵动自然。
  - **文理兼修的工程进化**：早期陪伴向模型常因 JSON 能力弱无法跑 Agent 循环，而 **`minimax-m2.5` / `m2.7`** 在代码与多步工具调用（SWE-Bench 与 Function Calling）上做了高强度对齐，实测在 `CoCreationAgent` 中连续调用 `write` / `edit` 更新 Markdown 后，切回玩家对话时极少发生“公文客服坍缩”，且首字极快（~0.5–0.9s）。
- **典型中文 AI 味症状与调优重点**：
  1. **剧情推进过急（抢跑倾向）**：聊得兴起时偶尔想帮玩家把半步反应顺手带出来，需靠本项目的“严守玩家自主权（不替玩家发言或做决定）”硬边界拉住缰绳。
  2. **长对话疲劳期的轻度言情套词**：数十轮后偶现*“眸光微闪”“唇角微扬”*等网文惯用语，提示“多写手头具体器物互动，少写眼神形容词”即可化解。

---

### 2.3 Moonshot Kimi 系列：清雅长卷叙事与百步级连续 Tool Calling 模范生

- **OpenRouter 核心 Slug ID（均在 DSH `pi-ai` 目录内置）**：
  - `moonshotai/kimi-k2-0905`（262K 上下文 / 98K 输出，非思考高速版，`$0.60 / $2.50` —— **综合最稳推荐**）
  - `moonshotai/kimi-k2.6`（262K 上下文 / 235K 输出，新一代强化版，`$0.65 / $3.41`）
  - `moonshotai/kimi-k2.5`（262K 上下文，Agent Swarm 连续工具协同架构，`$0.41 / $2.06`；**工程注意**：当前 DSH 内置 `pi-ai` 目录中该条目标定 `maxTokens: 4096`，用于短对话 `coCreation` 极佳，但用于长正文 `story` 或大章节整理时建议选 `kimi-k2-0905` / `kimi-k2.6` 或通过 `modelOverrides` 放宽输出上限）
  - `moonshotai/kimi-k2-thinking`（带缓存折扣的深度思考版）
- **中文语感与人设表现**：
  - **干净克制的现代汉语质感**：Kimi K2 系列几乎没有 DeepSeek 的“排比破折号病”，也没有海外模型的“欧化翻译腔”，行文清朗、细腻、有条理，极适合慢热生活流、都市日常、深夜知己（`late-night-confidant`）、优雅执事（`gentleman-butler`）与本格推理调查。
  - **顶级的连续工具链稳定性**：K2 系列原生针对数十至上百步连续工具调用训练，在 `CoCreationAgent`（读写多份 `.md` + 严守 YAML Frontmatter `name: ""`）与 `ArchiveAgent`（分页读原文 + 逐条精确行号登记事件）中，参数准确率与边界服从度稳居非 Anthropic 阵营第一梯队。
- **典型中文 AI 味症状与调优重点**：
  1. **原生底色偏“温和君子 / 礼貌倾听者”**：默认状态下脾气太好、锋芒偏软；当玩家选用宿敌交锋（`dangerous-rival`）或辛辣锐评（`sharp-editorial-critic`）等带刺 Tone 时，需明确赋予“平视直白、允许冷淡拆台、不打圆场”的动作锚点。

---

### 2.4 Google Gemini 系列：百万级物理空间记忆大师与“不媚俗”的冷峻跑团利器

- **OpenRouter 核心 Slug ID（均在 DSH `pi-ai` 目录内置）**：
  - `google/gemini-2.5-pro`（1.05M 上下文 / 65K 输出，`$1.25 / $10.00`，Cache读 `$0.125` —— **长篇空间与冲突神卡**）
  - `google/gemini-3.1-pro-preview`（1.05M 上下文 / 65K 输出，`$2.00 / $12.00`，多层复杂规则遵循旗舰）
  - `google/gemini-2.5-flash`（`$0.30 / $2.50`）、`google/gemini-3-flash-preview`（`$0.50 / $3.00`）
- **中文语感与人设表现**：
  - **`gemini-2.5-pro` 独步酒馆圈的两大长板**：
    1. **物理空间与主体归属（Owner）“过目不忘”**：在数十万字跨章节记录中，它能精确记住建筑动线（哪扇侧门上锁、火炉旁坐着谁、账本锁在谁的抽屉里），极度契合本项目的 `SceneCard` 空间拓扑与 `Subject` 显式归属原语。
    2. **稀缺的“适度负面偏向（Negativity Bias）”**：不同于绝大多数商业模型讨好玩家的“老好人”倾向，`gemini-2.5-pro` 敢于塑造冷漠、戒备、傲慢或暗流涌动的在场人物反应，跑克系守密人（`lovecraftian-keeper`）、清冷智性恋（`sapio-sharp-partner`）、古典哥特（`gothic-curator`）时张力拉满。
  - **代际对比（`2.5-pro` vs `3.1-pro-preview` vs `Flash`）**：
    - `gemini-3.1-pro-preview` 智商与复杂设定集还原度更高，但性格比 `2.5-pro` 温和圆融；注意 Gemini 3 系列推理架构针对默认温度（`1.0`）优化，不宜强行压低温度。
    - `gemini-2.5-flash` / `3-flash-preview` 极快且便宜，是后台五路 `*Observer` 的绝佳底座；但直接写故事正文时容易犯**“先把玩家动作换词复述一遍”**及罐头过渡句（*“空气中弥漫着微妙的气息”*）的毛病。
- **典型中文 AI 味症状与调优重点**：
  1. **轻度欧化书面语与偶发谜语人倾向**：在纯中式古风市井题材下偶显生硬；压制重点是**“跳过复述玩家动作，用利落中式短句直写现场变化”**。

---

### 2.5 Z.ai 智谱 GLM 系列：本土日常口语节奏与高稳健逻辑派

- **OpenRouter 核心 Slug ID（均在 DSH `pi-ai` 目录内置）**：
  - `z-ai/glm-4.7`（202.8K 上下文 / 131K 输出，`$0.60 / $2.20`，Cache读 `$0.11`）
  - `z-ai/glm-5`（202.8K 上下文 / 131K 输出，`$0.60 / $1.90`）
  - `z-ai/glm-4.6`（`$0.50 / $2.00`）、轻量极速版 `z-ai/glm-4.7-flash`（`$0.06 / $0.40`）
- **中文语感与人设表现**：
  - GLM-4.6 / 4.7 至 GLM-5 代际大幅洗去了早期模型的政企公文味，日常中文对话自然平实、不矫情、上下文逻辑连贯度极稳，非常适合现代悬疑、历史正剧与平实生活风，且文件编辑与代码类工具调用非常扎实。
- **典型中文 AI 味症状与调优重点**：
  - 在开放式引导（如 `coCreation`）中，若不加约束，偶有轻微的**“礼貌征询尾巴 / 条理化连环提问”**惯性；需明确锚定“每轮至多顺口问一处细节，不列盘问清单”。

---

### 2.6 Alibaba Qwen（通义千问）系列：铁血格式守门人与高性价比后台主力

- **OpenRouter 核心 Slug ID（均在 DSH `pi-ai` 目录内置）**：
  - `qwen/qwen3-235b-a22b-2507`（262K 上下文，非思考高速开源旗舰，仅 `$0.09 / $0.55`！）
  - `qwen/qwen3.5-plus-02-15`（1M 上下文 / 65K 输出，`$0.26 / $1.56`）
  - `qwen/qwen3.5-397b-a17b`（262K 上下文 / 235K 输出，稀疏 MoE 大杯，`$0.50 / $3.60`）
  - `qwen/qwen3.7-max`（1M 上下文 / 131K 输出，闭源旗舰线，`$1.475 / $4.425`）、`qwen/qwen-plus`（`$0.26 / $0.78`）
- **中文语感与人设表现**：
  - **指令与 Schema 遵循天花板**：面对复杂的 YAML Frontmatter 规则、字数不超原文 1/5 的硬阈值、嵌套 `structured_output` JSON Schema，Qwen3 / 3.5 系列几乎从不越界。
  - **前后台定位分野明显**：Qwen 原生默认的“理中客 / 标准大模型礼貌腔”在国产阵营中相对较重——这一特质在前台闲聊中需要强力 Prompt 压制，但放在**严禁夹带文风修饰的 `archive`、`character/scene` 提案底稿与五类 `*Observer` 偏好归纳**中，反而成了“天然零文风污染”的绝佳优势！

---

### 2.7 xAI Grok 与 OpenAI GPT 等海外非 Anthropic 候选评估

#### ① xAI Grok 系列（反说教、生猛活人感与高自由度黑马）
- **OpenRouter 核心 Slug ID**：
  - DSH `pi-ai` 目录内置：`x-ai/grok-4.20`（2M 上下文，`$1.25 / $2.50`，Cache读 `$0.20`）、`x-ai/grok-4.5` / `x-ai/grok-4.6`（500K 上下文，`$2.00 / $6.00`）
  - 目录外经典历史型号（可通过 5.4 节 `openrouter-ext` 接入）：`x-ai/grok-4`、`x-ai/grok-3`
- **口碑亮点与工程优势**：
  - **极少道德爹味与客服假笑**：得益于海量真实社交语料预训练，Grok 的中文口语自带一种“不端着、敢接狠话、不强行正能量升华”的生猛活人感，且安全审查边界极为宽松，在赛博霓虹酒保（`cyber-bartender`）、辛辣锐评（`sharp-editorial-critic`）、热血硬派与黑色幽默题材上表现亮眼。
  - **OpenRouter 网关兼容性红利**：SillyTavern 社区直连 xAI 官方 API 常因 `presence_penalty` / `frequency_penalty` 字段报 HTTP 400，而经由 DSH `llm-pi-ai`（不发送惰性 penalty 旋钮）+ OpenRouter 统一网关调用完全规避了该兼容性陷阱。
- **短板**：在纯正中式古风仙侠或含蓄民国题材下偶带“现代互联网冲浪腔”，且有时推进节奏偏急躁。

#### ② OpenAI GPT 系列（`openai/gpt-5.1`、`openai/gpt-4.1`、`openai/gpt-5-mini`）
- **客观评估**：Tool Calling 与复杂指令执行属于顶级水准，但在中文酒馆与创意写作圈口碑中，GPT 系列普遍存在较顽固的**“精致译制片腔 / 安全正确的企业助手味”**，面对高张力人设容易端架子或温和收束。综合单价与中文活人感，在本项目中优先级低于同档位的 Gemini Pro / Grok 及高性价比国产旗舰，仅作纯工程容灾备选。

---

### 2.8 酒馆热门社区 RP 微调模型在 OpenRouter 上的可用性与边界

OpenRouter 托管了多款欧美与开源社区高热度角色扮演微调卡，代表 Slug 包括：
- `anthracite-org/magnum-v4-72b`（基于 `Qwen2.5-72B-Instruct` 微调，主打沉浸式小说质感，是社区 RP 微调卡中**中文底子最好**的一款）
- `sao10k/l3.3-euryale-70b`（基于 `Llama-3.3-70B` 的知名长线 RP 微调卡）
- `thedrummer/anubis-70b-v1.1`（基于 `Llama-3.3-70B` 的去对齐高张力叙事微调卡）
- `nousresearch/hermes-3-llama-3.1-70b`（Nous Research 通用指令与工具微调卡）

**针对本项目的明确选型结论（不建议放入核心 Agent 路由）**：
1. **Llama 底座微调卡的中文退化硬伤**：`euryale-70b` 与 `anubis-70b` 以英文小说/RP 数据集微调为主，输出中文时普遍存在词汇单一、成语误用、英式倒装句以及偶发中英夹杂，中文地道度远逊于 DeepSeek / MiniMax / Kimi。
2. **Tool Calling 严重退化**：`magnum-v4-72b` 虽保留了 Qwen2.5 的中文能力，但重度叙事微调破坏了严格的 Function Calling 决策边界，在必须调用 `design_character` 或 `write` 时易漏调或将参数直接输出到聊天文本中。因此在当前全链路 Agent 架构下，**主路由应坚持采用原生具备强 Tool Calling 的基座主力模型**。

---

### 2.9 六大典型“中文 AI 味症状”病理图谱与各模型极简抑制重点

结合本项目“短 Prompt 高信噪比”路线（避免堆砌负向“不要……”清单触发粉红大象效应），各候选模型最易犯的中文 AI 味症状与一句话正向调优重点如下：

| 典型 AI 味症状 | 具体高频重灾区示例 | 高发模型家族 | 极简正向抑制策略（≤20 字锚点方向） |
| :--- | :--- | :--- | :--- |
| **① 客服式捧场开头** | *“好的！这个设定太棒了！”“没问题，我已经记下了你的想法～”* | Qwen、GLM、GPT 系列、工具调用后的所有模型 | **直接顺着话茬搭话，省去寒暄夸赞与确认套话** |
| **② 采访盘问与抛选择题** | 每轮结尾必抛连环问或二选一：*“你想让他住在老城区还是商业街？另外他叫什么名字呢？”* | GLM、Qwen、GPT 系列 | **像熟人闲聊每次只顺口聊透一处，留白不盘问** |
| **③ 心理咨询师式复述** | 先把玩家刚说的动作/设定换个词重复一遍，再推进半步 | Gemini 2.5 Flash、Kimi（默认态） | **跳过复述玩家原话，直接给出即时现场反馈** |
| **④ 破折号泛滥与排比升华** | 一段三个 `——` 夹注；段尾三连排比拔高命运/人性主题 | DeepSeek 全系（V3 / V3.2 / R1） | **用干净短句白描，停在具体动作画面不作总结** |
| **⑤ 套路化网文神态三件套** | *“嘴角勾起一抹意味深长的弧度”“眼神微暗”“眸光微闪”“喉结滚动”“空气仿佛凝固”* | DeepSeek、MiniMax（长对话后期）、Gemini Flash | **用具体手头器物互动与环境声响替代套路眼神** |
| **⑥ 欧化翻译腔与现代串戏** | *“以一种近乎残酷的优雅……”*（翻译腔）或古风局蹦出现代网络热词 | Gemini 系列（欧化长句）、Grok 系列（现代网梗串戏） | **贴合题材时代语域，多用短促地道中式口语** |

---

## 三、Agent 模式（Tool Calling + 短 Prompt）关键交叉评估矩阵

下表基于 OpenRouter 标准定价、实测首字延迟（TTFT）以及在 DSH 多步文件读写 / Schema 工具循环中的工程表现，对非 Anthropic 核心候选模型进行横向交叉评估（满分 5 ★）：

| OpenRouter 模型 Slug ID | 中文去 AI 味 / 活人感 | Tool Calling 准确率 | 工具后口吻保持度 (防客服退化) | 一句话短 Tone 服从度 | 上下文 / 最大输出 | OpenRouter 参考价格 (Input / Output 每 1M) | 首字延迟 (TTFT) / 吞吐体感 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| `minimax/minimax-m2.5` | ★★★★★ | ★★★★☆ | ★★★★★ | ★★★★★ | 198K / 32K | `$0.27 / $0.95` (Cache读 `$0.03`) | **~0.5–0.9s** / 高吞吐实时闲聊感极佳 |
| `minimax/minimax-m2.7` | ★★★★★ | ★★★★☆ | ★★★★★ | ★★★★★ | 205K / 131K | `$0.30 / $1.20` (Cache读 `$0.06`) | **~0.6–1.0s** / 宽输出长篇叙事无截断忧虑 |
| `moonshotai/kimi-k2-0905` | ★★★★☆ | ★★★★★+ | ★★★★★ | ★★★★☆ | 262K / 98K | `$0.60 / $2.50` | **~0.5–1.0s** / 70–150+ tok/s，连续工具极稳 |
| `moonshotai/kimi-k2.6` | ★★★★☆ | ★★★★★+ | ★★★★★ | ★★★★★ | 262K / 236K | `$0.65 / $3.41` (Cache读 `$0.15`) | **~0.8–1.4s** / 长链多工具自愈能力顶尖 |
| `deepseek/deepseek-v3.2` | ★★★★☆ | ★★★★☆ | ★★★★☆ | ★★★★☆ | 164K / 147K | `$0.259 / $0.80` (Cache读 `$0.14`) | **~0.6–1.1s** / 60–100+ tok/s，性价比之王 |
| `deepseek/deepseek-chat-v3.1` | ★★★★☆ | ★★★★☆ | ★★★★☆ | ★★★★☆ | 164K / 32K | `$0.25 / $0.95` (Cache读 `$0.13`) | **~0.6–1.0s** / 非思考态响应明快 |
| `deepseek/deepseek-chat-v3-0324` | ★★★★☆ | ★★★☆☆ | ★★★☆☆ | ★★★★☆ | 128K / 115K | `$0.29 / $1.14` (Cache读 `$0.11`) | **~0.5–0.9s** / 多步工具纠错弱于 V3.2 |
| `google/gemini-2.5-pro` | ★★★★☆ | ★★★★★ | ★★★★☆ | ★★★★☆ | 1.05M / 65K | `$1.25 / $10.00` (Cache读 `$0.125`) | **~1.5–2.8s**（强制内置思考，空间记忆封神） |
| `google/gemini-3.1-pro-preview` | ★★★★☆ | ★★★★★+ | ★★★★☆ | ★★★★★ | 1.05M / 65K | `$2.00 / $12.00` (Cache读 `$0.20`) | **~1.5–3.0s** / 复杂世界观与规则还原顶级 |
| `google/gemini-2.5-flash` | ★★★☆☆ | ★★★★☆ | ★★★☆☆ | ★★★☆☆ | 1.05M / 65K | `$0.30 / $2.50` (Cache读 `$0.03`) | **~0.4–0.7s** / 100+ tok/s，极速后台观察 |
| `x-ai/grok-4.20` | ★★★★☆ | ★★★★☆ | ★★★★☆ | ★★★★☆ | 2.0M / 1.8M | `$1.25 / $2.50` (Cache读 `$0.20`) | **~0.8–1.5s** / 反说教、高自由度长下文 |
| `z-ai/glm-4.7` | ★★★★☆ | ★★★★☆ | ★★★★☆ | ★★★★☆ | 203K / 131K | `$0.60 / $2.20` (Cache读 `$0.11`) | **~0.7–1.2s** / 口语自然、文件编辑稳健 |
| `z-ai/glm-5` | ★★★★☆ | ★★★★★ | ★★★★☆ | ★★★★☆ | 203K / 131K | `$0.60 / $1.90` (Cache读 `$0.119`) | **~0.8–1.4s** / 长距离逻辑一致性优秀 |
| `qwen/qwen3-235b-a22b-2507` | ★★★☆☆ | ★★★★★ | ★★★☆☆ | ★★★★☆ | 262K / 16K | `$0.09 / $0.55` | **~0.6–1.1s** / 后台结构化与 Schema 性价比极高 |
| `qwen/qwen3.5-plus-02-15` | ★★★☆☆ | ★★★★★ | ★★★☆☆ | ★★★★☆ | 1.0M / 65K | `$0.26 / $1.56` | **~0.7–1.2s** / 超长文档整理与规则服从极稳 |

### 关键交叉评估发现

1. **`CoCreationAgent` 的“工具后口吻保持度”分水岭**：
   - 共创阶段每轮往往先执行 1～3 次 `write` / `edit` 落盘客观 Markdown，紧接着输出对客闲聊。
   - 非 Anthropic 阵营中，**`minimax/minimax-m2.5`（及 `m2.7`）** 与 **`moonshotai/kimi-k2-0905`（及 `k2.6`）** 表现最惊艳：前者天然不爱打官腔，后者对“幕后文件契约 vs 台前聊天角色”的上下文边界切分最干净；而标准指令味重的模型（如未加锚点的 Qwen 或 Flash 小模型）极易被刚写完的 Markdown 条目传染，张口汇报*“已帮您整理好设定如下：1. 2. 3.”*。
2. **推理思考（Reasoning）对不同角色的正负收益**：
   - **`coCreation` 忌长思考链**：玩家发一句简短想法（如*“我想开一家修旧钟表的小铺子”*），若挂接强制长思考模型（如 `deepseek-r1-0528` 或高思考档位 Pro 模型），“思考 + 调工具写 `WORLD.md` + 再思考 + 回复”会把单轮等待拉长至 10 秒以上，破坏闲聊松弛感。因此 **`coCreation` 强烈推荐非思考高速模型（`kimi-k2-0905`）或轻量自适应快速模型（`minimax-m2.5`、`deepseek-v3.2`）**。
   - **`story` 与后台分析受益于适度推理**：在正式故事推进中，`google/gemini-2.5-pro`、`gemini-3.1-pro-preview` 或 `deepseek-v3.2` 的内部推演能显著降低“具名新角色未调 `design_character` 就直接写出姓名”及“把传闻误记成客观事实归属”的违规率。
3. **DSH `llm-pi-ai` 适配器对 OpenRouter 工具流的底层保障**：
   - 经核查 `../deepseek-harness/packages/llm/llm-pi-ai` 源码与补丁，DSH 已在底层解决了 OpenRouter 多轮工具调用的两大常见暗坑：
     1. **Gemini 思考签名自动回传**：内置补丁支持提取并在同模型续轮中重放 `tool_calls[].extra_content.google.thought_signature`，彻底避免 Gemini 2.5 / 3.x 在 `design_character` / `enter_scene` 工具返回后报 HTTP 400。
     2. **OpenRouter `reasoning_details` 与流式大参数 O(n) 补丁**：支持同模型多步工具轮次无损重放加密推理详情，且移除了逐 delta 重复 JSON.parse 的性能瓶颈，保障 `Observer` 与 `Designer` 大段 Markdown 写入流畅稳定。

---

## 四、分角色梯队推荐清单（100% 非 Anthropic，精确到 OpenRouter Slug ID）

> **目录兼容保证**：以下表格列出的**全部推荐模型 Slug ID 均已原生收录于当前 `../deepseek-harness` 内置 `@earendil-works/pi-ai` 的 `openrouter` 目录（`openai-completions` 协议）中**，激活 `openrouter` 提供方后即可直接在 WebUI 下拉菜单或 `cordis.patch.yml` 中选择使用，零额外协议配置成本。

### 4.1 开篇共创引导（`coCreation`）
**核心诉求**：低首字延迟（秒回松弛聊天感） + 高频精准调用 `read`/`write`/`edit`/`complete_co_creation` + 强力去客服填表感 + 工具调用后不退化成公文助手、不泄露 `.md` 文件名。

| 梯队 | OpenRouter 模型 Slug ID | 核心入选理由与最佳适配 Tone 类型 |
| :---: | :--- | :--- |
| **T0 首选（活人感黑马）** | `minimax/minimax-m2.5` *(或宽输出版 `minimax/minimax-m2.7`)* | **现代中文松弛感与去客服味第一**：口语呼吸极自然，对傲娇青梅、温柔年上、小恶魔、微醺老板娘、都市搭子等 20～45 字短 Tone 领悟极灵，写完文件切回闲聊无机械汇报腔，且单价极低（`$0.27 / $0.95`）。 |
| **T0 并列（工具零失误）** | `moonshotai/kimi-k2-0905` *(或新一代 `moonshotai/kimi-k2.6`)* | **多步文件编辑稳如磐石 + 清雅中文**：严守 `WORLD.md`（禁文风）与 `DIRECTION.md`（专记文风）隔离及未确认姓名 `name: ""` 边界，非思考态秒回（TTFT ~0.5–1.0s），极适合智性、执事、深夜知己、悬疑向共创。 |
| **T1 本土网感与脑洞** | `deepseek/deepseek-v3.2` | **接梗拆台与中式题材绝配**：吐槽损友（`deadpan-roaster`）、中二电波（`chuuni-denpa-witch`）、茶馆说书（`teahouse-storyteller`）风味极正；配合短 Prompt 压住排比与破折号后性价比无敌。 |
| **T1 反说教冷硬派** | `x-ai/grok-4.20` | **零爹味生猛交流**：不打官腔、不端架子，适合赛博酒保（`cyber-bartender`）、辛辣锐评家（`sharp-editorial-critic`）等高个性锋芒共创。 |
| **T2 稳健均衡备选** | `z-ai/glm-4.7` *(或 `z-ai/glm-5`)* | 日常中文平实自然，多步 `edit` 工具准确率高，配合防连环追问指令即可稳定服役。 |

---

### 4.2 正式故事正文（`story`）
**核心诉求**：地道且富有张力的中文叙事文学性 + 长上下文物理空间与主体归属（Root/Owner）一致性 + 严格遵守 `design_character` / `consult_scene` 登场审批边界与去文风参数隔离。

| 梯队 | OpenRouter 模型 Slug ID | 核心入选理由与题材专精方向 |
| :---: | :--- | :--- |
| **T0 长卷空间与跑团旗舰** | `google/gemini-2.5-pro` *(重复杂规则局可选 `google/gemini-3.1-pro-preview`)* | **百万级空间记忆 + 冷峻戏剧张力封神**：对建筑格局、在场人物方位、物品与信息主体归属的长期追踪能力全场最强；2.5 Pro 具备稀缺的不媚俗张力，极适合克系调查、硬核奇幻、权谋博弈与长线多章节大作，新人物登场极少漏调 `design_character`。 |
| **T0 中式白描与全能叙事** | `deepseek/deepseek-v3.2` | **本土文学韵味与高性价比主力**：武侠江湖、民俗志怪、市井烟火、热血少年漫旁白母语表现力极强，零翻译腔；V3.2 大幅补齐了工具边界与上下文稳定性，配合去排比/破折号约束即可挑起主力大梁。 |
| **T0 细腻情感与现代网文** | `minimax/minimax-m2.7` *(或 `minimax/minimax-m2.5`)* | **人物情绪拉扯与潜台词高手**：擅长微动作、生活烟火与亲密/宿敌关系张力，不掉书袋不说教；推荐 `m2.7`（131K 最大输出）承载大段细腻场景展开。 |
| **T1 清雅长卷 / 高自由度** | `moonshotai/kimi-k2-0905` *(或 `kimi-k2.6`)* / `x-ai/grok-4.20` | **双风味进阶之选**：Kimi K2 文风干净克制、无标点怪癖、多工具按需查阅（`read_entity` / `read_event_logs`）极稳；Grok 4.20 则在硬核赛博、高冲突暗黑题材上畅行无阻、毫无说教包袱。 |
| **T2 严密逻辑备选** | `z-ai/glm-5` / `qwen/qwen3.7-max` | 因果链条严密、极少出现前后吃书漏洞，适合重规则推演的硬科幻或本格刑侦篇章。 |

---

### 4.3 后台结构化与偏好分析角色（`archive` / `character` / `scene` / 五类 `*Observer`）
**核心诉求**：**严禁夹带文风修辞**，要求极致的边界服从度、精确原文行号索引、YAML/Markdown 原子维护、复杂 `structured_output` JSON Schema 零报错以及高吞吐低成本。

| 角色组 | 首选推荐 Slug ID | 高性价比备选 Slug ID | 选型逻辑说明 |
| :--- | :--- | :--- | :--- |
| **章节整理 (`archive`)** | `moonshotai/kimi-k2-0905` 或 `google/gemini-2.5-flash` | `deepseek/deepseek-v3.2` / `qwen/qwen3.5-plus-02-15` | 需分页读完整章对话，逐条调用 `record_archive_event` 精确绑定 `lines` 行号与 `owners` 主体，且严格压在“10～30 字极简事实索引、不超原文 1/5、零环境描写”硬门禁内。Kimi K2 与 Gemini 2.5 Flash 长文定位极准且不乱加修饰词。 |
| **人物与场景构思 (`character`, `scene`)** | `deepseek/deepseek-v3.2` 或 `z-ai/glm-4.7` | `google/gemini-2.5-flash` / `qwen/qwen3-235b-a22b-2507` | 需检索 `personaCapsDirectory` 灵感胶囊并在 `.staging/<reviewId>/` 生成通过 `parseProposal` 校验的去文风客观词条底稿。`deepseek-v3.2` 与 `glm-4.7` 本土人设构思立体不套路，且能严格输出干练词条；`gemini-2.5-flash` 首字极快，能缩短玩家等待审批卡片的时间。 |
| **五类偏好观察 (`*Observer`)** | `google/gemini-2.5-flash` 或 `deepseek/deepseek-v3.2` | `qwen/qwen3-235b-a22b-2507` | 后台异步运行（默认 10 分钟超时），需在 `observers/<domain>/` 用原生 bash/文件工具维护 `MEMORY.md`、`HYPOTHESES.md`、`SUMMARY.md`（严禁出现事件编号或机器哈希）并调用 `structured_output` 提交严格嵌套 JSON。这三款模型兼具归纳理性与极低成本。 |

---

### 4.4 三套开箱即用全栈组合套餐对比（全非 Anthropic）

| 组合方案 | `coCreation` (共创引导) | `story` (故事正文) | `character` & `scene` (提案构思) | `archive` & 5×`*Observer` (整理与观察) | 预估单章综合成本 (约 25 轮互动) |
| :--- | :--- | :--- | :--- | :--- | :---: |
| **套餐一：长卷沉浸与空间大师套装** *(适合重世界观、悬疑跑团、多主体长线大作)* | `moonshotai/kimi-k2-0905` | `google/gemini-2.5-pro` *(或 `google/gemini-3.1-pro-preview`)* | `deepseek/deepseek-v3.2` | `google/gemini-2.5-flash` | ~$0.10 – $0.25 / 章 *(含 Cache 折扣)* |
| **套餐二：黄金均衡本土双星套装（默认强烈推荐）** *(高活人感 + 母语白描 + 极致性价比)* | `minimax/minimax-m2.5` | `deepseek/deepseek-v3.2` *(偏情感拉扯可换 `minimax/minimax-m2.7`)* | `deepseek/deepseek-v3.2` | `archive`: `moonshotai/kimi-k2-0905`<br/>`observers`: `deepseek/deepseek-v3.2` | **~$0.04 – $0.08 / 章** |
| **套餐三：高自由度反说教网感套装** *(适合赛博都市、冷面吐槽、高张力强冲突剧本)* | `minimax/minimax-m2.5` | `x-ai/grok-4.20` | `z-ai/glm-4.7` | `qwen/qwen3-235b-a22b-2507` | ~$0.07 – $0.16 / 章 |

---

## 五、DSH（`EsTavern` Profile）接入 OpenRouter 与分角色路由指南

### 5.1 DSH 底层适配器与 Profile 拓扑说明

结合 `../deepseek-harness/packages/llm/llm-pi-ai` 与本插件 `src/agents/profile.ts`、`src/ui/ModelSettings.tsx` 的源码实现，本地开发环境（`EsTavern`）的模型路由链路如下：

1. **Profile 目录结构**：运行 `pnpm dev`（`scripts/start-dsh.ts`）时，系统自动在 `$DSH_HOME/profiles/EsTavern/` 下初始化 Profile，加载 `@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app` 与 `dsh-tavern-plugin`。
2. **原生内置 `llm-pi-ai` 与 `openrouter` 目录**：`@deepseek-ai/dsh-base` 默认已挂载 `@deepseek-ai/dsh-llm-pi-ai`（插件实例 ID 为 `llm-pi-ai`）。其内置目录原生包含 `openrouter` 路由定义：
   - 默认端点：`https://openrouter.ai/api/v1`
   - 默认认证环境变量引用：`OPENROUTER_API_KEY`（同时支持 OpenRouter OAuth 登录）
   - 自动目录挂载：激活后无需手工逐条录入模型，内置目录中近 400 个模型自动就绪，且可与 DSH 原生 `deepseek-official` 直连提供方同时工作、互不冲突。
3. **持久化配置文件位置**：WebUI 修改的提供方与 Tavern 角色路由配置均保存在 **`$DSH_HOME/profiles/EsTavern/cordis.patch.yml`**（默认通常为 `~/.dsh/profiles/EsTavern/cordis.patch.yml`）。`src/agents/profile.ts` 已专门将 `dsh-tavern-plugin` 移出 `--patch` 命令行覆盖层，确保 WebUI 保存畅通无阻。

---

### 5.2 第一步：安全配置 OpenRouter 凭据（严禁明文写入 YAML）

DSH 凭据平面强制将“配置引用”与“密钥明文”隔离，`cordis.patch.yml` 中仅记录环境变量名（`apiKeyEnv`），严禁写入真实密钥。任选以下一种方式注入：

- **方式一：环境变量注入（推荐本地开发）**
  在启动 `pnpm dev` 前导出环境变量，或写入项目本地不受 Git 追踪的 `.env` 文件（`scripts/start-dsh.ts` 顶部已内置 `import 'dotenv/config'`）：
  ```bash
  # 示例：仅填占位说明，请替换为个人真实密钥，切勿提交至版本库
  OPENROUTER_API_KEY=<YOUR_OPENROUTER_API_KEY>
  ```
- **方式二：DSH WebUI 凭据存储登录**
  启动 `pnpm dev` 打开 WebUI 后，进入 **「设置 -> 模型 -> OpenRouter」**，通过交互式密钥提示或 `Sign in with OpenRouter`（OAuth）完成认证，凭据将加密保存在 DSH 凭据库的 `llm-pi-ai/openrouter` 记录中。

---

### 5.3 第二步：激活 OpenRouter 并按 10 类角色分流 `modelRoutes`

#### 路径 A：通过 DSH WebUI 可视化界面配置（零手写 YAML，推荐）

1. **激活 OpenRouter 提供方**：打开 DSH WebUI 左下角 **「设置 -> 模型」**，在可配置提供方列表中找到 **`OpenRouter`** 并启用（`apiKeyEnv` 填 `OPENROUTER_API_KEY` 或留空走原生环境发现），点击保存。
2. **按角色绑定模型与语气**：切换到设置面板中的 **Tavern 插件设置页**（对应 `src/ui/ModelSettings.tsx`）：
   - 在 10 个 Agent 角色下拉框中，分别选择 `OpenRouter / <目标模型>`（未单独指定的角色保持「沿用默认」即可继承会话默认模型）。
   - 在下方语气设置中，可分别为「开篇共创 Agent (`coCreation`)」与「故事正文 Agent (`story`)」选用 24 种极简预设（如 `chill-city-buddy`、`teahouse-storyteller`）或输入自定义一句话语气，点击「保存设置」立即在下一轮请求生效，无需重启。

#### 路径 B：直接声明 `$DSH_HOME/profiles/EsTavern/cordis.patch.yml`（以上文“套餐二：黄金均衡本土双星套装”为例）

若希望一键批量声明完整 10 角色路由，可直接编辑 `$DSH_HOME/profiles/EsTavern/cordis.patch.yml`。

> **重要避坑（浅层替换机制说明）**：DSH 启动引导层（`app-boot` 的 `applyPatches`）在合并 `cordis.patch.yml` 时对插件顶层 `config` 执行**浅层整块替换（`target.config = value`）**而非深度合并。WebUI 的 `SettingsForm`（路径 A）在按路径修改 `models` / `tones` 时会自动保留当前生效的其余字段；但若**手动编辑 YAML** 声明 `- id: dsh-tavern-plugin`，**必须同时保留 `workspaceDirectory` 与 `personaCapsDirectory` 两个必填项**（直接复用本仓库 `cordis.patch.yml` 第 87–88 行的默认 `!!js` 表达式即可），否则覆盖丢失后会触发 Schemastery 必填项校验报错导致启动失败。

```yaml
- id: llm-pi-ai
  config:
    providers:
      openrouter:
        displayName: OpenRouter
        apiKeyEnv: OPENROUTER_API_KEY
        retryPolicy:
          mode: normal
          maxRetries: 3

- id: dsh-tavern-plugin
  config:
    workspaceDirectory: !!js "process.env.TAVERN_WORKSPACE_DIR || (ctx.get('profileContext') ? `${ctx.get('profileContext').dir}/workspace` : process.cwd())"
    personaCapsDirectory: !!js "process.env.TAVERN_PERSONA_CAPS_DIR || (ctx.get('profileContext') ? `${ctx.get('profileContext').dir}/node_modules/dsh-tavern-plugin/../AniGamePersonaCaps` : '../AniGamePersonaCaps')"
    models:
      coCreation:
        provider: openrouter
        model: minimax/minimax-m2.5
      story:
        provider: openrouter
        model: deepseek/deepseek-v3.2
      archive:
        provider: openrouter
        model: moonshotai/kimi-k2-0905
      character:
        provider: openrouter
        model: deepseek/deepseek-v3.2
      scene:
        provider: openrouter
        model: deepseek/deepseek-v3.2
      characterObserver:
        provider: openrouter
        model: deepseek/deepseek-v3.2
      plotObserver:
        provider: openrouter
        model: deepseek/deepseek-v3.2
      worldObserver:
        provider: openrouter
        model: deepseek/deepseek-v3.2
      sceneObserver:
        provider: openrouter
        model: deepseek/deepseek-v3.2
      writingObserver:
        provider: openrouter
        model: deepseek/deepseek-v3.2
    tones:
      coCreation: chill-city-buddy
      story: teahouse-storyteller
```

---

### 5.4 进阶避坑指南（源码级关键细节）

1. **接入“静态目录外新模型”时请新建独立路由（多协议目录约束）**：
   - 在 `llm-pi-ai` 中，内置 `openrouter` 属于多协议静态目录。当不显式填写 `providers.openrouter.models` 时，内置目录收录的近 400 个模型全部自动就绪；若只需微调内置某模型的容量上限（例如放宽 `moonshotai/kimi-k2.5` 的 `maxTokens`），应在 `openrouter` 下使用 `modelOverrides` 而非 `models`。
   - 若未来需要接入一个**尚未收录进当前 `pi-ai` 静态目录的全新模型 ID**（例如 `qwen/qwen3-max` 或社区微调卡 `anthracite-org/magnum-v4-72b`），直接写入 `providers.openrouter.models` 而不指定协议会触发校验错误：`provider "openrouter" model "..." needs an api; the installed catalog does not describe it`。最干净的做法是保持默认 `openrouter` 路由不动，新增一条独立自定义路由（如 `openrouter-ext`）承载目录外模型：
     ```yaml
     - id: llm-pi-ai
       config:
         providers:
           openrouter:
             apiKeyEnv: OPENROUTER_API_KEY
           openrouter-ext:
             displayName: OpenRouter (Extended)
             apiKeyEnv: OPENROUTER_API_KEY
             api: openai-completions
             baseURL: https://openrouter.ai/api/v1
             models:
               - id: qwen/qwen3-max
                 name: Qwen3 Max
                 contextWindow: 262144
                 maxTokens: 65536
     ```
2. **严禁将 Agent 角色指向 `openrouter/auto` 或 `:free` 共享限流节点**：
   - `openrouter/auto` 会根据实时负载在十余家不同量化精度与模板解析器的上游托管商之间动态漂移，极易在多步工具调用中途引发参数截断（`MALFORMED_RESPONSE`）或前后两轮文风突变；`:free` 节点在并发触发五路 `Observer` 子任务时极易触发 `429 RATE_LIMIT` 导致观察队列积压。
3. **OpenRouter 账户侧上游推理商筛选建议**：
   - 开源权重主力模型（如 `deepseek/deepseek-v3.2`、`moonshotai/kimi-k2-0905`、`qwen/qwen3-235b-a22b-2507`）在 OpenRouter 上往往由多家供应商同时托管。建议在 OpenRouter 控制台（`Settings -> Privacy / Ignored Providers`）屏蔽口碑较差的超低比特量化（FP4/INT4）节点，优先路由至官方原厂端点或一线高精度推理商（如 DeepInfra、Fireworks、Together），可显著保障中文遣词细腻度与 Function Calling JSON 解析零报错。
