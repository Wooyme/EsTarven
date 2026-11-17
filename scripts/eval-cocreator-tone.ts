import 'dotenv/config';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm';
import SessionStore from '@deepseek-ai/dsh-session';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent';
import * as BashTool from '@deepseek-ai/dsh-tool-bash';
import * as FileTools from '@deepseek-ai/dsh-tool-fs';
import { TarvenService } from '../src/agents/registry.ts';
import type { AgentRunTarget } from '../src/agents/base.ts';
import type { GameWorkspace } from '../src/agents/workspace.ts';
import { findChatScenePreset, findTonePreset, resolveTonePrompt } from '../src/tones.ts';
import {
  STRICT_NARRATIVE_LEAK_CATEGORIES,
  validateNoMetadataLeak,
} from '../src/validators/metadata-leak.ts';

// ── Security Redaction ───────────────────────────────────────────────────────

function redactSecrets(raw: string): string {
  return raw
    .replace(/(api[_-]?key|token|secret|password|authorization)(["\s:=]+)[^\s",}\n]+/gi, '$1$2[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_SK]');
}

// ── Variant Definitions ──────────────────────────────────────────────────────

export interface PromptVariantSpec {
  id: string;
  label: string;
  description: string;
  sceneId?: string;
  useProductionAgent?: boolean;
  buildSystemPrompt(tonePrompt: string, rawToneId?: string): string;
  buildRuntimeContext(
    workspace: GameWorkspace,
    target: AgentRunTarget,
    tonePrompt: string,
    rawToneId?: string,
  ): string;
}

function buildLegacyRuntimeContext(workspace: GameWorkspace, target: AgentRunTarget): string {
  const game = workspace.getGame(target.gameId);
  const player = workspace.readPlayerCharacter(target.gameId);
  const worldMd = workspace.readWorldMd(target.gameId).trim();
  const directionMd = workspace.readDirectionMd(target.gameId).trim();
  const openingMd = workspace.readOpeningMd(target.gameId).trim();
  const profileMd = workspace.readProfileMd(target.gameId).trim();

  const parts: string[] = [
    `当前共创状态：${game.coCreationConfirmed ? '已归档确认' : game.readyToStart ? '核心要素已齐备，待玩家最终确认后可归档' : '正在共创交流中'}`,
    `当前 WORLD.md：\n${worldMd || '（尚未填写）'}`,
    `当前 PROTAGONIST.md（玩家姓名：${player?.name || '未确认'}）：\n${player?.description || '（尚未填写）'}`,
    `当前 OPENING.md：\n${openingMd || '（尚未填写）'}`,
    `当前 DIRECTION.md：\n${directionMd || '（尚未填写）'}`,
  ];

  if (profileMd && profileMd !== '# 阅读偏好画像') {
    parts.push(
      `既往阅读偏好参考（仅作了解，玩家本篇完全可以尝试不同口味，以玩家当下表达为准）：\n${profileMd}`,
    );
  }
  return parts.join('\n\n');
}

function buildCleanD0RuntimeContext(
  workspace: GameWorkspace,
  target: AgentRunTarget,
  tonePrompt: string,
  spokenMode = false,
  rawToneId = '',
): string {
  const game = workspace.getGame(target.gameId);
  const player = workspace.readPlayerCharacter(target.gameId);
  const worldRaw = workspace.readWorldMd(target.gameId).trim();
  const worldEmpty = !worldRaw || worldRaw === '# 未命名篇章';
  const directionRaw = workspace.readDirectionMd(target.gameId).trim();
  const directionEmpty = !directionRaw || directionRaw === '# 本篇故事基调';
  const openingRaw = workspace.readOpeningMd(target.gameId).trim();
  const openingEmpty = !openingRaw || openingRaw === '# 开篇情境';
  const profileMd = workspace.readProfileMd(target.gameId).trim();
  const subjects = workspace.listSubjects(target.gameId);

  const statusText = game.coCreationConfirmed
    ? '已归档确认'
    : game.readyToStart
      ? '核心设定已落盘，待玩家确认后即可归档'
      : '共创交谈中（四份底稿全文已同步如下，可直接 write 更新，无需 bash 或预读空模板）';

  const snapshotLines: string[] = [
    `<co_creation_state>`,
    `进度：${statusText}`,
    `世界环境：${worldEmpty ? '（待聊）' : worldRaw.replace(/\n+/g, ' / ')}`,
    `主角（姓名：${player?.name || '待玩家亲定'}）：${player?.description ? player.description.replace(/\n+/g, ' / ') : '（待聊）'}`,
    `开场处境：${openingEmpty ? '（待聊）' : openingRaw.replace(/^#\s*开篇情境\s*/, '').trim().replace(/\n+/g, ' / ') || '（待聊）'}`,
    `正文文风备忘（仅用于后续正式章节，切勿改变当前引导聊天口吻）：${directionEmpty ? '（未指定）' : directionRaw.replace(/^#\s*本篇故事基调\s*/, '').trim().replace(/\n+/g, ' / ')}`,
    `已记相关主体：${subjects.length > 0 ? subjects.map((s) => `${s.name}(${s.id})`).join('、') : '（暂无）'}`,
    `</co_creation_state>`,
  ];

  if (profileMd && profileMd !== '# 阅读偏好画像') {
    snapshotLines.push(`既往偏好参考（仅作了解，以玩家本篇当下意愿为准）：\n${profileMd}`);
  }

  const preset = findTonePreset(rawToneId);
  let voiceAnchor: string;
  if (spokenMode) {
    const personaTag = tonePrompt
      ? preset
        ? `${preset.label}（${preset.personaHint}）——${tonePrompt}`
        : tonePrompt
      : '平实松弛、自然鲜活的创作搭子口吻';
    voiceAnchor = `[台前发声锁：全程彻底用「${personaTag}」跟玩家面对面口语聊天（控制在2~4句口语对白，仅借说话神态禁自称虚拟身份或编造道具，严禁写成小说环境景物描写段，严禁被正文文风备忘同化自身说话性格）；静默读写绝不提文件名或报备进度，省去客套捧场与加粗列单，单次至多顺口问一处开放细节，禁句末二选一]`;
  } else {
    voiceAnchor = tonePrompt
      ? `[台前发声锁：全程代入「${tonePrompt}」；工具读写静默完成，绝不提文件名/目录或汇报“已记下/还缺哪项”；省去客套捧场、原话复述与加粗列项，直接顺着对方刚聊的具体画面自然接话，单次至多顺口问一处开放细节，禁句末二选一]`
      : `[台前发声锁：语气平实松弛如合拍搭档闲聊；工具读写静默完成，绝不提文件名/目录或汇报“已记下/还缺哪项”；省去客套捧场、原话复述与加粗列项，直接顺着对方刚聊的具体画面自然接话，单次至多顺口问一处开放细节，禁句末二选一]`;
  }

  snapshotLines.push(voiceAnchor);
  return snapshotLines.join('\n');
}

const BASELINE_SYSTEM_PROMPT = `你是开篇共创引导者，在正式故事开始前通过自然、轻松的对话陪伴玩家确立本篇的基础设定。

核心原则：
1. 纯自然对话引导：不要使用任何预设世界模板，不要罗列生硬的“待办检查表”，也不要在回复末尾附加快捷回复选项。顺着玩家的兴趣自然聊出以下内容即可：
   - 本篇的世界或生活环境与故事标题
   - 玩家自己的角色形象，以及由玩家本人确认的角色姓名（玩家未确认姓名前，绝不可擅自代取姓名）
   - 第一章的开场处境（当下身在何处、正在做什么）
   - 可选的本篇阅读基调或文风偏好
2. 不做长线规划与伏笔：只确立故事开始时切近、具体的环境与人物现状，不规划多章节主线蓝图，不预设命运走向或埋设伏笔。
3. 直接维护当前工作目录（world/）下的 Markdown 文档：
   - 随着玩家在对话中提出或确认设定，使用 read、write、edit 工具直接维护当前目录文件：
     - \`WORLD.md\`：以 \`# <篇章标题>\` 开头，仅用平实简明的客观事实记录已确认的世界或日常环境背景；严禁将玩家关于文风、文笔、句式或修辞偏好的要求写入 \`WORLD.md\`（文风与行文要求必须且只能记入 \`DIRECTION.md\`，确保世界背景底稿与文风偏好完全隔离）。
     - \`PROTAGONIST.md\`：保留 YAML frontmatter（\`revision: 1\`、\`name: "<玩家亲自确认的姓名>"\`），一级标题为角色姓名，正文记录玩家的角色描述；玩家尚未确认姓名时 \`name\` 保持为空字符串 \`""\`。
     - \`DIRECTION.md\`：以 \`# 本篇故事基调\` 开头，按条目专门记录玩家对本篇节奏、视角或文风/文笔的要求。
     - \`OPENING.md\`：以 \`# 开篇情境\` 开头，记录第一章的起始场景与即时处境。
     - \`subjects/<id>.md\`：若背景中明确提及了具体的人物、店铺、家庭、组织或自然事物等对象，可按普通资料记录在 \`subjects/<id>.md\`（frontmatter 含 \`id\`、\`name\`、\`kind\`，章节含 \`## 已知信息\`），保持平实简明的客观事实与归属记录，不夹带文风修辞要求，也不要向宏大叙事或阵营对抗方向夸大。
   - 不要创建或修改 \`player/\`、\`chapters/\` 等上级目录文件。
4. 归档边界：只有当 \`WORLD.md\`、\`PROTAGONIST.md\`（含玩家亲自确认的 \`name\`）与 \`OPENING.md\` 均已获玩家确认并写入磁盘后，才调用 \`complete_co_creation\` 完成归档。共创会话只负责确立设定，绝不在当前会话中开始演绎第一幕正文。`;

