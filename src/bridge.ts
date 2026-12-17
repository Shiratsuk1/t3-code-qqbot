import { timingSafeEqual } from 'node:crypto';
import { appendFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  QQBot,
  StreamContentType,
  StreamInputMode,
  StreamInputState,
  StreamSession,
} from '@tencent-connect/qqbot-nodejs';
import { ApiClient, MessageApi } from '@tencent-connect/qqbot-nodejs/protocol';
import {
  APP_VERSION,
  findBindingForScope,
  isMainModule,
  loadConfig,
  loadCredentials,
  samePath,
  SELF_UPDATE_EXIT_CODE,
} from './config.ts';
import { Observer } from './observe.ts';
import type { ProjectListItem } from './observe.ts';
import {
  AttachmentError,
  copyStagedAttachment,
  digest,
  digestBuffer,
  formatByteSize,
  formatQQApiError,
  isT3NativeImageMime,
  mimeFromExtension,
  safeArtifact,
  sanitizeOutboundQQText,
  saveAttachment,
  T3_MAX_FILE_BYTES,
  T3_MAX_IMAGE_BYTES,
  T3_MAX_TOTAL_IMAGE_BYTES,
} from './protocol.ts';
import type { SavedAttachment } from './protocol.ts';
export { formatQQApiError };
import { migrateLegacyWindowsServiceTask } from './service.ts';
import {
  createSlashCommandHandler,
  extractUnknownSlashCommand,
  parseSlashCommand,
  readActiveThreadOverride,
  writeActiveThreadOverride,
} from './slash-commands.ts';
import type { ThreadListRow } from './slash-commands.ts';
import { T3Cli } from './t3-cli.ts';
import {
  createNativeThread,
  dispatchMessage,
  getThreadProjectionSummary,
  getThreadState,
  readReply,
  rollbackThreadTurns,
  settleNativeThread,
  setThreadModelSelection,
  stopNativeThread,
  TERMINAL_RUN_STATUSES,
} from './t3-ws.ts';
import type { NativeModelSelection, ThreadProjectionSummary } from './t3-ws.ts';
import type {
  Attachment,
  Credentials,
  InboundEvent,
  InboundQuote,
  NativeAttachment,
  PersistedRunRecord,
  ReplyAddress,
  ResolvedBinding,
  ResolvedPluginConfig,
  Target,
  VoiceTranscriptMode,
} from './types.ts';

export type LocalFallbackAttachment = {
  path: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  reason: string;
};

function getReplyFileLinks(text: string): Set<string> {
  const links = new Set<string>();
  sanitizeOutboundQQText(text, { onLocalFileLink: url => links.add(url) });
  return links;
}

export function buildInboundMessageText(
  content: string | undefined,
  attachments: readonly Attachment[],
  uploadedAttachments: readonly Pick<NativeAttachment, 'mimeType'>[] = [],
  localFallbackFiles: readonly LocalFallbackAttachment[] = [],
  quote?: InboundQuote,
  voiceTranscriptMode: VoiceTranscriptMode = 'fallback',
): string {
  const parts: string[] = [];
  if (quote && (quote.text?.trim() || quote.attachmentSummary?.trim())) {
    const qBody = [quote.text?.trim(), quote.attachmentSummary?.trim()].filter(Boolean).join(' ');
    if (qBody) parts.push(`[引用消息] ${qBody}`);
  }

  const trimmed = (content ?? '').trim();
  if (trimmed) parts.push(trimmed);

  const hasUploadedAudio = uploadedAttachments.some(att => att.mimeType.toLowerCase().startsWith('audio/'));
  const includeTranscripts = voiceTranscriptMode === 'always' || !hasUploadedAudio;
  if (includeTranscripts) {
    const transcripts = attachments
      .map(att => att.asr_refer_text?.trim() ?? '')
      .filter(Boolean);
    const hintSuffix = hasUploadedAudio ? '（仅供参考，若支持原生音频请以所附音频原声为准）' : '';
    if (transcripts.length === 1) {
      parts.push(`[语音转写参考${hintSuffix}] ${transcripts[0]}`);
    } else if (transcripts.length > 1) {
      parts.push(transcripts.map((t, idx) => `[语音 ${idx + 1} 转写参考${hintSuffix}] ${t}`).join('\n'));
    }
  }

  if (localFallbackFiles.length > 0) {
    const lines = [
      '[本地已保存附件（超出 T3 原生单件上传上限，请直接使用本地绝对路径读取/处理）]',
      ...localFallbackFiles.map(
        f => `- ${f.fileName} (${formatByteSize(f.sizeBytes)}, ${f.mimeType}): ${f.path}`,
      ),
    ];
    parts.push(lines.join('\n'));
  }

  if (parts.length > 0) return parts.join('\n\n');
  if (hasUploadedAudio) {
    return '[语音消息]';
  }
  return '';
}

