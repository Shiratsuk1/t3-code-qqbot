import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';
import { LOOPBACK_HOSTS } from './config.ts';
import type { NativeAttachment } from './types.ts';

export const TERMINAL_RUN_STATUSES = new Set([
  'completed',
  'failed',
  'interrupted',
  'cancelled',
  'rolled_back',
]);

const ACTIVE_RUN_STATUSES = new Set(['queued', 'preparing', 'starting', 'running', 'waiting']);
const PENDING_ITEM_STATUSES = new Set(['pending', 'running', 'waiting']);
const DEFAULT_OBSERVE_LIFETIME_MS = 40 * 60_000;
const MAX_CONSECUTIVE_WS_FAILURES = 10;
const DEFAULT_WS_PING_INTERVAL_MS = 30_000;
const DEFAULT_WS_MAX_MISSED_PONGS = 2;

type ProjectionRun = {
  id: string;
  userMessageId?: string;
  status?: string;
  steerWhenReadyRunId?: string | null;
};

type ProjectionTurnItem = {
  id?: string;
  messageId?: string;
  runId?: string | null;
  type?: string;
  status?: string;
  text?: string;
  inputIntent?: string;
  source?: { kind?: string; taskIds?: string[] };
};

type Projection = {
  runs: ProjectionRun[];
  turnItems: ProjectionTurnItem[];
  messages?: {
    runId?: string | null;
    delegatedCompletion?: { parentRunId: string; taskIds: string[] };
  }[];
  subagents?: {
    id: string;
    runId: string | null;
    origin: string;
    status: string;
    completionDelivery?: { state: string } | null;
  }[];
};

export type ThreadProjectionSummary = Projection;

export type DispatchDeliveryKind = 'started' | 'steered' | 'queued';

export type DispatchMessageResult = {
  runId: string;
  sequence: number;
  delivery: DispatchDeliveryKind;
  steerWhenReadyRunId?: string;
};

export type ThreadCheckpoint = {
  id: string;
  scopeId: string;
  runId: string | null;
  ordinalWithinScope: number;
  appRunOrdinal: number | null;
  status: string;
};

export type ThreadCheckpointScope = {
  id: string;
  providerThreadId?: string | null;
  kind?: string;
};

export type ThreadRollbackRun = {
  id: string;
  ordinal: number;
  status: string;
};

export type ThreadRollbackProviderThread = {
  id: string;
  lastRunOrdinal?: number | null;
  status?: string;
};

export type ThreadRollbackProjection = {
  thread: {
    activeProviderThreadId?: string | null;
    rollbackRequestId?: string | null;
    rollbackFailure?: { requestId: string; message: string } | null;
  };
  runs: ThreadRollbackRun[];
  providerThreads?: ThreadRollbackProviderThread[];
  checkpointScopes?: ThreadCheckpointScope[];
  checkpoints?: ThreadCheckpoint[];
};

export type RollbackPlan = {
  scopeId: string;
  checkpointId: string;
  targetOrdinal: number;
  rolledBackTurns: number;
  remainingTurns: number;
  latestRolledBackRunId: string;
};

export type RollbackResult = {
  threadId: string;
  rolledBackTurns: number;
  remainingTurns: number;
  targetOrdinal: number;
  checkpointId: string;
  restoreFiles: boolean;
};

export type NativeModelSelection = {
  instanceId?: string;
  provider?: string;
  model: string;
  options?: { id: string; value: string | boolean }[] | Record<string, string | boolean>;
};

export type NativeThreadState = {
  threadId: string;
  title?: string;
  projectId?: string;
  providerInstanceId?: string;
  modelSelection?: NativeModelSelection;
  runtimeMode?: string;
  interactionMode?: string;
};

export type TurnItem = {
  id: string;
  runId: string | null;
  ordinal: number;
  type: string;
  status: string;
  text?: string;
  updatedAt: string;
};

export type RunState = {
  id: string;
  status: string;
  completedAt: string | null;
};

export type ReplyMessage = {
  id: string;
  text: string;
  updatedAt: string;
};

