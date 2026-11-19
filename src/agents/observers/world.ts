import type { TarvenHostRuntime } from '../base.ts';
import { ObserverAgent } from './base.ts';

/**
 * World domain ObserverAgent: tracks abstract, transferable preferences on genre flavor,
 * rule consistency, and exposition style without biasing toward macro-narratives.
 */
export class WorldObserverAgent extends ObserverAgent {
  readonly role = 'worldObserver' as const;
  readonly presetId = 'tarven-world-observer' as const;
  readonly domain = 'world' as const;
  readonly domainTitle = '世界观与规则';

  constructor(runtime: () => TarvenHostRuntime) {
    super(runtime);
  }

  override buildDomainGuidelines(): string {
    return `观察维度：题材风味、现实与超凡尺度、规则自洽敏感度及设定揭示方式（日常渗透或直给规则）；保持题材中性，不主动拔高至宏大叙事。
正反示例：❌ 喜欢宵禁关城门的具体条文 → ✅ 偏爱嵌在日常起居里的硬逻辑规矩，反感违背既定常识的临时打补丁`;
  }
}