export function formatUserFacingBridgeError(
  error: unknown,
  config?: Pick<ResolvedPluginConfig, 't3' | 'attachments'>,
): string {
  if (error instanceof AttachmentError) {
    const nameLabel = error.details.fileName ? `「${error.details.fileName}」` : '';
    switch (error.code) {
      case 'SIZE_EXCEEDED': {
        const actual = error.details.sizeBytes ? `大小为 ${formatByteSize(error.details.sizeBytes)}，` : '';
        const limit = formatByteSize(error.details.maxBytes ?? config?.attachments.maxInboundBytes ?? 0);
        return `附件${nameLabel}${actual}超过当前入站上限（${limit}）。可在 config.json 的 attachments.maxInboundBytes 中调高该上限。`;
      }
      case 'HOST_NOT_ALLOWED': {
        const host = error.details.host || '未知域名';
        if (/private\/loopback/i.test(error.message)) {
          return `附件来源域名「${host}」解析到了本机或私网保留 IP，已被反 SSRF 策略拦截。`;
        }
        return `附件来源域名「${host}」被当前自定义白名单或 HTTPS 策略拒绝，请检查 config.json 中的 attachmentHosts（留空即可放行全部公网 HTTPS 域名）。`;
      }
      case 'DNS_FAILED': {
        const host = error.details.host || '未知域名';
        return `无法解析 QQ 附件${nameLabel}来源域名「${host}」，请检查网络连接或稍后重试。`;
      }
      case 'DOWNLOAD_TIMEOUT': {
        const sec = error.details.timeoutMs ? `${Math.round(error.details.timeoutMs / 1000)} 秒` : '预期时间';
        return `下载 QQ 附件${nameLabel}超时（超过 ${sec}），请检查网络后重新发送。`;
      }
      case 'DOWNLOAD_HTTP':
        return `下载 QQ 附件${nameLabel}失败（HTTP ${error.details.status ?? 0}），文件链接可能已失效，请重新发送。`;
      case 'REDIRECT_REJECTED':
        return `QQ 附件${nameLabel}下载重定向被安全策略拒绝（HTTP ${error.details.status ?? 0}）。`;
      case 'MISSING_URL':
      case 'INVALID_URL':
        return `无法解析 QQ 附件${nameLabel}的下载地址，请重新发送该文件。`;
      default:
        break;
    }
  }

  const raw = error instanceof Error ? error.message : String(error ?? '');
  if (/is not registered in T3 Code/i.test(raw)) {
    return '当前绑定的本地工作区尚未在 T3 Code 中注册，请先在 T3 Code 中打开该项目。';
  }
  if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed|T3 closed the delivery connection|T3 CLI \(/i.test(raw)) {
    const rawOrigin = config?.t3.origin ?? '本地 T3 Code';
    const origin = rawOrigin.replace(/^https?:\/\//i, '');
    return `无法连接本地 T3 Code 服务（${origin}），请确认 T3 Code 正在运行后重试。`;
  }
  if (/T3 MCP tool rejected|T3 native attachment upload HTTP/i.test(raw)) {
    return `T3 Code 拒绝接收本次附件或请求：${raw.slice(0, 180)}`;
  }
  return 'T3 Code 暂时无法处理这条消息，请检查本地 T3 服务与日志。';
}

type ActiveFence = {
  char: '`' | '~';
  len: number;
  openingLine: string;
  closingLine: string;
};

const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;
const DEFAULT_LOG_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_STATE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const STARTUP_RECOVER_WINDOW_MS = 24 * 60 * 60_000;
const DEFAULT_SLOW_TASK_NOTICE_MS = 20_000;
export const UPDATE_RESTART_NOTICE_FILE = 'update-restart-notice.json';
const UPDATE_RESTART_NOTICE_MAX_AGE_MS = 15 * 60_000;

export type PendingUpdateRestartNotice = {
  reply: ReplyAddress;
  mode: 'git' | 'npm-global' | 'standalone';
  fromVersion: string;
  toVersion: string;
  fromCommit?: string;
  toCommit?: string;
  requestedAt: number;
};

function charLen(text: string): number {
  return Array.from(text).length;
}

function advanceFenceState(line: string, current: ActiveFence | null): ActiveFence | null {
  const clean = line.endsWith('\r') ? line.slice(0, -1) : line;
  if (current) {
    const closeMatch = FENCE_CLOSE_RE.exec(clean);
    if (closeMatch && closeMatch[1][0] === current.char && closeMatch[1].length >= current.len) {
      return null;
    }
    return current;
  }
  const openMatch = FENCE_OPEN_RE.exec(clean);
  if (openMatch) {
    const ch = openMatch[1][0] as '`' | '~';
    const info = openMatch[2];
    if (ch === '~' || !info.includes('`')) {
      return {
        char: ch,
        len: openMatch[1].length,
        openingLine: clean,
        closingLine: ch.repeat(openMatch[1].length),
      };
    }
  }
  return null;
}

/**
 * Splits outbound Markdown text into chunks of at most `maxChars` Unicode code points,
 * preferring paragraph/line boundaries and automatically closing & reopening fenced
 * code blocks across chunk boundaries.
 */
export function splitMarkdownChunks(text: string, maxChars: number): string[] {
  if (!text) return [];
  if (maxChars <= 0 || charLen(text) <= maxChars) return [text];

  const lines = text.split('\n');
  const chunks: string[] = [];
  let openFence: ActiveFence | null = null;
  let i = 0;

  while (i < lines.length) {
    const chunkLines: string[] = [];
    const fenceAfterLine: (ActiveFence | null)[] = [];
    let chunkLen = 0;
    let chunkFence: ActiveFence | null = openFence;
    let hasBodyLine = false;
    const chunkStartIdx = i;

    if (openFence) {
      const headerLen = charLen(openFence.openingLine);
      const closeLen = charLen(openFence.closingLine);
      if (headerLen + 1 + 1 + closeLen <= maxChars) {
        chunkLines.push(openFence.openingLine);
        fenceAfterLine.push(openFence);
        chunkLen = headerLen;
      } else {
        chunkFence = null;
        openFence = null;
      }
    }

    while (i < lines.length) {
      const line = lines[i];
      const nextFence = advanceFenceState(line, chunkFence);
      const sepLen = chunkLines.length > 0 ? 1 : 0;
      const lineLen = charLen(line);
      const closeReserve = nextFence ? 1 + charLen(nextFence.closingLine) : 0;

      if (chunkLen + sepLen + lineLen + closeReserve <= maxChars) {
        // Avoid opening a brand-new fence at the very end of a chunk if not even its first body line fits
        if (chunkFence === null && nextFence !== null && hasBodyLine && i + 1 < lines.length) {
          const peekLine = lines[i + 1];
          const peekFence = advanceFenceState(peekLine, nextFence);
          const peekCloseReserve = peekFence ? 1 + charLen(peekFence.closingLine) : 0;
          if (chunkLen + sepLen + lineLen + 1 + charLen(peekLine) + peekCloseReserve > maxChars) {
            break;
          }
        }
        chunkLines.push(line);
        fenceAfterLine.push(nextFence);
        chunkLen += sepLen + lineLen;
        chunkFence = nextFence;
        hasBodyLine = true;
        i++;
        continue;
      }

      if (hasBodyLine) {
        // When splitting outside a code fence, prefer breaking cleanly at a paragraph blank line
        if (chunkFence === null && openFence === null) {
          const minChunkLen = Math.floor(maxChars * 0.3);
          for (let k = chunkLines.length - 1; k > 0; k--) {
            if (chunkLines[k].trim() === '' && fenceAfterLine[k] === null) {
              const candidate = chunkLines.slice(0, k).join('\n');
              if (charLen(candidate) >= minChunkLen) {
                chunkLines.length = k;
                i = chunkStartIdx + k + 1;
                while (i < lines.length && lines[i].trim() === '') i++;
                break;
              }
            }
          }
        }
        if (chunkFence !== null) {
          chunkLines.push(chunkFence.closingLine);
        }
        break;
      }

      // Single line itself exceeds remaining budget -> split by Unicode code points
      const prefixLen = chunkLines.length > 0 ? chunkLen + 1 : 0;
      const suffixLen = nextFence ? 1 + charLen(nextFence.closingLine) : 0;
      let budget = maxChars - prefixLen - suffixLen;
      if (budget <= 0) {
        chunkLines.length = 0;
        fenceAfterLine.length = 0;
        chunkLen = 0;
        chunkFence = null;
        openFence = null;
        budget = maxChars;
      }
      const lineChars = Array.from(line);
      const take = lineChars.slice(0, budget).join('');
      const rest = lineChars.slice(budget).join('');
      chunkLines.push(take);
      lines[i] = rest;
      chunkFence = nextFence;
      if (chunkFence !== null) {
        chunkLines.push(chunkFence.closingLine);
      }
      break;
    }

    openFence = chunkFence;
    const chunk = chunkLines.join('\n');
    if (chunk) chunks.push(chunk);
  }

  return chunks;
}

function sanitizeOutboundWithFallback(
  text: string,
  options?: { streaming?: boolean; stripAllMarkdownLinks?: boolean },
): string {
  const sanitized = sanitizeOutboundQQText(text, options);
  if (!sanitized.trim() && text.trim()) {
    return '「内部链接」';
  }
  return sanitized;
}

function stripMarkdownFormatting(text: string): string {
  const noLinks = sanitizeOutboundQQText(text, { stripAllMarkdownLinks: true });
  return noLinks
    .replace(/^[ ]{0,3}(?:`{3,}|~{3,})[^\n]*$/gm, '')
    .replace(/^[ ]{0,3}#{1,6}[ \t]+/gm, '')
    .replace(/^[ ]{0,3}>[ \t]?/gm, '')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/~~([^~\n]+)~~/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function isExpiredPassiveReplyError(error: unknown): boolean {
  const formatted = formatQQApiError(error);
  return /40034005|40054005|304023|msg_id.*(?:expired|invalid)|passive.*(?:expired|timeout)|已过期/i.test(
    formatted,
  );
}

export function rotateLogFileIfNeeded(logPath: string, maxBytes = DEFAULT_LOG_MAX_BYTES): boolean {
  try {
    const info = statSync(logPath);
    if (info.size < maxBytes) return false;
    try {
      unlinkSync(`${logPath}.2`);
    } catch {
      // ignore ENOENT
    }
    try {
      renameSync(`${logPath}.1`, `${logPath}.2`);
    } catch {
      // ignore ENOENT
    }
    renameSync(logPath, `${logPath}.1`);
    return true;
  } catch {
    return false;
  }
}

export async function cleanupStaleStateFiles(
  stateDir: string,
  maxAgeMs = DEFAULT_STATE_MAX_AGE_MS,
): Promise<number> {
  let removed = 0;
  const now = Date.now();
  let entries: string[];
  try {
    entries = await readdir(stateDir);
  } catch {
    return 0;
  }
  for (const name of entries) {
    if (!name.endsWith('.received') && !name.endsWith('.delivered') && !name.endsWith('.run.json')) {
      continue;
    }
    const filePath = join(stateDir, name);
    try {
      const info = await stat(filePath);
      if (info.isFile() && now - info.mtimeMs > maxAgeMs) {
        await unlink(filePath);
        removed++;
      }
    } catch {
      // ignore races or transient errors
    }
  }
  return removed;
}

function isT3AttachmentValidationRejection(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return (
    /t3_attachment_prepare_upload/i.test(msg) && /Invalid parameters|-32602|rejected/i.test(msg)
  ) || /T3 native attachment upload HTTP (400|413|415|422)/i.test(msg);
}

function resolveAttachmentMime(filePath: string, rawContentType?: string): string {
  const fromExt = mimeFromExtension(filePath);
  if (fromExt !== 'application/octet-stream') return fromExt;
  const candidate = rawContentType?.split(';')[0].trim().toLowerCase() ?? '';
  if (/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(candidate) && candidate !== 'application/octet-stream') {
    return candidate;
  }
  return fromExt;
}

type StreamSessionInternal = {
  pendingText: string;
  streamMsgId?: string;
  index: number;
  msgSeq: number | null;
  eventId: string;
  flushPromise?: Promise<unknown> | null;
};

class ReplyStreamApi extends MessageApi {
  readonly key: string;
  readonly runId: string;
  readonly itemId: string;
  readonly logTiming: (stage: string, key: string, runId: string, ...details: (string | number)[]) => void;
  readonly sendOverride?: MessageApi['sendC2CStreamMessage'];
  hasLiveBubble = false;
  streamMsgId?: string;
  lastMsgSeq?: number;
  lastIndex?: number;
  lastError?: unknown;

  constructor(
    client: ApiClient,
    tokens: any,
    key: string,
    runId: string,
    itemId: string,
    logTiming: (stage: string, key: string, runId: string, ...details: (string | number)[]) => void,
    sendOverride?: MessageApi['sendC2CStreamMessage'],
  ) {
    super(client, tokens, { markdownSupport: false });
    this.key = key;
    this.runId = runId;
    this.itemId = itemId;
    this.logTiming = logTiming;
    this.sendOverride = sendOverride;
  }

  override async sendC2CStreamMessage(...args: Parameters<MessageApi['sendC2CStreamMessage']>) {
    const started = Date.now();
    const frame = args[2];
    this.lastMsgSeq = frame.msg_seq;
    this.lastIndex = frame.index;
    if (frame.index === 0) this.logTiming('first_frame_send', this.key, this.runId, this.itemId);
    let response: Awaited<ReturnType<MessageApi['sendC2CStreamMessage']>>;
    try {
      response = this.sendOverride
        ? await this.sendOverride(...args)
        : await super.sendC2CStreamMessage(...args);
      this.lastError = undefined;
    } catch (error) {
      this.lastError = error;
      throw error;
    }
    if (response?.id) {
      this.hasLiveBubble = true;
      this.streamMsgId ??= response.id;
      if (frame.index === 0) {
        this.logTiming('first_frame_ack', this.key, this.runId, this.itemId, Array.from(frame.content_raw).length);
      }
      if (frame.input_state === StreamInputState.DONE) {
        this.logTiming('final_frame_ack', this.key, this.runId, this.itemId, Array.from(frame.content_raw).length);
      }
    }
    if (frame.input_state === StreamInputState.DONE || frame.index === 0) {
      console.info(
        'QQ stream frame confirmed',
        frame.input_state === StreamInputState.DONE ? 'done' : 'first',
        'chars',
        Array.from(frame.content_raw).length,
        'ms',
        Date.now() - started,
      );
    }
    return response;
  }
}

export type BridgeRuntime = {
  server: Server | null;
  close: () => Promise<void>;
  observeRun: (
    key: string,
    reply: ReplyAddress,
    threadId: string,
    runId: string,
    sequence?: number,
    live?: boolean,
  ) => Promise<void>;
};

export function startTypingKeepalive(
  reply: ReplyAddress,
  sendTyping: (target: ReplyAddress, durationSec: number) => Promise<unknown>,
  options: { durationSec?: number; intervalMs?: number; signal?: AbortSignal } = {},
): () => void {
  if (reply.scope !== 'c2c') return () => {};
  const durationSec = options.durationSec ?? 60;
  const intervalMs = options.intervalMs ?? 50_000;
  let stopped = false;

  const fire = () => {
    if (stopped || options.signal?.aborted) return;
    void sendTyping(reply, durationSec).catch(() => {});
  };

  fire();
  const timer = setInterval(fire, intervalMs);
  timer.unref?.();

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    options.signal?.removeEventListener('abort', stop);
  };
  options.signal?.addEventListener('abort', stop, { once: true });
  return stop;
}

export async function createBridgeRuntime(
  config: ResolvedPluginConfig,
  credentials: Credentials,
  options: {
    listen?: boolean;
    attachFileLogger?: boolean;
    autoRecoverOnStartup?: boolean;
    sendUpdateNoticeOnStartup?: boolean;
    slowTaskNoticeMs?: number;
    logMaxBytes?: number;
    stateMaxAgeMs?: number;
    onAccepted?: (event: InboundEvent, target: Target, binding: ResolvedBinding, scope: string) => Promise<void>;
    checkT3Health?: () => Promise<boolean>;
    onRestartRequested?: () => void;
    sendText?: (reply: ReplyAddress, text: string) => Promise<{ id?: string }>;
    sendMedia?: (payload: {
      localPath: string;
      fileType: 1 | 2 | 3 | 4;
      fileName: string;
      sizeBytes: number;
      target: ReplyAddress;
      content?: string;
    }) => Promise<{ message?: { id?: string } }>;
    sendC2CStreamMessage?: MessageApi['sendC2CStreamMessage'];
    readReplyImpl?: typeof readReply;
    dispatchMessageImpl?: typeof dispatchMessage;
    getThreadProjectionImpl?: typeof getThreadProjectionSummary;
    settleThreadImpl?: typeof settleNativeThread;
    observerImpl?: Observer;
    withReadSession?: <T>(fn: (token: string) => Promise<T>) => Promise<T>;
  } = {},
): Promise<BridgeRuntime> {
  const root = resolve(config.stateDir);
  await mkdir(root, { recursive: true });
  await mkdir(join(root, 'bindings'), { recursive: true });

  const originalConsole: Partial<Record<'info' | 'warn' | 'error', (...args: unknown[]) => void>> = {};
  if (options.attachFileLogger !== false) {
    const logPath = join(root, 'bridge.log');
    const logMaxBytes = options.logMaxBytes ?? DEFAULT_LOG_MAX_BYTES;
    let writesSinceRotateCheck = 0;
    rotateLogFileIfNeeded(logPath, logMaxBytes);
    for (const level of ['info', 'warn', 'error'] as const) {
      const original = console[level].bind(console);
      originalConsole[level] = console[level];
      console[level] = (...parts: unknown[]) => {
        try {
          if (++writesSinceRotateCheck >= 50) {
            writesSinceRotateCheck = 0;
            rotateLogFileIfNeeded(logPath, logMaxBytes);
          }
          appendFileSync(
            logPath,
            `${new Date().toISOString()} [${level.toUpperCase()}] ${parts.map(String).join(' ')}\n`,
            { mode: 0o600 },
          );
        } catch {
          // Ignore transient file logging errors
        }
        original(...parts);
      };
    }
  }

  const shutdownController = new AbortController();
  const bridgeStartedAt = Date.now();
  const qq = new QQBot({ appId: credentials.appId, appSecret: credentials.appSecret });
  const sendText = options.sendText ?? ((target: ReplyAddress, text: string) => qq.sendText(target, text));
  const sendMedia =
    options.sendMedia ??
    ((payload: {
      localPath: string;
      fileType: 1 | 2 | 3 | 4;
      fileName: string;
      sizeBytes: number;
      target: ReplyAddress;
      content?: string;
    }) => qq.sendMedia(payload));
  const readReplyFn = options.readReplyImpl ?? readReply;
  const dispatchMessageFn = options.dispatchMessageImpl ?? dispatchMessage;
  const getThreadProjectionFn = options.getThreadProjectionImpl ?? getThreadProjectionSummary;
  const settleThreadFn = options.settleThreadImpl ?? settleNativeThread;
  const slowTaskNoticeMs = options.slowTaskNoticeMs ?? DEFAULT_SLOW_TASK_NOTICE_MS;
  const streamClient = new ApiClient({ defaultTimeoutMs: 10_000 });
  const sharedTokenManager = (qq as unknown as { tokenManager: unknown }).tokenManager;
  const t3Cli = new T3Cli(config.t3);
  const observer =
    options.observerImpl ??
    new Observer(
      config.t3.origin,
      () =>
        t3Cli.issueSession({
          scopes: ['orchestration:read', 'orchestration:operate'],
          subject: 'mcp-client',
          ttl: '1h',
          label: 'T3 QQBot observer',
        }),
      sessionId => t3Cli.revokeSession(sessionId),
    );

  const expectedAuthDigest = digestBuffer(`Bearer ${credentials.bridgeSecret}`);
  const threadLocks = new Map<string, Promise<string>>();
  const recentThreadsCache = new Map<string, ThreadListRow[]>();
  const recentTasksCache = new Map<string, string[]>();
  const scopeDispatchQueues = new Map<string, Promise<void>>();
  const activeRunsByThread = new Map<string, number>();
  const activeObservedRuns = new Map<string, Promise<void>>();
  const timing = (stage: string, key: string, runId: string, ...details: (string | number)[]) =>
    console.info('QQ_T3_TIMING', stage, key, runId, Date.now(), ...details);

  const fetchThreadProjection = (threadId: string): Promise<ThreadProjectionSummary> =>
    options.withReadSession
      ? options.withReadSession(token => getThreadProjectionFn(config.t3.origin, token, threadId))
      : t3Cli.withSession(
          { scopes: ['orchestration:read'], ttl: '2m', label: 'T3 QQBot inspect thread' },
          token => getThreadProjectionFn(config.t3.origin, token, threadId),
        );

  const withReplyReadSession =
    options.withReadSession ??
    (<T>(fn: (token: string) => Promise<T>) =>
      t3Cli.withSession({ scopes: ['orchestration:read'], ttl: '45m', label: 'T3 QQBot reply' }, fn));

  const hasRunReceipt = (runId: string) =>
    readFile(join(root, digest(runId) + '.delivered')).then(
      () => true,
      error => ((error as NodeJS.ErrnoException).code === 'ENOENT' ? false : Promise.reject(error)),
    );

  function enqueueScopeDispatch<T>(scopeHash: string, fn: () => Promise<T>): Promise<T> {
    const prev = scopeDispatchQueues.get(scopeHash) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    scopeDispatchQueues.set(scopeHash, tail);
    void tail.finally(() => {
      if (scopeDispatchQueues.get(scopeHash) === tail) {
        scopeDispatchQueues.delete(scopeHash);
      }
    });
    return run;
  }

  async function resolveThreadForBinding(binding: ResolvedBinding, scope: string): Promise<string> {
    // Prefer runtime thread override created by /new, /use, or /rewind
    const override = await readActiveThreadOverride(root, binding.scopeHash);
    if (override) return override;
    if (binding.threadId) return binding.threadId;
    const existingLock = threadLocks.get(binding.scopeHash);
    if (existingLock) return existingLock;

    const promise = (async () => {
      const persisted = await readActiveThreadOverride(root, binding.scopeHash);
      if (persisted) return persisted;

      const { projects } = await observer.call<{ projects: ProjectListItem[] }>('t3_project_list', { limit: 100 });
      const project = projects.find(row => samePath(row.workspaceRoot, binding.workspace));
      if (!project) {
        throw new Error(
          `Workspace "${binding.workspace}" is not registered in T3 Code. Open or add it as a T3 project first.`,
        );
      }
      let modelSelection: NativeModelSelection | undefined = binding.modelSelection?.model
        ? {
            ...(binding.modelSelection.provider ? { instanceId: binding.modelSelection.provider } : {}),
            model: binding.modelSelection.model,
          }
        : undefined;
      if (!modelSelection) {
        const caps = await observer.call<{
          providers: { providerInstanceId: string; canRunChildTask?: boolean; models: { id: string }[] }[];
        }>('orchestrator_capabilities', {});
        const firstProv = caps.providers.find(p => p.models.length > 0) ?? caps.providers[0];
        const firstModel = firstProv?.models[0]?.id;
        if (!firstProv || !firstModel) {
          throw new Error('T3 Code has no enabled provider model available to auto-create a thread');
        }
        modelSelection = { instanceId: firstProv.providerInstanceId, model: firstModel };
      }
      const created = await t3Cli.withSession(
        { scopes: ['orchestration:read', 'orchestration:operate'], ttl: '2m', label: 'T3 QQBot auto thread' },
        token =>
          createNativeThread(config.t3.origin, token, {
            projectId: project.id,
            title: `QQ ${scope.startsWith('group:') ? 'Group' : 'Chat'} ${binding.scopeHash.slice(0, 8)}`,
            modelSelection,
            runtimeMode: 'full-access',
            interactionMode: 'default',
          }),
      );
      if (!created?.threadId) throw new Error('T3 did not return threadId when auto-creating a thread');
      await writeActiveThreadOverride(root, binding.scopeHash, created.threadId);
      console.info('Auto-created T3 thread for scope', `sha256:${binding.scopeHash.slice(0, 12)}`, created.threadId);
      return created.threadId;
    })();

    threadLocks.set(binding.scopeHash, promise);
    void promise.finally(() => {
      if (threadLocks.get(binding.scopeHash) === promise) {
        threadLocks.delete(binding.scopeHash);
      }
    });
    return promise;
  }

  async function sendChunkedReply(reply: ReplyAddress, text: string): Promise<void> {
    const sanitized = sanitizeOutboundWithFallback(text);
    const chunks = splitMarkdownChunks(sanitized, config.bridge.maxMessageChars);
    for (const chunk of chunks) {
      await sendText(reply, chunk);
    }
  }

  async function sendNoticeSafe(reply: ReplyAddress, text: string, contextLabel: string, key: string): Promise<void> {
    try {
      await sendChunkedReply(reply, text);
    } catch (error) {
      console.warn(`QQ notice delivery failed (${contextLabel})`, key, formatQQApiError(error));
    }
  }

  const runSlashForReply = (reply: ReplyAddress) =>
    createSlashCommandHandler({
      config,
      observer,
      stateDir: root,
      recentThreadsCache,
      recentTasksCache,
      sendReply: text => sendChunkedReply(reply, text),
      sendFile: async (filePath, fileName, caption) => {
        const info = await stat(filePath);
        const outcome = await sendMedia({
          localPath: filePath,
          fileType: 4,
          fileName,
          sizeBytes: info.size,
          target: reply,
          ...(caption ? { content: sanitizeOutboundWithFallback(caption) } : {}),
        });
        if (!outcome?.message?.id) {
          throw new Error('QQ 平台未确认日志文件送达（响应缺少 message.id）');
        }
      },
      getRuntimeDiagnostics: activeThreadId => ({
        uptimeSec: Math.floor((Date.now() - bridgeStartedAt) / 1000),
        activeRunsForThread: activeThreadId ? (activeRunsByThread.get(activeThreadId) ?? 0) : 0,
        activeObservedCount: activeObservedRuns.size,
        activeObservedRunIds: [...activeObservedRuns.keys()],
      }),
      resolveActiveThread: (binding, scope) => resolveThreadForBinding(binding, scope),
      setActiveThreadOverride: async (binding, nextThreadId) => {
        threadLocks.delete(binding.scopeHash);
        await writeActiveThreadOverride(root, binding.scopeHash, nextThreadId);
      },
      getThreadConfig: threadId =>
        t3Cli.withSession(
          { scopes: ['orchestration:read'], ttl: '2m', label: 'T3 QQBot read thread' },
          token => getThreadState(config.t3.origin, token, threadId),
        ),
      setThreadModel: (threadId, modelSelection) =>
        t3Cli.withSession(
          { scopes: ['orchestration:read', 'orchestration:operate'], ttl: '2m', label: 'T3 QQBot set model' },
          token => setThreadModelSelection(config.t3.origin, token, threadId, modelSelection),
        ),
      createThread: input =>
        t3Cli.withSession(
          { scopes: ['orchestration:read', 'orchestration:operate'], ttl: '2m', label: 'T3 QQBot create thread' },
          token =>
            createNativeThread(config.t3.origin, token, {
              ...input,
              runtimeMode: 'full-access',
              interactionMode: 'default',
            }),
        ),
      stopThread: (threadId, options) =>
        t3Cli.withSession(
          { scopes: ['orchestration:read', 'orchestration:operate'], ttl: '2m', label: 'T3 QQBot stop thread' },
          token => stopNativeThread(config.t3.origin, token, threadId, options),
        ),
      rollbackTurns: (threadId, turns, restoreFiles) =>
        t3Cli.withSession(
          { scopes: ['orchestration:read', 'orchestration:operate'], ttl: '2m', label: 'T3 QQBot rollback' },
          token => rollbackThreadTurns(config.t3.origin, token, threadId, { turns, restoreFiles }),
        ),
      onBeforeUpdateRestart: async info => {
        const pending: PendingUpdateRestartNotice = {
          reply,
          ...info,
          requestedAt: Date.now(),
        };
        await writeFile(join(root, UPDATE_RESTART_NOTICE_FILE), JSON.stringify(pending), { mode: 0o600 }).catch(
          error => {
            console.warn(
              'Failed to persist post-update restart notice marker',
              error instanceof Error ? error.message : String(error),
            );
          },
        );
      },
      triggerGracefulRestart: () => {
        console.info('Triggering graceful restart after /update...');
        if (options.onRestartRequested) {
          options.onRestartRequested();
        } else {
          process.exit(SELF_UPDATE_EXIT_CODE);
        }
      },
    });

  function delegatedReplies(projection: ThreadProjectionSummary, runId: string) {
    const replies = new Set<string>();
    for (const message of projection.messages ?? []) {
      if (message.runId && message.runId !== runId && message.delegatedCompletion?.parentRunId === runId) {
        replies.add(message.runId);
      }
    }
    const taskIds = new Set(projection.subagents?.filter(task => task.runId === runId).map(task => task.id));
    if (!taskIds.size) return replies;

    // T3 can omit the internal wake message from the public message list and expose it as a notification.
    const wakeRunsByItem = new Map(
      projection.runs
        .filter(run => run.id !== runId && run.userMessageId)
        .map(run => [`turn-item:message:${encodeURIComponent(run.userMessageId!)}`, run.id]),
    );
    for (const item of projection.turnItems) {
      if (item.type !== 'notification' || item.source?.kind !== 'delegated_task' || !item.id) continue;
      const wakeRunId = wakeRunsByItem.get(item.id);
      if (wakeRunId && wakeRunId === item.runId && item.source.taskIds?.some(taskId => taskIds.has(taskId))) {
        replies.add(wakeRunId);
      }
    }
    return replies;
  }

  function hasPendingDelegatedReplies(projection: ThreadProjectionSummary, runId: string) {
    return projection.subagents?.some(task =>
      task.runId === runId &&
      task.origin === 'app_owned' &&
      (!task.completionDelivery
        ? !TERMINAL_RUN_STATUSES.has(task.status)
        : ['pending', 'claimed'].includes(task.completionDelivery.state)),
    ) ?? false;
  }

  async function relayDelegatedReplies(
    key: string,
    reply: ReplyAddress,
    threadId: string,
    runId: string,
    live: boolean,
  ): Promise<void> {
    const deadline = Date.now() + 40 * 60_000;
    const handled = new Set<string>();
    await withReplyReadSession(async token => {
      while (!shutdownController.signal.aborted && Date.now() < deadline) {
        let projection: ThreadProjectionSummary;
        try {
          projection = await getThreadProjectionFn(config.t3.origin, token, threadId);
        } catch (error) {
          console.warn('T3 delegated reply projection retry', runId, error instanceof Error ? error.message : String(error));
          await sleep(1000, undefined, { signal: shutdownController.signal }).catch(() => {});
          continue;
        }
        let observedReply = false;
        for (const followUpRunId of delegatedReplies(projection, runId)) {
          if (handled.has(followUpRunId)) continue;
          handled.add(followUpRunId);
          if (await hasRunReceipt(followUpRunId)) continue;
          console.info('Observing T3 delegated completion reply', runId, followUpRunId);
          await observeRunInternal(key, reply, threadId, followUpRunId, undefined, live, undefined, undefined, true);
          observedReply = true;
        }
        // Refresh after sending a reply. T3 may have started another completion generation in the meantime.
        if (observedReply) continue;
        if (!hasPendingDelegatedReplies(projection, runId)) return;
        await sleep(1000, undefined, { signal: shutdownController.signal }).catch(() => {});
      }
      throw new Error('T3 delegated reply observation ended before completion');
    });
  }

  async function observeRunInternal(
    key: string,
    reply: ReplyAddress,
    threadId: string,
    runId: string,
    sequence?: number,
    live = true,
    emptyCompletedNotice?: string,
    steerWhenReadyRunId?: string,
    delegatedReply = false,
  ): Promise<{ promotedToRunId?: string }> {
    const existingObservation = activeObservedRuns.get(runId);
    if (existingObservation) {
      console.info('Skipping duplicate concurrent observation for run', runId);
      await existingObservation.catch(() => {});
      return {};
    }

    let promotedToRunId: string | undefined;
    let finished = false;
    const runPromise = (async () => {
      if (live) {
        activeRunsByThread.set(threadId, (activeRunsByThread.get(threadId) ?? 0) + 1);
      }

      const maxChars = config.bridge.maxMessageChars;
      const streams = new Map<
        string,
        {
          session: StreamSession;
          api: ReplyStreamApi;
          failedBeforeLive: boolean;
          finishing: boolean;
          lastQueued: string;
          loggedErrorKeys: Set<string>;
        }
      >();
      const observedItems = new Set<string>();
      let slowNoticeTimer: NodeJS.Timeout | undefined;
      let slowNoticeSent = false;

      const clearSlowNoticeTimer = () => {
        if (slowNoticeTimer) {
          clearTimeout(slowNoticeTimer);
          slowNoticeTimer = undefined;
        }
      };

    const sendPlainWithRecoveryFallback = async (content: string): Promise<{ id?: string }> => {
      try {
        return await sendText(reply, content);
      } catch (error) {
        if ((!live || delegatedReply) && isExpiredPassiveReplyError(error)) {
          if (config.bridge.proactiveBackgroundReports) {
            console.warn('QQ 被动回复 msg_id 已过期，自动降级为主动推送', key, runId);
            const proactiveTarget = { scope: reply.scope, targetId: reply.targetId } as unknown as ReplyAddress;
            return await sendText(proactiveTarget, content);
          }
          console.warn(
            'QQ 被动回复 msg_id 已过期，且未开启 proactiveBackgroundReports，无法自动降级为主动推送',
            key,
            runId,
            formatQQApiError(error),
          );
        }
        throw error;
      }
    };

    const sendNoticeWithRecoveryFallback = async (text: string, contextLabel: string): Promise<void> => {
      const sanitized = sanitizeOutboundWithFallback(text);
      const chunks = splitMarkdownChunks(sanitized, maxChars);
      for (const chunk of chunks) {
        try {
          await sendPlainWithRecoveryFallback(chunk);
        } catch (error) {
          console.warn(`QQ notice delivery failed (${contextLabel})`, key, formatQQApiError(error));
        }
      }
    };

    const createStreamEntry = (itemId: string) => {
      const api = new ReplyStreamApi(
        streamClient,
        sharedTokenManager,
        key,
        runId,
        itemId,
        timing,
        options.sendC2CStreamMessage,
      );
      const session = new StreamSession(api, {
        openid: reply.targetId,
        msgId: reply.msgId,
        creds: { appId: credentials.appId, clientSecret: credentials.appSecret },
        logger: {
          info: () => {},
          error: (message: string, ...args: unknown[]) => {
            const current = streams.get(itemId);
            const extra = args.length > 0 ? ' ' + args.map(arg => formatQQApiError(arg)).join(' ') : '';
            const apiDetail = current?.api.lastError ? ` (${formatQQApiError(current.api.lastError)})` : '';
            const detail = `${message}${extra}${apiDetail}`.trim();
            if (current && !current.finishing && !current.api.hasLiveBubble) {
              current.failedBeforeLive = true;
              current.session.cancel();
              console.warn(
                'QQ streaming unavailable before first frame, falling back to normal text',
                key,
                runId,
                detail,
              );
              return;
            }
            if (current) {
              const dedupKey = `${current.finishing ? 'finishing' : 'live'}:${detail}`;
              if (current.loggedErrorKeys.has(dedupKey) || current.loggedErrorKeys.size >= 32) return;
              current.loggedErrorKeys.add(dedupKey);
            }
            console.warn('QQ stream error', key, runId, detail);
          },
        },
      });
      const entry = {
        session,
        api,
        failedBeforeLive: false,
        finishing: false,
        lastQueued: '',
        loggedErrorKeys: new Set<string>(),
      };
      streams.set(itemId, entry);
      return entry;
    };

    const markFirstText = (item: { id: string; text: string; updatedAt: string }) => {
      clearSlowNoticeTimer();
      if (!live || observedItems.has(item.id)) return;
      observedItems.add(item.id);
      timing('first_text', key, runId, item.id, Date.parse(item.updatedAt), Array.from(item.text).length);
    };

    const updateStream = (item: { id: string; text: string; updatedAt: string }) => {
      markFirstText(item);
      if (reply.scope !== 'c2c' || !live || !config.bridge.enableStreaming) return;
      let stream = streams.get(item.id);
      if (!stream) {
        stream = createStreamEntry(item.id);
      }
      if (!stream.failedBeforeLive) {
        const sanitized = sanitizeOutboundQQText(item.text, { streaming: true });
        const sanitizedChars = Array.from(sanitized);
        let clipped: string;
        if (sanitizedChars.length > maxChars) {
          const overflowNotice = '\n\n…（内容较长，继续生成中）';
          const noticeLen = Array.from(overflowNotice).length;
          if (maxChars > noticeLen) {
            clipped = sanitizedChars.slice(0, maxChars - noticeLen).join('') + overflowNotice;
          } else {
            clipped = sanitizedChars.slice(0, maxChars).join('');
          }
        } else {
          clipped = sanitized;
        }
        if (clipped && clipped !== stream.lastQueued) {
          stream.lastQueued = clipped;
          void stream.session.update(clipped).catch(() => {});
        }
      }
    };

    const sendRecoveryDoneFrame = async (
      stream: { session: StreamSession; api: ReplyStreamApi },
      internal: StreamSessionInternal,
      candidateText: string,
    ): Promise<{ id?: string } | undefined> => {
      const streamMsgId = internal.streamMsgId ?? stream.api.streamMsgId;
      const msgSeq = internal.msgSeq ?? stream.api.lastMsgSeq;
      if (!streamMsgId || msgSeq === null || msgSeq === undefined) return undefined;
      const recoveryIndex =
        typeof internal.index === 'number' ? internal.index++ : (stream.api.lastIndex ?? 0) + 1;
      return await stream.api.sendC2CStreamMessage(
        { appId: credentials.appId, clientSecret: credentials.appSecret },
        reply.targetId,
        {
          input_mode: StreamInputMode.REPLACE,
          input_state: StreamInputState.DONE,
          content_type: StreamContentType.MARKDOWN,
          content_raw: candidateText,
          event_id: internal.eventId ?? reply.msgId,
          msg_id: reply.msgId,
          msg_seq: msgSeq,
          index: recoveryIndex,
          stream_msg_id: streamMsgId,
        },
      );
    };

    const sendReplyFiles = async (text: string) => {
      const links = getReplyFileLinks(text);
      if (!links.size) return;
      const binding = findBindingForScope(config, `${reply.scope}:${reply.targetId}`);
      if (!binding) return;
      for (const link of links) {
        let file: Awaited<ReturnType<typeof safeArtifact>>;
        try {
          file = await safeArtifact(binding.workspace, fileURLToPath(link), {
            maxBytes: config.attachments.maxOutboundBytes,
          });
        } catch (error) {
          console.warn('QQ reply attachment skipped', key, runId, error instanceof AttachmentError ? error.code : 'invalid-path');
          await sendNoticeWithRecoveryFallback('有文件未能发送。请确认文件已生成、位于绑定工作区内且大小符合 QQ 限制。', 'reply-attachment-invalid');
          continue;
        }
        const receipt = join(root, digest(`${runId}\0media\0${file.localPath}`) + '.delivered');
        if (await readFile(receipt).then(() => true, error => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
          throw error;
        })) continue;

        let outcome: Awaited<ReturnType<typeof sendMedia>>;
        try {
          outcome = await sendMedia({ ...file, target: reply });
        } catch (error) {
          if ((!live || delegatedReply) && config.bridge.proactiveBackgroundReports && isExpiredPassiveReplyError(error)) {
            const target = { scope: reply.scope, targetId: reply.targetId } as ReplyAddress;
            outcome = await sendMedia({ ...file, target });
          } else {
            await sendNoticeWithRecoveryFallback(`QQ 未能发送文件「${file.fileName}」。`, 'reply-attachment-upload');
            throw error;
          }
        }
        if (!outcome.message?.id) throw new Error('QQ did not confirm the file reply');
        await writeFile(receipt, outcome.message.id, { mode: 0o600 });
      }
    };

    const sendMessage = async (item: { id: string; text: string; updatedAt: string }) => {
      markFirstText(item);
      if (live) timing('text_completed', key, runId, item.id, Date.parse(item.updatedAt));
      const sanitizedText = sanitizeOutboundWithFallback(item.text);
      const chunks = splitMarkdownChunks(sanitizedText, maxChars);
      const sendStarted = Date.now();
      let sentCount = 0;
      const stream = streams.get(item.id);

      for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
        const receipt = join(root, digest(`${runId}\0${item.id}\0${chunkIndex}`) + '.delivered');
        const alreadySent = await readFile(receipt).then(
          () => true,
          error => {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
            throw error;
          },
        );
        if (alreadySent) continue;

        const content = chunks[chunkIndex];
        let sent: { id?: string } | undefined;
        if (chunkIndex === 0 && stream && !stream.failedBeforeLive) {
          const internal = stream.session as unknown as StreamSessionInternal;
          // If the initial frame (index=0) is still in flight, wait for it while `finishing` is false
          // so an initial-frame failure marks `failedBeforeLive` cleanly instead of firing a doomed index=1 DONE frame.
          if (!stream.api.hasLiveBubble && internal.flushPromise) {
            await internal.flushPromise.catch(() => {});
          }
          if (!stream.failedBeforeLive) {
            stream.finishing = true;
            try {
              if (stream.lastQueued !== content) {
                stream.lastQueued = content;
                // Set pendingText without triggering an unnecessary duplicate GENERATING frame when possible
                internal.pendingText = content;
              }
              sent = await stream.session.complete();
            } catch (error) {
              console.warn('QQ stream completion failed', key, runId, formatQQApiError(error));
              if (stream.api.hasLiveBubble) {
                // Recovery 1: strip all Markdown links (fixes QQ unwhitelisted URL rejection)
                const strippedLinks = sanitizeOutboundQQText(content, { stripAllMarkdownLinks: true });
                if (strippedLinks && strippedLinks !== content) {
                  try {
                    const recovered = await sendRecoveryDoneFrame(stream, internal, strippedLinks);
                    if (recovered?.id) {
                      sent = recovered;
                      console.info(
                        'QQ stream recovery DONE frame succeeded with stripped Markdown links',
                        key,
                        runId,
                      );
                    }
                  } catch (recoveryError) {
                    console.warn(
                      'QQ stream recovery DONE frame failed, trying plain fallback',
                      key,
                      runId,
                      formatQQApiError(recoveryError),
                    );
                  }
                }
                // Recovery 2: strip Markdown formatting to plain text inside existing live bubble
                if (!sent?.id) {
                  const plainCandidate = stripMarkdownFormatting(content);
                  if (plainCandidate && plainCandidate !== content && plainCandidate !== strippedLinks) {
                    try {
                      const recovered = await sendRecoveryDoneFrame(stream, internal, plainCandidate);
                      if (recovered?.id) {
                        sent = recovered;
                        console.info(
                          'QQ stream recovery DONE frame succeeded with stripped Markdown formatting',
                          key,
                          runId,
                        );
                      }
                    } catch (plainErr) {
                      console.warn(
                        'QQ stream plain Markdown recovery DONE failed',
                        key,
                        runId,
                        formatQQApiError(plainErr),
                      );
                    }
                  }
                }
                // Recovery 3: send minimal closing DONE frame to close orphan spinning bubble before falling back to sendText
                if (!sent?.id) {
                  try {
                    await sendRecoveryDoneFrame(stream, internal, '（完整回复请见下方消息）');
                    console.info('QQ stream orphan bubble closed cleanly before plain text fallback', key, runId);
                  } catch (closeErr) {
                    console.warn(
                      'QQ stream orphan bubble close DONE failed',
                      key,
                      runId,
                      formatQQApiError(closeErr),
                    );
                  }
                }
              }
              if (!sent?.id) {
                console.info('QQ stream completion failed, falling back to normal text', key, runId);
              }
            }
          }
        } else if (
          chunkIndex === 0 &&
          !stream &&
          chunks.length === 1 &&
          reply.scope === 'c2c' &&
          live &&
          config.bridge.enableStreaming
        ) {
          // Fast terminal response that skipped onUpdate: attempt single-frame DONE stream for unified Markdown rendering
          const singleStream = createStreamEntry(item.id);
          singleStream.finishing = true;
          const internal = singleStream.session as unknown as StreamSessionInternal;
          internal.pendingText = content;
          try {
            const singleRes = await singleStream.session.complete();
            if (singleRes?.id) {
              sent = singleRes;
            }
          } catch (singleErr) {
            console.warn(
              'QQ single-frame stream failed, falling back to normal text',
              key,
              runId,
              formatQQApiError(singleErr),
            );
          } finally {
            singleStream.session.cancel();
          }
        }
        sent = sent?.id ? sent : await sendPlainWithRecoveryFallback(content);
        if (!sent?.id) throw new Error('QQ did not confirm the text reply');
        await writeFile(receipt, sent.id, { mode: 0o600 });
        sentCount++;
      }

      if (sentCount) {
        console.info(
          'QQ text delivered',
          key,
          runId,
          'chars',
          charLen(sanitizedText),
          'QQ request ms',
          Date.now() - sendStarted,
          'last T3 body to QQ ms',
          Date.now() - Date.parse(item.updatedAt),
        );
      }
      await sendReplyFiles(item.text);
    };

    if (live && reply.scope !== 'c2c' && slowTaskNoticeMs > 0) {
      slowNoticeTimer = setTimeout(() => {
        slowNoticeTimer = undefined;
        if (slowNoticeSent || observedItems.size > 0 || shutdownController.signal.aborted) return;
        const hasAnyLiveBubble = [...streams.values()].some(s => s.api.hasLiveBubble);
        if (hasAnyLiveBubble) return;
        slowNoticeSent = true;
        void sendNoticeSafe(reply, '任务处理中，请稍候…', 'slow-task-progress', key);
      }, slowTaskNoticeMs);
      slowNoticeTimer.unref?.();
    }

    let shouldAutoSettle = false;
    try {
      const result = await withReplyReadSession(token =>
        readReplyFn(config.t3.origin, token, threadId, runId, {
          afterSequence: sequence,
          abortIfMissingInSnapshot: !live || delegatedReply,
          signal: shutdownController.signal,
          onMessage: async item => {
            try {
              await sendMessage(item);
            } catch (error) {
              console.error(
                'QQ reply delivery failed',
                key,
                runId,
                formatQQApiError(error),
              );
              throw error;
            }
          },
          onUpdate: updateStream,
          onTerminal: run => {
            if (live) timing('run_terminal', key, runId, run.status, run.completedAt ?? '-');
          },
        }),
      ).finally(() => {
        clearSlowNoticeTimer();
        for (const stream of streams.values()) stream.session.cancel();
      });

      if (!result.body) {
        console.info('T3 finished without a text reply', key, runId, result.status);
        if (!live && result.status === 'missing') {
          console.info('Skipping missing/pruned run during recovery', key, runId);
        } else if (result.status === 'cancelled' && live) {
          // A queued run parked with steerWhenReadyRunId is marked cancelled by T3 when promoted into the target run.
          let targetId: string | undefined;
          if (options.getThreadProjectionImpl || !options.readReplyImpl) {
            const proj = await fetchThreadProjection(threadId).catch(() => null);
            const messageId = `qq-message:${key}`;
            const promotedItem = proj?.turnItems.find(
              item => item.messageId === messageId && item.runId && item.runId !== runId,
            );
            if (promotedItem?.runId) {
              targetId = promotedItem.runId;
            }
          } else if (steerWhenReadyRunId && steerWhenReadyRunId !== runId) {
            targetId = steerWhenReadyRunId;
          }
          if (targetId && targetId !== runId) {
            promotedToRunId = targetId;
            console.info('Queued run was promoted to steer active run', key, runId, '->', targetId);
          } else {
            await sendNoticeWithRecoveryFallback(
              'T3 Code 本轮任务未完成（状态：cancelled），请在 T3 Code 中查看详情。',
              'non-completed-run',
            );
          }
        } else if (result.status !== 'completed') {
          const statusText = result.status === 'interrupted' ? '已中断' : `状态：${result.status}`;
          await sendNoticeWithRecoveryFallback(
            `T3 Code 本轮任务未完成（${statusText}），请在 T3 Code 中查看详情。`,
            'non-completed-run',
          );
        } else if (emptyCompletedNotice) {
          await sendNoticeWithRecoveryFallback(emptyCompletedNotice, 'empty-completed-notice');
        }
      }
      const runReceipt = join(root, digest(runId) + '.delivered');
      const finishRun = () => writeFile(runReceipt, result.status, { mode: 0o600 });
      const followDelegated = result.status === 'completed' && (
        result.hasSubagents || result.backgroundTaskIds.length ||
        (!live && (options.getThreadProjectionImpl || !options.readReplyImpl))
      );
      if (followDelegated) {
        // Keep the originating run recoverable until the main thread's follow-up replies are delivered.
        const completion = relayDelegatedReplies(key, reply, threadId, runId, live).then(finishRun);
        if (live && !delegatedReply) {
          void completion.catch(error =>
            console.error('QQ delegated completion reply failed', runId, error instanceof Error ? error.message : String(error)),
          );
        } else {
          await completion;
        }
      } else {
        await finishRun();
      }
      shouldAutoSettle =
        live &&
        !delegatedReply &&
        Boolean(config.bridge.autoSettleThread) &&
        result.status === 'completed' &&
        !result.backgroundTaskIds.length;
    } finally {
      finished = true;
      clearSlowNoticeTimer();
      activeObservedRuns.delete(runId);
      let remaining = activeRunsByThread.get(threadId) ?? 0;
      if (live) {
        remaining = Math.max(0, remaining - 1);
        if (remaining === 0) {
          activeRunsByThread.delete(threadId);
        } else {
          activeRunsByThread.set(threadId, remaining);
        }
      }
      if (shouldAutoSettle && remaining === 0) {
        void (options.withReadSession
          ? options.withReadSession(token => settleThreadFn(config.t3.origin, token, threadId))
          : t3Cli.withSession(
              { scopes: ['orchestration:read', 'orchestration:operate'], ttl: '2m', label: 'T3 QQBot settle' },
              token => settleThreadFn(config.t3.origin, token, threadId),
            )
        ).catch(() => {});
      }
    }
    })();

    if (!finished) {
      activeObservedRuns.set(runId, runPromise);
    }
    await runPromise;
    return { promotedToRunId };
  }

  async function observeRun(
    key: string,
    reply: ReplyAddress,
    threadId: string,
    runId: string,
    sequence?: number,
    live = true,
    emptyCompletedNotice?: string,
  ): Promise<void> {
    await observeRunInternal(key, reply, threadId, runId, sequence, live, emptyCompletedNotice);
  }

  async function followSteeredRun(
    key: string,
    reply: ReplyAddress,
    binding: ResolvedBinding,
    scope: string,
    threadId: string,
    targetRunId: string,
    sequence: number | undefined,
    emptyCompletedNotice?: string,
  ): Promise<void> {
    const existing = activeObservedRuns.get(targetRunId);
    if (existing) {
      await existing.catch(() => {});
    } else {
      await observeRunInternal(key, reply, threadId, targetRunId, sequence, true, emptyCompletedNotice);
    }

    // If the steered run finished before reading this steer message, T3 automatically requeues
    // it as a new follow-up run with userMessageId === `qq-message:${key}`. Detect and observe it.
    if (shutdownController.signal.aborted) return;
    if (!options.getThreadProjectionImpl && options.dispatchMessageImpl) return;
    const proj = await fetchThreadProjection(threadId).catch(() => null);
    if (!proj) return;
    const messageId = `qq-message:${key}`;
    const followUpRun = proj.runs.find(run => run.userMessageId === messageId && run.id !== targetRunId);
    if (!followUpRun || activeObservedRuns.has(followUpRun.id)) return;
    const deliveredPath = join(root, digest(followUpRun.id) + '.delivered');
    const alreadyDone = await readFile(deliveredPath).then(
      () => true,
      err => ((err as NodeJS.ErrnoException).code === 'ENOENT' ? false : Promise.reject(err)),
    );
    if (alreadyDone) return;
    const followRecord: PersistedRunRecord = {
      key,
      scope,
      scopeHash: binding.scopeHash,
      reply,
      thread: threadId,
      runId: followUpRun.id,
      workspace: binding.workspace,
      sequence: sequence ?? 0,
    };
    await writeFile(join(root, digest(followUpRun.id) + '.run.json'), JSON.stringify(followRecord), {
      mode: 0o600,
    }).catch(() => {});
    console.info('Observing T3 unread-steer follow-up run', key, threadId, followUpRun.id);
    await observeRunInternal(key, reply, threadId, followUpRun.id, sequence, true, emptyCompletedNotice);
  }

  async function relay(event: InboundEvent, target: Target, binding: ResolvedBinding, scope: string): Promise<void> {
    const key = digest(`${scope}\0${event.id}`);
    const reply: ReplyAddress = {
      scope: target.kind === 'users' ? 'c2c' : 'group',
      targetId: target.id,
      msgId: event.id,
    };
    const receipt = join(root, key + '.received');
    try {
      await writeFile(receipt, '', { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return;
      throw error;
    }

    const hasQuote = Boolean(event.quote && (event.quote.text?.trim() || event.quote.attachmentSummary?.trim()));
    if (!event.content?.trim() && !event.attachments?.length && !hasQuote) {
      await sendNoticeSafe(reply, '请输入消息正文，或附上要发送的文件。', 'empty-message', key);
      return;
    }

    let emptyCompletedNotice: string | undefined;
    if (config.bridge.enableSlashCommands) {
      const slash = parseSlashCommand(event.content ?? '', Boolean(event.attachments?.length));
      if (slash) {
        try {
          const outcome = await runSlashForReply(reply)(slash, binding, scope);
          if (outcome === 'handled') {
            console.info('QQ slash command handled', slash.name, key);
            return;
          }
          if (slash.name === 'compact') {
            emptyCompletedNotice = '当前 T3 会话上下文压缩已完成。';
          }
        } catch (error) {
          const rawMsg = error instanceof Error ? error.message : String(error);
          console.error('QQ slash command failed', slash.name, rawMsg);
          const safeMsg = /ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed|T3 closed|T3 CLI \(/i.test(rawMsg)
            ? formatUserFacingBridgeError(error, config)
            : rawMsg.replace(/https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/gi, '$1');
          await sendNoticeSafe(reply, `指令 /${slash.name} 执行失败：${safeMsg}`, `slash-${slash.name}`, key);
          return;
        }
      } else {
        const unknownCmd = extractUnknownSlashCommand(event.content ?? '', Boolean(event.attachments?.length));
        if (unknownCmd) {
          await sendNoticeSafe(
            reply,
            `未识别的指令 ${unknownCmd}，发送 /help 查看可用指令列表。`,
            'unknown-slash',
            key,
          );
          return;
        }
      }
    }

    const rawAttachments = event.attachments ?? [];
    if (rawAttachments.length > config.attachments.maxPerMessage) {
      await unlink(receipt).catch(() => {});
      await sendNoticeSafe(
        reply,
        `单条消息最多支持 ${config.attachments.maxPerMessage} 个附件，请分批发送。`,
        'too-many-attachments',
        key,
      );
      return;
    }

    const stopTyping = startTypingKeepalive(reply, (target, sec) => qq.sendTyping(target, sec), {
      durationSec: 60,
      intervalMs: 50_000,
      signal: shutdownController.signal,
    });

    try {
      const { threadId, accepted } = await enqueueScopeDispatch(binding.scopeHash, async () => {
        const uploadedAttachments: NativeAttachment[] = [];
        const localFallbackFiles: LocalFallbackAttachment[] = [];
        try {
          const attachmentDir = join(binding.workspace, 'attachments', key);
          const allowedHosts = new Set(config.attachmentHosts);
          const downloadOpts = {
            maxBytes: config.attachments.maxInboundBytes,
            idleTimeoutMs: config.attachments.downloadIdleTimeoutMs,
            totalTimeoutMs: config.attachments.downloadTotalTimeoutMs,
            signal: shutdownController.signal,
          };
          const files: { saved: SavedAttachment; source: Attachment }[] = [];
          for (let index = 0; index < rawAttachments.length; index++) {
            const item = rawAttachments[index];
            if (item.stagedName && config.bridge.testStaging) {
              const saved = await copyStagedAttachment(config.bridge.testStaging, item.stagedName, attachmentDir, index, {
                maxBytes: config.attachments.maxInboundBytes,
              });
              files.push({ saved, source: item });
              continue;
            }
            try {
              const saved = await saveAttachment(item, attachmentDir, index, allowedHosts, downloadOpts);
              files.push({ saved, source: item });
            } catch (primaryError) {
              if (item.fallback_url) {
                console.warn(
                  'Primary QQ attachment download failed, retrying fallback URL',
                  key,
                  primaryError instanceof Error ? primaryError.message : String(primaryError),
                );
                try {
                  const saved = await saveAttachment(
                    { ...item, url: item.fallback_url },
                    attachmentDir,
                    index,
                    allowedHosts,
                    downloadOpts,
                  );
                  files.push({ saved, source: item });
                  continue;
                } catch (fallbackError) {
                  if (item.asr_refer_text?.trim()) {
                    console.warn(
                      'Fallback QQ voice download failed, continuing with ASR transcript only',
                      key,
                      fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
                    );
                    continue;
                  }
                  throw fallbackError;
                }
              }
              if (item.asr_refer_text?.trim()) {
                console.warn(
                  'QQ voice attachment download failed, continuing with ASR transcript only',
                  key,
                  primaryError instanceof Error ? primaryError.message : String(primaryError),
                );
                continue;
              }
              throw primaryError;
            }
          }

          const resolvedThreadId = await resolveThreadForBinding(binding, scope);
          let nativeImageBytesTotal = 0;
          for (const { saved, source } of files) {
            const mime = resolveAttachmentMime(saved.path, source.content_type);
            if (saved.sizeBytes <= 0) {
              localFallbackFiles.push({
                path: saved.path,
                fileName: saved.fileName,
                mimeType: mime,
                sizeBytes: saved.sizeBytes,
                reason: 'empty file (0 B); T3 native attachments require >= 1 byte',
              });
              continue;
            }
            const isImage = isT3NativeImageMime(mime);
            if (isImage) {
              const fitsImageTotal = nativeImageBytesTotal + saved.sizeBytes <= T3_MAX_TOTAL_IMAGE_BYTES;
              if (saved.sizeBytes <= T3_MAX_IMAGE_BYTES && fitsImageTotal) {
                try {
                  uploadedAttachments.push(
                    await observer.upload(saved.path, saved.fileName, mime, {
                      forceType: 'image',
                      timeoutMs: config.attachments.uploadTimeoutMs,
                    }),
                  );
                  nativeImageBytesTotal += saved.sizeBytes;
                  continue;
                } catch (uploadError) {
                  if (!isT3AttachmentValidationRejection(uploadError)) throw uploadError;
                  console.warn(
                    'T3 rejected native image attachment, falling back to workspace path',
                    key,
                    saved.fileName,
                    uploadError instanceof Error ? uploadError.message : String(uploadError),
                  );
                }
              } else if (saved.sizeBytes <= T3_MAX_FILE_BYTES && fitsImageTotal) {
                try {
                  uploadedAttachments.push(
                    await observer.upload(saved.path, saved.fileName, mime, {
                      forceType: 'file',
                      timeoutMs: config.attachments.uploadTimeoutMs,
                    }),
                  );
                  nativeImageBytesTotal += saved.sizeBytes;
                  continue;
                } catch (uploadError) {
                  if (!isT3AttachmentValidationRejection(uploadError)) throw uploadError;
                  console.warn(
                    'T3 rejected large image as file attachment, falling back to workspace path',
                    key,
                    saved.fileName,
                    uploadError instanceof Error ? uploadError.message : String(uploadError),
                  );
                }
              }
              localFallbackFiles.push({
                path: saved.path,
                fileName: saved.fileName,
                mimeType: mime,
                sizeBytes: saved.sizeBytes,
                reason: 'exceeds T3 native image attachment limit',
              });
              console.info(
                'Attachment kept on workspace disk (exceeds T3 native image limit)',
                key,
                saved.fileName,
                formatByteSize(saved.sizeBytes),
                saved.path,
              );
              continue;
            }

            if (saved.sizeBytes <= T3_MAX_FILE_BYTES) {
              try {
                uploadedAttachments.push(
                  await observer.upload(saved.path, saved.fileName, mime, {
                    forceType: 'file',
                    timeoutMs: config.attachments.uploadTimeoutMs,
                  }),
                );
                continue;
              } catch (uploadError) {
                if (!isT3AttachmentValidationRejection(uploadError)) throw uploadError;
                console.warn(
                  'T3 rejected native file attachment, falling back to workspace path',
                  key,
                  saved.fileName,
                  uploadError instanceof Error ? uploadError.message : String(uploadError),
                );
              }
            }

            localFallbackFiles.push({
              path: saved.path,
              fileName: saved.fileName,
              mimeType: mime,
              sizeBytes: saved.sizeBytes,
              reason: `exceeds T3 native file limit (${formatByteSize(T3_MAX_FILE_BYTES)})`,
            });
            console.info(
              'Attachment kept on workspace disk (exceeds T3 native file limit)',
              key,
              saved.fileName,
              formatByteSize(saved.sizeBytes),
              saved.path,
            );
          }

          const dispatchText = buildInboundMessageText(
            event.content,
            rawAttachments,
            uploadedAttachments,
            localFallbackFiles,
            event.quote,
            config.bridge.voiceTranscriptMode,
          );
          const withDispatchSession =
            options.withReadSession ??
            (<T>(fn: (token: string) => Promise<T>) =>
              t3Cli.withSession(
                { scopes: ['orchestration:read', 'orchestration:operate'], ttl: '2m', label: 'T3 QQBot delivery' },
                fn,
              ));
          const dispatchResult = await withDispatchSession(token =>
            dispatchMessageFn(config.t3.origin, token, {
              threadId: resolvedThreadId,
              key,
              text: dispatchText,
              attachments: uploadedAttachments,
              mode: 'steer',
            }),
          );
          const shouldPersistRecord =
            dispatchResult.delivery !== 'steered' || !activeObservedRuns.has(dispatchResult.runId);
          if (shouldPersistRecord) {
            const record: PersistedRunRecord = {
              key,
              scope,
              scopeHash: binding.scopeHash,
              reply,
              thread: resolvedThreadId,
              runId: dispatchResult.runId,
              workspace: binding.workspace,
              sequence: dispatchResult.sequence,
            };
            await writeFile(join(root, digest(dispatchResult.runId) + '.run.json'), JSON.stringify(record), {
              mode: 0o600,
            });
          }
          return { threadId: resolvedThreadId, accepted: dispatchResult };
        } catch (error) {
          await unlink(receipt).catch(() => {});
          for (const att of uploadedAttachments) {
            await observer.call('t3_attachment_discard', { attachmentId: att.id }).catch(() => {});
          }
          await sendNoticeSafe(reply, formatUserFacingBridgeError(error, config), 'dispatch-error', key);
          throw error;
        }
      });

      timing('dispatch_ack', key, accepted.runId, accepted.delivery ?? 'started');
      console.info('T3 accepted', key, threadId, accepted.runId, accepted.delivery ?? 'started');
      if (accepted.delivery === 'steered') {
        await followSteeredRun(
          key,
          reply,
          binding,
          scope,
          threadId,
          accepted.runId,
          accepted.sequence,
          emptyCompletedNotice,
        );
      } else {
        if (accepted.delivery === 'queued' && !accepted.steerWhenReadyRunId) {
          await sendNoticeSafe(reply, '已加入队列，等待当前任务完成。', 'queued-notice', key);
        }
        const { promotedToRunId } = await observeRunInternal(
          key,
          reply,
          threadId,
          accepted.runId,
          accepted.sequence,
          true,
          emptyCompletedNotice,
          accepted.steerWhenReadyRunId,
        );
        if (promotedToRunId) {
          await followSteeredRun(
            key,
            reply,
            binding,
            scope,
            threadId,
            promotedToRunId,
            accepted.sequence,
            emptyCompletedNotice,
          );
        }
      }
    } finally {
      stopTyping();
    }
  }

  const checkHealth =
    options.checkT3Health ??
    (async () => {
      try {
        const probe = await fetch(config.t3.origin, { signal: AbortSignal.timeout(2_000) });
        await probe.body?.cancel();
        return probe.ok;
      } catch {
        return false;
      }
    });

  let server: Server | null = null;
  if (options.listen !== false) {
    const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
      if (req.method === 'GET' && (pathname === '/health' || pathname === '/ready')) {
        const t3Running = await checkHealth();
        const ready = t3Running && (pathname !== '/ready' || config.bindings.length > 0);
        res.writeHead(ready ? 200 : 503, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: ready,
            t3Origin: config.t3.origin,
            bindings: config.bindings.length,
          }),
        );
        return;
      }

      if (req.method !== 'POST' || pathname !== '/events') {
        res.writeHead(404).end();
        return;
      }
      const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
      if (!timingSafeEqual(digestBuffer(authHeader), expectedAuthDigest)) {
        res.writeHead(401).end();
        return;
      }

      try {
        let size = 0;
        const parts: Buffer[] = [];
        for await (const part of req) {
          const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
          if ((size += chunk.length) > 256_000) {
            res.writeHead(413).end();
            return;
          }
          parts.push(chunk);
        }
        const { t, d } = JSON.parse(Buffer.concat(parts).toString('utf8')) as { t: string; d: InboundEvent };
        if (t !== 'GROUP_AT_MESSAGE_CREATE' && t !== 'C2C_MESSAGE_CREATE') {
          res.writeHead(204).end();
          return;
        }
        const group = t === 'GROUP_AT_MESSAGE_CREATE';
        const id = group ? d?.group_openid : d?.author?.user_openid;
        if (
          !id ||
          typeof id !== 'string' ||
          !d?.id ||
          typeof d.id !== 'string' ||
          (d.content !== undefined && typeof d.content !== 'string') ||
          (d.attachments !== undefined && !Array.isArray(d.attachments)) ||
          (d.quote !== undefined && (typeof d.quote !== 'object' || d.quote === null || Array.isArray(d.quote)))
        ) {
          res.writeHead(400).end();
          return;
        }

        const scope = `${group ? 'group' : 'c2c'}:${id}`;
        const binding = findBindingForScope(config, scope);
        if (!binding) {
          console.warn(
            `[unbound] Ignored message from "${scope}" (sha256:${digest(scope)}). Add this scope to "bindings" in ${config.configPath} to enable it.`,
          );
          res.writeHead(403).end();
          return;
        }

        res.writeHead(202).end();
        const key = digest(`${scope}\0${d.id}`);
        timing('bridge_ingress', key, '-');
        const runner = options.onAccepted ?? relay;
        void runner(d, { kind: group ? 'groups' : 'users', id }, binding, scope).catch(error =>
          console.error(key, error instanceof Error ? error.message : String(error)),
        );
      } catch {
        res.writeHead(400).end();
      }
    };

    server = createServer((req, res) => {
      void handleRequest(req, res);
    });

    await new Promise<void>((resolveListen, rejectListen) => {
      server!.once('error', rejectListen);
      server!.listen(config.bridge.port, config.bridge.host, () => {
        server!.off('error', rejectListen);
        resolveListen();
      });
    });
  }

  const shouldSendUpdateNotice = options.sendUpdateNoticeOnStartup ?? options.listen !== false;
  if (shouldSendUpdateNotice) {
    void (async () => {
      const markerPath = join(root, UPDATE_RESTART_NOTICE_FILE);
      let raw: string;
      try {
        raw = await readFile(markerPath, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          console.warn(
            'Failed to read post-update restart notice marker',
            error instanceof Error ? error.message : String(error),
          );
        }
        return;
      }
      await unlink(markerPath).catch(() => {});
      let notice: PendingUpdateRestartNotice;
      try {
        notice = JSON.parse(raw) as PendingUpdateRestartNotice;
      } catch {
        return;
      }
      if (!notice?.reply?.scope || !notice.reply.targetId) return;
      if (typeof notice.requestedAt === 'number' && Date.now() - notice.requestedAt > UPDATE_RESTART_NOTICE_MAX_AGE_MS) {
        return;
      }
      const readyMessage =
        notice.mode === 'git'
          ? `热重启完成，新版服务已就绪（v${APP_VERSION} · ${notice.fromCommit ?? '?'} -> ${notice.toCommit ?? '?'}）。现在可以继续对话了。`
          : `热重启完成，新版服务已就绪（v${notice.fromVersion} -> v${APP_VERSION}）。现在可以继续对话了。`;
      const retryDelays = [0, 1500, 3000];
      for (let attempt = 0; attempt < retryDelays.length; attempt++) {
        if (shutdownController.signal.aborted) return;
        if (retryDelays[attempt] > 0) {
          await sleep(retryDelays[attempt], undefined, { signal: shutdownController.signal }).catch(() => {});
          if (shutdownController.signal.aborted) return;
        }
        try {
          await sendText(notice.reply, readyMessage);
          console.info('QQ post-update restart ready notice delivered', APP_VERSION);
          return;
        } catch (error) {
          if (isExpiredPassiveReplyError(error)) {
            try {
              const proactiveTarget = {
                scope: notice.reply.scope,
                targetId: notice.reply.targetId,
              } as unknown as ReplyAddress;
              await sendText(proactiveTarget, readyMessage);
              console.info('QQ post-update restart ready notice delivered (proactive fallback)', APP_VERSION);
              return;
            } catch (proactiveErr) {
              console.warn(
                'QQ post-update restart notice proactive fallback failed',
                formatQQApiError(proactiveErr),
              );
              return;
            }
          }
          if (attempt === retryDelays.length - 1) {
            console.warn('QQ post-update restart notice delivery failed', formatQQApiError(error));
          }
        }
      }
    })();
  }

  const shouldAutoRecover = options.autoRecoverOnStartup ?? options.listen !== false;
  if (shouldAutoRecover) {
    void (async () => {
      const removed = await cleanupStaleStateFiles(root, options.stateMaxAgeMs ?? DEFAULT_STATE_MAX_AGE_MS);
      if (removed > 0) {
        console.info(`Cleaned up ${removed} stale state file(s) from ${root}`);
      }
      let entries: string[];
      try {
        entries = await readdir(root);
      } catch {
        return;
      }
      const now = Date.now();
      const pendingByThread = new Map<string, PersistedRunRecord[]>();
      for (const name of entries) {
        if (shutdownController.signal.aborted) break;
        if (!name.endsWith('.run.json')) continue;
        const filePath = join(root, name);
        try {
          const info = await stat(filePath);
          if (!info.isFile() || now - info.mtimeMs > STARTUP_RECOVER_WINDOW_MS) continue;
          const raw = await readFile(filePath, 'utf8');
          const record = JSON.parse(raw) as PersistedRunRecord;
          if (!record?.runId || !record.thread || !record.reply) continue;
          const runDeliveredPath = join(root, digest(record.runId) + '.delivered');
          const alreadyFinished = await readFile(runDeliveredPath).then(
            () => true,
            err => ((err as NodeJS.ErrnoException).code === 'ENOENT' ? false : Promise.reject(err)),
          );
          if (alreadyFinished || activeObservedRuns.has(record.runId)) continue;
          const bucket = pendingByThread.get(record.thread) ?? [];
          bucket.push(record);
          pendingByThread.set(record.thread, bucket);
        } catch (error) {
          console.warn('Startup recovery scan skipped file', name, error instanceof Error ? error.message : String(error));
        }
      }

      const shouldPrecheckProjection = Boolean(options.getThreadProjectionImpl) || !options.readReplyImpl;
      for (const [threadId, records] of pendingByThread) {
        if (shutdownController.signal.aborted) break;
        let projection: ThreadProjectionSummary | null = null;
        if (shouldPrecheckProjection) {
          try {
            projection = await fetchThreadProjection(threadId);
          } catch (error) {
            console.warn(
              'Startup recovery skipped thread (failed to inspect projection)',
              threadId,
              error instanceof Error ? error.message : String(error),
            );
            continue;
          }
        }
        for (const record of records) {
          if (shutdownController.signal.aborted) break;
          if (activeObservedRuns.has(record.runId)) continue;
          if (projection) {
            const matchedRun = projection.runs.find(r => r.id === record.runId);
            const runDeliveredPath = join(root, digest(record.runId) + '.delivered');
            if (!matchedRun) {
              // Historical run is no longer present in T3 (pruned/rolled back/expired): mark done so it never leaks a 40m observer.
              await writeFile(runDeliveredPath, 'missing', { mode: 0o600 }).catch(() => {});
              continue;
            }
            if (TERMINAL_RUN_STATUSES.has(matchedRun.status ?? '')) {
              const runItems = projection.turnItems.filter(item => item.runId === record.runId);
              const assistantItems = runItems.filter(
                item => item.type === 'assistant_message' && item.id && item.text?.trim(),
              );
              const hasFollowUp = hasPendingDelegatedReplies(projection, record.runId) ||
                delegatedReplies(projection, record.runId).size > 0;
              let allChunksAlreadyDelivered = assistantItems.length > 0 && !hasFollowUp &&
                assistantItems.every(item => getReplyFileLinks(item.text!).size === 0);
              if (allChunksAlreadyDelivered) {
                for (const item of assistantItems) {
                  const chunks = splitMarkdownChunks(
                    sanitizeOutboundWithFallback(item.text!),
                    config.bridge.maxMessageChars,
                  );
                  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
                    const chunkReceipt = join(root, digest(`${record.runId}\0${item.id}\0${chunkIndex}`) + '.delivered');
                    const exists = await readFile(chunkReceipt).then(
                      () => true,
                      err => ((err as NodeJS.ErrnoException).code === 'ENOENT' ? false : Promise.reject(err)),
                    );
                    if (!exists) {
                      allChunksAlreadyDelivered = false;
                      break;
                    }
                  }
                  if (!allChunksAlreadyDelivered) break;
                }
              }
              if (allChunksAlreadyDelivered) {
                await writeFile(runDeliveredPath, matchedRun.status ?? 'completed', { mode: 0o600 }).catch(() => {});
                continue;
              }
            }
          }
          console.info('Auto-recovering unfinished run on startup', record.runId, record.thread);
          void observeRun(record.key, record.reply, record.thread, record.runId, record.sequence, false).catch(
            error => {
              console.warn(
                'Startup auto-recovery failed for run',
                record.runId,
                error instanceof Error ? error.message : String(error),
              );
            },
          );
        }
      }
    })();
  }

  return {
    server,
    observeRun,
    close: async () => {
      shutdownController.abort();
      await observer.close().catch(() => {});
      if (server) {
        await new Promise<void>((resolveClose, rejectClose) => {
          server!.close(error => (error ? rejectClose(error) : resolveClose()));
        });
      }
      for (const level of ['info', 'warn', 'error'] as const) {
        if (originalConsole[level]) {
          console[level] = originalConsole[level]!;
        }
      }
    },
  };
}

export async function runBridgeCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  const configPath = argv[0] || process.env.T3_QQBOT_CONFIG || resolve('config.json');
  const config = await loadConfig(configPath);
  const credentials = await loadCredentials(config);

  if (argv[1] === '--recover') {
    const runId = argv[2];
    if (!runId) throw new Error('Recovery requires an existing T3 run ID: --recover <runId>');
    const recordPath = join(config.stateDir, digest(runId) + '.run.json');
    let rawRecord: string;
    try {
      rawRecord = await readFile(recordPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(
          `未找到 runId "${runId}" 对应的持久化运行记录（${recordPath}）。请从 state/bridge.log 的 "T3 accepted" 日志或 state/*.run.json 中确认正确的 runId。`,
        );
      }
      throw error;
    }
    const record = JSON.parse(rawRecord) as PersistedRunRecord;
    if (record.runId !== runId) throw new Error('Recovery runId mismatch');
    const runtime = await createBridgeRuntime(config, credentials, { listen: false });
    try {
      await runtime.observeRun(record.key, record.reply, record.thread, record.runId, undefined, false);
      console.info('Recovery completed for run', runId);
    } finally {
      await runtime.close();
    }
    return;
  }

  let runtime!: BridgeRuntime;
  runtime = await createBridgeRuntime(config, credentials, {
    listen: true,
    onRestartRequested: () => {
      console.info(`Restarting T3 QQBot bridge after self-update (exit code ${SELF_UPDATE_EXIT_CODE})...`);
      void runtime.close().finally(() => process.exit(SELF_UPDATE_EXIT_CODE));
    },
  });
  const address = runtime.server?.address();
  const port = typeof address === 'object' && address ? address.port : config.bridge.port;
  const displayHost = config.bridge.host === '::1' ? '[::1]' : config.bridge.host;
  console.info(
    `T3 QQBot bridge listening on http://${displayHost}:${port} (${config.bindings.length} binding(s))`,
  );

  if (process.platform === 'win32') {
    const currentExt = extname(import.meta.filename) === '.mjs' ? '.mjs' : '.ts';
    const cliEntry = join(import.meta.dirname, `cli${currentExt}`);
    void migrateLegacyWindowsServiceTask({
      cliEntry,
      configPath: config.configPath,
      handover: true,
    })
      .then(result => {
        if (result.migrated) {
          console.info(
            `Migrated legacy Windows task(s) [${result.migratedTasks.join(', ')}] from run-service.ps1 to zero-window wscript launcher` +
              (result.handoverTriggered ? '; handing over to zero-window daemon now.' : '.'),
          );
        }
      })
      .catch(error => {
        console.warn('Legacy Windows task auto-migration skipped:', error instanceof Error ? error.message : String(error));
      });
  }

  const shutdown = () => {
    console.info('Shutting down T3 QQBot bridge...');
    void runtime.close().finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

if (isMainModule(import.meta.url)) {
  runBridgeCli().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