type StreamItem =
  | {
      kind: 'snapshot';
      snapshotSequence: number;
      projection: {
        turnItems: TurnItem[];
        runs: RunState[];
      };
    }
  | {
      kind: 'event';
      sequence: number;
      event:
        | { type: 'turn-item.updated'; payload: TurnItem }
        | { type: 'run.updated'; payload: RunState };
    }
  | { kind: 'synchronized' };

export function openT3Socket(origin: string, token: string): WebSocket {
  const url = new URL('/ws?orchestrationProtocol=2', origin);
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error(`T3 native WebSocket requires a loopback origin (127.0.0.1 / localhost / ::1), got: ${origin}`);
  }
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return new WebSocket(url, {
    headers: { Authorization: `Bearer ${token}` },
    handshakeTimeout: 5_000,
  });
}

function sendRpc<T>(socket: WebSocket, tag: string, payload: object, id: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('message', receive);
      socket.off('close', closed);
      socket.off('error', errored);
      if (error) reject(error);
      else resolve(value as T);
    };
    const closed = () => finish(new Error('T3 closed the delivery connection'));
    const errored = (err: Error) => finish(err);
    const receive = (frame: WebSocket.RawData) => {
      try {
        const message = JSON.parse(frame.toString()) as {
          _tag?: string;
          requestId?: string | number;
          exit?: {
            _tag: string;
            value?: T;
            cause?: unknown;
          };
        };
        if (message._tag === 'Defect') return finish(new Error('T3 RPC protocol error'));
        if (message._tag !== 'Exit' || String(message.requestId) !== id) return;
        if (message.exit?._tag === 'Success') return finish(undefined, message.exit.value);
        const causes = Array.isArray(message.exit?.cause) ? message.exit.cause : [];
        const failure = causes.find(
          (cause: any) => cause && typeof cause === 'object' && cause._tag === 'Fail',
        ) as { error?: { message?: string; reason?: string } } | undefined;
        const detail = failure?.error?.message ?? failure?.error?.reason ?? 'dispatch rejected';
        finish(new Error(`T3 ${tag}: ${detail}`));
      } catch {
        finish(new Error('T3 returned an invalid RPC response'));
      }
    };
    const timer = setTimeout(() => finish(new Error(`T3 ${tag} timed out`)), 15_000);
    socket.on('message', receive);
    socket.once('close', closed);
    socket.once('error', errored);
    socket.send(JSON.stringify({ _tag: 'Request', id, tag, headers: [], payload }), error => {
      if (error) finish(error);
    });
  });
}

function isSteerRejectionError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return /cannot be steered|No running provider turn|active provider session for steering|Provider session .* is not active|Commands must run as a separate turn|Wait for (?:context compaction|sign-out) to finish before steering|active_steering|interrupt_restart_steering|current turn is not running yet/i.test(
    msg,
  );
}

