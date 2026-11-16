import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import { MODEL_ROLES, type ModelRole } from '../ui/remote.ts';

export const name = 'tarven-agent-preset-bridge';
export const inject = ['tools', 'systemPrompt', 'tarven'];

export interface PresetBridgeConfig {
  role: ModelRole;
}

export const Config: z<PresetBridgeConfig> = z.object({
  role: z.union(Object.keys(MODEL_ROLES) as [ModelRole, ...ModelRole[]]).required(),
});

/**
 * Polymorphic preset entry (`dsh-tarven-plugin/preset`).
 * Delegates preset capability mounting directly to the owning `TarvenAgent` subclass.
 */
export async function apply(ctx: Context, config: PresetBridgeConfig): Promise<void> {
  const agent = ctx.tarven.getAgentByRole(config.role);
  await agent.installPreset(ctx);
}
