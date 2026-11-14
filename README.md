# Tarven — DeepSeek Harness (DSH) 互动叙事与多维偏好学习插件 (v3)

Tarven 是构建在 **DeepSeek Harness (`@deepseek-ai/dsh@0.2.2-rc.2`)** 之上的互动文字游戏与跨局玩家偏好学习插件。本项目严格遵循《Tarven — 实施计划（v3：UI 显式反馈 + Observer 工具化 + 末尾偏好上下文）》，**直接在 DSH 原生 WebUI 的客户端插槽体系 (`@deepseek-ai/dsh-client-ui-slots`) 上扩展交互界面**，不建立脱离 DSH 的独立 WebUI。

---

## 1. 核心特性与架构亮点

1. **基于 DSH 原生 WebUI 插槽扩展 (Zero Standalone WebUI)**
   - `conversation.chat.assistant-actions`：在 DSH 聊天流每条助手消息操作栏直接挂载 **「剧情评价」** (`PlotObserver`)、**「文风评价」** (`WritingObserver`) 与 **「回退/分叉」** 按钮。
   - `conversation.view`：在与原生「对话」「轨迹」同级的顶部视图中挂载 **「设定集」**、**「故事脉络」**、**「阅读偏好」**，使用完整工作区阅读长文本与管理设定。
   - `sidebar.panellist`：左侧 **「开启新篇」** 直接创建独立的共创会话，继续使用 DSH 原生 Chat；正式正文使用另一个独立会话。
   - 共创设定归档后，明确点击 **「开启第一幕」** 才创建正文会话；已有正文时显示 **「进入故事」** 并复用该会话。刷新、轮询或重进历史会话不会创建、绑定或自动跳转；未绑定会话允许直接报错。
   - 「情节感受」「文笔感受」使用轻量弹窗；设定集偏好在完整视图中编辑。这些反馈均提供可选文字输入，供玩家补充具体感受。
2. **文件化世界与 Git 分支快照绑定 (`src/tarven/git-world.ts`)**
   - 每个游戏分支对应当前 profile 工作区中的 `workspace/games/<game-id>/branches/<branch-id>/`，维护 `WORLD.md`、`DIRECTION.md`、`STORY.md`、`ATTENTION.md`、`characters/`、`locations/`、`world_facts/`、`events/`。
   - 每回合结束自动绑定 DSH Session 序号与真实 Git Commit Hash (`TurnCheckpoint`)。
   - 回退/重生成时基于目标回合 Git Commit 克隆分叉新分支，完整保留旧分支历史并将旧分支被回退回合的 `Exposure` 标记为 `rejected`。
3. **五个独立领域 Observer 与零语义路由器 (`src/tarven/observers.ts` & `protocol-store.ts`)**
   - 五个独立 Observer：`CharacterObserver`、`PlotObserver`、`WorldObserver`、`SceneObserver`、`WritingObserver`，各自拥有独立的 `AGENT.md`、`MEMORY.md`、`HYPOTHESES.md`、`SUMMARY.md` 与 `observations/`。
   - **彻底取消语义路由器**：UI 入口直接决定目标 Observer（角色卡→Character、地点卡→Scene、设定卡→World、消息剧情按钮→Plot、消息文风按钮→Writing；未分类回退保持 `domain: 'shared'`，绝不猜测归因）。
   - **主动工具调用 (`ctx.tools`)**：注册 `design_character`（创建正式角色前强制调用）、`consult_world`、`consult_scene`。
   - **前缀缓存友好的动态偏好注入 (`ctx.systemPrompt.context`)**：将 `Plot`、`Writing`、`Scene` 的精炼摘要与本局 `DIRECTION.md` 组装为短结构化快照追加在生成上下文末尾，使稳定系统指令前缀保持高缓存命中率。

---

## 2. 快速运行与验证命令

环境要求：Node.js >= 24.9、pnpm 12.16.1、Git。本项目通过 pnpm workspace 链接插件，并使用相邻的 `../deepseek-harness` 源码仓库作为 DSH 宿主；不再维护 Bun/npm 锁文件。`pnpm-lock.yaml` 是唯一依赖锁文件。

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

共创、Story，以及角色设计、世界构思、场景构思通过 DSH 原生 DeepSeek Agent 执行；UI 反馈触发的 Observer 分析保留独立 DeepSeek 推理。密钥缺失、请求失败或响应无效时直接报错，不切换模型，也不生成本地替代内容。测试与离线评估显式注入固定测试驱动，不调用模型 API。

