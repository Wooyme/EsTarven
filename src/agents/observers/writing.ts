import type { TavernHostRuntime } from '../base.ts';
import { ObserverAgent } from './base.ts';

/**
 * Writing domain ObserverAgent: tracks abstract, transferable preferences on prose style,
 * sentence cadence, POV distance, and dialogue-to-narration balance.
 */
export class WritingObserverAgent extends ObserverAgent {
  readonly role = 'writingObserver' as const;
  readonly presetId = 'tavern-writing-observer' as const;
  readonly domain = 'writing' as const;
  readonly domainTitle = '文笔与表达';

  constructor(runtime: () => TavernHostRuntime) {
    super(runtime);
  }

  override buildDomainGuidelines(): string {
    return `观察维度：叙事详略、句式呼吸、视角距离、白描与抒情比例、对白质感及反感的文风套路（如空洞排比、说教、替玩家做心理定论）。
摘要演进：SUMMARY.md 预置了默认的去AI味文风基线；保留未被玩家反馈推翻的既有条目，仅按玩家真实偏好增补、改写或删去冲突项。
正反示例：❌ 这段雨夜别写太多心理独白 → ✅ 高张力对峙忌长段内心总结，宜用短句动作与克制白描传递压迫感`;
  }
}