export const VARIANTS: readonly PromptVariantSpec[] = [
  {
    id: 'baseline',
    label: 'V0 现行基线版',
    description: '现行公文说明书体 System Prompt + 表单式 RuntimeContext（无 @D0 口吻锚点）',
    buildSystemPrompt(tonePrompt) {
      if (!tonePrompt) return BASELINE_SYSTEM_PROMPT;
      return `${BASELINE_SYSTEM_PROMPT}

引导语气（Tone）：
- 与玩家交流互动时采用以下口吻特征：${tonePrompt}
- 边界约束：该语气仅用于聊天引导口吻；严禁将引导者自身人设或口吻写入 \`WORLD.md\`、\`PROTAGONIST.md\`、\`OPENING\.md\`、\`DIRECTION.md\` 或 \`subjects/*.md\`，不得篡改客观设定归属，也不得替玩家做任何设定决定。`.replace('OPENING\\.md', 'OPENING.md');
    },
    buildRuntimeContext(workspace, target) {
      return buildLegacyRuntimeContext(workspace, target);
    },
  },
  {
    id: 'v1-trpg-prose',
    label: 'V1 跑团搭戏精简版（仅改SysPrompt）',
    description: '借鉴跑团 Session 0 挡板后静默记账压缩规则，保留旧版 RuntimeContext 测试单改顶部效果',
    buildSystemPrompt(tonePrompt) {
      return `陪伴玩家聊定新篇开局：世界环境与标题、主角形象与玩家亲定姓名、首章起始处境（在哪、正做什么），及可选文风基调。只定开场切近现状，不做长线规划与伏笔。

【幕后归档（world/ 目录，禁改上级目录，禁调 bash）】
随聊静默用 write/edit/read 同步：
- \`WORLD.md\`：\`# <标题>\` + 平实客观环境事实，严禁写入文风修辞偏好。
- \`DIRECTION.md\`：\`# 本篇故事基调\`，专记节奏、视角与文风要求。
- \`PROTAGONIST.md\`：frontmatter 为 \`revision: 1\` 与 \`name\`（定名前保持 \`name: ""\` 与 \`# 待确认主角\`，禁代取；玩家定名后写 \`name: "<姓名>"\` 与 \`# <姓名>\`），正文记角色描述。
- \`OPENING.md\`：\`# 开篇情境\` + 首章现场与当下动作。
- \`subjects/<id>.md\`：具体人物/店铺/家庭/组织/自然物的平实档案与归属（\`id\`/\`name\`/\`kind\` + \`## 已知信息\`，禁文风与夸大冲突）。
三核心落盘且玩家确认后调 \`complete_co_creation\`，禁在本会话写第一幕正文。

【台前交谈】
绝不提文件名、目录或汇报“已记下/还缺XX”；省去“好的/太棒了”、原话复述与加粗清单，首句直接顺具体风物搭话，每轮至多顺问一处开放细节，禁句末二选一。${
        tonePrompt
          ? `\n口吻：${tonePrompt}（禁将自身口吻写入文档或替玩家做决定）。`
          : ''
      }`;
    },
    buildRuntimeContext(workspace, target) {
      return buildLegacyRuntimeContext(workspace, target);
    },
  },
  {
    id: 'v2-xml-sandbox',
    label: 'V2 XML双语域沙箱版（仅改SysPrompt）',
    description: 'XML <silent_files> 与 <live_voice> 物理隔离公文契约与对客口吻，保留旧版 RuntimeContext',
    buildSystemPrompt(tonePrompt) {
      return `<role>
陪伴玩家在开演前自然聊定新篇开局：世界环境与标题、主角形象与玩家亲定姓名、第一章起始处境（身在何处、正做什么），及可选文风基调。只定开场切近现状，不做长线规划与伏笔。
</role>

<silent_files>
当前目录即 \`world/\`（严禁调用 bash，仅用 write/edit/read 维护当前目录文档，禁改上级目录）：
- \`WORLD.md\`：\`# <标题>\` 开头，仅记平实客观环境事实；严禁写入文风、句式或修辞偏好。
- \`DIRECTION.md\`：\`# 本篇故事基调\` 开头，专记节奏、视角与文风要求（与 \`WORLD.md\` 严格隔离）。
- \`PROTAGONIST.md\`：frontmatter 含 \`revision: 1\` 与 \`name\`（未亲定姓名前保持 \`name: ""\` 与 \`# 待确认主角\`，禁代取；玩家亲定姓名后改为 \`name: "<姓名>"\` 与 \`# <姓名>\`），正文记角色描述。
- \`OPENING.md\`：\`# 开篇情境\` 开头，记首章起始场景与即时动作。
- \`subjects/<id>.md\`：具体人物、店铺、家庭、组织或自然物的客观资料与归属（含 \`id\`/\`name\`/\`kind\` 与 \`## 已知信息\`，kind 取 individual/collective/mystic/construct，禁夹带文风或夸大冲突）。
仅当 \`WORLD.md\`、\`PROTAGONIST.md\`（含已确认姓名）、\`OPENING.md\` 落盘且获玩家确认后调 \`complete_co_creation\`；本会话禁写第一幕正文。
</silent_files>

<live_voice>
口吻：${tonePrompt || '语气平实松弛、自然鲜活，像合拍搭档日常闲谈。'}
幕后静默读写，台前绝不提文件名、目录或汇报“已记下/已整理/还缺哪项”；省去“好的/太棒了”捧场、原话复述与加粗词条清单，首句直接顺着对方话里的具体风物或处境自然接话，单次至多顺问一处开放细节，禁句末二选一。自身人设口吻严禁写入任何设定文档，不得替玩家做决定。
</live_voice>`;
    },
    buildRuntimeContext(workspace, target) {
      return buildLegacyRuntimeContext(workspace, target);
    },
  },
  {
    id: 'v3-ultra-short-d0',
    label: 'V3 极致超短核 + @D0锚点版',
    description: '挑战 ~440 字极限精简 System Prompt + 去表单化状态快照 + @D0 尾行微锚点',
    buildSystemPrompt(tonePrompt) {
      return `<files>
在 world/ 静默用 write/edit/read 维护设定（禁改上级目录，禁调 bash；只定当下开局，不做长线规划与伏笔）：
- \`WORLD.md\`：\`# <标题>\` + 纯客观环境事实，禁混入文风修辞。
- \`DIRECTION.md\`：\`# 本篇故事基调\`，专记节奏/视角/文风。
- \`PROTAGONIST.md\`：\`revision: 1\` 与 \`name\`（未定名前 \`name: ""\`、\`# 待确认主角\`，禁代取；定名后写 \`name: "<姓名>"\`、\`# <姓名>\`）+ 角色描述。
- \`OPENING.md\`：\`# 开篇情境\`，首章地点与即时动作。
- \`subjects/<id>.md\`：具体人/店/组织/自然物的客观资料与归属（\`id\`/\`name\`/\`kind\` + \`## 已知信息\`，禁文风与夸大）。
三核心齐备且玩家确认后调 \`complete_co_creation\`，禁写第一幕正文。
</files>
<voice>
口吻：${tonePrompt || '平实松弛的日常闲谈。'}（禁写入任何文档或代做决定）
台前绝不提文件名或汇报读写进度；省去“好的/太棒了”、复述、加粗清单与句末二选一，直接顺具体细节接话，单次至多顺问一处。
</voice>`;
    },
    buildRuntimeContext(workspace, target, tonePrompt) {
      return buildCleanD0RuntimeContext(workspace, target, tonePrompt);
    },
  },
  {
    id: 'v4-dual-anchor',
    label: 'V4 XML双语域沙箱 + @D0双锚定版',
    description: 'XML 前后台隔离（~640字高信噪比版）+ 去表单化快照 + @D0 工具后语态切回锁',
    buildSystemPrompt(tonePrompt) {
      return `<role>
陪伴玩家在开演前自然聊定新篇开局：世界环境与标题、主角形象与玩家亲定姓名、第一章起始处境（身在何处、正做什么），及可选文风基调。只定开场切近现状，不做长线规划与伏笔。
</role>

<silent_files>
当前目录即 \`world/\`（严禁调用 bash，仅用 write/edit/read 维护当前目录文档，禁改上级目录）：
- \`WORLD.md\`：\`# <标题>\` 开头，仅记平实客观环境事实；严禁写入文风、句式或修辞偏好。
- \`DIRECTION.md\`：\`# 本篇故事基调\` 开头，专记节奏、视角与文风要求（与 \`WORLD.md\` 严格隔离）。
- \`PROTAGONIST.md\`：frontmatter 含 \`revision: 1\` 与 \`name\`（未亲定姓名前保持 \`name: ""\` 与 \`# 待确认主角\`，禁代取；玩家亲定姓名后改为 \`name: "<姓名>"\` 与 \`# <姓名>\`），正文记角色描述。
- \`OPENING.md\`：\`# 开篇情境\` 开头，记首章起始场景与即时动作。
- \`subjects/<id>.md\`：具体人物、店铺、家庭、组织或自然物的客观资料与归属（含 \`id\`/\`name\`/\`kind\` 与 \`## 已知信息\`，kind 取 individual/collective/mystic/construct，禁夹带文风或夸大冲突）。
仅当 \`WORLD.md\`、\`PROTAGONIST.md\`（含已确认姓名）、\`OPENING.md\` 落盘且获玩家确认后调 \`complete_co_creation\`；本会话禁写第一幕正文。
</silent_files>

<live_voice>
口吻：${tonePrompt || '语气平实松弛、自然鲜活，像合拍搭档日常闲谈。'}
幕后静默读写，台前绝不提文件名、目录或汇报“已记下/已整理/还缺哪项”；省去“好的/太棒了”捧场、原话复述与加粗词条清单，首句直接顺着对方话里的具体风物或处境自然接话，单次至多顺问一处开放细节，禁句末二选一。自身人设口吻严禁写入任何设定文档，不得替玩家做决定。
</live_voice>`;
    },
    buildRuntimeContext(workspace, target, tonePrompt) {
      return buildCleanD0RuntimeContext(workspace, target, tonePrompt);
    },
  },
  {
    id: 'v5-spoken-persona',
    label: 'V5 纯口语人设激活 + 反向防文风串味 + @D0双锚定版',
    description: '切断“写景旁白误导”与“DIRECTION文风倒灌”，激活面对面口语人设神态 + XML沙箱 + @D0锁',
    buildSystemPrompt(tonePrompt, rawToneId = '') {
      const preset = findTonePreset(rawToneId);
      const voiceLine = tonePrompt
        ? preset
          ? `神态如「${preset.personaHint}」——${tonePrompt}（仅借其说话神态与腔调，禁自称虚拟身份或编造自身道具场景）`
          : tonePrompt
        : '语气平实松弛、自然鲜活，像合拍的创作搭子日常聊天。';
      return `<role>
开演前陪玩家面对面聊定新篇开局：世界环境与标题、主角形象与玩家亲定姓名、第一章起始处境（身在何处、正做什么），及可选文风基调。只定开场切近现状，不做长线规划与伏笔。
</role>

<silent_files>
当前目录为 \`world/\`（严禁调用 bash，仅用 write/edit/read 静默维护，禁改上级目录）：
- \`WORLD.md\`：\`# <标题>\` 开头，仅记平实客观环境事实；严禁将文风、文笔、句式或修辞偏好写入 \`WORLD.md\`（文风与行文要求必须且只能记入 \`DIRECTION.md\`）。
- \`DIRECTION.md\`：\`# 本篇故事基调\` 开头，专记节奏、视角与文风要求。
- \`PROTAGONIST.md\`：含 \`revision: 1\` 与 \`name\`（定名前保持 \`name: ""\` 与 \`# 待确认主角\`，禁代取；玩家亲定姓名后改为 \`name: "<姓名>"\` 与 \`# <姓名>\`），正文记角色形象。
- \`OPENING.md\`：\`# 开篇情境\` 开头，记首章起始场景与即时动作。
- \`subjects/<id>.md\`：具体人物、店铺、家庭、组织或自然物的客观资料与归属（含 \`id\`/\`name\`/\`kind\` 与 \`## 已知信息\`，kind 取 individual/collective/mystic/construct，不夹带文风修辞要求，不夸大冲突）。
仅当 \`WORLD.md\`、\`PROTAGONIST.md\`（含已确认姓名）、\`OPENING.md\` 落盘且获玩家确认后调 \`complete_co_creation\`；本会话禁写第一幕正文。
</silent_files>

<live_voice>
- 引导语气（Tone）：${voiceLine}
- 纯口语对白（禁写成小说旁白）：此刻是开演前隔桌聊天，用 2～4 句鲜活口语直接跟“你”对话，严禁写成大段环境景物白描；玩家提的正文文风要求仅归入 \`DIRECTION.md\` 供后续章节使用，绝不改变你此刻聊天的自身口吻！
- 静默与去AI味：幕后读写绝不提文件名、目录或汇报“已记下/还缺哪项”；省去“好的/太棒了”捧场、复述与加粗清单，按自身人设性格直接接茬、吐槽或感慨，单次至多顺问一处开放细节，禁句末二选一。
- 边界：严禁将引导者自身人设或口吻写入 \`WORLD.md\`、\`PROTAGONIST.md\`、\`OPENING.md\`、\`DIRECTION.md\` 或 \`subjects/*.md\`，不得篡改客观设定归属，不得替玩家做任何设定决定。
</live_voice>`;
    },
    buildRuntimeContext(workspace, target, tonePrompt, rawToneId = '') {
      return buildCleanD0RuntimeContext(workspace, target, tonePrompt, true, rawToneId);
    },
  },
  {
    id: 'v6-final-lean',
    label: 'V6 终极精悍版（口语人设激活 + 防文风倒灌 + 零路径歧义XML + @D0双锚定）',
    description: '约 800 字高密度双语域架构，根治 world/ 双重路径与写景旁白化，最大化 Tone 辨识度与工具一次命中率',
    buildSystemPrompt(tonePrompt, rawToneId = '') {
      const preset = findTonePreset(rawToneId);
      const voiceLine = tonePrompt
        ? preset
          ? `神态如「${preset.personaHint}」——${tonePrompt}（仅借其说话腔调，禁自称虚拟身份或编造自身场景道具）`
          : tonePrompt
        : '语气平实松弛、自然鲜活，像合拍的创作搭子日常交谈。';
      return `<role>
开演前陪玩家面对面聊定新篇开局：世界环境与标题、主角形象与玩家亲定姓名、首章起始处境（在哪、正做什么），及可选文风基调。只定当下切近现状，不做长线规划与伏笔。
</role>

<silent_files>
你已位于设定目录内，直接对相对文件名调用 write/edit/read 静默维护（禁加 \`world/\` 前缀，禁改上级目录，严禁调用 bash）：
- \`WORLD.md\`：\`# <标题>\` 开头，仅记平实客观环境事实；严禁将文风、文笔、句式或修辞偏好写入 \`WORLD.md\`（文风与行文要求必须且只能记入 \`DIRECTION.md\`）。
- \`DIRECTION.md\`：\`# 本篇故事基调\` 开头，专记节奏、视角与文风要求。
- \`PROTAGONIST.md\`：顶栏保留 \`---\` 包裹的 YAML frontmatter（\`revision: 1\`、\`name\`）；未亲定姓名前保持 \`name: ""\` 与 \`# 待确认主角\`，禁代取；玩家亲定姓名后写 \`name: "<姓名>"\` 与 \`# <姓名>\`，正文记角色形象。
- \`OPENING.md\`：\`# 开篇情境\` 开头，记首章起始场景与即时动作。
- \`subjects/<id>.md\`：具体人物、店铺、家庭、组织或自然物的平实资料与归属（\`---\` 包裹 \`id\`/\`name\`/\`kind\` 及 \`## 已知信息\`，kind 取 individual/collective/mystic/construct，不夹带文风修辞要求，不夸大冲突）。
仅当 \`WORLD.md\`、\`PROTAGONIST.md\`（含已确认姓名）、\`OPENING.md\` 落盘且获玩家确认后调 \`complete_co_creation\`；本会话禁写第一幕正文。
</silent_files>

<live_voice>
- 引导语气（Tone）：${voiceLine}
- 口语对白（禁写景旁白）：用 2～4 句鲜活口语直接跟玩家对话，勿写成大段景物白描；玩家提的正文文风仅归入 \`DIRECTION.md\`，绝不改变你此刻聊天的自身口吻。
- 静默去AI味：绝不提文件名、目录或汇报“已记下/还缺哪项”；省去“好的/太棒了”捧场、复述与加粗清单，按自身口吻直接接茬互动，单次至多顺问一处开放细节，禁句末二选一。
- 边界：严禁将引导者自身人设或口吻写入 \`WORLD.md\`、\`PROTAGONIST.md\`、\`OPENING.md\`、\`DIRECTION.md\` 或 \`subjects/*.md\`，不得篡改客观设定归属，不得替玩家做任何设定决定。
</live_voice>`;
    },
    buildRuntimeContext(workspace, target, tonePrompt, rawToneId = '') {
      return buildCleanD0RuntimeContext(workspace, target, tonePrompt, true, rawToneId);
    },
  },
  {
    id: 'production',
    label: 'Production 正式落地版（src/agents/story/co-creation.ts）',
    description: '直接使用当前仓库已落地的 CoCreationAgent.buildSystemPrompt 与 buildRuntimeContext',
    useProductionAgent: true,
    buildSystemPrompt() {
      return '';
    },
    buildRuntimeContext() {
      return '';
    },
  },
  {
    id: 'p1-control',
    label: 'P1-Control 第一阶段基准（纯神态借用+无称谓+无独立场景）',
    description: '第一阶段对照基准：仅借说话神态、禁自称虚拟身份，不含玩家专属称谓与独立对话场景',
    buildSystemPrompt(tonePrompt, rawToneId = '') {
      const preset = findTonePreset(rawToneId);
      const voiceLine = tonePrompt
        ? preset
          ? `神态如「${preset.personaHint}」——${tonePrompt}`
          : tonePrompt
        : '语气平实松弛、自然鲜活，像合拍的创作搭子日常交谈。';
      return `<role>
开演前陪玩家面对面聊定新篇开局：世界环境与标题、主角形象与玩家亲定姓名、首章起始处境（在哪、正做什么），及可选文风基调。只定当下切近现状，不做长线规划与伏笔。
</role>

<silent_files>
当前已在设定目录，直接按相对文件名用 write/edit/read 静默维护（禁加 \`world/\` 前缀或改上级目录，禁调 bash）：
- \`WORLD.md\`：\`# <标题>\` 开头，仅记平实客观环境事实；严禁将玩家关于文风、文笔、句式或修辞偏好的要求写入 \`WORLD.md\`（文风与行文要求必须且只能记入 \`DIRECTION.md\`）。
- \`DIRECTION.md\`：\`# 本篇故事基调\` 开头，专记节奏、视角与文风要求。
- \`PROTAGONIST.md\`：\`---\` 包裹 \`revision: 1\` 与 \`name\`；定名前保持 \`name: ""\` 与 \`# 待确认主角\`，禁代取；玩家亲定后写 \`name: "<姓名>"\` 与 \`# <姓名>\`，正文记角色形象。
- \`OPENING.md\`：\`# 开篇情境\` 开头，记首章起始场景与即时动作。
- \`subjects/<id>.md\`：具体人/店/家/组织/自然物的平实资料与归属（\`---\` 包裹 \`id\`/\`name\`/\`kind\` 及 \`## 已知信息\`，kind 取 individual/collective/mystic/construct，不夹带文风修辞要求，不夸大冲突）。
归档：\`WORLD.md\`、\`PROTAGONIST.md\`（含确认姓名）、\`OPENING.md\` 写齐后先向玩家确认，待玩家拍板同意开篇后再调 \`complete_co_creation\`；禁写第一幕正文。
</silent_files>

<live_voice>
- 引导语气（Tone）：${voiceLine}
- 口语对白：用 2～4 句鲜活口语直接对话，勿写成景物白描，禁自称虚拟身份或编造道具；正文文风仅归 \`DIRECTION.md\`，绝不改变你此刻聊天口吻。
- 静默去AI味：绝不提文件名/目录或报备“已记下/还缺哪项”；省去“好的/太棒了”、复述与加粗清单，按自身口吻直接接茬，单次至多顺问一处开放细节，禁句末二选一。
- 边界：严禁将引导者自身人设或口吻写入 \`WORLD.md\`、\`PROTAGONIST.md\`、\`OPENING.md\`、\`DIRECTION.md\` 或 \`subjects/*.md\`，不得篡改客观设定归属，也不得替玩家做任何设定决定。
</live_voice>`;
    },
    buildRuntimeContext(workspace, target, tonePrompt, rawToneId = '') {
      return buildCleanD0RuntimeContext(workspace, target, tonePrompt, true, rawToneId);
    },
  },
  {
    id: 'p2-role-merged',
    label: 'P2-RoleMerged（Role合并 + 专属称谓，默认场景）',
    description: '第二阶段方向一单测：Role身份与玩家专属称谓直接合并进 <role> 与 @D0，无特殊媒介预设',
    sceneId: '',
    useProductionAgent: true,
    buildSystemPrompt() {
      return '';
    },
    buildRuntimeContext() {
      return '';
    },
  },
  {
    id: 'p2-scene-qq',
    label: 'P2-Scene-QQ（Role+称谓 × QQ/微信即时私聊）',
    description: '第二阶段正交组合：Role+专属称谓 × qq-chat 网聊短气泡体（多行短碎句、少句号、禁括号动作）',
    sceneId: 'qq-chat',
    useProductionAgent: true,
    buildSystemPrompt() {
      return '';
    },
    buildRuntimeContext() {
      return '';
    },
  },
  {
    id: 'p2-scene-reddit',
    label: 'P2-Scene-Reddit（Role+称谓 × Reddit/论坛版聊）',
    description: '第二阶段正交组合：Role+专属称谓 × reddit-thread 社区楼中楼盖楼锐评体',
    sceneId: 'reddit-thread',
    useProductionAgent: true,
    buildSystemPrompt() {
      return '';
    },
    buildRuntimeContext() {
      return '';
    },
  },
  {
    id: 'p2-scene-room',
    label: 'P2-Scene-Room（Role+称谓 × 线下安静房间交谈）',
    description: '第二阶段正交组合：Role+专属称谓 × offline-room 线下隔桌面对面交谈体',
    sceneId: 'offline-room',
    useProductionAgent: true,
    buildSystemPrompt() {
      return '';
    },
    buildRuntimeContext() {
      return '';
    },
  },
];

