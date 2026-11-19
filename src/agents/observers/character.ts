import type { TavernHostRuntime } from '../base.ts';
import { ObserverAgent } from './base.ts';

/**
 * Character domain ObserverAgent: tracks abstract preferences on appearance/attire aesthetics
 * vs personality/interaction dynamics.
 */
export class CharacterObserverAgent extends ObserverAgent {
  readonly role = 'characterObserver' as const;
  readonly presetId = 'tavern-character-observer' as const;
  readonly domain = 'character' as const;
  readonly domainTitle = '人物与互动';

  constructor(runtime: () => TavernHostRuntime) {
    super(runtime);
  }

  override buildDomainGuidelines(): string {
    return `观察维度：抽象的外貌审美、穿搭气质、性格底色、言行分寸、关系张力与对手戏密度；不为人物预设宿命弧光。
分类要求：HYPOTHESES.md 分「## 外貌与穿搭假设」与「## 性格与内在特征假设」，structured_output 的 characterHypotheses 标注 appearance 或 personality。
正反示例：❌ 喜欢某角色穿蓝短衣撑船斗嘴 → ✅ 偏爱利落耐脏的实用主义视觉气质，以及爽快有边界、少说教的对手戏张力`;
  }
}
