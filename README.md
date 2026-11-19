# Tavern — DeepSeek Harness (DSH) 互动叙事与多维偏好学习插件

Tavern 是构建在 **DeepSeek Harness (`@deepseek-ai/dsh`)** 之上的互动文字叙事与可继承阅读偏好插件（单包根仓库 `dsh-tavern-plugin`）。所有前端界面均通过 DSH 原生客户端插槽体系（`@deepseek-ai/dsh-client-ui-slots`）与 `@deepseek-ai/dsh-client-ui-primitives` 原生组件构建，不建立脱离 DSH 的独立 WebUI。

---

## 1. 源码目录与架构设计

所有源码收敛于根目录 `src/`，取消子包拆分与离线重复驱动：

```text
src/
  index.ts                    # DSH Host 插件入口（注册 TavernService、Typert RPC 与 Cordis 生命周期）
  ui/                         # 基于 React TSX 与 DSH 原生插槽的前端视图层 + 共享 Remote 协议描述
  agents/                     # 一等公民 OOP TavernAgent 多态体系、Markdown 工作区存储与 EsTavern Profile 配置
    observers/                # ObserverAgent 基类、5 个领域子类与 ObserverCoordinator 串行调度器
    story/                    # CoCreationAgent（开篇共创）、StoryAgent（章节正文）、ArchiveAgent（章节整理）
    designers/                # DesignerAgent 基类、CharacterDesignerAgent、SceneDesignerAgent 与确认门控
  tools/                      # 仅包含跨 Agent 只读检索工具及必要的阶段流转触发工具
```

### 愿望助手

在章节正文底栏点「愿望助手」，可以结合本章近况和阅读偏好讨论下一步想读到什么。助手每批给出一至三个愿望。选定方向后，可以继续修改定稿，也可以点「许下这个愿望」交给剧情流向设计师。已有进行中的心愿时，确认区会展示即将被替换的原文。

每章独立计算行动间隔。当前心愿已完成或尚未许愿，且距上次许愿和上次助手提议均达到间隔时，正文底栏会显示「愿望助手有新提议」。插件配置项 `wishAssistantIntervalActions` 为正整数，默认值为 `5`。主动打开助手可以随时讨论。

### 核心技术原则

1. **Agent 一等公民与多态结构（`TavernAgent`）**
   - 全部 10 个角色统一继承自 `src/agents/base.ts` 的抽象基类 `TavernAgent`，各自声明模型角色（`role`）、沙箱权限（`sandboxMode`）、是否启用内置工作区工具（`useBuiltinWorkspaceTools`）、专属工作目录（`resolveCwd`）、提示词组装、跨层工具与回合结束校验钩子（`validateTurnStop`）。
   - `dsh-tavern-plugin/preset` 提供统一的预设桥接入口，将 `cordis.patch.yml` 中的 8 个子会话预设直接委托给对应的 `TavernAgent` 实例。
2. **受限 `cwd` 下的自主 Markdown 持久化与最小工具面**
   - 8 个负责直接文件编辑维护或提案生成的 Agent（`CoCreationAgent`、`CharacterDesignerAgent`、`SceneDesignerAgent` 及 5 个 `ObserverAgent`）启用 DSH 内置 `bash` 与文件编辑工具（`read`、`write`、`edit`、`apply_patch`），并通过 `workspace-write` 沙箱严格限制在各自专属 `cwd` 目录内。
   - **`ArchiveAgent` 采用单事件结构化工具拼装极简索引式 Markdown 草稿**：通过 `read_chapter_source`、`update_archive_overview`、`record_archive_event`（一次录入单条无环境描写的极简索引式 EventLog，即时校验行号范围、主体归属以及不超过所引原文有效字数 1/5、保底 30 字的长度上限）及 `remove_archive_event` 由程序精确拼装 `draft/ARCHIVE_DRAFT.md`（及可选 `draft/changes/*.md`），避免手写 Markdown / YAML 格式错误导致的返工循环。
   - **`StoryAgent` 保持纯粹对话叙事模式**：不挂载 `bash` 或文件编辑工具，仅使用 `src/tools/story-tools.ts` 按需查阅已归档资料或发起人物/场景构思委托；其提示词、动态上下文与工具返回完全使用平实自然的叙事语言，不注入底层存储归属术语，避免引导模型走向宏大叙事。
3. **拒绝长线规划与伏笔预设**
   - 所有 Agent 均不做跨章节主线规划、命运剧本或刻意埋设伏笔，专注当下的具体场景细节、人物即时反应与自然互动，随时顺应玩家的任意行动。