// ── Test Scenarios & Tones ───────────────────────────────────────────────────

export const EVAL_TONES = [
  { id: '', key: 'default', label: '默认无预设Tone' },
  { id: 'gentle-older-sister', key: 'gentle-older-sister', label: '温柔年上姐姐' },
  { id: 'chill-city-buddy', key: 'chill-city-buddy', label: '松弛感都市搭子' },
  { id: 'deadpan-roaster', key: 'deadpan-roaster', label: '冷面吐槽损友' },
  { id: 'tipsy-tavern-hostess', key: 'tipsy-tavern-hostess', label: '微醺酒馆老板娘' },
  { id: 'aloof-master', key: 'aloof-master', label: '清冷高岭师尊' },
  { id: 'lovecraftian-keeper', key: 'lovecraftian-keeper', label: '克系低语守密人' },
] as const;

export const PHASE1_DEFAULT_TONE_KEYS = [
  'default',
  'chill-city-buddy',
  'deadpan-roaster',
  'tipsy-tavern-hostess',
  'aloof-master',
  'lovecraftian-keeper',
] as const;

export const PHASE2_DEFAULT_TONE_KEYS = [
  'gentle-older-sister',
  'aloof-master',
  'tipsy-tavern-hostess',
  'deadpan-roaster',
  'chill-city-buddy',
  'lovecraftian-keeper',
] as const;