export async function dispatchMessage(
  origin: string,
  token: string,
  message: {
    threadId: string;
    key: string;
    text: string;
    attachments: NativeAttachment[];
    mode?: 'steer' | 'queue';
  },
): Promise<DispatchMessageResult> {
  const socket = openT3Socket(origin, token);
  // Keep a baseline no-op error handler so ws never triggers uncaught EventEmitter 'error' during teardown
  const ignoreLateError = () => {};
  socket.on('error', ignoreLateError);

  try {
    await new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        socket.off('error', onError);
        resolve();
      };
      const onError = (err: Error) => {
        socket.off('open', onOpen);
        reject(err);
      };
      socket.once('open', onOpen);
      socket.once('error', onError);
    });
    let rpcSeq = 0;
    const nextId = () => String(++rpcSeq);
    const messageId = `qq-message:${message.key}`;
    const preferSteer = (message.mode ?? 'steer') === 'steer';
    let sequence: number;
    if (preferSteer) {
      try {
        ({ sequence } = await sendRpc<{ sequence: number }>(
          socket,
          'orchestration.dispatchCommand',
          {
            type: 'message.dispatch',
            commandId: `qq:${message.key}`,
            threadId: message.threadId,
            messageId,
            text: message.text,
            attachments: message.attachments,
            createdBy: 'user',
            creationSource: 'server',
            deliveryIntent: 'steer',
            dispatchMode: { type: 'start_immediately' },
          },
          nextId(),
        ));
      } catch (steerError) {
        if (!isSteerRejectionError(steerError)) throw steerError;
        ({ sequence } = await sendRpc<{ sequence: number }>(
          socket,
          'orchestration.dispatchCommand',
          {
            type: 'message.dispatch',
            commandId: `qq:${message.key}:queue`,
            threadId: message.threadId,
            messageId,
            text: message.text,
            attachments: message.attachments,
            createdBy: 'user',
            creationSource: 'server',
            dispatchMode: { type: 'queue_after_active' },
          },
          nextId(),
        ));
      }
    } else {
      ({ sequence } = await sendRpc<{ sequence: number }>(
        socket,
        'orchestration.dispatchCommand',
        {
          type: 'message.dispatch',
          commandId: `qq:${message.key}`,
          threadId: message.threadId,
          messageId,
          text: message.text,
          attachments: message.attachments,
          createdBy: 'user',
          creationSource: 'server',
          dispatchMode: { type: 'queue_after_active' },
        },
        nextId(),
      ));
    }
    const projection = await sendRpc<Projection>(
      socket,
      'orchestration.getThreadProjection',
      { threadId: message.threadId },
      nextId(),
    );
    const ownRun = projection.runs.find(run => run.userMessageId === messageId);
    if (ownRun) {
      const delivery: DispatchDeliveryKind = ownRun.status === 'queued' ? 'queued' : 'started';
      return {
        runId: ownRun.id,
        sequence,
        delivery,
        ...(ownRun.steerWhenReadyRunId ? { steerWhenReadyRunId: ownRun.steerWhenReadyRunId } : {}),
      };
    }
    const steeredItem = projection.turnItems.find(item => item.messageId === messageId && item.runId);
    if (steeredItem?.runId) {
      return {
        runId: steeredItem.runId,
        sequence,
        delivery: 'steered',
      };
    }
    throw new Error('T3 committed the QQ message but returned no matching run');
  } finally {
    socket.close();
  }
}

export async function getThreadProjectionSummary(
  origin: string,
  token: string,
  threadId: string,
): Promise<ThreadProjectionSummary> {
  return withT3Socket(origin, token, async rpc => {
    const proj = await rpc<Partial<Projection>>('orchestration.getThreadProjection', { threadId });
    return {
      runs: Array.isArray(proj?.runs) ? proj.runs : [],
      turnItems: Array.isArray(proj?.turnItems) ? proj.turnItems : [],
      messages: proj?.messages,
      subagents: proj?.subagents,
    };
  });
}