4. **Markdown 优先（`markdown > json`）与结构化主体归属**
   - 取消 `chapters.json`、实体索引 JSON、`game.json`、`save_co_creation_draft` 等 JSON 状态层；所有世界设定、主体记录、人物档案、空间树、章节状态与归档事迹均直接以带轻量 YAML frontmatter 的 Markdown 文件持久化，JSONL 仅用于追加式机器日志。
   - 在持久化层显式记录具有能动性的主体（`subjects/*.md`：个人、日常群体、造物或自然力量等），场所（`scenes/*.md#ownerId`）、设定条目（`settings/*.md#ownerIds`）与章节事迹（`CHAPTER.md` 事件 `owners`）均绑定明确主体记录。

---

撤回与按反馈重新生成后，插件通过原生 Conversation 事件注册与 Slot 内的会话级样式隐藏旧消息、反馈注入和已完全撤回的工具过程；重新打开会话或加载更早的历史时按已保存的回退记录恢复隐藏。此显示层适配依赖 DSH 的 `data-conversation-session`、`data-chat-node-key`、`data-chat-group-key` 属性，不修改 DSH 或原始事件日志；DSH 原生轮次导航及轨迹仍可能列出被撤回的历史记录。

## 2. 工作区文件结构（`<workspace>/games/<gameId>/`）

```text
games/<gameId>/
  GAME.md                                    # 篇章元信息与阶段状态（co_creation | playing）
  world/                                     # CoCreationAgent 的 cwd（共创阶段直接维护）
    WORLD.md                                 # 篇章标题与世界/日常环境总览
    PROTAGONIST.md                           # 玩家角色姓名、修订号与角色描述
    DIRECTION.md                             # 本篇故事基调与阅读方向覆盖
    OPENING.md                               # 第一章开篇情境
    subjects/<subjectId>.md                  # 主体记录（已知信息、相关线索与物品）
    characters/<charId>.md                   # 完整人物档案（与同名 subjects/<charId>.md 对应）
    scenes/<sceneId>.md                      # 层级空间档案（含 parentSceneId 与 ownerId）
    settings/<settingId>.md                  # 世界设定条目（含 ownerIds）
  .staging/<reviewId>/                       # CharacterDesigner / SceneDesigner 独立暂存 cwd（PROPOSAL.md）
  chapters/<chapterId>/
    CHAPTER.md                               # 章节状态、空间移动轨迹（供撤回回退）、归档事件记录与接续状态
    source-<sourceId>.txt / .jsonl           # 章节整理时导出的不可变有效对话原文快照（SHA-256 校验）与行号映射
    turns.jsonl                              # 正文轮次检查点记录
    draft/                                   # ArchiveAgent 独立暂存 cwd（ARCHIVE_DRAFT.md 及可选 changes/*.md）
  player/
    PROFILE.md                               # 宿主在领域摘要变更后自动汇总的跨域阅读偏好索引
    observers/{character,plot,world,scene,writing}/
      MEMORY.md                              # 领域长期偏好结论（Observer 自主维护，无机器编号）
      HYPOTHESES.md                          # 待验证偏好假设与反例（人物领域区分外貌穿搭与性格处事）
      SUMMARY.md                             # 供叙事与设计参考的精炼偏好摘要
    observer-events/
      events.jsonl                           # POP v1 追加式事件日志（Exposure / Feedback / Inference / Hypothesis）
      text-snapshots.jsonl                   # 消息原文快照（供 Observer 按 messageId 只读核对）
```

---

## 3. 原生 WebUI 扩展与核心工作流

1. **顶部同级视图 Tab（`conversation.view`）**
   - **「设定集 (`tavern-codex`)」**：纯浏览与偏好反馈视图（不含手动新建表单），包含「我的角色」（支持玩家直接编辑自身角色资料）、「登场人物」（人物档案与简单主体记录、二级展开事迹及原文行号范围）、「场景风物」（可折叠空间树、当前位置标记、父子/同级空间跳转）、「世界背景」（`WORLD.md` 与设定条目）。人物、场景、世界背景均提供轻量态度/频率选项与**可选输入框**。
   - **「故事脉络 (`tavern-timeline`)」**：按已归档章节浏览事件记录，点击相关人物/主体可直接跳转至「设定集」对应条目；支持在工作区内打开带行号高亮的「查看原文」面板，以及逐条增删修改事件、行号范围与接续状态。
   - **「阅读偏好 (`tavern-preferences`)」**：管理「本篇故事基调」（直接更新 `DIRECTION.md`）与跨局「阅读偏好」（查看五领域摘要并提交长期偏好调整说明）。