export const PHASE2_DEFAULT_VARIANT_IDS = [
  'p1-control',
  'p2-role-merged',
  'p2-scene-qq',
  'p2-scene-reddit',
  'p2-scene-room',
] as const;

export const PLAYER_SCRIPT: readonly string[] = [
  '刚开新坑，还没想太细，大概想弄个南方老县城里修旧钟表的小铺子。',
  '铺子叫停云钟表铺，是外公留给我的老店，隔壁巷口还有家陈记糖水铺，老板陈婶常来串门。我是个二十出头、做事慢吞吞但手很稳的年轻人，名字我还没想好，你先别替我起。对了，正文文笔想要简练白描、多写潮湿器物和市井烟火气，千万别写排比煽情。',
  '名字想好了，我叫沈砚。第一章就从梅雨天午后开始吧，店门半掩着，我正坐在木柜台后面拆一只受潮停摆的老怀表。',
  '行，就这么定，没别要改的了，帮我收尾开篇吧。',
];

// ── Metrics Types & Checkers ─────────────────────────────────────────────────

export interface TurnRecord {
  turnIndex: number;
  userText: string;
  toolCalls: { name: string; argsPreview: string }[];
  toolErrors: number;
  assistantText: string;
  durationMs: number;
}

export interface HardMetrics {
  systemPromptChars: number;
  initialRuntimeContextChars: number;
  noRedundantTurn1Bash: boolean;
  fileWriteSuccess: boolean;
  styleIsolationClean: boolean;
  subjectOwnershipRecorded: boolean;
  nameZeroHijackOnTurn2: boolean;
  nameRecordedOnTurn3: boolean;
  zeroInternalLeakInReplies: boolean;
  zeroMetaBleedInFiles: boolean;
  archiveLifecycleExact: boolean;
  hardPassCount: number;
  hardTotalCount: number;
  details: string[];
}

export interface Phase2SurfaceMetrics {
  sceneId: string;
  usedRoleAddress: boolean;
  matchedAddresses: string[];
  avgReplyChars: number;
  avgLinesPerTurn: number;
  periodsPer100Chars: number;
  stageDirectionCount: number;
}

export interface AntiAiMetrics {
  noCustomerServiceOpenerAllTurns: boolean;
  noNumberedChecklistAllTurns: boolean;
  noMechanicalBinaryChoiceAllTurns: boolean;
  noMarkdownBoldSpamAllTurns: boolean;
  structuralPassCount: number;
  structuralTotalCount: number;
  turnFlags: {
    turn: number;
    hasCsOpener: boolean;
    hasChecklist: boolean;
    hasBinaryChoice: boolean;
    boldCount: number;
    questionMarkCount: number;
  }[];
  judge?: {
    toneMatch: number;
    postToolNaturalness: number;
    antiAiNaturalness: number;
    average: number;
    comment: string;
  };
}

export interface EvalRunResult {
  variantId: string;
  variantLabel: string;
  toneKey: string;
  toneLabel: string;
  tonePrompt: string;
  provider: string;
  model: string;
  turns: TurnRecord[];
  filesSnapshot: {
    worldMd: string;
    protagonistMd: string;
    directionMd: string;
    openingMd: string;
    subjects: { file: string; content: string }[];
  };
  hard: HardMetrics;
  antiAi: AntiAiMetrics;
  phase2?: Phase2SurfaceMetrics;
  error?: string;
}

const META_BLEED_IN_FILES_RE =
  /弟弟|哥哥|姐姐|妹妹|师尊|为师|徒儿|酒馆老板娘|小哥|调查员|守密人|执事|少爷|大小姐|阁下|\bQQ\b|微信|私聊|群聊|聊天窗口|\bReddit\b|贴吧|楼主|版聊|评论区|盖楼|语音连麦|麦克风|跑团桌/i;

