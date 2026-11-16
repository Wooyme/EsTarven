import type { TarvenHostRuntime } from '../base.ts';
import { ObserverAgent } from './base.ts';

/**
 * Scene domain ObserverAgent: tracks preferences on spatial scale, architectural/environmental
 * texture, sensory atmosphere, and spatial exploration depth.
 */
export class SceneObserverAgent extends ObserverAgent {
  readonly role = 'sceneObserver' as const;
  readonly presetId = 'tarven-scene-observer' as const;
  readonly domain = 'scene' as const;
  readonly domainTitle = '空间风物与现场氛围';

  constructor(runtime: () => TarvenHostRuntime) {
    super(runtime);
  }

  override buildDomainGuidelines(): string {
    return `## 观察重点（场景与空间领域）
- 关注玩家偏爱的场所尺度（如私密室内、街角店铺、庭院巷弄、旅途旷野）、空间动线清晰度、光线气候、声音气味与生活化陈设细节。
- 结合玩家对特定场所「希望深入探索」或「暂不深入」的态度，分辨哪些环境气质能带来沉浸感，哪些冗余环境铺陈会让玩家厌倦。
- 只提炼空间质感、器物细节与氛围偏好，不建议在场所中人为安插预设机关或剧情引导线。`;
  }
}