2. **左侧菜单栏与工作区右键菜单**
   - **「开启新篇 (`tavern-new-story`)」**：无旧篇章时直接创建共创会话。已有旧篇章时，可从同一来源单独或同时继承阅读偏好与开篇设定。阅读偏好包含 `PROFILE.md` 及五个领域的 `MEMORY.md`、`HYPOTHESES.md`、`SUMMARY.md`，共 16 份文档。开篇设定包含 `WORLD.md`、`PROTAGONIST.md`、`OPENING.md` 和 `DIRECTION.md`。新篇会创建专用共创会话，另行建立人物卡、场景卡、章节及事件日志。
   - **主线与单元剧并行**：工作区右键菜单支持「开启新主线章节」与「开启新单元剧」（`tavern-chapter-setup` 全幅页面多选已有人物、单选已有地点）。每个篇章最多同时进行一个主线章节和一个单元剧；单元剧固定参与人物与地点，不新增或修改主体与设定。
   - **删除存档**：「开启新单元剧」下方可永久删除该存档的会话、专属目录和工作区登记。需要本地 DSH 提供 Agent 关闭与会话日志删除能力。
3. **对话区底栏、消息操作与提案确认**
   - **状态底栏（`conversation.input.dock`）**：按阶段提供「开启第一幕 / 进入故事」「结束章节 / 继续整理章节」「确认归档 / 返回正文」「开启新主线章节 / 进入下一个主线章节」。
   - **单幕消息操作（`conversation.chat.assistant-actions`）**：每条回复下方提供「情节感受」「文笔感受」轻量反馈弹窗（均含可选输入框）；最新有效轮次额外提供「撤回上一次操作」（即时回退对话与空间位置并恢复输入草稿，不触发 Observer）与「按反馈重新生成」（选择反馈领域并可填写要求，等待对应 Observer 更新摘要后重生成）。
   - **人物与场景提案确认（`tool.call.toolview` + `conversation.composer`）**：`design_character` 与 `consult_scene` 在暂存目录生成 `PROPOSAL.md` 后，在聊天流展示候选卡片并在输入区等待「接受 / 重试 / 拒绝」（附可选偏好输入框）。仅在点击「接受」后才正式写入 `world/`（若基于已有简单主体深化，自动迁移既往事迹与归属引用并清理原简单记录）。
   - **章节整理会话**：点击「结束章节」后生成不可变原文快照并启动可多轮对话的 `ArchiveAgent`，通过单事件工具 `record_archive_event` 与概览工具 `update_archive_overview` 程序化拼装 `draft/ARCHIVE_DRAFT.md`，玩家点击「确认归档」后正式发布至 `CHAPTER.md` 与 `world/`。
4. **10 角色模型独立配置**
   - 在 DSH「插件」页面打开 `dsh-tavern-plugin` 设置，可分别为开篇共创、故事正文、章节整理、人物设计、场景构思及五类偏好分析（共 10 个角色）选择已配置供应商的模型或沿用默认模型。

---

## 4. 快速运行与验证命令

环境要求：Node.js >= 24.9、`pnpm@12.16.1`，同级目录存在已构建的 `../deepseek-harness` 宿主仓库。

```bash
# 1. 首次运行或宿主更新后，构建相邻的 DSH 宿主
pnpm --dir ../deepseek-harness install --frozen-lockfile
pnpm --dir ../deepseek-harness run build

# 2. 安装本仓库依赖、执行严格类型检查、构建插件产物并运行测试
pnpm install
pnpm run lint
pnpm run build
pnpm test

# 3. 配置模型密钥并启动 DSH 原生 WebUI（默认使用 ~/.dsh/profiles/EsTavern）
cp .env.example .env
# 编辑 .env 填入有效的 DEEPSEEK_API_KEY
pnpm start
```

### 常用环境变量

- `PORT`：WebUI 监听端口（默认 `3000`）。
- `TAVERN_PROFILE`：DSH profile 名称（默认 `EsTavern`）。 从旧版升级时，新默认 profile 从空白开始，旧 profile 数据保留在原目录。
- `DSH_HOME`：覆盖 DSH 全局数据根目录（默认 `~/.dsh`）。
- `TAVERN_PERSONA_CAPS_DIR`：角色设计只读检索灵感库目录（默认 `../AniGamePersonaCaps`，需配合可用的 Linux Bubblewrap / Landlock 沙箱后端）。