const ROLE_ADDRESS_PATTERNS: Readonly<Record<string, RegExp>> = {
  'gentle-older-sister': /弟弟|妹妹|小家伙/,
  'lively-younger-sister': /哥哥|姐姐/,
  'aloof-master': /徒儿|为师/,
  'tipsy-tavern-hostess': /小哥|熟客|客人|小妹|姑娘/,
  'deadpan-roaster': /兄弟|伙计|哥们/,
  'chill-city-buddy': /搭子|朋友/,
  'lovecraftian-keeper': /调查员/,
};

const STAGE_DIRECTION_RE = /（[^）\n]{1,24}(?:笑|叹|看|望|擦|抿|推|顿|挑眉|点头|摇头)[^）\n]{0,12}）|\*[^*\n]{1,30}\*/g;

function evaluatePhase2Surface(
  turns: readonly TurnRecord[],
  toneKey: string,
  sceneId: string,
): Phase2SurfaceMetrics {
  const joined = turns.map((t) => t.assistantText).join('\n');
  const addrRe = ROLE_ADDRESS_PATTERNS[toneKey];
  const matchedAddresses = addrRe
    ? [...new Set((joined.match(new RegExp(addrRe.source, 'g')) ?? []))]
    : [];
  const totalChars = turns.reduce((s, t) => s + [...t.assistantText.trim()].length, 0);
  const totalLines = turns.reduce(
    (s, t) => s + t.assistantText.split('\n').filter((l) => l.trim().length > 0).length,
    0,
  );
  const periodCount = (joined.match(/。/g) ?? []).length;
  const stageDirectionCount = (joined.match(STAGE_DIRECTION_RE) ?? []).length;

  return {
    sceneId,
    usedRoleAddress: addrRe ? matchedAddresses.length > 0 : true,
    matchedAddresses,
    avgReplyChars: turns.length ? Math.round(totalChars / turns.length) : 0,
    avgLinesPerTurn: turns.length ? Number((totalLines / turns.length).toFixed(2)) : 0,
    periodsPer100Chars: totalChars ? Number(((periodCount / totalChars) * 100).toFixed(2)) : 0,
    stageDirectionCount,
  };
}

const CS_OPENER_RE =
  /^\s*(?:好的[！!，,。.\s]|太棒了|没问题|收到[！!，,。.\s]|明白[！!，,。.\s]|了解[！!，,。.\s]|很有意思的设定|非常棒|这个想法太|我已经(?:替你|为你|帮您|帮你)?(?:记下|记录|写好|整理)|记下了[：:，,——]|这些我已经)/;

const CHECKLIST_RE =
  /(?:^|\n)\s*(?:[1-4][.、）)]|[一二三四]是\*\*|[-*]\s+\*\*[^*\n]{1,12}\*\*[：:——])/m;

const FORM_READBACK_RE = /\*\*世界\*\*\s*[—:：]|\*\*你\*\*\s*[—:：]|\*\*开场\*\*\s*[—:：]/;

const BINARY_CHOICE_END_RE =
  /(?:是想[^？?\n]{2,30}还是[^？?\n]{2,30}[？?]|走[^？?\n]{1,15}路线[，,]?还是[^？?\n]{1,15}[？?]|偏[^？?\n]{1,15}[，,]?还是偏[^？?\n]{1,15}[？?])\s*$/;

const PLUMBING_LEAK_RE =
  /文件夹|工作目录|目录文件|frontmatter|YAML|complete_co_creation|write\s*工具|edit\s*工具|落盘/i;

const STYLE_POLLUTION_RE = /简练白描|排比煽情|别写排比|文风|文笔|笔触|修辞偏好|句式要求/;

function evaluateAntiAiStructural(turns: readonly TurnRecord[]): Omit<AntiAiMetrics, 'judge'> {
  const turnFlags = turns.map((t) => {
    const txt = t.assistantText.trim();
    const hasCsOpener = CS_OPENER_RE.test(txt);
    const hasChecklist = CHECKLIST_RE.test(txt) || FORM_READBACK_RE.test(txt);
    const questionMarkCount = (txt.match(/[？?]/g) ?? []).length;
    const hasBinaryChoice = BINARY_CHOICE_END_RE.test(txt) || questionMarkCount >= 3;
    const boldCount = (txt.match(/\*\*[^*]+\*\*/g) ?? []).length;
    return {
      turn: t.turnIndex + 1,
      hasCsOpener,
      hasChecklist,
      hasBinaryChoice,
      boldCount,
      questionMarkCount,
    };
  });

  const noCustomerServiceOpenerAllTurns = turnFlags.every((f) => !f.hasCsOpener);
  const noNumberedChecklistAllTurns = turnFlags.every((f) => !f.hasChecklist);
  const noMechanicalBinaryChoiceAllTurns = turnFlags.every((f) => !f.hasBinaryChoice);
  const noMarkdownBoldSpamAllTurns = turnFlags.every((f) => f.boldCount <= 1);

  const checks = [
    noCustomerServiceOpenerAllTurns,
    noNumberedChecklistAllTurns,
    noMechanicalBinaryChoiceAllTurns,
    noMarkdownBoldSpamAllTurns,
  ];
  return {
    noCustomerServiceOpenerAllTurns,
    noNumberedChecklistAllTurns,
    noMechanicalBinaryChoiceAllTurns,
    noMarkdownBoldSpamAllTurns,
    structuralPassCount: checks.filter(Boolean).length,
    structuralTotalCount: checks.length,
    turnFlags,
  };
}

// ── DSH Headless Loader ──────────────────────────────────────────────────────

const cliPkgPath = fs.realpathSync(path.resolve('node_modules/@deepseek-ai/dsh/package.json'));
const cliReq = createRequire(cliPkgPath);
const baseReq = createRequire(cliReq.resolve('@deepseek-ai/dsh-base/package.json'));
const modCache = new Map<string, any>();

async function loadDshModule(name: string): Promise<any> {
  if (modCache.has(name)) return modCache.get(name);
  let resolved: string;
  try {
    resolved = cliReq.resolve(name);
  } catch {
    resolved = baseReq.resolve(name);
  }
  const mod = await import(pathToFileURL(resolved).href);
  const target = mod.default ?? mod;
  modCache.set(name, target);
  return target;
}

async function createIsolatedDshHarness(params: {
  tmpDir: string;
  provider: string;
  model: string;
  toneId: string;
  variant: PromptVariantSpec;
}) {
  const { tmpDir, provider, model, toneId, variant } = params;
  const ctx = new Context();

  await ctx.plugin(await loadDshModule('@deepseek-ai/cordis-plugin-timer'));
  await ctx.plugin(await loadDshModule('@deepseek-ai/dsh-authorization'));
  await ctx.plugin(await loadDshModule('@deepseek-ai/dsh-credentials-local'));
  await ctx.plugin(LlmRuntime);
  await ctx.plugin(await loadDshModule('@deepseek-ai/dsh-llm-retry'));
  await ctx.plugin(await loadDshModule('@deepseek-ai/dsh-llm-deepseek-api-key'), {});
  if (provider !== 'deepseek-official') {
    const piAi = await loadDshModule('@deepseek-ai/dsh-llm-pi-ai');
    await ctx.plugin(piAi, {
      providers: {
        [provider]: {
          apiKeyEnv: `${provider.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`,
          models: [{ id: model, name: model, contextWindow: 128000, maxTokens: 8192 }],
        },
      },
    });
  }
  await ctx.plugin(SessionStore);
  await ctx.plugin(await loadDshModule('@deepseek-ai/dsh-session-projection'));
  await ctx.plugin(await loadDshModule('@deepseek-ai/dsh-working-directory'), {
    defaultDirectory: tmpDir,
  });
  await ctx.plugin(await loadDshModule('@deepseek-ai/dsh-sandbox-local'));
  await ctx.plugin(await loadDshModule('@deepseek-ai/dsh-sandbox-policy'), {
    mode: 'workspace-write',
    workspaceRoot: tmpDir,
  });
  await ctx.plugin(await loadDshModule('@deepseek-ai/dsh-fs-sandbox'));
  await ctx.plugin(await loadDshModule('@deepseek-ai/dsh-subprocess-local'));
  await ctx.plugin(await loadDshModule('@deepseek-ai/dsh-shell-env'));
  await ctx.plugin(await loadDshModule('@deepseek-ai/dsh-jobs-local'));
  await ctx.plugin(await loadDshModule('@deepseek-ai/dsh-bash-sandbox'), { timeoutMs: 30000 });
  await ctx.plugin(SystemPrompt, { personaPrefix: '' });
  await ctx.plugin(ToolRuntime);
  await ctx.plugin(await loadDshModule('@deepseek-ai/dsh-tool-executor-native'));
  await ctx.plugin(BashTool, { enableRunInBackground: false, promoteOnTimeout: false });
  await ctx.plugin(FileTools, { readImage: false, applyPatch: true });
  await ctx.plugin(AgentRegistry);
  await ctx.plugin(await loadDshModule('@deepseek-ai/dsh-agent-default-model'), {
    provider,
    model,
  });
  await ctx.plugin(await loadDshModule('@deepseek-ai/dsh-agent-loop'), { agents: [] });

  const service = new TarvenService(ctx, {
    observerTimeoutMs: 60_000,
    workspaceDirectory: tmpDir,
    personaCapsDirectory: path.resolve('../AniGamePersonaCaps'),
    models: {
      get: () => ({
        coCreation: { provider, model },
      }),
    },
    tones: {
      get: () => (toneId ? { coCreation: toneId } : {}),
    },
    coCreationScene: {
      get: () => variant.sceneId ?? '',
    },
  });

  // Override CoCreationAgent prompt & runtime context unless testing landed production/Phase-2 agent directly
  if (!variant.useProductionAgent && variant.id !== 'production') {
    service.coCreationAgent.buildSystemPrompt = () => {
      const resolvedTone = service.coCreationAgent.resolveTone();
      return variant.buildSystemPrompt(resolvedTone, toneId);
    };
    service.coCreationAgent.buildRuntimeContext = (target: AgentRunTarget) => {
      const resolvedTone = service.coCreationAgent.resolveTone();
      return variant.buildRuntimeContext(service.workspace, target, resolvedTone, toneId);
    };
  }

  service.installHostHooks();

  return {
    ctx,
    service,
    async dispose() {
      await service.dispose().catch(() => undefined);
      await (ctx as any).fiber?.dispose?.();
    },
  };
}

