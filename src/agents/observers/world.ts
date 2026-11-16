import type { TarvenHostRuntime } from '../base.ts';
import { ObserverAgent } from './base.ts';

/**
 * World domain ObserverAgent: tracks preferences on genre texture, social rules, lived-in details,
 * and exposition style without biasing toward macro-narratives.
 */
export class WorldObserverAgent extends ObserverAgent {
  readonly role = 'worldObserver' as const;
  readonly presetId = 'tarven-world-observer' as const;
  readonly domain = 'world' as const;
  readonly domainTitle = '世界质感与风俗规则';

  constructor(runtime: () => TarvenHostRuntime) {
    super(runtime);
  }

  override buildDomainGuidelines(): string {
    return `## 观察重点（世界背景领域）
- 关注玩家对题材风味、时代器物与生活实感、风俗规矩、超凡或现实尺度，以及设定呈现方式（融于日常衣食住行自然流露，还是明确交代规则）的偏好。
- 关注玩家对世界内部逻辑自洽与细节一致性的看重程度，记录令玩家感到出戏或格外有代入感的具体元素与适用条件。
- 保持题材与尺度的完全中性：无论是街巷小店日常、旅途见闻还是其他题材背景，均忠实依据玩家反馈归纳，不主动拔高格局或引导至庞大背景设定。`;
  }
}