export function planCheckpointRollback(
  projection: ThreadRollbackProjection,
  turns: number,
  restoreFiles = false,
): { plan?: RollbackPlan; error?: string } {
  const runs = Array.isArray(projection.runs) ? projection.runs : [];
  if (runs.some(r => ACTIVE_RUN_STATUSES.has(r.status))) {
    return { error: '当前会话仍有正在执行的轮次，请先发送 /stop 中断后再执行 /rewind。' };
  }

  const nonRolledBackRuns = runs
    .filter(r => r.status !== 'rolled_back')
    .sort((a, b) => a.ordinal - b.ordinal);
  if (nonRolledBackRuns.length === 0) {
    return { error: '当前会话暂无可撤回的对话轮次。若想开新对话，请发送 /new。' };
  }

  const scopes = Array.isArray(projection.checkpointScopes) ? projection.checkpointScopes : [];
  const allCheckpoints = Array.isArray(projection.checkpoints) ? projection.checkpoints : [];
  const activeProviderThreadId = projection.thread?.activeProviderThreadId ?? null;

  const isEligibleStatus = (status: string) =>
    restoreFiles ? status === 'ready' : status === 'ready' || status === 'missing';

  const activeScope =
    scopes.findLast(
      s =>
        activeProviderThreadId !== null &&
        s.providerThreadId === activeProviderThreadId &&
        s.kind === 'root_run',
    ) ??
    scopes.findLast(s => activeProviderThreadId !== null && s.providerThreadId === activeProviderThreadId) ??
    scopes.findLast(s => allCheckpoints.some(cp => cp.scopeId === s.id && isEligibleStatus(cp.status))) ??
    scopes.at(-1);

  if (!activeScope) {
    return { error: '当前会话尚未生成 T3 回溯检查点（checkpoint），暂不支持原地撤回；请发送 /new 开启新会话。' };
  }

  const scopeCheckpoints = allCheckpoints.filter(cp => cp.scopeId === activeScope.id);
  const eligible = scopeCheckpoints.filter(cp => isEligibleStatus(cp.status));
  if (eligible.length === 0) {
    if (restoreFiles && scopeCheckpoints.some(cp => cp.status === 'missing')) {
      return {
        error: `当前工作区未生成可恢复的文件快照（非独立 worktree 或非 git 仓库）；请改发 /rewind ${turns} 仅撤回对话上下文。`,
      };
    }
    return { error: '当前会话没有可用的回溯检查点，请发送 /new 开启新会话。' };
  }

  const baseline = eligible.findLast(cp => cp.ordinalWithinScope === 0 && cp.appRunOrdinal === null);
  const runCheckpointsByOrdinal = new Map<number, ThreadCheckpoint>();
  for (const cp of eligible) {
    if (typeof cp.appRunOrdinal === 'number' && cp.appRunOrdinal > 0) {
      runCheckpointsByOrdinal.set(cp.appRunOrdinal, cp);
    }
  }
  const runCheckpoints = [...runCheckpointsByOrdinal.values()].sort(
    (a, b) => (a.appRunOrdinal ?? 0) - (b.appRunOrdinal ?? 0),
  );

  const minScopeOrdinal = runCheckpoints[0]?.appRunOrdinal;
  const scopeRuns =
    typeof minScopeOrdinal === 'number'
      ? nonRolledBackRuns.filter(r => r.ordinal >= minScopeOrdinal)
      : nonRolledBackRuns;

  const availableTurns = scopeRuns.length;
  if (availableTurns === 0) {
    return { error: '当前会话暂无可撤回的对话轮次。若想开新对话，请发送 /new。' };
  }
  if (turns > availableTurns) {
    return {
      error: `当前会话仅有 ${availableTurns} 轮可撤回，无法撤回 ${turns} 轮。发送 /rewind ${availableTurns} 可撤回全部，或发送 /new 开启新会话。`,
    };
  }

  let targetCheckpoint: ThreadCheckpoint | undefined;
  let targetOrdinal = 0;
  if (turns === availableTurns) {
    targetCheckpoint = baseline;
    targetOrdinal = 0;
    if (!targetCheckpoint) {
      if (restoreFiles && scopeCheckpoints.some(cp => cp.ordinalWithinScope === 0 && cp.status === 'missing')) {
        return {
          error: `当前工作区缺少初始文件快照，无法带 --files 撤回全部 ${turns} 轮；请改发 /rewind ${turns} 仅撤回对话。`,
        };
      }
      return {
        error: `当前会话缺少初始检查点，最多支持撤回 ${Math.max(0, availableTurns - 1)} 轮；若想完全清空，请发送 /new。`,
      };
    }
  } else {
    const keepLastRun = scopeRuns[availableTurns - 1 - turns];
    targetCheckpoint =
      runCheckpointsByOrdinal.get(keepLastRun.ordinal) ??
      runCheckpoints.findLast(cp => (cp.appRunOrdinal ?? 0) <= keepLastRun.ordinal);
    targetOrdinal = targetCheckpoint?.appRunOrdinal ?? keepLastRun.ordinal;
    if (!targetCheckpoint) {
      return {
        error: `未能找到第 ${keepLastRun.ordinal} 轮对应的可用检查点，请尝试调整撤回轮数或发送 /new。`,
      };
    }
  }

  const latestRolledBackRun = scopeRuns[availableTurns - 1];
  return {
    plan: {
      scopeId: targetCheckpoint.scopeId,
      checkpointId: targetCheckpoint.id,
      targetOrdinal,
      rolledBackTurns: turns,
      remainingTurns: availableTurns - turns,
      latestRolledBackRunId: latestRolledBackRun.id,
    },
  };
}

