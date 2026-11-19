import type { TavernHostRuntime } from '../base.ts';
import { ObserverAgent } from './base.ts';

/**
 * Scene domain ObserverAgent: tracks abstract, transferable preferences on spatial scale,
 * sensory atmosphere, and environmental pacing.
 */
export class SceneObserverAgent extends ObserverAgent {
  readonly role = 'sceneObserver' as const;
  readonly presetId = 'tavern-scene-observer' as const;
  readonly domain = 'scene' as const;
  readonly domainTitle = '场景与氛围';

  constructor(runtime: () => TavernHostRuntime) {
    super(runtime);
  }

  override buildDomainGuidelines(): string {
    return `观察维度：空间尺度、光影声味质感、生活实感密度、沉浸氛围偏好与冗余描写的耐受边界；不建议在场所中人为安插机关或剧情导览线。
正反示例：❌ 喜欢码头的木棚、油灯和鱼腥味 → ✅ 偏爱带生活烟火与鲜明感官锚点的紧凑空间，忌冗长清单式环境铺陈`;
  }
}
