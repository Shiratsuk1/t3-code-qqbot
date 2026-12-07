import { readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { QQBot } from '@tencent-connect/qqbot-nodejs';
import { APP_VERSION, isMainModule, isSameOrInsidePath, loadConfig, loadCredentials } from './config.ts';
import { Observer } from './observe.ts';
import { digest, formatQQApiError, safeArtifact, sanitizeOutboundQQText } from './protocol.ts';
import { T3Cli } from './t3-cli.ts';
import type { PersistedRunRecord, ResolvedBinding, ResolvedPluginConfig } from './types.ts';

export const MEDIA_TOOL_DEFINITION = {
  name: 'qqbot_send_media',
  description: '仅当用户明确要求把文件发送到 QQ 或当前 QQ 对话时使用。将绑定工作区内的文档（包括 .docx）、图片、视频或语音作为真正的 QQ 附件上传。用户只要求生成文件、查看路径或提供 T3 链接时，不调用此工具。发送成功后再告知用户。',
  inputSchema: {
    type: 'object',
    required: ['path'],
    additionalProperties: false,
    properties: {
      path: {
        type: 'string',
        description: '绑定工作区内的本地文件路径，可用相对路径或绝对路径。请填写文件路径，不填 T3 链接或 file:// URL。',
      },
      caption: {
        type: 'string',
        description: '随附件发送的可选说明。',
      },
    },
  },
};

export type McpRequest = {
  id?: string | number | null;
  method?: string;
  params?: {
    protocolVersion?: string;
    name?: string;
    arguments?: { path?: string; caption?: string };
  };
};

async function resolveBindingThreadId(config: ResolvedPluginConfig, binding: ResolvedBinding): Promise<string | undefined> {
  // Prefer runtime thread override (created by /new, /use, or /rewind) over static config binding.threadId
  const persisted = await readFile(join(config.stateDir, 'bindings', `${binding.scopeHash}.thread`), 'utf8').catch(
    error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
      throw error;
    },
  );
  if (persisted.trim()) return persisted.trim();
  return binding.threadId;
}

export type MediaPublisher = ((args: { path?: string; caption?: string } | undefined) => Promise<{
  content: { type: 'text'; text: string }[];
}>) & {
  close: () => Promise<void>;
};

export type MediaPublisherDeps = {
  readOnly?: Pick<Observer, 'read' | 'close'>;
  sendMedia?: (payload: {
    localPath: string;
    fileType: 1 | 2 | 3 | 4;
    fileName: string;
    sizeBytes: number;
    target: PersistedRunRecord['reply'];
    content?: string;
  }) => Promise<{ message?: { id?: string } }>;
  cwd?: string;
  logError?: (message: string) => void;
};

export function createMediaPublisher(config: ResolvedPluginConfig, deps: MediaPublisherDeps = {}): MediaPublisher {
  const t3Cli = deps.readOnly ? null : new T3Cli(config.t3);
  const readOnly =
    deps.readOnly ??
    new Observer(
      config.t3.origin,
      () =>
        t3Cli!.issueSession({
          scopes: ['orchestration:read'],
          subject: 'mcp-client',
          ttl: '1h',
          label: 'T3 QQBot media tool',
        }),
      sessionId => t3Cli!.revokeSession(sessionId),
    );
  const logError = deps.logError ?? (message => console.error(message));

  let cachedBotKey = '';
  let cachedBot: QQBot | null = null;

  const publishMedia = async function publishMedia(args: { path?: string; caption?: string } | undefined) {
    if (!args?.path || typeof args.path !== 'string') {
      throw new Error('缺少必填参数 "path"，请提供当前绑定工作区内的本地文件路径。');
    }
    const cwd = await realpath(deps.cwd ?? process.cwd());
    const matchingBindings: { binding: ResolvedBinding; workspace: string }[] = [];
    for (const binding of config.bindings) {
      const workspace = await realpath(binding.workspace).catch(() => null);
      if (workspace && isSameOrInsidePath(cwd, workspace)) {
        matchingBindings.push({ binding, workspace });
      }
    }
    if (matchingBindings.length === 0) {
      throw new Error('qqbot_send_media 仅可在已绑定的 QQ 工作区目录内使用，请确认当前工作目录与配置中的 workspace 一致。');
    }
    // Prefer deepest (most specific) workspace first
    matchingBindings.sort((a, b) => b.workspace.length - a.workspace.length);

    const activeMatches: { route: PersistedRunRecord; workspace: string }[] = [];

    for (const { binding } of matchingBindings) {
      const threadId = await resolveBindingThreadId(config, binding);
      if (!threadId) continue;
      let runId: string | null | undefined;
      try {
        const current = (await readOnly.read(threadId)).thread;
        runId = current.activeRunId;
      } catch {
        // Ignore deleted/unreadable sibling thread and keep scanning
        continue;
      }
      if (!runId) continue;
      const routePath = join(config.stateDir, digest(runId) + '.run.json');
      const rawRoute = await readFile(routePath, 'utf8').catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
        throw error;
      });
      if (!rawRoute) continue;
      let route: PersistedRunRecord;
      try {
        route = JSON.parse(rawRoute) as PersistedRunRecord;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        logError(`[qqbot-publish] 跳过损坏的运行路由文件 ${routePath}: ${detail}`);
        continue;
      }
      if (!route || typeof route !== 'object') {
        logError(`[qqbot-publish] 跳过格式无效的运行路由文件 ${routePath}`);
        continue;
      }
      if (route.thread === threadId && route.runId === runId && route.scopeHash === binding.scopeHash) {
        activeMatches.push({ route, workspace: binding.workspace });
      }
    }

    if (activeMatches.length === 0) {
      throw new Error(
        '当前工作区未找到活跃的 QQ 对话轮次（可能原因：当前任务并非由 QQ 消息触发、对应轮次已结束，或运行路由状态文件缺失/损坏）。',
      );
    }
    if (activeMatches.length > 1) {
      throw new Error(
        '当前工作区同时存在多个活跃的 QQ 会话，无法确定目标对话；请为不同 QQ 会话分别绑定独立工作区。',
      );
    }

    const { route: matchedRoute, workspace: matchedWorkspace } = activeMatches[0];
    // Resolve relative paths from cwd, then strictly jail inside matchedWorkspace
    const targetPath = resolve(cwd, args.path);
    const file = await safeArtifact(matchedWorkspace, targetPath, {
      maxBytes: config.attachments.maxOutboundBytes,
    });

    const sanitizedCaption = typeof args.caption === 'string' ? sanitizeOutboundQQText(args.caption) : undefined;
    const sendPayload = {
      ...file,
      target: matchedRoute.reply,
      ...(sanitizedCaption !== undefined ? { content: sanitizedCaption } : {}),
    };

    let outcome: { message?: { id?: string } };
    try {
      if (deps.sendMedia) {
        outcome = await deps.sendMedia(sendPayload);
      } else {
        const credentials = await loadCredentials(config, process.env, { requireBridgeSecret: false });
        const botKey = `${credentials.appId}\0${credentials.appSecret}`;
        if (!cachedBot || cachedBotKey !== botKey) {
          cachedBot = new QQBot({ appId: credentials.appId, appSecret: credentials.appSecret });
          cachedBotKey = botKey;
        }
        outcome = await cachedBot.sendMedia(sendPayload);
      }
    } catch (error) {
      throw new Error(
        `QQ 媒体发送失败：${formatQQApiError(error)}（请核对 QQ 类型上限：图片 ≤ 30 MiB、语音 ≤ 20 MiB、.mp4 视频与普通文件 ≤ 100 MiB，并检查机器人凭据与网络连通性）`,
        { cause: error },
      );
    }
    if (!outcome.message?.id) {
      throw new Error('QQ 平台未确认媒体消息送达（响应缺少 message.id），请稍后重试或检查机器人发送权限。');
    }
    return { content: [{ type: 'text' as const, text: `File "${file.fileName}" delivered to QQ.` }] };
  };

  return Object.assign(publishMedia, {
    close: () => readOnly.close(),
  });
}

