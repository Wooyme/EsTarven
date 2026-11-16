import fs from 'node:fs';
import path from 'node:path';
import { TarvenRuntime as Runtime } from '../../src/tarven/runtime.ts';
import { FixtureLlmDriver } from './fixture-llm-driver.ts';
/** Offline stand-in for a native Agent editing its cwd. Never used in production. */
export class TarvenRuntime extends Runtime {
  constructor(root: string, options: NonNullable<ConstructorParameters<typeof Runtime>[1]> = {}) {
    const driver = options.llmDriver as FixtureLlmDriver || new FixtureLlmDriver();
    super(root, { ...options, feedbackAnalysisRunner: options.feedbackAnalysisRunner ?? (async params => {
      const analysis = await driver.analyzeFeedback(params);
      for (const file of ['MEMORY.md', 'HYPOTHESES.md', ...(params.feedback.scope === 'current_game' ? [] : ['SUMMARY.md'])]) {
        const name = path.join(params.directory, file);
        const current = fs.readFileSync(name, 'utf8');
        fs.writeFileSync(name, current + `\n- ${analysis.conclusionSummary}\n`);
      }
      return { analysis, nativeSessionId: 'fixture-observer' };
    }) });
  }
}
