import type { TarvenHostRuntime } from '../base.ts';
import { ObserverAgent } from './base.ts';

/**
 * Plot domain ObserverAgent: tracks abstract, cross-scene transferable preferences on pacing,
 * tension, conflict intensity, and causal logic — without foreshadowing or multi-chapter planning.
 */
export class PlotObserverAgent extends ObserverAgent {
  readonly role = 'plotObserver' as const;
  readonly presetId = 'tarven-plot-observer' as const;
  readonly domain = 'plot' as const;
  readonly domainTitle = '情节与节奏';

  constructor(runtime: () => TarvenHostRuntime) {
    super(runtime);
  }

  override buildDomainGuidelines(): string {
    return `观察维度：推进节奏、冲突烈度、张力起伏、互动回应力度与因果逻辑偏好；严禁规划多章主线或埋设远期伏笔。`;
  }
}
