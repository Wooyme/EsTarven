import type { TarvenHostRuntime } from '../base.ts';
import { ObserverAgent } from './base.ts';

/**
 * Writing domain ObserverAgent: tracks preferences on prose style, sentence cadence, POV distance,
 * sensory detail density, and dialogue-to-narration balance.
 */
export class WritingObserverAgent extends ObserverAgent {
  readonly role = 'writingObserver' as const;
  readonly presetId = 'tarven-writing-observer' as const;
  readonly domain = 'writing' as const;
  readonly domainTitle = '文笔质感与叙述分寸';

  constructor(runtime: () => TarvenHostRuntime) {
    super(runtime);
  }

  override buildDomainGuidelines(): string {
    return `## 观察重点（文笔与表达领域）
- 关注玩家对文字详略、句式呼吸感、修辞克制或抒情程度、视角距离、动作神态白描与心理描写比例、对白口吻自然度的具体感受。
- 识别玩家明显反感的文风习惯（如空洞套话、过度煽情、生硬网文腔、翻译腔或替玩家角色擅自做心理定论），并记录例外条件。
- 将结论凝练为清晰可执行的写作分寸提示，保留具体适用语境（例如紧张对峙时宜短促利落、闲暇交谈时可留白舒缓）。`;
  }
}