启动使用 DSH 原生全局 home（默认 `~/.dsh`），自动创建 `~/.dsh/profiles/EsTarven/`，按顺序加载 DSH Base、Web App 和 Tarven 插件。可用 `TARVEN_PROFILE` 选择其他 profile，用 `DSH_HOME` 覆盖全局 home；路径解析遵循 DSH 原生规则，支持 `~`，相对路径以启动进程的当前目录为基准，空值按未设置处理。当前 profile 的数据分别存放在：

- `workspace/`：故事、分支、玩家偏好，也是 DSH 原生会话的默认工作目录。
- `sessions/`：DSH 聊天记录。
- `storages/`：工作区登记与会话投影缓存。

启动器根据项目所在位置重新生成 `tarven-runtime.patch.yml` 中的目录配置，并使用相对路径链接插件；用户的 `cordis.patch.yml` 保留。无需 `xdg-user-dir` 脚本或旧环境中的固定目录。

**不兼容或自动迁移旧数据。** 原项目根目录的 `workspace/`、`.dsh-home/sessions/`、`.dsh-home/storages/` 和旧 profile 数据保留原处，新 profile 不会读取它们。如需继续使用，由用户自行拷贝到当前 profile 的相应目录；拷贝不会自动重写旧聊天记录中保存的绝对路径。

运行 `pnpm start` 后，打开 DSH 打印的带 token 启动链接，完成原生认证。默认端口 3000，可用 `PORT` 调整；不再运行 Express、反向代理或本地模型协议代理。`pnpm dev` 与 `pnpm start` 均启动原生 DSH，修改插件源码后先执行 `pnpm build` 并重启。

插件在宿主进程内持有 Tarven Runtime；前端通过 DSH 原生 Remote 操作游戏、反馈和分支，工具直接调用本地业务服务。共创只归档设定，第一幕在独立 Story 会话生成。

`TARVEN_PERSONA_CAPS_DIR` 配置角色灵感目录，默认 `../AniGamePersonaCaps`，相对路径以项目目录为准，也支持绝对路径与 `~`。独立 Character Agent 使用 DSH 原生只读 shell 检索资料库；路径无效、检索持续失败或设计超时会报错，不退回无检索设计。角色只借鉴抽象灵感，不复制姓名、作品设定和原文。

每次 `design_character` 使用 DSH 原生 `spawn` 创建受管理子会话，独立的 `tarven-character` preset 保留检索权限与提示词，结果通过 `structured_output` 返回 Story。查看设计过程：在 Story 页头打开子 Agent 菜单，点击「角色设计：…」进入该子会话，再切换顶部「轨迹」；右侧打开按钮可并排查看聊天记录。父子关系和检索记录由 DSH 持久化，重启后仍可查看；接入前创建的旧设计记录不会自动补登到菜单中。

`consult_world`、`consult_scene` 同样使用原生子会话，菜单中分别显示「世界构思：…」「场景构思：…」。只有当前 Story 实际创建子会话后，原生页头才显示子 Agent 入口。两类顾问收到当前分支故事、设定集及相应偏好摘要，使用独立的 `tarven-world` / `tarven-scene` preset，只提供 `structured_output`，不继承 Story 的操作工具。三个构思工具统一使用 `delivery: 'caller'` 返回结果，失败不回退到独立 HTTP 推理。`save_co_creation_draft`、`complete_co_creation` 为数据操作，不创建子 Agent。

Linux 需要可用的 DSH 只读沙箱（Bubblewrap 或 Landlock）。源码宿主若未构建 Landlock，可在具备 `musl-gcc` 的环境运行 `pnpm --dir ../deepseek-harness/native/system build:native`，或安装对应版本的官方平台预编译包；后端不可用时保留报错，不放宽资料库权限。检索使用管道和内存筛选，不依赖临时文件。

人物 Hypothesis 区分外貌／穿搭与其他特征（性格、身份、背景等），不迁移或兼容历史未分类记录。成功设计保存人物档案，并在原生回合结束后展示姓名、性别、外貌和性格卡片；历史卡片仅依赖原生回放，完整档案始终在设定集查看。

模型密钥通过环境变量或本机 `.env` 配置；启动 WebUI 不要求配置密钥，真实模型生成需填写有效密钥。不要提交 `.env` 或 DSH home 中的用户数据。

更多关于 `@deepseek-ai/dsh` 源码接口映射与实测数据，请参阅：
- [`docs/IMPLEMENTATION_NOTES.md`](./docs/IMPLEMENTATION_NOTES.md)
- [`docs/EVALUATION.md`](./docs/EVALUATION.md)