export async function handleMcpRequest(
  request: unknown,
  publishFn: (args: { path?: string; caption?: string } | undefined) => Promise<unknown>,
): Promise<object | null> {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    return {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    };
  }
  const req = request as McpRequest;
  if (req.id === undefined) return null;
  const { id, method, params } = req;

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion === '2024-11-05' ? '2024-11-05' : '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 't3-code-qqbot-media', version: APP_VERSION },
      },
    };
  }
  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: [MEDIA_TOOL_DEFINITION] } };
  }
  if (method === 'tools/call') {
    if (params?.name !== MEDIA_TOOL_DEFINITION.name) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: `Unknown tool: ${String(params?.name ?? '')}` },
      };
    }
    try {
      const result = await publishFn(params?.arguments);
      return { jsonrpc: '2.0', id, result };
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: error instanceof Error ? error.message : 'QQ media delivery failed' }],
        },
      };
    }
  }
  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }
  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: 'Method not found' },
  };
}

export async function runPublishServer(configPath: string): Promise<void> {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let cachedPublisher: MediaPublisher | null = null;
  let terminated = false;
  let closePromise: Promise<void> | null = null;

  const closePublisher = (): Promise<void> => {
    if (!cachedPublisher) return Promise.resolve();
    closePromise ??= cachedPublisher.close().catch(() => {});
    return closePromise;
  };

  const getPublisher = async () => {
    if (terminated) {
      throw new Error('Publish server is shutting down');
    }
    if (!cachedPublisher) {
      const config = await loadConfig(configPath);
      const publisher = createMediaPublisher(config);
      if (terminated) {
        await publisher.close().catch(() => {});
        throw new Error('Publish server is shutting down');
      }
      cachedPublisher = publisher;
    }
    return cachedPublisher;
  };

  const onSignal = (signal: NodeJS.Signals) => {
    terminated = true;
    input.close();
    void closePublisher().finally(() => {
      if (isMainModule(import.meta.url)) {
        process.exit(signal === 'SIGINT' ? 130 : 143);
      }
    });
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    for await (const rawLine of input) {
      const line = rawLine.replace(/^\uFEFF/, '').trim();
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        process.stdout.write(
          JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n',
        );
        continue;
      }
      const response = await handleMcpRequest(parsed, async args => {
        const publisher = await getPublisher();
        return publisher(args);
      });
      if (response) {
        process.stdout.write(JSON.stringify(response) + '\n');
      }
    }
  } finally {
    terminated = true;
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    input.close();
    await closePublisher();
  }
}

if (isMainModule(import.meta.url)) {
  const configPath = process.argv[2] || process.env.T3_QQBOT_CONFIG || resolve('config.json');
  runPublishServer(configPath).catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
