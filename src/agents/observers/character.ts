import type { TarvenHostRuntime } from '../base.ts';
import { ObserverAgent } from './base.ts';

/**
 * Character domain ObserverAgent: tracks preferences on appearance/attire vs personality/demeanor
 * and interpersonal interaction frequency.
 */
export class CharacterObserverAgent extends ObserverAgent {
  readonly role = 'characterObserver' as const;
  readonly presetId = 'tarven-character-observer' as const;
  readonly domain = 'character' as const;
  readonly domainTitle = '人物塑造与互动';

  constructor(runtime: () => TarvenHostRuntime) {
    super(runtime);
  }

  override buildDomainGuidelines(): string {
    return `## 观察重点（人物领域）
- 关注玩家对登场人物的外貌气质、服饰细节、日常神态、性格底色、言行分寸、关系距离以及对手戏频率的真实偏好。
- 严格区分两类人物偏好假设：
  1. **外貌与穿搭（appearance）**：体型气质、发瞳细节、着装质感、配饰或视觉印象。
  2. **性格与内在特征（personality）**：处事态度、说话方式、情绪反应、职业习惯或人际边界。
- 在维护假设文档时，请使用「## 外貌与穿搭假设」与「## 性格与内在特征假设」分栏整理，并在 structured_output 的 characterHypotheses 中准确标注 category 为 appearance 或 personality。
- 结合玩家选择的出场倾向（希望多些对手戏、顺其自然或减少登场），提炼适用情境与反例，不为人物预设长线成长弧光或未来宿命定位。`;
  }
}