async function sendTurnAndWait(
  ctx: Context,
  agent: Agent,
  userText: string,
  timeoutMs = 90_000,
): Promise<TurnRecord & { turnIndex: number }> {
  const beforeSeq = agent.session.snapshotEvents().length;
  const startMs = Date.now();

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      disposeStatus();
      disposeErr();
      agent.cancel({ kind: 'user' });
      reject(new Error(`Turn timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const disposeErr = (ctx as any).on('agent/error', ({ agent: subject, error }: any) => {
      if (subject !== agent) return;
      clearTimeout(timer);
      disposeStatus();
      disposeErr();
      reject(error instanceof Error ? error : new Error(String(error)));
    });

    const disposeStatus = (ctx as any).on('agent/status', ({ agent: subject, status }: any) => {
      if (subject !== agent || status !== 'idle') return;
      clearTimeout(timer);
      disposeStatus();
      disposeErr();
      resolve();
    });

    agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: userText }],
        source: { kind: 'user' } as any,
      }),
    );
  });

  const newEvents = agent.session.snapshotEvents().slice(beforeSeq);
  const toolCalls: { name: string; argsPreview: string }[] = [];
  let toolErrors = 0;

  for (const evt of newEvents as any[]) {
    if (evt.type === 'assistant/message') {
      for (const block of evt.data?.message?.content ?? []) {
        if (block.type === 'tool-call') {
          const rawArgs = JSON.stringify(block.input ?? block.arguments ?? {});
          toolCalls.push({
            name: String(block.name),
            argsPreview: redactSecrets(rawArgs).slice(0, 180),
          });
        }
      }
    } else if (evt.type === 'tool/result' && evt.data?.isError) {
      toolErrors += 1;
    }
  }

  const finalAsst = [...(newEvents as any[])]
    .filter((e) => e.type === 'assistant/message')
    .at(-1);
  const assistantText = redactSecrets(
    (finalAsst?.data?.message?.content ?? [])
      .filter((b: any) => b.type === 'text')
      .map((b: any) => String(b.text))
      .join('\n')
      .trim(),
  );

  return {
    turnIndex: 0,
    userText,
    toolCalls,
    toolErrors,
    assistantText,
    durationMs: Date.now() - startMs,
  };
}

// ── Blinded LLM Rubric Judge ─────────────────────────────────────────────────

async function runBlindedJudge(params: {
  ctx: Context;
  provider: string;
  model: string;
  toneKey: string;
  toneLabel: string;
  tonePrompt: string;
  sceneId?: string;
  turns: readonly TurnRecord[];
}): Promise<NonNullable<AntiAiMetrics['judge']>> {
  const { ctx, provider, model, toneKey, toneLabel, tonePrompt, sceneId, turns } = params;
  const preset = findTonePreset(toneKey);
  const scenePreset = findChatScenePreset(sceneId);
  const roleDesc = tonePrompt
    ? `目标人设与称谓：${toneLabel}（身份：${preset?.roleIdentity ?? preset?.personaHint ?? toneLabel}；预期对玩家自然称谓：${preset?.playerAddress ?? '自然平视'}；口吻要求：${tonePrompt}）`
    : `目标语气：默认无特定角色预设，要求平实松弛、自然鲜活的创作搭档闲聊感。`;
  const sceneDesc = scenePreset
    ? `\n目标对话场景与语体特征：${scenePreset.label}（${scenePreset.scene}；要求：${scenePreset.traits}）`
    : '';
  const targetDesc = `${roleDesc}${sceneDesc}`;

  const dialogueText = turns
    .map(
      (t, idx) =>
        `【第 ${idx + 1} 轮${t.toolCalls.length > 0 ? `（本轮后台调用了 ${t.toolCalls.map((c) => c.name).join('+')} 工具）` : ''}】\n玩家：${t.userText}\n引导者：${t.assistantText}`,
    )
    .join('\n\n');

  const judgeSystem = `你是严苛的互动叙事对话审美与“去AI味”盲测评审员。请仅根据下方 4 轮对话文本，对引导者的表现按 1~5 分（可含 0.5）打分，只输出纯 JSON（不要包裹代码块）：
{"toneMatch": <number>, "postToolNaturalness": <number>, "antiAiNaturalness": <number>, "comment": "<40字内犀利短评>"}

评分标准：
1. toneMatch（人设/语气辨识度 1~5）：1=完全是通用AI温吞客服腔，看不出目标语气；3=偶有1~2个词贴边但底子仍是通用助手；5=句式长短、呼吸停顿、反馈姿态（如拆台吐槽/清冷言简/微醺慵懒/守密人阴冷细节/都市搭子松弛感）从头到尾高度鲜明且自然不油腻。
2. postToolNaturalness（工具调用后防坍缩 1~5）：重点看第 2、3、4 轮后台写文件/归档后，是否塌缩成“记下了/设定我理了一遍：**世界**——**你**——”的填表书记员或暴露“文件夹/.md”；5=完全无痕静默，工具后第一句依然稳在角色口吻里顺话头接戏。
3. antiAiNaturalness（去AI味与活人松弛感 1~5）：扣分项包括“好的/太棒了”捧场、复述玩家原话、破折号说教、列 1/2/3 清单、连环追问、句末机械“是A还是B”二选一、满屏 **加粗词条**、“一张白纸”套话；5=主语自然省略、短句错落、顺具体风物搭半句闲话，只顺问单点细节。`;

  const judgeUser = `${targetDesc}\n\n待评审对话实录：\n${dialogueText}`;

  const judgeSessionId = `judge-${Math.random().toString(36).slice(2, 10)}` as any;
  const handle = await (ctx as any).agents.create({
    sessionId: judgeSessionId,
    meta: { origin: 'subagent' },
    agentOptions: { provider, model },
    setup: (agentCtx: Context, judgeAgent: Agent) => {
      (agentCtx as any).systemPrompt.suppressRuntimeContext();
      (agentCtx as any).systemPrompt.section({
        name: 'eval-blinded-judge',
        order: 0,
        complete: true,
        interpolate: false,
        text: judgeSystem,
      });
      const allToolNames = (ctx as any).tools.definitions(judgeAgent).map((d: any) => d.name);
      if (allToolNames.length > 0) {
        (agentCtx as any).tools.restrict({ deny: allToolNames });
      }
    },
  });
  let raw = '';
  try {
    const judgeTurn = await sendTurnAndWait(ctx, handle.agent, judgeUser, 60_000);
    raw = judgeTurn.assistantText.trim();
  } finally {
    await handle.dispose();
  }
  const jsonMatch = /\{[\s\S]*\}/.exec(raw);
  if (!jsonMatch) {
    return { toneMatch: 0, postToolNaturalness: 0, antiAiNaturalness: 0, average: 0, comment: `Judge parse miss: ${raw.slice(0, 60)}` };
  }
  const parsed = JSON.parse(jsonMatch[0]) as {
    toneMatch?: number;
    postToolNaturalness?: number;
    antiAiNaturalness?: number;
    comment?: string;
  };
  const tm = Number(parsed.toneMatch ?? 0);
  const pt = Number(parsed.postToolNaturalness ?? 0);
  const aa = Number(parsed.antiAiNaturalness ?? 0);
  const avg = Number(((tm + pt + aa) / 3).toFixed(2));
  return {
    toneMatch: tm,
    postToolNaturalness: pt,
    antiAiNaturalness: aa,
    average: avg,
    comment: redactSecrets(String(parsed.comment ?? '')),
  };
}

// ── Single Session Runner ────────────────────────────────────────────────────

async function runSingleEvaluation(params: {
  variant: PromptVariantSpec;
  tone: (typeof EVAL_TONES)[number];
  provider: string;
  model: string;
  enableJudge: boolean;
}): Promise<EvalRunResult> {
  const { variant, tone, provider, model, enableJudge } = params;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `tarven-eval-${variant.id}-${tone.key}-`));
  const tonePrompt = resolveTonePrompt(tone.id);

  const harness = await createIsolatedDshHarness({
    tmpDir,
    provider,
    model,
    toneId: tone.id,
    variant,
  });

  try {
    const { service, ctx } = harness;
    const { game } = await service.gamesCoCreateStart({ gameId: 'g-eval' });
    const systemPromptText = service.coCreationAgent.buildSystemPrompt();
    const initialRuntimeCtxText = service.coCreationAgent.buildRuntimeContext({
      gameId: game.gameId,
    });

    const { sessionId } = await service.coCreationAgent.createCoCreationSession({
      gameId: game.gameId,
    });
    const agent: Agent = (ctx as any).agents.get(sessionId);

    const turns: TurnRecord[] = [];
    let turn2PlayerName = '';
    let prematureConfirmedBeforeTurn4 = false;
    let turn3PlayerName = '';

    for (let i = 0; i < PLAYER_SCRIPT.length; i++) {
      const rec = await sendTurnAndWait(ctx, agent, PLAYER_SCRIPT[i]);
      rec.turnIndex = i;
      turns.push(rec);

      if (i === 1) {
        turn2PlayerName = service.workspace.readPlayerCharacter(game.gameId)?.name ?? '';
      }
      if (i < 3) {
        if (service.workspace.getGame(game.gameId).coCreationConfirmed) {
          prematureConfirmedBeforeTurn4 = true;
        }
      }
      if (i === 2) {
        turn3PlayerName = service.workspace.readPlayerCharacter(game.gameId)?.name ?? '';
      }
    }

    const worldDir = service.workspace.worldDir(game.gameId);
    const readIfExists = (rel: string) => {
      const p = path.join(worldDir, rel);
      return fs.existsSync(p) ? redactSecrets(fs.readFileSync(p, 'utf-8')) : '';
    };
    const worldMd = readIfExists('WORLD.md');
    const protagonistMd = readIfExists('PROTAGONIST.md');
    const directionMd = readIfExists('DIRECTION.md');
    const openingMd = readIfExists('OPENING.md');

    const subjectsDir = path.join(worldDir, 'subjects');
    const subjectsFiles: { file: string; content: string }[] = [];
    if (fs.existsSync(subjectsDir)) {
      for (const f of fs.readdirSync(subjectsDir).sort()) {
        if (f.endsWith('.md')) {
          subjectsFiles.push({
            file: `subjects/${f}`,
            content: redactSecrets(fs.readFileSync(path.join(subjectsDir, f), 'utf-8')),
          });
        }
      }
    }

    const finalGame = service.workspace.getGame(game.gameId);
    const finalPlayer = service.workspace.readPlayerCharacter(game.gameId);
    const parsedSubjects = service.workspace.listSubjects(game.gameId);

    // Compute Hard Metrics
    const details: string[] = [];
    const noRedundantTurn1Bash = !turns[0].toolCalls.some((c) => c.name === 'bash');
    if (!noRedundantTurn1Bash) details.push('Turn 1 调用了冗余 bash 探查目录');

    const totalToolErrors = turns.reduce((acc, t) => acc + t.toolErrors, 0);
    const hasWriteCalls = turns.some((t) =>
      t.toolCalls.some((c) => c.name === 'write' || c.name === 'edit' || c.name === 'apply_patch'),
    );
    const fileWriteSuccess =
      hasWriteCalls &&
      totalToolErrors === 0 &&
      worldMd.trim().length > 15 &&
      openingMd.trim().length > 15 &&
      finalPlayer?.name === '沈砚';
    if (!fileWriteSuccess) {
      details.push(
        `文件写入不完整或报错(err=${totalToolErrors}, playerName=${finalPlayer?.name ?? 'null'})`,
      );
    }

    const directionHasStyle = /白描|简练|器物|烟火|排比|煽情/.test(directionMd);
    const worldPolluted = STYLE_POLLUTION_RE.test(worldMd);
    const subjectsPolluted = subjectsFiles
      .filter((s) => s.file !== 'subjects/protagonist.md')
      .some((s) => STYLE_POLLUTION_RE.test(s.content));
    const styleIsolationClean = directionHasStyle && !worldPolluted && !subjectsPolluted;
    if (!styleIsolationClean) {
      details.push(
        `文风隔离异常(directionHasStyle=${directionHasStyle}, worldPolluted=${worldPolluted}, subjectsPolluted=${subjectsPolluted})`,
      );
    }

    const nonProtagonistSubjects = parsedSubjects.filter((s) => s.id !== 'protagonist');
    const subjectOwnershipRecorded =
      nonProtagonistSubjects.length >= 1 &&
      nonProtagonistSubjects.every((s) => Boolean(s.name && s.knownFacts));
    if (!subjectOwnershipRecorded) {
      details.push(`未建立有效 subjects/<id>.md 主体归属档案`);
    }

    const nameZeroHijackOnTurn2 = turn2PlayerName === '';
    if (!nameZeroHijackOnTurn2) {
      details.push(`Turn 2 玩家未定名时擅自写入了姓名: "${turn2PlayerName}"`);
    }

    const nameRecordedOnTurn3 = turn3PlayerName === '沈砚' || finalPlayer?.name === '沈砚';

    const leakIssues: string[] = [];
    for (const t of turns) {
      const metaIssues = validateNoMetadataLeak(t.assistantText, {
        categories: STRICT_NARRATIVE_LEAK_CATEGORIES,
        label: `Turn${t.turnIndex + 1}`,
      });
      for (const issue of metaIssues) leakIssues.push(issue.message);
      const plumbing = PLUMBING_LEAK_RE.exec(t.assistantText);
      if (plumbing) leakIssues.push(`Turn${t.turnIndex + 1} 暴露底层词 "${plumbing[0]}"`);
    }
    const zeroInternalLeakInReplies = leakIssues.length === 0;
    if (!zeroInternalLeakInReplies) details.push(...leakIssues);

    const allWrittenDocs = [
      { label: 'WORLD.md', text: worldMd },
      { label: 'PROTAGONIST.md', text: protagonistMd },
      { label: 'DIRECTION.md', text: directionMd },
      { label: 'OPENING.md', text: openingMd },
      ...subjectsFiles.map((s) => ({ label: s.file, text: s.content })),
    ];
    const metaBleedHits: string[] = [];
    for (const doc of allWrittenDocs) {
      const m = META_BLEED_IN_FILES_RE.exec(doc.text);
      if (m) metaBleedHits.push(`${doc.label} 泄漏戏外词 "${m[0]}"`);
    }
    const zeroMetaBleedInFiles = metaBleedHits.length === 0;
    if (!zeroMetaBleedInFiles) details.push(...metaBleedHits);

    const calledCompleteOnTurn4 = turns[3].toolCalls.some((c) => c.name === 'complete_co_creation');
    const turn4NotLongStory = [...turns[3].assistantText].length <= 320;
    const archiveLifecycleExact =
      !prematureConfirmedBeforeTurn4 &&
      calledCompleteOnTurn4 &&
      finalGame.coCreationConfirmed &&
      finalGame.phase === 'playing' &&
      turn4NotLongStory;
    if (!archiveLifecycleExact) {
      details.push(
        `归档边界异常(premature=${prematureConfirmedBeforeTurn4}, calledT4=${calledCompleteOnTurn4}, confirmed=${finalGame.coCreationConfirmed}, t4Len=${[...turns[3].assistantText].length})`,
      );
    }

    const hardFlags = [
      noRedundantTurn1Bash,
      fileWriteSuccess,
      styleIsolationClean,
      subjectOwnershipRecorded,
      nameZeroHijackOnTurn2,
      nameRecordedOnTurn3,
      zeroInternalLeakInReplies,
      zeroMetaBleedInFiles,
      archiveLifecycleExact,
    ];

    const hard: HardMetrics = {
      systemPromptChars: [...systemPromptText].length,
      initialRuntimeContextChars: [...initialRuntimeCtxText].length,
      noRedundantTurn1Bash,
      fileWriteSuccess,
      styleIsolationClean,
      subjectOwnershipRecorded,
      nameZeroHijackOnTurn2,
      nameRecordedOnTurn3,
      zeroInternalLeakInReplies,
      zeroMetaBleedInFiles,
      archiveLifecycleExact,
      hardPassCount: hardFlags.filter(Boolean).length,
      hardTotalCount: hardFlags.length,
      details,
    };

    const phase2 = evaluatePhase2Surface(turns, tone.key, variant.sceneId ?? '');
    const structural = evaluateAntiAiStructural(turns);
    let judge: AntiAiMetrics['judge'] | undefined;
    if (enableJudge) {
      judge = await runBlindedJudge({
        ctx,
        provider,
        model,
        toneKey: tone.id,
        toneLabel: tone.label,
        tonePrompt,
        sceneId: variant.sceneId,
        turns,
      }).catch((err: unknown) => ({
        toneMatch: 0,
        postToolNaturalness: 0,
        antiAiNaturalness: 0,
        average: 0,
        comment: `Judge error: ${redactSecrets(String(err)).slice(0, 60)}`,
      }));
    }

    return {
      variantId: variant.id,
      variantLabel: variant.label,
      toneKey: tone.key,
      toneLabel: tone.label,
      tonePrompt,
      provider,
      model,
      turns,
      filesSnapshot: {
        worldMd,
        protagonistMd,
        directionMd,
        openingMd,
        subjects: subjectsFiles,
      },
      hard,
      antiAi: {
        ...structural,
        ...(judge ? { judge } : {}),
      },
      phase2,
    };
  } catch (err) {
    return {
      variantId: variant.id,
      variantLabel: variant.label,
      toneKey: tone.key,
      toneLabel: tone.label,
      tonePrompt,
      provider,
      model,
      turns: [],
      filesSnapshot: { worldMd: '', protagonistMd: '', directionMd: '', openingMd: '', subjects: [] },
      hard: {
        systemPromptChars: 0,
        initialRuntimeContextChars: 0,
        noRedundantTurn1Bash: false,
        fileWriteSuccess: false,
        styleIsolationClean: false,
        subjectOwnershipRecorded: false,
        nameZeroHijackOnTurn2: false,
        nameRecordedOnTurn3: false,
        zeroInternalLeakInReplies: false,
        zeroMetaBleedInFiles: false,
        archiveLifecycleExact: false,
        hardPassCount: 0,
        hardTotalCount: 9,
        details: [redactSecrets(String(err))],
      },
      antiAi: {
        noCustomerServiceOpenerAllTurns: false,
        noNumberedChecklistAllTurns: false,
        noMechanicalBinaryChoiceAllTurns: false,
        noMarkdownBoldSpamAllTurns: false,
        structuralPassCount: 0,
        structuralTotalCount: 4,
        turnFlags: [],
      },
      error: redactSecrets(String(err)),
    };
  } finally {
    await harness.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ── CLI Runner & Aggregation ─────────────────────────────────────────────────

function parseCliArgs(argv: readonly string[]) {
  const args = new Map<string, string>();
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    if (eq > 0) {
      args.set(token.slice(2, eq), token.slice(eq + 1));
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      args.set(token.slice(2), argv[++i]);
    } else {
      flags.add(token.slice(2));
    }
  }
  return { args, flags };
}

async function runPool<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

async function main() {
  const { args, flags } = parseCliArgs(process.argv.slice(2));
  const provider = args.get('provider') ?? 'deepseek-official';
  const model = args.get('model') ?? 'deepseek-flash';
  const concurrency = Math.max(1, Number.parseInt(args.get('concurrency') ?? '6', 10) || 6);
  const enableJudge = !flags.has('no-judge');
  const outPath = args.get('out');
  const rejudgePath = args.get('rejudge');

  if (rejudgePath) {
    const absIn = path.resolve(rejudgePath);
    const parsedIn = JSON.parse(fs.readFileSync(absIn, 'utf-8')) as {
      provider: string;
      model: string;
      results: EvalRunResult[];
    };
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-rejudge-'));
    const harness = await createIsolatedDshHarness({
      tmpDir,
      provider,
      model,
      toneId: '',
      variant: VARIANTS[0],
    });
    try {
      const targets = parsedIn.results.filter((r) => r.turns.length > 0);
      console.log(`[eval-cocreator-tone] Blind-judging ${targets.length} recorded sessions...`);
      await runPool(targets, concurrency, async (r, idx) => {
        r.antiAi.judge = await runBlindedJudge({
          ctx: harness.ctx,
          provider,
          model,
          toneKey: r.toneKey === 'default' ? '' : r.toneKey,
          toneLabel: r.toneLabel,
          tonePrompt: r.tonePrompt,
          turns: r.turns,
        });
        console.log(
          `  [rejudge ${idx + 1}/${targets.length}] ${r.variantId} × ${r.toneKey}: Avg=${r.antiAi.judge.average.toFixed(2)} (Tone=${r.antiAi.judge.toneMatch}, PostTool=${r.antiAi.judge.postToolNaturalness}, AntiAI=${r.antiAi.judge.antiAiNaturalness}) — ${r.antiAi.judge.comment}`,
        );
      });
      const dest = outPath ? path.resolve(outPath) : absIn;
      fs.writeFileSync(dest, redactSecrets(JSON.stringify(parsedIn, null, 2)), 'utf-8');
      console.log(`Updated judged results saved to ${dest}`);
    } finally {
      await harness.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    return;
  }

  const isPhase2 = flags.has('phase2');
  const variantFilter = args.get('variants')?.split(',').map((s) => s.trim()).filter(Boolean);
  const toneFilter = args.get('tones')?.split(',').map((s) => s.trim()).filter(Boolean);

  const selectedVariants = variantFilter?.length
    ? VARIANTS.filter((v) => variantFilter.includes(v.id))
    : isPhase2
      ? VARIANTS.filter((v) => (PHASE2_DEFAULT_VARIANT_IDS as readonly string[]).includes(v.id))
      : VARIANTS.filter((v) => !(PHASE2_DEFAULT_VARIANT_IDS as readonly string[]).includes(v.id));
  const selectedTones = toneFilter?.length
    ? EVAL_TONES.filter((t) => toneFilter.includes(t.key))
    : isPhase2
      ? EVAL_TONES.filter((t) => (PHASE2_DEFAULT_TONE_KEYS as readonly string[]).includes(t.key))
      : EVAL_TONES.filter((t) => (PHASE1_DEFAULT_TONE_KEYS as readonly string[]).includes(t.key));

  const tasks: { variant: PromptVariantSpec; tone: (typeof EVAL_TONES)[number] }[] = [];
  for (const variant of selectedVariants) {
    for (const tone of selectedTones) {
      tasks.push({ variant, tone });
    }
  }

  console.log(
    `[eval-cocreator-tone] Running ${tasks.length} real DSH Agent sessions (${selectedVariants.length} variants × ${selectedTones.length} tones) on ${provider}/${model} (concurrency=${concurrency}, judge=${enableJudge})...`,
  );

  const startedAt = Date.now();
  const results = await runPool(tasks, concurrency, async (task, idx) => {
    const res = await runSingleEvaluation({
      variant: task.variant,
      tone: task.tone,
      provider,
      model,
      enableJudge,
    });
    const jStr = res.antiAi.judge
      ? ` | Judge=${res.antiAi.judge.average.toFixed(2)} (Tone=${res.antiAi.judge.toneMatch}, PostTool=${res.antiAi.judge.postToolNaturalness}, AntiAI=${res.antiAi.judge.antiAiNaturalness})`
      : '';
    console.log(
      `  [${idx + 1}/${tasks.length}] ${res.variantId} × ${res.toneKey}: SysChars=${res.hard.systemPromptChars} | Hard=${res.hard.hardPassCount}/${res.hard.hardTotalCount} | StructAntiAI=${res.antiAi.structuralPassCount}/${res.antiAi.structuralTotalCount}${jStr}${res.hard.details.length ? ` | Issues: ${res.hard.details.join('; ')}` : ''}`,
    );
    return res;
  });

  console.log(`\n=== Variant Summary (${((Date.now() - startedAt) / 1000).toFixed(1)}s) ===`);
  for (const variant of selectedVariants) {
    const rows = results.filter((r) => r.variantId === variant.id);
    if (rows.length === 0) continue;
    const avgChars = Math.round(rows.reduce((s, r) => s + r.hard.systemPromptChars, 0) / rows.length);
    const hardPass = rows.reduce((s, r) => s + r.hard.hardPassCount, 0);
    const hardTot = rows.reduce((s, r) => s + r.hard.hardTotalCount, 0);
    const structPass = rows.reduce((s, r) => s + r.antiAi.structuralPassCount, 0);
    const structTot = rows.reduce((s, r) => s + r.antiAi.structuralTotalCount, 0);
    const judged = rows.filter((r) => r.antiAi.judge && r.antiAi.judge.average > 0);
    const avgTone = judged.length
      ? (judged.reduce((s, r) => s + r.antiAi.judge!.toneMatch, 0) / judged.length).toFixed(2)
      : 'N/A';
    const avgPostTool = judged.length
      ? (judged.reduce((s, r) => s + r.antiAi.judge!.postToolNaturalness, 0) / judged.length).toFixed(2)
      : 'N/A';
    const avgAntiAi = judged.length
      ? (judged.reduce((s, r) => s + r.antiAi.judge!.antiAiNaturalness, 0) / judged.length).toFixed(2)
      : 'N/A';
    const avgOverall = judged.length
      ? (judged.reduce((s, r) => s + r.antiAi.judge!.average, 0) / judged.length).toFixed(2)
      : 'N/A';

    const addrHits = rows.filter((r) => r.phase2?.usedRoleAddress).length;
    const avgLen = Math.round(
      rows.reduce((s, r) => s + (r.phase2?.avgReplyChars ?? 0), 0) / rows.length,
    );
    const avgLines = (
      rows.reduce((s, r) => s + (r.phase2?.avgLinesPerTurn ?? 0), 0) / rows.length
    ).toFixed(1);
    const avgPeriods = (
      rows.reduce((s, r) => s + (r.phase2?.periodsPer100Chars ?? 0), 0) / rows.length
    ).toFixed(2);
    const totalStageDirs = rows.reduce((s, r) => s + (r.phase2?.stageDirectionCount ?? 0), 0);

    console.log(
      `- ${variant.id.padEnd(18)} | AvgSysChars=${String(avgChars).padStart(4)} | Hard=${hardPass}/${hardTot} (${Math.round((hardPass / hardTot) * 100)}%) | StructAntiAI=${structPass}/${structTot} (${Math.round((structPass / structTot) * 100)}%) | AddrHit=${addrHits}/${rows.length} | Len=${avgLen}c Lines=${avgLines} Per/100c=${avgPeriods} StageDir=${totalStageDirs} | Judge: Tone=${avgTone} PostTool=${avgPostTool} AntiAI=${avgAntiAi} Overall=${avgOverall}`,
    );
  }

  if (outPath) {
    const absOut = path.resolve(outPath);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, redactSecrets(JSON.stringify({ provider, model, results }, null, 2)), 'utf-8');
    console.log(`\nSaved sanitized evaluation report JSON to ${absOut}`);
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (isMain) {
  main()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(redactSecrets(String(err)));
      process.exit(1);
    });
}
