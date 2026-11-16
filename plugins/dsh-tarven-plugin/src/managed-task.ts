import { modelRoute, type ModelRole } from './models';
import crypto from 'node:crypto';
import type { ObjectJsonSchema } from '@deepseek-ai/dsh-tools';
import type { SubagentActivation } from '@deepseek-ai/dsh-subagent';

interface ManagedTask {
  input: { parentSessionId?: string; signal?: AbortSignal };
  namePrefix: string;
  modelRole?: ModelRole;
  onStarted?: (childId: string) => void;
  taskName: string;
  label: string;
  preset: string;
  cwd?: string;
  prompt: string;
  schema: ObjectJsonSchema;
}

/** One lifecycle for native Story consultations; all children retain durable history. */
export function createManagedTaskRunner(ctx: any, timeoutMs = 180000, config?: any) {
  const active = new Map<SubagentActivation, () => Promise<void>>();
  const shutdown = new AbortController();
  ctx.on('dispose', async () => {
    shutdown.abort(new Error('原生任务已停止'));
    await Promise.all([...active.values()].map(dispose => dispose()));
  });
  return async (task: ManagedTask): Promise<unknown> => {
    const parent = task.input.parentSessionId && ctx.agents.get(task.input.parentSessionId);
    if (!parent || !task.input.signal) throw new Error(`${task.taskName}需要由在线的 Story 或共创会话调用`);
    const timeout = new AbortController();
    const signal = AbortSignal.any([task.input.signal, timeout.signal, shutdown.signal]);
    const timer = setTimeout(() => timeout.abort(new Error(`${task.taskName}超时`)), timeoutMs);
    let child: SubagentActivation | undefined;
    let disposal: Promise<void> | undefined;
    const cancel = () => {
      if (!child) return;
      disposal ??= child.dispose();
      // The finally block observes teardown failures; abort listeners cannot return promises.
      void disposal.catch(() => {});
    };
    try {
      signal.throwIfAborted();
      const activation: SubagentActivation = await ctx.subagents.startActivation({
        provider: 'spawn',
        parent,
        name: `${task.namePrefix}-${crypto.randomUUID().slice(0, 8)}`,
        label: task.label,
        cwd: task.cwd,
        agentPreset: task.preset,
        agentOptions: config ? modelRoute(config, task.modelRole ?? task.namePrefix as ModelRole, parent.model.current()) : undefined,
        prompt: [{ type: 'text', text: task.prompt }],
        outputSchema: task.schema,
        delivery: 'caller',
        signal,
      });
      child = activation;
      active.set(activation, () => disposal ??= activation.dispose());
      task.onStarted?.(activation.childId);
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
      const result = await activation.result;
      signal.throwIfAborted();
      if (result.stopReason !== 'completed' || result.structured === undefined) {
        throw new Error(`${task.taskName}未完成，未提交有效结果${result.diagnostic ? `：${result.diagnostic}` : ''}`);
      }
      return result.structured;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      if (child) {
        active.delete(child);
        await (disposal ?? child.dispose());
      }
    }
  };
}