export async function rollbackThreadTurns(
  origin: string,
  token: string,
  threadId: string,
  options: { turns: number; restoreFiles?: boolean; timeoutMs?: number; pollIntervalMs?: number },
): Promise<RollbackResult> {
  const restoreFiles = options.restoreFiles ?? false;
  const timeoutMs = options.timeoutMs ?? 45_000;
  const pollIntervalMs = options.pollIntervalMs ?? 250;

  const socket = openT3Socket(origin, token);
  const ignoreLateError = () => {};
  socket.on('error', ignoreLateError);

  try {
    await new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        socket.off('error', onError);
        resolve();
      };
      const onError = (err: Error) => {
        socket.off('open', onOpen);
        reject(err);
      };
      socket.once('open', onOpen);
      socket.once('error', onError);
    });

    let rpcSeq = 0;
    const nextId = () => String(++rpcSeq);

    const initialProjection = await sendRpc<ThreadRollbackProjection>(
      socket,
      'orchestration.getThreadProjection',
      { threadId },
      nextId(),
    );

    const planned = planCheckpointRollback(initialProjection, options.turns, restoreFiles);
    if (!planned.plan) {
      throw new Error(planned.error ?? '当前会话暂不支持原地撤回。');
    }
    const { plan } = planned;
    const commandId = `qq-rollback:${randomUUID()}`;

    await sendRpc<{ sequence: number }>(
      socket,
      'orchestration.dispatchCommand',
      {
        type: 'checkpoint.rollback',
        commandId,
        threadId,
        scopeId: plan.scopeId,
        checkpointId: plan.checkpointId,
        restoreFiles,
      },
      nextId(),
    );

    const expectedLastOrdinal = plan.targetOrdinal === 0 ? null : plan.targetOrdinal;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const latest = await sendRpc<ThreadRollbackProjection>(
        socket,
        'orchestration.getThreadProjection',
        { threadId },
        nextId(),
      );
      if (latest.thread?.rollbackFailure?.requestId === commandId) {
        throw new Error(latest.thread.rollbackFailure.message || 'T3 Code 撤回执行失败。');
      }
      const latestRuns = Array.isArray(latest.runs) ? latest.runs : [];
      const explicitlyRolledBack = latestRuns.some(
        r => r.id === plan.latestRolledBackRunId && r.status === 'rolled_back',
      );
      const runRolledBackOrPruned = !latestRuns.some(
        r => r.id === plan.latestRolledBackRunId && r.status !== 'rolled_back',
      );
      const activePt = latest.providerThreads?.find(pt => pt.id === latest.thread?.activeProviderThreadId);
      const providerReachedTarget = activePt !== undefined && activePt.lastRunOrdinal === expectedLastOrdinal;

      if (explicitlyRolledBack || (runRolledBackOrPruned && providerReachedTarget)) {
        return {
          threadId,
          rolledBackTurns: plan.rolledBackTurns,
          remainingTurns: plan.remainingTurns,
          targetOrdinal: plan.targetOrdinal,
          checkpointId: plan.checkpointId,
          restoreFiles,
        };
      }
      await sleep(pollIntervalMs);
    }

    throw new Error('等待 T3 Code 完成撤回超时，请稍后发送 /status 确认会话状态。');
  } finally {
    socket.close();
  }
}

async function withT3Socket<T>(
  origin: string,
  token: string,
  fn: (rpc: <R>(tag: string, payload: object) => Promise<R>) => Promise<T>,
): Promise<T> {
  const socket = openT3Socket(origin, token);
  const ignoreLateError = () => {};
  socket.on('error', ignoreLateError);
  try {
    await new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        socket.off('error', onError);
        resolve();
      };
      const onError = (err: Error) => {
        socket.off('open', onOpen);
        reject(err);
      };
      socket.once('open', onOpen);
      socket.once('error', onError);
    });
    let seq = 0;
    const rpc = <R>(tag: string, payload: object) => sendRpc<R>(socket, tag, payload, String(++seq));
    return await fn(rpc);
  } finally {
    socket.close();
  }
}

export async function getThreadState(
  origin: string,
  token: string,
  threadId: string,
): Promise<NativeThreadState> {
  return withT3Socket(origin, token, async rpc => {
    const proj = await rpc<{ thread?: Record<string, any> }>('orchestration.getThreadProjection', { threadId });
    const t = proj?.thread ?? {};
    return {
      threadId: String(t.id ?? threadId),
      title: typeof t.title === 'string' ? t.title : undefined,
      projectId: typeof t.projectId === 'string' ? t.projectId : undefined,
      providerInstanceId: typeof t.providerInstanceId === 'string' ? t.providerInstanceId : undefined,
      modelSelection: t.modelSelection && typeof t.modelSelection === 'object' ? t.modelSelection : undefined,
      runtimeMode: typeof t.runtimeMode === 'string' ? t.runtimeMode : undefined,
      interactionMode: typeof t.interactionMode === 'string' ? t.interactionMode : undefined,
    };
  });
}

