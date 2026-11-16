import type { TarvenHostRuntime } from '../base.ts';
import { ObserverAgent } from './base.ts';

/**
 * Plot domain ObserverAgent: tracks preferences on immediate conflict, turn pacing, tension,
 * and player agency feedback rhythm — strictly without foreshadowing or multi-chapter planning.
 */
export class PlotObserverAgent extends ObserverAgent {
  readonly role = 'plotObserver' as const;
  readonly presetId = 'tarven-plot-observer' as const;
  readonly domain = 'plot' as const;
  readonly domainTitle = '当下情节与互动节奏';

  constructor(runtime: () => TarvenHostRuntime) {
    super(runtime);
  }

  override buildDomainGuidelines(): string {
    return `## 观察重点（当下情节与节奏领域）
- 聚焦玩家对**单幕与当下情境**的真实体验：事件推进快慢、当面冲突烈度、日常与突发波澜的比例、转折是否自然可信、人物对玩家行动的即时回应力度。
- 关注玩家在不同处境下偏好的互动密度（例如喜欢干脆利落地进入核心事件，还是偏爱从容展开当下的日常交谈与细节互动）以及对前后事实连贯性的敏感程度。
- **严禁总结或建议长线主线规划、多章剧情蓝图或埋设远期钩子**：故事始终随玩家当场选择动态演化，摘要中只提炼对「当前一幕如何回应与推进」有直接参考价值的节奏与张力准则。`;
  }
}
