import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import { MODEL_ROLES, type ModelRole } from '../ui/remote.ts';

export const name = 'tavern-agent-preset-bridge';
export const inject = ['tools', 'systemPrompt', 'tavern'];

export interface PresetBridgeConfig {
  role: ModelRole;
  presetId?: string;
}

export const Config: z<PresetBridgeConfig> = z.object({
  role: z.union(Object.keys(MODEL_ROLES) as [ModelRole, ...ModelRole[]]).required(),
  presetId: z.string(),
});

/**
 * Polymorphic preset entry (`dsh-tavern-plugin/preset`).
 * Delegates preset capability mounting directly to the owning `TavernAgent` subclass.
 */
export async function apply(ctx: Context, config: PresetBridgeConfig): Promise<void> {
  const agent = ctx.tavern.getPresetAgent
    ? ctx.tavern.getPresetAgent(config.presetId, config.role)
    : ctx.tavern.getAgentByRole(config.role);
  await agent.installPreset(ctx);
}