export async function setThreadModelSelection(
  origin: string,
  token: string,
  threadId: string,
  modelSelection: NativeModelSelection,
): Promise<void> {
  await withT3Socket(origin, token, async rpc => {
    await rpc('orchestration.dispatchCommand', {
      type: 'thread.model-selection.set',
      commandId: `qq-model:${randomUUID()}`,
      threadId,
      modelSelection,
    });
  });
}

export async function createNativeThread(
  origin: string,
  token: string,
  input: {
    projectId: string;
    title: string;
    modelSelection: NativeModelSelection;
    runtimeMode?: string;
    interactionMode?: string;
    threadId?: string;
  },
): Promise<{ threadId: string }> {
  const threadId = input.threadId ?? randomUUID();
  await withT3Socket(origin, token, async rpc => {
    await rpc('orchestration.dispatchCommand', {
      type: 'thread.create',
      commandId: `qq-create:${randomUUID()}`,
      threadId,
      projectId: input.projectId,
      title: input.title,
      modelSelection: input.modelSelection,
      runtimeMode: input.runtimeMode ?? 'full-access',
      interactionMode: input.interactionMode ?? 'default',
      branch: null,
      worktreePath: null,
      createdBy: 'user',
      creationSource: 'server',
    });
  });
  return { threadId };
}

export async function stopNativeThread(
  origin: string,
  token: string,
  threadId: string,
  options: { reason?: string; stopDelegatedTasks?: boolean } = {},
): Promise<void> {
  await withT3Socket(origin, token, async rpc => {
    await rpc('orchestration.dispatchCommand', {
      type: 'thread.stop',
      commandId: `qq-stop:${randomUUID()}`,
      threadId,
      ...(options.reason ? { reason: options.reason } : {}),
      ...(options.stopDelegatedTasks !== undefined ? { stopDelegatedTasks: options.stopDelegatedTasks } : {}),
    });
  });
}

export async function settleNativeThread(origin: string, token: string, threadId: string): Promise<void> {
  await withT3Socket(origin, token, async rpc => {
    await rpc('orchestration.dispatchCommand', {
      type: 'thread.settle',
      commandId: `qq-settle:${randomUUID()}`,
      threadId,
    });
  });
}

