# Tarven — DeepSeek Harness (DSH) 互动叙事与多维偏好学习插件 (v3)

Tarven 是构建在 **DeepSeek Harness (`@deepseek-ai/dsh@0.2.2-rc.2`)** 之上的互动文字游戏与跨局玩家偏好学习插件。本项目严格遵循《Tarven — 实施计划（v3：UI 显式反馈 + Observer 工具化 + 末尾偏好上下文）》，**直接在 DSH 原生 WebUI 的客户端插槽体系 (`@deepseek-ai/dsh-client-ui-slots`) 上扩展交互界面**，不建立脱离 DSH 的独立 WebUI。

---

## 1. 核心特性与架构亮点

1. **基于 DSH 原生 WebUI 插槽扩展 (Zero Standalone WebUI)**
   - `conversation.chat.assistant-actions`：在 DSH 聊天流每条助手消息操作栏直接挂载 **「剧情评价」** (`PlotObserver`)、**「文风评价」** (`WritingObserver`) 与 **「回退/分叉」** 按钮。
   - `conversation.view`：在与原生「对话」「轨迹」同级的顶部视图中挂载 **「设定集」**、**「故事脉络」**、**「阅读偏好」**，使用完整工作区阅读长文本与管理设定。
   - `sidebar.panellist`：左侧 **「开启新篇」** 直接创建独立的共创会话，继续使用 DSH 原生 Chat；正式正文使用另一个独立会话。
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

模型执行仅使用 DeepSeek。密钥缺失、请求失败或响应无效时直接报错，不切换模型，也不生成本地替代内容。测试与离线评估显式注入固定测试驱动，不调用模型 API。

启动使用 DSH 原生全局 home（默认 `~/.dsh`），自动创建 `~/.dsh/profiles/EsTarven/`，按顺序加载 DSH Base、Web App 和 Tarven 插件。可用 `TARVEN_PROFILE` 选择其他 profile，用 `DSH_HOME` 覆盖全局 home；路径解析遵循 DSH 原生规则，支持 `~`，相对路径以启动进程的当前目录为基准，空值按未设置处理。当前 profile 的数据分别存放在：

- `workspace/`：故事、分支、玩家偏好，也是 DSH 原生会话的默认工作目录。
- `sessions/`：DSH 聊天记录。
- `storages/`：工作区登记与会话投影缓存。

启动器根据项目所在位置重新生成 `tarven-runtime.patch.yml` 中的目录配置，并使用相对路径链接插件；用户的 `cordis.patch.yml` 保留。无需 `xdg-user-dir` 脚本或旧环境中的固定目录。

**不兼容或自动迁移旧数据。** 原项目根目录的 `workspace/`、`.dsh-home/sessions/`、`.dsh-home/storages/` 和旧 profile 数据保留原处，新 profile 不会读取它们。如需继续使用，由用户自行拷贝到当前 profile 的相应目录；拷贝不会自动重写旧聊天记录中保存的绝对路径。

浏览器访问 `http://localhost:3000`，由 Tarven 服务代理本地 DSH WebUI（内部监听 `127.0.0.1:3080`）。可通过 `.env` 中的 `PORT` 和 `DSH_INTERNAL_PORT` 调整端口。`pnpm dev` 与 `pnpm start` 使用相同启动入口；`pnpm build` 生成项目静态资源，WebUI 本身由 DSH 提供。停止服务时在启动终端按 Ctrl+C。

模型密钥通过环境变量或本机 `.env` 配置；启动 WebUI 不要求配置密钥，真实模型生成需填写有效密钥。不要提交 `.env` 或 DSH home 中的用户数据。

更多关于 `@deepseek-ai/dsh` 源码接口映射与实测数据，请参阅：
- [`docs/IMPLEMENTATION_NOTES.md`](./docs/IMPLEMENTATION_NOTES.md)
- [`docs/EVALUATION.md`](./docs/EVALUATION.md)
