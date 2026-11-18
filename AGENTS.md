# AGENTS.md — Tarven DSH Plugin 架构与交互规范

本文档定义了 Tarven 互动叙事插件（`dsh-tarven-plugin`）在 DeepSeek Harness（DSH）之上的开发、UI 布局与 Agent 协作准则。
项目默认使用 pnpm，依赖锁文件为 `pnpm-lock.yaml`。本地开发使用 `../deepseek-harness` 作为 DSH 本体，并创建 `EsTarven` 作为 profile。

## 0. 设计原语

当开发新功能/重构现有功能/修改prompt的时候，需要先确认功能或改动是否符合以下设计依据

- 在故事中“人”或者其他拥有主观能动性的生物、智慧造物、群体意志（政党、公会、国家等等）、神秘意志（自然、神、命运等等）是一切事物/信息/事件的Root或者Owner，并且应该被“显式”的记录下来。

- Agent是第一公民，Bash和dsh的原生edit工具是Agent的默认工具，默认只通过cwd限制Agent。我会在实践后来主动决定要为Agent做哪些特化工具。


## 1. DSH WebUI 原生扩展原则
- **严禁独立 WebUI**：所有前端界面必须在 DSH WebUI 基础上通过插件 Slot 机制扩展，复用 `@deepseek-ai/dsh-client-ui-primitives` 组件与 `--dsw-*` 原生设计变量，保持与 DSH 视觉及交互风格完全一致。
- **隐藏底层技术细节**：面向玩家的界面不得暴露内部文件名（如 `PROFILE.md`、`HYPOTHESES.md`）、置信度数值、哈希签名或后台 Observer 调度状态。

## 2. 只在少数简单交互上使用 Modal（长文本与复杂设定承载规则）
- **核心背景**：本系统始终伴随着**长文本**（长篇叙事正文、人物志、场景风物、世界观设定、多章节脉络与阅读偏好总结）出现；随着故事推进，登场人物与世界设定会不断增长和复杂化，Modal 弹窗的空间极其有限，不适合展示或浏览这些内容。
- **硬性规则：只在少数简单交互上使用 Modal**：
  - **允许使用 Modal 的场景**：仅限单步或两步的轻量级简单交互，例如单幕消息下方的「情节感受」「文笔感受」快速反馈弹窗。
  - **禁止使用 Modal 的场景**：凡涉及长文本阅读、复杂目录浏览、多层级设定管理或章节回顾的功能，一律不得放进 Modal。
- **同级 Tab 与左侧菜单栏布局**：
  - **同级视图 Tab（`conversation.view`）**：「设定集 (`tarven-codex`)」「故事脉络 (`tarven-timeline`)」「阅读偏好 (`tarven-preferences`)」必须注册在与「对话 (`chat`)」「轨迹 (`trajectory`)」同级的顶部视图 Tab 中，使用完整会话工作区宽度展示长文本与详情。
  - **左侧菜单栏（`sidebar.panellist`）**：「开启新篇 (`tarven-new-story`)」放置在 DSH 左侧菜单栏中，有旧游戏时点击后通过简单选择弹窗选择是否继承阅读偏好，无旧游戏时直接开启新的共创会话。

## 3. 感受与偏好反馈的可选输入框规范
- 在「情节感受」「文笔感受」以及「设定集的偏好」（人物偏好、场景偏好、世界设定偏好）中，除了提供轻量的态度/登场频率选项外，**必须包含一个清晰可用的可选输入框（Optional Input）**，以便用户在必要时明确提出自己的具体感受或改进要求。

## 4. 纯 Prompt 驱动与双阶段会话隔离
- **开篇共创与故事正文隔离**：开篇共创引导（Co-Creation Guide Agent）与正式故事推进（Story Agent）拥有各自独立的上下文与会话，但两者统一沿用 DSH WebUI 原生 Chat 视图进行对话，不单独弹出共创 Modal。
- **零预设与零引导污染**：系统内保持干净，不包含任何写死的正则匹配、关键词触发器或预设世界模板；不对玩家展示“待聊”检查项，也不提供任何快捷回复按钮，由 Agent 通过自然对话完成引导与叙事。

## 5. Observer 文件维护与继承
- Observer 的 cwd 为 `games/<gameId>/player/observers/<domain>/`，通过 DSH 原生 shell 和文件工具直接维护 MEMORY.md、HYPOTHESES.md、SUMMARY.md；prompt 由代码提供，不使用 AGENT.md。
- 宿主负责调度、事件日志和画像汇总，不通过结构化输出生成或重写偏好文档。Markdown 不包含事件编号、假设编号或机器引用。
- 新篇可选择复制来源游戏的 PROFILE.md 和五个领域的三份偏好文件，其他状态初始化为空。每局固定一个 player，不使用 playerId。
- 默认 Observer 超时为 10 分钟，可通过 observerTimeoutMs 配置；失败保留已完成的文件修改，重试从当前状态继续。