export async function readReply(
  origin: string,
  token: string,
  threadId: string,
  runId: string,
  options: {
    afterSequence?: number;
    lifetimeMs?: number;
    pingIntervalMs?: number;
    maxMissedPongs?: number;
    abortIfMissingInSnapshot?: boolean;
    signal?: AbortSignal;
    onMessage?: (item: ReplyMessage) => Promise<void>;
    onUpdate?: (item: ReplyMessage) => void;
    onTerminal?: (run: RunState) => void;
  } = {},
): Promise<{
  status: string;
  completedAt: string | null;
  body: string;
  lastBodyAt: number;
  backgroundTaskIds: string[];
  hasSubagents?: boolean;
}> {
  const deadline = Date.now() + (options.lifetimeMs ?? DEFAULT_OBSERVE_LIFETIME_MS);
  const pingIntervalMs = options.pingIntervalMs ?? DEFAULT_WS_PING_INTERVAL_MS;
  const maxMissedPongs = options.maxMissedPongs ?? DEFAULT_WS_MAX_MISSED_PONGS;
  const textByItem = new Map<string, TurnItem>();
  const subagentStateById = new Map<string, { ts: number; terminal: boolean }>();
  const pendingSubagents = new Set<string>();
  let cursor = options.afterSequence;
  let final: RunState | undefined;
  let sawSnapshot = false;
  let runSeenInStream = false;
  const scheduled = new Set<string>();
  let delivery = Promise.resolve();
  let deliveryError: unknown;

  const hasCollectedBody = () => [...textByItem.values()].some(item => Boolean(item.text?.trim()));

  const queueMessage = (item: TurnItem) => {
    if (!options.onMessage || !item.text?.trim() || scheduled.has(item.id)) return;
    scheduled.add(item.id);
    const message: ReplyMessage = { id: item.id, text: item.text, updatedAt: item.updatedAt };
    delivery = delivery
      .then(() => options.onMessage!(message))
      .catch(error => {
        deliveryError ??= error;
      });
  };

  const keepItem = (item: TurnItem) => {
    if (item.runId !== runId) return;
    if (item.type === 'assistant_message') {
      const existing = textByItem.get(item.id);
      if (existing) {
        const prevTs = Date.parse(existing.updatedAt);
        const nextTs = Date.parse(item.updatedAt);
        const prevTerminal = TERMINAL_RUN_STATUSES.has(existing.status);
        const nextTerminal = TERMINAL_RUN_STATUSES.has(item.status);
        if (Number.isFinite(prevTs) && Number.isFinite(nextTs) && nextTs < prevTs) {
          return;
        }
        if (prevTerminal && !nextTerminal) {
          return;
        }
        if (
          !prevTerminal &&
          !nextTerminal &&
          Number.isFinite(prevTs) &&
          Number.isFinite(nextTs) &&
          nextTs === prevTs &&
          (item.text?.length ?? 0) < (existing.text?.length ?? 0)
        ) {
          return;
        }
      }
      textByItem.set(item.id, item);
      if (item.status === 'completed') queueMessage(item);
      if (!TERMINAL_RUN_STATUSES.has(item.status) && item.text?.trim() && !scheduled.has(item.id)) {
        options.onUpdate?.({ id: item.id, text: item.text, updatedAt: item.updatedAt });
      }
    }
    if (item.type === 'subagent') {
      const nextTs = Date.parse(item.updatedAt);
      const nextTerminal = TERMINAL_RUN_STATUSES.has(item.status);
      const prev = subagentStateById.get(item.id);
      if (prev) {
        if (Number.isFinite(prev.ts) && Number.isFinite(nextTs) && nextTs < prev.ts) {
          return;
        }
        if (prev.terminal && !nextTerminal) {
          return;
        }
      }
      subagentStateById.set(item.id, { ts: nextTs, terminal: nextTerminal });
      if (PENDING_ITEM_STATUSES.has(item.status)) {
        pendingSubagents.add(item.id);
      } else if (nextTerminal) {
        // Foreground subagents that finish before the parent turn ends are NOT background tasks
        pendingSubagents.delete(item.id);
      }
    }
  };

  const keepRun = (run: RunState) => {
    if (run.id === runId) runSeenInStream = true;
    if (final || run.id !== runId || !TERMINAL_RUN_STATUSES.has(run.status)) return;
    final = run;
    options.onTerminal?.(run);
  };

  const apply = (item: StreamItem) => {
    if (item.kind === 'snapshot') {
      sawSnapshot = true;
      const sortedItems = [...item.projection.turnItems].sort((a, b) => a.ordinal - b.ordinal);
      sortedItems.forEach(turnItem => {
        if (turnItem.runId === runId) runSeenInStream = true;
        keepItem(turnItem);
      });
      item.projection.runs.forEach(keepRun);
      cursor = Math.max(cursor ?? 0, item.snapshotSequence);
    } else if (item.kind === 'event') {
      const event = item.event;
      if (event.type === 'turn-item.updated') {
        if (event.payload.runId === runId) runSeenInStream = true;
        keepItem(event.payload);
      }
      if (event.type === 'run.updated') keepRun(event.payload);
      cursor = Math.max(cursor ?? 0, item.sequence);
    } else if (item.kind === 'synchronized') {
      if (options.abortIfMissingInSnapshot && sawSnapshot && !runSeenInStream && !final) {
        final = { id: runId, status: 'missing', completedAt: null };
        options.onTerminal?.(final);
      }
    }
  };

  const subscribe = () =>
    new Promise<void>((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(new Error('T3 reply observation aborted'));
        return;
      }
      const socket = openT3Socket(origin, token);
      const ignoreLateError = () => {};
      socket.on('error', ignoreLateError);

      let settled = false;
      let missedPongs = 0;
      let pingTimer: NodeJS.Timeout | undefined;
      const stopPing = () => {
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = undefined;
        }
      };

      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        stopPing();
        options.signal?.removeEventListener('abort', onAbort);
        if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
          socket.close();
        }
        if (error) reject(error);
        else resolve();
      };
      const onAbort = () => finish(new Error('T3 reply observation aborted'));
      options.signal?.addEventListener('abort', onAbort, { once: true });

      const remaining = Math.max(1000, deadline - Date.now());
      const timer = setTimeout(() => finish(new Error('T3 reply observation expired')), remaining);

      socket.on('pong', () => {
        missedPongs = 0;
      });
      socket.once('open', () => {
        if (pingIntervalMs > 0) {
          pingTimer = setInterval(() => {
            if (settled || socket.readyState !== WebSocket.OPEN) {
              stopPing();
              return;
            }
            if (missedPongs >= maxMissedPongs) {
              stopPing();
              socket.terminate();
              finish(new Error('T3 reply WebSocket ping timed out'));
              return;
            }
            missedPongs++;
            try {
              socket.ping();
            } catch (err) {
              stopPing();
              finish(err instanceof Error ? err : new Error('T3 reply WebSocket ping failed'));
            }
          }, pingIntervalMs);
          pingTimer.unref?.();
        }
        socket.send(
          JSON.stringify({
            _tag: 'Request',
            id: '1',
            tag: 'orchestration.subscribeThread',
            headers: [],
            payload: {
              threadId,
              afterSequence: cursor,
              acceptBoundedSnapshot: true,
              requestCompletionMarker: true,
            },
          }),
        );
      });
      socket.on('message', frame => {
        try {
          const message = JSON.parse(frame.toString()) as {
            _tag?: string;
            requestId?: string | number;
            values?: StreamItem[];
          };
          if (message._tag === 'Chunk' && String(message.requestId) === '1' && Array.isArray(message.values)) {
            for (const item of message.values) apply(item);
            socket.send(JSON.stringify({ _tag: 'Ack', requestId: '1' }));
            if (final) finish();
          } else if (message._tag === 'Exit' || message._tag === 'Defect') {
            finish(new Error('T3 ended the reply subscription'));
          }
        } catch (error) {
          finish(error instanceof Error ? error : new Error('Invalid T3 reply event'));
        }
      });
      socket.on('error', finish);
      socket.on('close', () => finish(new Error('T3 reply connection closed')));
    });

  let failures = 0;
  try {
    while (!final) {
      const previousCursor = cursor;
      try {
        await subscribe();
      } catch (error) {
        if (options.signal?.aborted) throw error;
        failures = previousCursor === cursor ? failures + 1 : 1;
        if (Date.now() >= deadline || failures >= MAX_CONSECUTIVE_WS_FAILURES) throw error;
        const backoffMs = Math.min(8_000, 250 * Math.pow(2, failures - 1));
        await sleep(backoffMs, undefined, { signal: options.signal }).catch(() => {});
      }
    }
    if (final && final.status === 'completed' && !hasCollectedBody() && !options.signal?.aborted) {
      const fallback = await withT3Socket(origin, token, rpc =>
        rpc<{ turnItems?: TurnItem[]; runs?: RunState[] }>('orchestration.getThreadProjection', { threadId }),
      ).catch(() => null);
      if (fallback && Array.isArray(fallback.turnItems)) {
        const sortedFallback = [...fallback.turnItems].sort((a, b) => a.ordinal - b.ordinal);
        sortedFallback.forEach(keepItem);
      }
    }
  } finally {
    if (final) {
      const messages = [...textByItem.values()].sort((a, b) => a.ordinal - b.ordinal);
      messages.forEach(queueMessage);
    }
    await delivery;
  }

  if (deliveryError) throw deliveryError;
  if (!final) throw new Error('T3 reply observation ended without terminal run state');

  const messages = [...textByItem.values()].sort((a, b) => a.ordinal - b.ordinal);
  return {
    status: final.status,
    completedAt: final.completedAt,
    body: messages
      .map(item => item.text ?? '')
      .filter(text => text.trim())
      .join('\n\n'),
    lastBodyAt: messages.reduce((latest, item) => Math.max(latest, Date.parse(item.updatedAt)), 0),
    backgroundTaskIds: [...pendingSubagents],
    hasSubagents: subagentStateById.size > 0,
  };
}
