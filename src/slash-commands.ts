import { execFile } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, open, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { APP_VERSION, samePath } from './config.ts';
import type { Observer, ProjectListItem } from './observe.ts';
import { formatByteSize, formatQQApiError } from './protocol.ts';
import type { NativeModelSelection, RollbackResult } from './t3-ws.ts';
import type { ResolvedBinding, ResolvedPluginConfig } from './types.ts';

const execFileAsync = promisify(execFile);

export type ThinkingEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'ultrathink';

export type ProviderOptionSpec = {
  id: string;
  values: (string | boolean)[];
  default?: string | boolean;
};

export type ProviderModelSpec = {
  id: string;
  label?: string;
  options?: ProviderOptionSpec[];
};

export type ProviderCapabilities = {
  providerInstanceId: string;
  driverKind: string;
  displayName?: string;
  models: ProviderModelSpec[];
  canRunChildTask?: boolean;
};

export type OrchestratorCapabilities = {
  providers: ProviderCapabilities[];
};

export type ThreadConfigureResult = {
  threadId: string;
  modelSelection?: {
    provider?: string;
    instanceId?: string;
    model?: string;
    options?: { id: string; value: string | boolean }[] | Record<string, string | boolean>;
  };
  runtimeMode?: string;
  interactionMode?: string;
};

export type ParsedSlashCommand = {
  name:
    | 'help'
    | 'status'
    | 'new'
    | 'threads'
    | 'use'
    | 'compact'
    | 'rewind'
    | 'model'
    | 'think'
    | 'provider'
    | 'tasks'
    | 'cancel'
    | 'log'
    | 'update';
  args: string;
};

const SLASH_COMMAND_MAP: Record<string, ParsedSlashCommand['name']> = {
  '/help': 'help',
  '/cmd': 'help',
  '/commands': 'help',
  '/menu': 'help',
  '/?': 'help',
  '/status': 'status',
  '/info': 'status',
  '/new': 'new',
  '/reset': 'new',
  '/clear': 'new',
  '/threads': 'threads',
  '/list': 'threads',
  '/use': 'use',
  '/switch': 'use',
  '/compact': 'compact',
  '/rewind': 'rewind',
  '/undo': 'rewind',
  '/撤回': 'rewind',
  '/回溯': 'rewind',
  '/model': 'model',
  '/models': 'model',
  '/m': 'model',
  '/think': 'think',
  '/effort': 'think',
  '/t': 'think',
  '/provider': 'provider',
  '/providers': 'provider',
  '/provide': 'provider',
  '/p': 'provider',
  '/tasks': 'tasks',
  '/cancel': 'cancel',
  '/stop': 'cancel',
  '/log': 'log',
  '/logs': 'log',
  '/日志': 'log',
  '/update': 'update',
  '/upgrade': 'update',
};

const EFFORT_ALIASES: Record<string, ThinkingEffort> = {
  l: 'low',
  lo: 'low',
  low: 'low',
  min: 'low',
  minimal: 'low',
  m: 'medium',
  med: 'medium',
  mid: 'medium',
  medium: 'medium',
  h: 'high',
  hi: 'high',
  high: 'high',
  xh: 'xhigh',
  xhigh: 'xhigh',
  'extra-high': 'xhigh',
  extra_high: 'xhigh',
  max: 'max',
  ultra: 'ultra',
  ultrathink: 'ultrathink',
};

const MODEL_SHORTHANDS: Record<string, string[]> = {
  '4n': ['gemini-4-neon'],
  n4: ['gemini-4-neon'],
  neon: ['gemini-4-neon'],
  '4c': ['gemini-4-carbon', 'gemini-4-neon'],
  c4: ['gemini-4-carbon', 'gemini-4-neon'],
  carbon: ['gemini-4-carbon'],
  '4a': ['gemini-4-argon'],
  a4: ['gemini-4-argon'],
  argon: ['gemini-4-argon'],
  '4h': ['gemini-4-hydrogen'],
  h4: ['gemini-4-hydrogen'],
  hydrogen: ['gemini-4-hydrogen'],
  '3.8f': ['gemini-3.8-flash'],
  '38f': ['gemini-3.8-flash'],
  '3f': ['gemini-3.8-flash'],
  flash: ['gemini-3.8-flash'],
  orch: ['gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator'],
  orchestrator: ['gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator'],
  'orch-n': ['gemini-pro-orchestrator-neon'],
  'orch-c': ['gemini-pro-orchestrator'],
  'orch-a': ['gemini-pro-orchestrator-argon'],
  sonnet: ['claude-sonnet-5-5', 'claude-sonnet-4-6'],
  cs: ['claude-sonnet-5-5', 'claude-sonnet-4-6'],
  opus: ['claude-opus-5-5', 'claude-opus-4-6-thinking'],
  co: ['claude-opus-5-5', 'claude-opus-4-6-thinking'],
  sol: ['gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6-sol'],
  astra: ['gpt-6.2-astra', 'gpt-6-astra'],
  terra: ['gpt-6.1-terra'],
  gpt: ['gpt-6.2-sol', 'gpt-oss-120b-medium'],
  oss: ['gpt-oss-120b-medium'],
  '120b': ['gpt-oss-120b-medium'],
};

const EFFORT_OPTION_KEYS = ['thought_level', 'reasoningEffort', 'effort'];

export const MAX_REWIND_TURNS = 10;

export function parseSlashCommand(rawText: string, hasAttachments = false): ParsedSlashCommand | null {
  if (hasAttachments) return null;
  const trimmed = rawText.trim().replace(/^／/, '/');
  if (!trimmed.startsWith('/')) return null;
  const spaceIdx = trimmed.search(/\s/);
  const head = (spaceIdx >= 0 ? trimmed.slice(0, spaceIdx) : trimmed).toLowerCase();
  const args = spaceIdx >= 0 ? trimmed.slice(spaceIdx + 1).trim() : '';
  const mapped = SLASH_COMMAND_MAP[head];
  if (!mapped) return null;
  return { name: mapped, args };
}

/**
 * Detects a single-line unrecognized slash command (e.g. `/modle` or `／helpp`)
 * while excluding filesystem paths like `/usr/bin/node` or multiline text.
 */
export function extractUnknownSlashCommand(rawText: string, hasAttachments = false): string | null {
  if (hasAttachments) return null;
  const trimmed = rawText.trim();
  if (!trimmed || trimmed.includes('\n') || trimmed.includes('\r')) return null;
  const normalized = trimmed.replace(/^／/, '/');
  if (!normalized.startsWith('/')) return null;
  const spaceIdx = normalized.search(/\s/);
  const head = spaceIdx >= 0 ? normalized.slice(0, spaceIdx) : normalized;
  if (SLASH_COMMAND_MAP[head.toLowerCase()]) return null;
  if (/^\/[a-zA-Z\u4e00-\u9fa5][a-zA-Z0-9_\u4e00-\u9fa5-]*$/.test(head)) {
    return head;
  }
  return null;
}

export function parseThinkingEffort(raw: string | undefined): ThinkingEffort | null {
  if (!raw) return null;
  return EFFORT_ALIASES[raw.trim().toLowerCase()] ?? null;
}

export function parseRewindTurnsArg(
  rawArg: string | undefined,
  maxTurns = MAX_REWIND_TURNS,
): { turns?: number; restoreFiles?: boolean; error?: string } {
  const cleaned = rawArg?.trim() ?? '';
  if (!cleaned) return { turns: 1, restoreFiles: false };
  const tokens = cleaned.split(/\s+/).filter(Boolean);
  let restoreFiles = false;
  const positional: string[] = [];
  for (const token of tokens) {
    const low = token.toLowerCase();
    if (low === '--files' || low === '-f' || low === 'files' || low === '文件') {
      restoreFiles = true;
    } else {
      positional.push(token);
    }
  }
  if (positional.length === 0) return { turns: 1, restoreFiles };
  if (positional.length > 1 || !/^\d+$/.test(positional[0])) {
    return {
      error: `无效的撤回参数 "${cleaned}"。请使用正整数（1-${maxTurns}），例如 /rewind、/撤回 2 或 /rewind 1 --files。`,
    };
  }
  const turns = Number.parseInt(positional[0], 10);
  if (!Number.isSafeInteger(turns) || turns < 1 || turns > maxTurns) {
    return {
      error: `单次撤回轮数范围为 1-${maxTurns}，收到 ${positional[0]}。发送 /rewind 默认撤回上一轮。`,
    };
  }
  return { turns, restoreFiles };
}

export function formatSlashHelpText(): string {
  return [
    `T3 Code QQBot 快捷指令面板 (v${APP_VERSION})`,
    '',
    '• /model [代号|编号|provider/model] — 查看或切换主模型（别名 /m）',
    '  简写：4n · 4c · 4a · 4h · 3.8f · sonnet · opus · sol · astra · orch',
    '  支持附带思考强度：如 /model 4h xhigh、/model 4n-low、/model 1',
    '• /think [low|medium|high|xhigh|max] — 切换思考/推理强度（别名 /t，支持 l/m/h/xh）',
    '• /provider [编号|实例ID] — 查看或切换 T3 Provider 账号实例（别名 /p）',
    '• /new [标题] — 在当前项目开新 T3 会话（自动保留模型与强度，别名 /reset）',
    '• /threads — 列出当前项目最近 10 条 T3 会话（别名 /list）',
    '• /use <编号|threadId|main> — 切换到指定历史会话或切回主会话（别名 /switch）',
    '• /rewind [轮数] [--files] — 调用 T3 原生检查点原地撤回最近 1-10 轮（别名 /undo、/撤回；默认仅撤回对话，加 --files 同时还原文件）',
    '• /compact [保留重点] — 透传给当前 T3 会话执行原生上下文压缩',
    '• /status — 查看当前会话 ID、Provider、模型档位、运行状态与后台任务（别名 /info）',
    '• /tasks & /cancel [taskId|all] — 查看后台任务，或中断当前轮次/取消子任务（别名 /stop）',
    '• /log [行数|bridge|gateway|service|error|text] — 打包脱敏诊断日志并以文件形式回传，便于直接转发排障（别名 /logs、/日志）',
    '• /update — 统一从 GitHub 拉取最新源码并热重启更新（支持 git / npm 全局 / 离线包安装，别名 /upgrade）',
  ].join('\n');
}

export type LogSourceFilter = 'all' | 'bridge' | 'gateway' | 'service';

export type ParsedLogArgs = {
  source: LogSourceFilter;
  lines: number;
  errorsOnly: boolean;
  textMode: boolean;
  error?: string;
};

const DEFAULT_LOG_FILE_LINES = 200;
const DEFAULT_LOG_TEXT_LINES = 40;
const MAX_LOG_FILE_LINES = 2000;
const MAX_LOG_TEXT_LINES = 100;
const MIN_LOG_LINES = 10;
const LOG_ERROR_LINE_RE = /\[(WARN|ERROR)\]|error|failed|reject|timeout|timed out|disconnected|exception|ECONN/i;

export function parseLogCommandArgs(rawArgs?: string): ParsedLogArgs {
  const cleaned = rawArgs?.trim() ?? '';
  let source: LogSourceFilter = 'all';
  let errorsOnly = false;
  let textMode = false;
  let requestedLines: number | undefined;

  if (cleaned) {
    const tokens = cleaned.split(/\s+/).filter(Boolean);
    for (const token of tokens) {
      const low = token.toLowerCase();
      if (/^\d+$/.test(low)) {
        const parsed = Number.parseInt(low, 10);
        if (!Number.isSafeInteger(parsed) || parsed <= 0) {
          return {
            source,
            lines: DEFAULT_LOG_FILE_LINES,
            errorsOnly,
            textMode,
            error: `无效的日志行数 "${token}"。示例：/log、/log 300、/log error、/log bridge 200。`,
          };
        }
        requestedLines = parsed;
      } else if (low === 'all' || low === '全部') {
        source = 'all';
      } else if (low === 'bridge' || low === 'b') {
        source = 'bridge';
      } else if (low === 'gateway' || low === 'gw' || low === 'g') {
        source = 'gateway';
      } else if (low === 'service' || low === 'svc' || low === 's') {
        source = 'service';
      } else if (low === 'error' || low === 'errors' || low === 'err' || low === 'warn' || low === '错误') {
        errorsOnly = true;
      } else if (low === 'text' || low === 'txt' || low === 'inline' || low === '文本') {
        textMode = true;
      } else {
        return {
          source,
          lines: DEFAULT_LOG_FILE_LINES,
          errorsOnly,
          textMode,
          error: `无法识别 /log 参数 "${token}"。支持：行数（如 200）、来源（all / bridge / gateway / service）、error（仅告警与错误）、text（纯文本直出）。`,
        };
      }
    }
  }

  const defaultLines = textMode ? DEFAULT_LOG_TEXT_LINES : DEFAULT_LOG_FILE_LINES;
  const maxLines = textMode ? MAX_LOG_TEXT_LINES : MAX_LOG_FILE_LINES;
  const lines = Math.min(maxLines, Math.max(textMode ? 5 : MIN_LOG_LINES, requestedLines ?? defaultLines));
  return { source, lines, errorsOnly, textMode };
}

export function sanitizeDiagnosticLogText(raw: string): string {
  return raw
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
    .replace(
      /("(?:appSecret|bridgeSecret|clientSecret|access_token|token|password)"\s*:\s*")([^"]*)(")/gi,
      '$1[REDACTED]$3',
    )
    .replace(
      /\b(QQ_APP_SECRET|QQ_BRIDGE_SECRET|appSecret|bridgeSecret|clientSecret|access_token)\s*=\s*([^\s,"']+)/gi,
      '$1=[REDACTED]',
    )
    .replace(/\b(c2c|group):([A-Za-z0-9_-]{12,})\b/g, (_m, scopeKind: string, openid: string) => {
      return `${scopeKind}:${openid.slice(0, 4)}...${openid.slice(-4)}`;
    });
}

async function readTailChunk(filePath: string, maxBytes: number): Promise<{ text: string; sizeBytes: number } | null> {
  let fh: Awaited<ReturnType<typeof open>> | undefined;
  try {
    fh = await open(filePath, 'r');
    const info = await fh.stat();
    if (!info.isFile()) return null;
    const sizeBytes = info.size;
    if (sizeBytes === 0) return { text: '', sizeBytes: 0 };
    const toRead = Math.min(sizeBytes, maxBytes);
    const startPos = sizeBytes - toRead;
    const buf = Buffer.alloc(toRead);
    const { bytesRead } = await fh.read(buf, 0, toRead, startPos);
    let text = buf.subarray(0, bytesRead).toString('utf8');
    // Drop a potentially split first UTF-8 line when reading from mid-file
    if (startPos > 0) {
      const nl = text.indexOf('\n');
      if (nl >= 0) text = text.slice(nl + 1);
    }
    return { text, sizeBytes };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  } finally {
    await fh?.close().catch(() => {});
  }
}

export async function readLogTailLines(
  logPath: string,
  maxLines: number,
  options: { maxReadBytes?: number; errorsOnly?: boolean } = {},
): Promise<{ lines: string[]; sizeBytes: number; exists: boolean; totalMatched: number }> {
  const maxReadBytes = options.maxReadBytes ?? 512 * 1024;
  const primary = await readTailChunk(logPath, maxReadBytes);
  if (!primary) {
    return { lines: [], sizeBytes: 0, exists: false, totalMatched: 0 };
  }
  const splitLines = (text: string) =>
    text
      .replace(/\r\n/g, '\n')
      .split('\n')
      .filter(line => line.length > 0);

  let combined = splitLines(primary.text);
  let totalSize = primary.sizeBytes;
  if (options.errorsOnly) {
    combined = combined.filter(line => LOG_ERROR_LINE_RE.test(line));
  }

  // If current log file just rotated and has fewer lines than requested, top up from .1
  if (combined.length < maxLines) {
    const rotated = await readTailChunk(`${logPath}.1`, Math.floor(maxReadBytes / 2));
    if (rotated) {
      totalSize += rotated.sizeBytes;
      let prevLines = splitLines(rotated.text);
      if (options.errorsOnly) {
        prevLines = prevLines.filter(line => LOG_ERROR_LINE_RE.test(line));
      }
      combined = [...prevLines, ...combined];
    }
  }

  const totalMatched = combined.length;
  const tail = combined.slice(-maxLines);
  return { lines: tail, sizeBytes: totalSize, exists: true, totalMatched };
}

function formatUptime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  const parts: string[] = [];
  if (d > 0) parts.push(`${d}d`);
  if (h > 0 || d > 0) parts.push(`${h}h`);
  if (m > 0 || h > 0 || d > 0) parts.push(`${m}m`);
  parts.push(`${rem}s`);
  return parts.join(' ');
}

export function findEffortOption(model: ProviderModelSpec | undefined): ProviderOptionSpec | undefined {
  if (!model?.options?.length) return undefined;
  return model.options.find(opt => EFFORT_OPTION_KEYS.includes(opt.id));
}

export function normalizeEffortValueForOption(
  effort: ThinkingEffort | string,
  option: ProviderOptionSpec,
): string | null {
  const stringValues = option.values.filter((v): v is string => typeof v === 'string');
  if (stringValues.includes(effort)) return effort;
  const lowerEffort = effort.trim().toLowerCase();
  const ciDirect = stringValues.find(v => v.toLowerCase() === lowerEffort);
  if (ciDirect) return ciDirect;
  const fallbacks: Record<ThinkingEffort, string[]> = {
    low: ['low', 'medium'],
    medium: ['medium', 'low', 'high'],
    high: ['high', 'medium'],
    xhigh: ['xhigh', 'high', 'max'],
    max: ['max', 'xhigh', 'high'],
    ultra: ['ultra', 'ultrathink', 'max', 'xhigh', 'high'],
    ultrathink: ['ultrathink', 'ultra', 'max', 'xhigh', 'high'],
  };
  const candidates = fallbacks[lowerEffort as ThinkingEffort];
  if (candidates) {
    for (const candidate of candidates) {
      const hit = stringValues.find(v => v.toLowerCase() === candidate.toLowerCase());
      if (hit) return hit;
    }
  }
  return stringValues[0] ?? null;
}

export function extractCurrentEffort(
  options: NonNullable<ThreadConfigureResult['modelSelection']>['options'],
): string | undefined {
  if (!options) return undefined;
  if (Array.isArray(options)) {
    const found = options.find(o => EFFORT_OPTION_KEYS.includes(o.id));
    return found ? String(found.value) : undefined;
  }
  for (const key of EFFORT_OPTION_KEYS) {
    if (key in options) return String(options[key]);
  }
  return undefined;
}

export type ResolvedModelMatch = {
  provider: ProviderCapabilities;
  model: ProviderModelSpec;
  inferredEffort?: ThinkingEffort | (string & {});
  fallbackFrom?: { requestedAlias: string; primaryModelId: string };
};

export function resolveModelFromInput(
  rawInput: string,
  providers: ProviderCapabilities[],
  currentInstanceId?: string,
): {
  match?: ResolvedModelMatch;
  candidates?: { provider: ProviderCapabilities; model: ProviderModelSpec }[];
} {
  const cleaned = rawInput.trim();
  if (!cleaned) return {};

  const enabledProviders = providers.filter(p => p.models.length > 0);
  const activeProvider =
    enabledProviders.find(p => p.providerInstanceId === currentInstanceId) ??
    providers.find(p => p.providerInstanceId === currentInstanceId) ??
    enabledProviders[0] ??
    providers[0];

  const resolveCore = (
    rawModelExpr: string,
    initialEffort?: ThinkingEffort | (string & {}),
  ): {
    match?: ResolvedModelMatch;
    candidates?: { provider: ProviderCapabilities; model: ProviderModelSpec }[];
  } => {
    let modelToken = rawModelExpr.trim();
    if (!modelToken) return {};
    let inferredEffort = initialEffort;

    // 1. 1-based index in current provider's model list (works for both `1` and `1 xhigh`)
    if (/^\d+$/.test(modelToken) && activeProvider) {
      const idx = Number.parseInt(modelToken, 10) - 1;
      if (idx >= 0 && idx < activeProvider.models.length) {
        return { match: { provider: activeProvider, model: activeProvider.models[idx], inferredEffort } };
      }
      return {};
    }

    let scopedProviders = activeProvider
      ? [activeProvider, ...enabledProviders.filter(p => p.providerInstanceId !== activeProvider.providerInstanceId)]
      : enabledProviders;

    // 2. Explicit `<provider>/<model>` (use indexOf so multi-slash IDs like `openrouter/anthropic/claude-3.5-sonnet` stay intact)
    const slashIdx = modelToken.indexOf('/');
    if (slashIdx > 0) {
      const provQuery = modelToken.slice(0, slashIdx);
      const restModel = modelToken.slice(slashIdx + 1);
      const provLower = provQuery.toLowerCase();
      const matchedProvs = enabledProviders.filter(
        p =>
          p.providerInstanceId.toLowerCase() === provLower ||
          p.driverKind.toLowerCase() === provLower ||
          (p.displayName && p.displayName.toLowerCase() === provLower),
      );
      if (matchedProvs.length > 0 && restModel) {
        scopedProviders = matchedProvs;
        modelToken = restModel;
      }
    }

    // Handle dash/compact effort suffix like `4n-low`, `4h-xh`, `4hl`, `4nl`
    const lowerToken = modelToken.toLowerCase();
    if (!inferredEffort) {
      const lastDash = lowerToken.lastIndexOf('-');
      if (lastDash > 0) {
        const left = lowerToken.slice(0, lastDash);
        const right = lowerToken.slice(lastDash + 1);
        const eff = parseThinkingEffort(right);
        if (eff && MODEL_SHORTHANDS[left]) {
          inferredEffort = eff;
          modelToken = left;
        }
      }
    }
    if (!inferredEffort) {
      const compact = /^(4n|4c|4a|4h|3\.8f|38f|3f)(xh|xhigh|low|med|medium|high|max|ultra|l|m|h)$/.exec(lowerToken);
      if (compact) {
        inferredEffort = parseThinkingEffort(compact[2]) ?? undefined;
        modelToken = compact[1];
      }
    }

    const normalizedKey = modelToken.toLowerCase();

    // 3. Exact model id match (current provider prioritized)
    for (const prov of scopedProviders) {
      const exact = prov.models.find(m => m.id.toLowerCase() === normalizedKey);
      if (exact) return { match: { provider: prov, model: exact, inferredEffort } };
    }

    // 4. Shorthand aliases (`4n`, `4c`, `4h`, `3.8f`, `sonnet`, `opus`, `sol`, etc.)
    const aliasTargets = MODEL_SHORTHANDS[normalizedKey];
    if (aliasTargets) {
      for (let i = 0; i < aliasTargets.length; i++) {
        const targetId = aliasTargets[i];
        for (const prov of scopedProviders) {
          const hit = prov.models.find(m => m.id.toLowerCase() === targetId.toLowerCase());
          if (hit) {
            const fallbackFrom =
              i > 0 ? { requestedAlias: normalizedKey, primaryModelId: aliasTargets[0] } : undefined;
            return { match: { provider: prov, model: hit, inferredEffort, fallbackFrom } };
          }
        }
      }
    }

    // 5. Substring match within active provider first, then across enabled providers
    const findFuzzy = (provs: ProviderCapabilities[]) => {
      const hits: { provider: ProviderCapabilities; model: ProviderModelSpec }[] = [];
      for (const prov of provs) {
        for (const m of prov.models) {
          if (
            m.id.toLowerCase().includes(normalizedKey) ||
            (m.label && m.label.toLowerCase().includes(normalizedKey))
          ) {
            hits.push({ provider: prov, model: m });
          }
        }
      }
      return hits;
    };

    const scopedActive = activeProvider && scopedProviders.includes(activeProvider);
    if (scopedActive && activeProvider) {
      const localHits = findFuzzy([activeProvider]);
      if (localHits.length === 1) {
        return { match: { ...localHits[0], inferredEffort } };
      }
      if (localHits.length > 1) return { candidates: localHits };
    }

    const allHits = findFuzzy(scopedProviders);
    if (allHits.length === 1) {
      return { match: { ...allHits[0], inferredEffort } };
    }
    if (allHits.length > 1) return { candidates: allHits.slice(0, 10) };

    return {};
  };

  // Extract trailing effort token first (fixes `/model 1 xhigh` and supports native effort values like `auto`)
  const tokens = cleaned.split(/\s+/).filter(Boolean);
  if (tokens.length >= 2) {
    const tail = tokens[tokens.length - 1];
    const parsedEffort = parseThinkingEffort(tail);
    if (parsedEffort) {
      return resolveCore(tokens.slice(0, -1).join(' '), parsedEffort);
    }
    // Check if full string matches directly (e.g. display label with spaces like `Gemini 4 Neon`)
    const wholeMatch = resolveCore(cleaned);
    if (wholeMatch.match || wholeMatch.candidates?.length) {
      return wholeMatch;
    }
    // Otherwise check if trailing token is a native effort option value (e.g. `auto`) on the resolved model
    const prefixAttempt = resolveCore(tokens.slice(0, -1).join(' '));
    if (prefixAttempt.match) {
      const effortOpt = findEffortOption(prefixAttempt.match.model);
      const nativeVal = effortOpt?.values.find(
        (v): v is string => typeof v === 'string' && v.toLowerCase() === tail.toLowerCase(),
      );
      if (nativeVal) {
        return {
          match: {
            ...prefixAttempt.match,
            inferredEffort: nativeVal,
          },
        };
      }
    }
    return {};
  }

  return resolveCore(cleaned);
}

export type ThreadListRow = {
  threadId: string;
  title?: string | null;
  status?: string;
  updatedAt?: string;
};

export type RuntimeDiagnosticSnapshot = {
  uptimeSec: number;
  activeRunsForThread: number;
  activeObservedCount: number;
  activeObservedRunIds: string[];
};

export type UpdateRestartInfo = {
  mode: 'git' | 'npm-global' | 'standalone';
  fromVersion: string;
  toVersion: string;
  fromCommit?: string;
  toCommit?: string;
};

export type SlashHandlerDeps = {
  config: ResolvedPluginConfig;
  observer: Observer;
  stateDir: string;
  recentThreadsCache?: Map<string, ThreadListRow[]>;
  recentTasksCache?: Map<string, string[]>;
  sendReply: (text: string) => Promise<void>;
  sendFile?: (filePath: string, fileName: string, caption?: string) => Promise<void>;
  getRuntimeDiagnostics?: (threadId?: string) => RuntimeDiagnosticSnapshot;
  resolveActiveThread: (binding: ResolvedBinding, scope: string) => Promise<string>;
  setActiveThreadOverride: (binding: ResolvedBinding, threadId: string | null) => Promise<void>;
  getThreadConfig?: (threadId: string) => Promise<ThreadConfigureResult>;
  setThreadModel?: (threadId: string, modelSelection: NativeModelSelection) => Promise<void>;
  createThread?: (input: {
    projectId: string;
    title: string;
    modelSelection: NativeModelSelection;
  }) => Promise<{ threadId: string }>;
  stopThread?: (threadId: string, options: { reason?: string; stopDelegatedTasks?: boolean }) => Promise<void>;
  rollbackTurns: (threadId: string, turns: number, restoreFiles: boolean) => Promise<RollbackResult>;
  onBeforeUpdateRestart?: (info: UpdateRestartInfo) => Promise<void>;
  triggerGracefulRestart?: () => void;
};

export function createSlashCommandHandler(deps: SlashHandlerDeps) {
  const recentThreadsCache = deps.recentThreadsCache ?? new Map<string, ThreadListRow[]>();
  const recentTasksCache = deps.recentTasksCache ?? new Map<string, string[]>();

  const findProject = async (workspace: string): Promise<ProjectListItem> => {
    const { projects } = await deps.observer.call<{ projects: ProjectListItem[] }>('t3_project_list', { limit: 100 });
    const project = projects.find(p => samePath(p.workspaceRoot, workspace));
    if (!project) {
      throw new Error(`工作区 "${workspace}" 未在 T3 Code 中注册。`);
    }
    return project;
  };

  const getCapabilities = (search?: string) =>
    deps.observer.call<OrchestratorCapabilities>('orchestrator_capabilities', search ? { search } : {});

  const getThreadConfig = (threadId: string) =>
    deps.getThreadConfig
      ? deps.getThreadConfig(threadId)
      : deps.observer.call<ThreadConfigureResult>('t3_thread_configure', { threadId });

  const setThreadModel = async (threadId: string, modelSelection: NativeModelSelection) => {
    if (deps.setThreadModel) {
      await deps.setThreadModel(threadId, modelSelection);
      return;
    }
    await deps.observer.call('t3_thread_configure', { threadId, modelSelection });
  };

  const createNewThread = async (input: {
    projectId: string;
    title: string;
    modelSelection?: NativeModelSelection;
  }): Promise<{ threadId: string }> => {
    if (deps.createThread) {
      let sel = input.modelSelection;
      if (!sel?.model) {
        const caps = await getCapabilities();
        const firstProv = caps.providers.find(p => p.models.length > 0) ?? caps.providers[0];
        const firstModel = firstProv?.models[0]?.id;
        if (!firstProv || !firstModel) throw new Error('T3 Code 当前没有可用的 Provider 模型。');
        sel = { instanceId: firstProv.providerInstanceId, model: firstModel };
      }
      return deps.createThread({ projectId: input.projectId, title: input.title, modelSelection: sel });
    }
    return deps.observer.call<{ threadId: string }>('t3_thread_launch', {
      projectId: input.projectId,
      title: input.title,
      ...(input.modelSelection?.model ? { modelSelection: input.modelSelection } : {}),
    });
  };

  const stopThread = async (threadId: string, options: { reason?: string; stopDelegatedTasks?: boolean } = {}) => {
    if (deps.stopThread) {
      await deps.stopThread(threadId, options);
      return;
    }
    await deps.observer.call('t3_thread_interrupt', {
      threadId,
      ...(options.reason ? { reason: options.reason } : {}),
    });
  };

  return async function handleSlashCommand(
    cmd: ParsedSlashCommand,
    binding: ResolvedBinding,
    scope: string,
  ): Promise<'handled' | 'passthrough'> {
    if (cmd.name === 'help') {
      await deps.sendReply(formatSlashHelpText());
      return 'handled';
    }

    if (cmd.name === 'compact') {
      await deps.sendReply('正在压缩当前 T3 会话上下文，请稍候…');
      return 'passthrough';
    }

    if (cmd.name === 'update') {
      await handleSelfUpdate(deps);
      return 'handled';
    }

    if (cmd.name === 'log') {
      const parsed = parseLogCommandArgs(cmd.args);
      if (parsed.error) {
        await deps.sendReply(parsed.error);
        return 'handled';
      }

      const activeThreadId =
        (await readActiveThreadOverride(deps.stateDir, binding.scopeHash).catch(() => undefined)) ??
        binding.threadId ??
        '(尚未创建)';
      const pkgRoot = resolve(import.meta.dirname, '..');
      const installMode = detectInstallMode(pkgRoot);
      const runtimeDiag = deps.getRuntimeDiagnostics?.(
        activeThreadId !== '(尚未创建)' ? activeThreadId : undefined,
      );

      let runJsonCount = 0;
      let deliveredCount = 0;
      try {
        const stateEntries = await readdir(deps.stateDir);
        for (const entry of stateEntries) {
          if (entry.endsWith('.run.json')) runJsonCount++;
          else if (entry.endsWith('.delivered')) deliveredCount++;
        }
      } catch {
        // Ignore unreadable stateDir
      }

      const logFiles: { key: 'bridge' | 'gateway' | 'service'; fileName: string }[] =
        parsed.source === 'all'
          ? [
              { key: 'bridge', fileName: 'bridge.log' },
              { key: 'gateway', fileName: 'gateway.log' },
              { key: 'service', fileName: 'service.log' },
            ]
          : [{ key: parsed.source, fileName: `${parsed.source}.log` }];

      const now = new Date();
      const t3OriginSafe = deps.config.t3.origin.replace(/^https?:\/\//i, '');
      const headerLines = [
        '=== T3 Code QQBot 诊断日志 ===',
        `导出时间: ${now.toISOString()}`,
        `插件版本: v${APP_VERSION} (安装形态: ${installMode})`,
        `运行环境: Node ${process.version} · ${process.platform} (${process.arch})${runtimeDiag ? ` · 运行时长: ${formatUptime(runtimeDiag.uptimeSec)}` : ''}`,
        `当前会话: threadId=${activeThreadId} | T3=${t3OriginSafe}`,
        ...(runtimeDiag
          ? [
              `活跃状态: activeRunsForThread=${runtimeDiag.activeRunsForThread} | activeObserved=${runtimeDiag.activeObservedCount}${runtimeDiag.activeObservedRunIds.length ? ` [${runtimeDiag.activeObservedRunIds.slice(0, 8).join(', ')}]` : ''}`,
            ]
          : []),
        `桥接配置: port=${deps.config.bridge.port} | streaming=${deps.config.bridge.enableStreaming ? 'on' : 'off'} | autoSettle=${deps.config.bridge.autoSettleThread ? 'on' : 'off'} | proactiveBg=${deps.config.bridge.proactiveBackgroundReports ? 'on' : 'off'} | bindings=${deps.config.bindings.length}`,
        `状态目录: runRecords=${runJsonCount} | deliveredReceipts=${deliveredCount}`,
        `筛选条件: source=${parsed.source} | lines=${parsed.lines} | errorsOnly=${parsed.errorsOnly}`,
      ];

      const sections: string[] = [];
      let totalLinesIncluded = 0;
      let foundLogFiles = 0;
      for (const item of logFiles) {
        const logPath = join(deps.stateDir, item.fileName);
        const tail = await readLogTailLines(logPath, parsed.lines, { errorsOnly: parsed.errorsOnly });
        if (!tail.exists) {
          sections.push(`--- [${item.fileName}] (文件不存在) ---`);
          continue;
        }
        foundLogFiles++;
        totalLinesIncluded += tail.lines.length;
        const header = `--- [${item.fileName}] (导出 ${tail.lines.length} 行 / 匹配 ${tail.totalMatched} 行 / 文件总计 ${formatByteSize(tail.sizeBytes)}) ---`;
        if (tail.lines.length === 0) {
          sections.push(`${header}\n${parsed.errorsOnly ? '(最近窗口内无 WARN/ERROR 记录)' : '(暂无日志内容)'}`);
        } else {
          sections.push(`${header}\n${sanitizeDiagnosticLogText(tail.lines.join('\n'))}`);
        }
      }

      const fullContent = `${headerLines.join('\n')}\n\n${sections.join('\n\n')}\n`;

      if (!parsed.textMode && deps.sendFile) {
        const stamp = now
          .toISOString()
          .replace(/[-:]/g, '')
          .replace('T', '-')
          .slice(0, 15);
        const exportName = `t3-qqbot-diag-${stamp}.txt`;
        const stageDir = await mkdtemp(join(tmpdir(), 't3-qqbot-log-'));
        const tempFilePath = join(stageDir, exportName);
        try {
          await writeFile(tempFilePath, fullContent, { encoding: 'utf8', mode: 0o600 });
          const caption = `已打包脱敏诊断日志（v${APP_VERSION} · ${foundLogFiles} 份日志 · 共 ${totalLinesIncluded} 行），可直接转发给开发者排障。`;
          await deps.sendFile(tempFilePath, exportName, caption);
          return 'handled';
        } catch (fileErr) {
          console.warn('QQ /log file upload failed, falling back to inline text', formatQQApiError(fileErr));
          const compactLines = [
            ...headerLines,
            '',
            `（日志文件回传失败：${formatQQApiError(fileErr)}，已自动降级为精简文本摘要，发 /log text 可直接看文本）`,
            '',
            ...sections.map(sec => {
              const secLines = sec.split('\n');
              return secLines.length > 22
                ? [secLines[0], '…（仅展示末尾 20 行）', ...secLines.slice(-20)].join('\n')
                : sec;
            }),
          ];
          const textFallback = compactLines.join('\n');
          await deps.sendReply(textFallback.length > 3800 ? textFallback.slice(0, 3800) + '\n…（已截断）' : textFallback);
          return 'handled';
        } finally {
          await rm(stageDir, { recursive: true, force: true }).catch(() => {});
        }
      }

      const inlineOut = fullContent.length > 3800 ? fullContent.slice(0, 3800) + '\n…（文本模式已截断，发 /log 可导出完整文件）' : fullContent;
      await deps.sendReply(inlineOut);
      return 'handled';
    }

    const threadId = await deps.resolveActiveThread(binding, scope);

    if (cmd.name === 'status') {
      let cfgError: unknown;
      let snapError: unknown;
      const [cfgRes, snap] = await Promise.all([
        getThreadConfig(threadId).catch(error => {
          cfgError = error;
          return null;
        }),
        deps.observer.read(threadId).catch(error => {
          snapError = error;
          return null;
        }),
      ]);
      const isT3ConnFailure = (error: unknown): boolean => {
        const msg = error instanceof Error ? error.message : String(error ?? '');
        return /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|fetch failed|T3 closed|T3 CLI \(/i.test(msg);
      };
      if ((!cfgRes && !snap) || (cfgError && isT3ConnFailure(cfgError)) || (snapError && isT3ConnFailure(snapError))) {
        await deps.sendReply('无法连接本地 T3 Code 服务，请确认 T3 Code 正在运行。');
        return 'handled';
      }
      const sel = cfgRes?.modelSelection;
      const effort = extractCurrentEffort(sel?.options);
      const pendingTasks = snap?.thread.pendingBackgroundTasks?.length ?? 0;
      const isCustom = Boolean(binding.threadId && binding.threadId !== threadId);
      const runStatusText = !snap
        ? '未知（读取会话状态失败）'
        : snap.thread.activeRunId
          ? `运行中 (${snap.thread.activeRunId})`
          : '空闲';
      const lines = [
        'T3 Code QQBot 当前会话状态',
        `• 会话 ID：${threadId}${isCustom ? '（已切换，发 /use main 可回主会话）' : ''}`,
        `• 工作区：${binding.workspace}`,
        `• Provider：${sel?.instanceId ?? sel?.provider ?? snap?.thread.providerInstanceId ?? '(默认)'}`,
        `• 当前模型：${sel?.model ?? '(默认)'}${effort ? ` (思考强度: ${effort})` : ''}`,
        `• 运行状态：${runStatusText}`,
        `• 后台任务：${pendingTasks} 个`,
        `• 侧边栏自动收纳：${deps.config.bridge.autoSettleThread ? '开启' : '关闭'}`,
      ];
      await deps.sendReply(lines.join('\n'));
      return 'handled';
    }

    if (cmd.name === 'provider') {
      const caps = await getCapabilities();
      const enabled = caps.providers.filter(p => p.models.length > 0);
      const cfgRes = await getThreadConfig(threadId).catch(() => null);
      const currentInstance = cfgRes?.modelSelection?.instanceId ?? cfgRes?.modelSelection?.provider;
      const currentModel = cfgRes?.modelSelection?.model;
      const currentEffort = extractCurrentEffort(cfgRes?.modelSelection?.options);

      if (!cmd.args) {
        const lines = [
          '可用 T3 Provider 实例',
          `当前实例：${currentInstance ?? '(默认)'}`,
          '',
          ...enabled.map((p, idx) => {
            const mark = p.providerInstanceId === currentInstance ? '👉 ' : '   ';
            return `${mark}[${idx + 1}] ${p.displayName ?? p.providerInstanceId} (${p.providerInstanceId} · ${p.models.length} 个模型)`;
          }),
          '',
          '发送 /provider <编号或实例ID> 切换（例如 /provider 1）。',
        ];
        await deps.sendReply(lines.join('\n'));
        return 'handled';
      }

      const q = cmd.args.trim();
      let picked: ProviderCapabilities | undefined;
      if (/^\d+$/.test(q)) {
        const idx = Number.parseInt(q, 10) - 1;
        picked = enabled[idx];
      } else {
        const low = q.toLowerCase();
        picked =
          enabled.find(p => p.providerInstanceId.toLowerCase() === low) ??
          enabled.find(p => (p.displayName ?? '').toLowerCase() === low) ??
          enabled.find(
            p =>
              p.providerInstanceId.toLowerCase().includes(low) ||
              (p.displayName ?? '').toLowerCase().includes(low),
          );
      }
      if (!picked) {
        await deps.sendReply(`未找到匹配的 Provider "${q}"，发 /provider 查看可用编号。`);
        return 'handled';
      }
      const preservedModel = currentModel ? picked.models.find(m => m.id === currentModel) : undefined;
      const nextModelSpec = preservedModel ?? picked.models[0];
      const nextModel = nextModelSpec?.id;
      if (!nextModel) {
        await deps.sendReply(`Provider "${picked.providerInstanceId}" 当前没有可用模型。`);
        return 'handled';
      }

      const effortOpt = findEffortOption(nextModelSpec);
      let nextOptions: { id: string; value: string }[] | undefined;
      let appliedEffort: string | undefined;
      if (effortOpt && currentEffort) {
        const norm = normalizeEffortValueForOption(currentEffort, effortOpt);
        if (norm) {
          nextOptions = [{ id: effortOpt.id, value: norm }];
          appliedEffort = norm;
        }
      }

      await setThreadModel(threadId, {
        instanceId: picked.providerInstanceId,
        model: nextModel,
        ...(nextOptions ? { options: nextOptions } : {}),
      });
      const modelLine = preservedModel
        ? `已保留当前模型：${nextModel}`
        : currentModel
          ? `新实例无模型 ${currentModel}，已回退默认模型：${nextModel}`
          : `默认模型：${nextModel}`;
      await deps.sendReply(
        `已切换 Provider 为：${picked.displayName ?? picked.providerInstanceId} (${picked.providerInstanceId})\n${modelLine}${appliedEffort ? `\n思考强度：${appliedEffort}` : ''}`,
      );
      return 'handled';
    }

    if (cmd.name === 'model') {
      const [caps, cfgRes] = await Promise.all([getCapabilities(), getThreadConfig(threadId).catch(() => null)]);
      const currentInstance = cfgRes?.modelSelection?.instanceId ?? cfgRes?.modelSelection?.provider;
      const currentModel = cfgRes?.modelSelection?.model;
      const currentEffort = extractCurrentEffort(cfgRes?.modelSelection?.options);
      const enabled = caps.providers.filter(p => p.models.length > 0);
      const activeProvider =
        enabled.find(p => p.providerInstanceId === currentInstance) ?? enabled[0];

      if (!cmd.args) {
        const lines = [
          '可用模型列表',
          `当前 Provider：${activeProvider?.displayName ?? currentInstance ?? '(默认)'}`,
          `当前模型：${currentModel ?? '(默认)'}${currentEffort ? ` · 思考强度 ${currentEffort}` : ''}`,
          '',
          ...(activeProvider?.models ?? []).map((m, idx) => {
            const mark = m.id === currentModel ? '👉 ' : '   ';
            return `${mark}[${idx + 1}] ${m.label ?? m.id} (${m.id})`;
          }),
          '',
          '快捷切换：/model 1 · /model 4n · /model 4h xhigh · /model 3.8f · /model sol · /model provider/model · /model all',
        ];
        await deps.sendReply(lines.join('\n'));
        return 'handled';
      }

      if (cmd.args.trim().toLowerCase() === 'all' || cmd.args.trim() === '全部') {
        const exampleItems = enabled
          .slice(0, 2)
          .map(p => (p.models[0] ? `/model ${p.providerInstanceId}/${p.models[0].id}` : null))
          .filter((item): item is string => Boolean(item));
        const exampleText = exampleItems.length > 0 ? exampleItems.join(' · ') : '/model <provider>/<model>';
        const lines = [
          '全部可用供应商与模型一览',
          `当前：${activeProvider?.displayName ?? currentInstance ?? '(默认)'} / ${currentModel ?? '(默认)'}${currentEffort ? ` · ${currentEffort}` : ''}`,
          '',
          ...enabled.flatMap(p => [
            `▸ ${p.displayName ?? p.providerInstanceId} (${p.providerInstanceId})`,
            ...p.models.map(m => {
              const isCur = p.providerInstanceId === currentInstance && m.id === currentModel;
              return `${isCur ? '  👉 ' : '     '}${m.id}`;
            }),
          ]),
          '',
          `跨供应商切换示例：${exampleText}`,
        ];
        await deps.sendReply(lines.join('\n'));
        return 'handled';
      }

      let resolved = resolveModelFromInput(cmd.args, caps.providers, currentInstance);
      if (!resolved.match && !resolved.candidates?.length) {
        const searchTerm = cmd.args.trim().split(/\s+/)[0].split('/').pop() ?? cmd.args.trim();
        const searched = await getCapabilities(searchTerm).catch(() => null);
        if (searched?.providers?.length) {
          resolved = resolveModelFromInput(cmd.args, searched.providers, currentInstance);
        }
      }
      if (resolved.candidates?.length) {
        const lines = [
          `找到多个匹配模型，请输入更精确的编号或名称：`,
          ...resolved.candidates.map(c => `• ${c.provider.providerInstanceId}/${c.model.id} (${c.model.label ?? c.model.id})`),
        ];
        await deps.sendReply(lines.join('\n'));
        return 'handled';
      }
      if (!resolved.match) {
        await deps.sendReply(`未匹配到模型 "${cmd.args}"。发送 /model 查看当前可用模型列表，或发 /model all 查看全部。`);
        return 'handled';
      }

      const { provider, model, inferredEffort, fallbackFrom } = resolved.match;
      const effortOpt = findEffortOption(model);
      const desiredEffort = inferredEffort ?? currentEffort;
      let nextOptions: { id: string; value: string }[] | undefined;
      let appliedEffort: string | undefined;
      if (effortOpt && desiredEffort) {
        const norm = normalizeEffortValueForOption(desiredEffort, effortOpt);
        if (norm) {
          nextOptions = [{ id: effortOpt.id, value: norm }];
          appliedEffort = norm;
        }
      }

      await setThreadModel(threadId, {
        instanceId: provider.providerInstanceId,
        model: model.id,
        ...(nextOptions ? { options: nextOptions } : {}),
      });
      const fallbackNotice = fallbackFrom
        ? `\n提示：当前实例无 ${fallbackFrom.requestedAlias}（${fallbackFrom.primaryModelId}），已回退至 ${model.id}`
        : '';
      await deps.sendReply(
        `已切换模型：${model.label ?? model.id} (${model.id})\nProvider：${provider.displayName ?? provider.providerInstanceId}${appliedEffort ? `\n思考强度：${appliedEffort}` : ''}${fallbackNotice}`,
      );
      return 'handled';
    }

    if (cmd.name === 'think') {
      const [caps, cfgRes] = await Promise.all([getCapabilities(), getThreadConfig(threadId).catch(() => null)]);
      const currentInstance = cfgRes?.modelSelection?.instanceId ?? cfgRes?.modelSelection?.provider;
      const currentModelId = cfgRes?.modelSelection?.model;
      const currentEffort = extractCurrentEffort(cfgRes?.modelSelection?.options);
      const prov =
        caps.providers.find(p => p.providerInstanceId === currentInstance) ??
        caps.providers.find(p => p.driverKind === currentInstance);
      const modelSpec = prov?.models.find(m => m.id === currentModelId);
      const effortOpt = findEffortOption(modelSpec);

      if (modelSpec && !effortOpt) {
        await deps.sendReply(`当前模型（${modelSpec.label ?? modelSpec.id}）不支持调整思考强度。`);
        return 'handled';
      }

      if (!cmd.args) {
        const allowed = effortOpt ? effortOpt.values.join(' / ') : 'low / medium / high / xhigh / max / ultra';
        await deps.sendReply(
          `当前思考强度：${currentEffort ?? '默认'}\n当前模型支持档位：${allowed}\n示例：/think low（或 /t l）· /think high · /think xh`,
        );
        return 'handled';
      }

      const rawArg = cmd.args.trim();
      const parsed = parseThinkingEffort(rawArg);
      const nativeValues = effortOpt?.values.filter((v): v is string => typeof v === 'string') ?? [];
      const nativeDirect = nativeValues.find(v => v.toLowerCase() === rawArg.toLowerCase());

      if (!parsed && !nativeDirect) {
        const supportedHint =
          nativeValues.length > 0 ? nativeValues.join(' / ') : 'low(l) / medium(m) / high(h) / xhigh(xh) / max / ultra';
        await deps.sendReply(`无法识别思考强度 "${cmd.args}"。支持：${supportedHint}。`);
        return 'handled';
      }
      if (!currentModelId) {
        await deps.sendReply('当前会话尚未绑定具体模型，请先发 /model 选定一个模型。');
        return 'handled';
      }
      const optionId = effortOpt?.id ?? 'thought_level';
      const applied = nativeDirect ?? (effortOpt ? normalizeEffortValueForOption(parsed!, effortOpt) ?? parsed! : parsed!);

      await setThreadModel(threadId, {
        ...(currentInstance ? { instanceId: currentInstance } : {}),
        model: currentModelId,
        options: [{ id: optionId, value: applied }],
      });
      await deps.sendReply(`已切换思考强度：${applied}（模型：${currentModelId}）`);
      return 'handled';
    }

    if (cmd.name === 'new') {
      const [project, cfgRes] = await Promise.all([
        findProject(binding.workspace),
        getThreadConfig(threadId).catch(() => null),
      ]);
      const title = cmd.args || `QQ ${scope.startsWith('group:') ? '群聊' : '私聊'} ${new Date().toISOString().slice(5, 16).replace('T', ' ')}`;
      const inheritedSel: NativeModelSelection | undefined = cfgRes?.modelSelection?.model
        ? {
            ...(cfgRes.modelSelection.instanceId ? { instanceId: cfgRes.modelSelection.instanceId } : {}),
            ...(cfgRes.modelSelection.provider && !cfgRes.modelSelection.instanceId
              ? { instanceId: cfgRes.modelSelection.provider }
              : {}),
            model: cfgRes.modelSelection.model,
            ...(cfgRes.modelSelection.options ? { options: cfgRes.modelSelection.options } : {}),
          }
        : undefined;
      const created = await createNewThread({
        projectId: project.id,
        title,
        modelSelection: inheritedSel,
      });
      if (!created?.threadId) throw new Error('T3 Code 未返回新会话 threadId');
      await deps.setActiveThreadOverride(binding, created.threadId);
      await deps.sendReply(
        `已开启全新 T3 会话并自动切换：\n• 新会话 ID：${created.threadId}\n• 标题：${title}\n（旧会话完整保留在 T3 中，发 /threads 或 /use main 可随时切回）`,
      );
      return 'handled';
    }

    if (cmd.name === 'threads') {
      const project = await findProject(binding.workspace);
      const list = await deps.observer.call<{ threads?: ThreadListRow[]; items?: ThreadListRow[] }>('t3_thread_list', {
        projectId: project.id,
        limit: 10,
      });
      const rows = (list.threads ?? list.items ?? []).slice(0, 10);
      recentThreadsCache.set(binding.scopeHash, rows);
      if (rows.length === 0) {
        await deps.sendReply('当前项目下暂无 T3 会话。发送 /new 创建新会话。');
        return 'handled';
      }
      const lines = [
        `当前项目最近 ${rows.length} 条 T3 会话：`,
        '',
        ...rows.map((row, idx) => {
          const mark = row.threadId === threadId ? '👉 ' : '   ';
          return `${mark}[${idx + 1}] ${row.title || '(无标题)'} (${row.status ?? 'idle'})\n      ${row.threadId}`;
        }),
        '',
        '发送 /use <编号或threadId> 切换，或发 /use main 切回配置默认主会话。',
      ];
      await deps.sendReply(lines.join('\n'));
      return 'handled';
    }

    if (cmd.name === 'use') {
      const targetArg = cmd.args.trim();
      if (!targetArg) {
        await deps.sendReply('用法：/use <编号|threadId|main>。先发 /threads 可查看编号列表。');
        return 'handled';
      }
      if (targetArg.toLowerCase() === 'main' || targetArg === '主会话') {
        if (!binding.threadId) {
          await deps.sendReply('config.json 中未配置固定主会话 threadId；请用 /threads 查看后以 /use <编号> 切换。');
          return 'handled';
        }
        await deps.setActiveThreadOverride(binding, null);
        await deps.sendReply(`已切回配置主会话：${binding.threadId}`);
        return 'handled';
      }
      let nextThreadId = targetArg;
      let boundProject: ProjectListItem | undefined;
      if (/^\d+$/.test(targetArg)) {
        let cached = recentThreadsCache.get(binding.scopeHash);
        const idx = Number.parseInt(targetArg, 10) - 1;
        if (!cached) {
          boundProject = await findProject(binding.workspace);
          const list = await deps.observer.call<{ threads?: ThreadListRow[]; items?: ThreadListRow[] }>(
            't3_thread_list',
            { projectId: boundProject.id, limit: 10 },
          );
          cached = (list.threads ?? list.items ?? []).slice(0, 10);
          recentThreadsCache.set(binding.scopeHash, cached);
        }
        if (!cached[idx]) {
          await deps.sendReply('未找到该编号，请先发送 /threads 刷新列表后再执行 /use <编号>。');
          return 'handled';
        }
        nextThreadId = cached[idx].threadId;
      }
      // Verify readable and enforce project boundary when projectId is reported
      const snap = await deps.observer.read(nextThreadId);
      if (snap.thread.projectId) {
        boundProject ??= await findProject(binding.workspace);
        if (snap.thread.projectId !== boundProject.id) {
          await deps.sendReply(
            `目标会话 ${nextThreadId} 属于其他项目（${snap.thread.projectId}），与当前绑定工作区（${binding.workspace}）不一致，已拒绝切换。`,
          );
          return 'handled';
        }
      }
      await deps.setActiveThreadOverride(binding, nextThreadId);
      await deps.sendReply(
        `已切换至 T3 会话：${nextThreadId}\n历史条目数：${snap.thread.itemCount ?? snap.items.length}`,
      );
      return 'handled';
    }

    if (cmd.name === 'rewind') {
      const parsed = parseRewindTurnsArg(cmd.args);
      if (parsed.error) {
        await deps.sendReply(parsed.error);
        return 'handled';
      }
      const turns = parsed.turns ?? 1;
      const restoreFiles = parsed.restoreFiles ?? false;
      const res = await deps.rollbackTurns(threadId, turns, restoreFiles);
      const modeLabel = res.restoreFiles ? '对话 + 工作区文件' : '仅对话上下文（不改动工作区文件）';
      const targetDesc = res.targetOrdinal === 0 ? '会话起点' : `第 ${res.targetOrdinal} 轮结束位置`;
      await deps.sendReply(
        `已在当前 T3 会话原地撤回最近 ${res.rolledBackTurns} 轮：\n• 回溯位置：${targetDesc}\n• 撤回模式：${modeLabel}\n• 剩余有效轮次：${res.remainingTurns} 轮`,
      );
      return 'handled';
    }

    const collectActiveTasks = async () => {
      const snap = await deps.observer.read(threadId, 'activity');
      const pendingTasks = snap.thread.pendingBackgroundTasks ?? [];
      const activeSubagents = snap.items.filter(
        item => item.type === 'subagent' && ['pending', 'running', 'waiting'].includes(item.status),
      );
      const seen = new Set<string>();
      const entries: { id: string; line: string }[] = [];
      for (const t of pendingTasks) {
        if (seen.has(t.taskId)) continue;
        seen.add(t.taskId);
        entries.push({ id: t.taskId, line: `${t.taskId} (${t.kind})` });
      }
      for (const s of activeSubagents) {
        if (seen.has(s.itemId)) continue;
        seen.add(s.itemId);
        entries.push({ id: s.itemId, line: `${s.itemId} — ${s.title ?? '子任务'} [${s.status}]` });
      }
      return entries;
    };

    if (cmd.name === 'tasks') {
      const entries = await collectActiveTasks();
      recentTasksCache.set(
        binding.scopeHash,
        entries.map(e => e.id),
      );
      if (entries.length === 0) {
        await deps.sendReply('当前会话没有正在运行的后台任务。');
        return 'handled';
      }
      const lines = ['当前运行中的后台/委派任务：', ''];
      entries.forEach((entry, idx) => {
        lines.push(`[${idx + 1}] ${entry.line}`);
      });
      lines.push('', '发 /cancel <编号|taskId> 或 /cancel all 可取消，发 /stop 可中断主会话当前轮次。');
      await deps.sendReply(lines.join('\n'));
      return 'handled';
    }

    if (cmd.name === 'cancel') {
      const arg = cmd.args.trim();
      if (!arg) {
        await stopThread(threadId, {
          reason: 'Stopped by user via QQ /stop command',
          stopDelegatedTasks: false,
        });
        await deps.sendReply('已发送中断指令，停止当前 T3 会话正在执行的轮次。');
        return 'handled';
      }
      if (arg.toLowerCase() === 'all') {
        await stopThread(threadId, {
          reason: 'Stopped via QQ /cancel all',
          stopDelegatedTasks: true,
        });
        await deps.sendReply('已中断主会话并停止全部关联后台委派任务。');
        return 'handled';
      }
      let targetTaskId = arg;
      if (/^\d+$/.test(arg)) {
        let cached = recentTasksCache.get(binding.scopeHash);
        if (!cached) {
          const entries = await collectActiveTasks();
          cached = entries.map(e => e.id);
          recentTasksCache.set(binding.scopeHash, cached);
        }
        const idx = Number.parseInt(arg, 10) - 1;
        if (!cached[idx]) {
          await deps.sendReply(`未找到编号 ${arg} 对应的后台任务，请先发送 /tasks 查看最新任务列表。`);
          return 'handled';
        }
        targetTaskId = cached[idx];
      }
      await deps.observer.call('task_cancel', {
        taskId: targetTaskId,
        reason: 'Cancelled by user via QQ /cancel command',
      });
      await deps.sendReply(`已取消后台任务：${targetTaskId}`);
      return 'handled';
    }

    return 'passthrough';
  };
}

export function compareSemver(a: string, b: string): number {
  const parse = (v: string) => {
    const cleaned = v.trim().replace(/^v/i, '').split('+')[0];
    const dashIdx = cleaned.indexOf('-');
    const coreStr = dashIdx >= 0 ? cleaned.slice(0, dashIdx) : cleaned;
    const preStr = dashIdx >= 0 ? cleaned.slice(dashIdx + 1) : '';
    const core = coreStr.split('.').map(part => Number.parseInt(part, 10) || 0);
    const pre = preStr ? preStr.split('.').filter(Boolean) : [];
    return { core, pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < Math.max(pa.core.length, pb.core.length, 3); i++) {
    const da = pa.core[i] ?? 0;
    const db = pb.core[i] ?? 0;
    if (da !== db) return da > db ? 1 : -1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const maxPre = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < maxPre; i++) {
    const ia = pa.pre[i];
    const ib = pb.pre[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    if (ia === ib) continue;
    const aNum = /^\d+$/.test(ia);
    const bNum = /^\d+$/.test(ib);
    if (aNum && bNum) {
      const na = Number.parseInt(ia, 10);
      const nb = Number.parseInt(ib, 10);
      if (na !== nb) return na > nb ? 1 : -1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else {
      return ia > ib ? 1 : -1;
    }
  }
  return 0;
}

export function detectInstallMode(pkgRoot: string): 'git' | 'npm-global' | 'standalone' {
  if (existsSync(join(pkgRoot, '.git'))) return 'git';
  const normalized = pkgRoot.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const suffix = '/node_modules/t3-code-qqbot';
  if (!normalized.endsWith(suffix)) return 'standalone';
  // Never misclassify npx cache or package manager caches as global installs
  if (
    normalized.includes('/_npx/') ||
    normalized.includes('/npm-cache/') ||
    normalized.includes('/.npm/_cacache/') ||
    normalized.includes('/pnpm-cache/') ||
    normalized.includes('/yarn/cache/')
  ) {
    return 'standalone';
  }
  // If parent directory of node_modules has a local project package.json, treat as local dev (not npm-global)
  const nodeModulesParent = resolve(pkgRoot, '..', '..');
  if (existsSync(join(nodeModulesParent, 'package.json'))) {
    return 'standalone';
  }
  const beforeNodeModules = normalized.slice(0, -suffix.length);
  if (
    /(?:^|\/)(?:lib|npm|nodejs|npm-global|\.npm-global|\.npm-packages|node_global|global|prefix)$/.test(
      beforeNodeModules,
    ) ||
    beforeNodeModules.includes('/appdata/roaming/npm') ||
    beforeNodeModules.includes('/.nvm/') ||
    beforeNodeModules.includes('/volta/') ||
    beforeNodeModules.includes('/fnm/') ||
    beforeNodeModules.includes('/pnpm/global') ||
    beforeNodeModules.includes('/scoop/')
  ) {
    return 'npm-global';
  }
  return 'standalone';
}

export function formatGitUpdateError(error: unknown): string {
  const errObj = error as { stderr?: string; stdout?: string; message?: string } | undefined;
  const combined = `${errObj?.stderr ?? ''}\n${errObj?.message ?? String(error ?? '')}`.trim();
  if (/not currently on a branch|HEAD detached|no tracking information|specify which branch/i.test(combined)) {
    return '当前源码仓库处于游离分支（detached HEAD）或未配置上游跟踪分支，无法自动拉取。请手动在仓库目录切换分支（如 git checkout main）后再试。';
  }
  if (/local changes|overwritten by merge|unstaged changes|uncommitted changes/i.test(combined)) {
    return '当前源码目录存在未提交的本地修改，已取消自动拉取。请先提交或暂存本地改动后再试。';
  }
  if (/not possible to fast-forward|diverging|cannot fast-forward/i.test(combined)) {
    return '本地分支与远程分支存在分叉，无法以 --ff-only 安全更新，请手动执行 git pull 处理。';
  }
  if (/could not resolve host|unable to access|authentication failed|timed out|connection refused/i.test(combined)) {
    return '从远程仓库拉取源码失败（网络或认证异常），请检查网络连接后重试。';
  }
  const firstLine = combined.split(/\r?\n/).find(line => line.trim()) ?? '未知 git 错误';
  return `拉取源码失败：${firstLine.slice(0, 180)}`;
}

export function verifyTarballIntegrity(
  bytes: Buffer,
  dist: { integrity?: string; shasum?: string } | undefined,
): void {
  const integrity = dist?.integrity?.trim();
  if (integrity) {
    const tokens = integrity.split(/\s+/).filter(Boolean);
    const supported = new Map<string, string>([
      ['sha512', 'sha512'],
      ['sha384', 'sha384'],
      ['sha256', 'sha256'],
    ]);
    let verified = false;
    let sawSupported = false;
    for (const token of tokens) {
      const dash = token.indexOf('-');
      if (dash <= 0) continue;
      const algo = supported.get(token.slice(0, dash).toLowerCase());
      const expectedB64 = token.slice(dash + 1);
      if (!algo || !expectedB64) continue;
      sawSupported = true;
      const actualBuf = createHash(algo).update(bytes).digest();
      const expectedBuf = Buffer.from(expectedB64, 'base64');
      if (actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf)) {
        verified = true;
        break;
      }
    }
    if (sawSupported) {
      if (!verified) {
        throw new Error('下载的 npm 更新包完整性校验（integrity）失败，已中止更新。');
      }
      return;
    }
  }

  const shasum = dist?.shasum?.trim().toLowerCase();
  if (shasum) {
    const actualHex = createHash('sha1').update(bytes).digest('hex').toLowerCase();
    const actualBuf = Buffer.from(actualHex, 'utf8');
    const expectedBuf = Buffer.from(shasum, 'utf8');
    if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
      throw new Error('下载的 npm 更新包校验和（shasum）不匹配，已中止更新。');
    }
    return;
  }

  throw new Error('npm 更新包元数据缺少完整性校验信息（integrity/shasum），已中止更新。');
}

function buildNodeToolEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const nodeDir = dirname(process.execPath);
  const pathKey = Object.keys(env).find(k => k.toLowerCase() === 'path') ?? 'PATH';
  const existing = env[pathKey] ?? '';
  const sep = process.platform === 'win32' ? ';' : ':';
  env[pathKey] = existing ? `${nodeDir}${sep}${existing}` : nodeDir;
  return env;
}

async function runNpm(args: string[], cwd: string, timeout = 120_000): Promise<{ stdout: string; stderr: string }> {
  const env = buildNodeToolEnv();
  if (process.platform === 'win32') {
    const npmCliJs = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (existsSync(npmCliJs)) {
      return execFileAsync(process.execPath, [npmCliJs, ...args], { cwd, env, windowsHide: true, timeout });
    }
    return execFileAsync('npm.cmd', args, { cwd, env, shell: true, windowsHide: true, timeout });
  }
  return execFileAsync('npm', args, { cwd, env, windowsHide: true, timeout });
}

export const DEFAULT_GITHUB_REPO = 'Shiratsuk1/t3-code-qqbot';
export const DEFAULT_GITHUB_BRANCH = 'main';
export const GITHUB_COMMIT_MARKER_FILE = '.github-commit';

export type SelfUpdateOptions = {
  pkgRoot?: string;
  currentVersion?: string;
  githubRepo?: string;
  githubBranch?: string;
  githubApiBaseUrl?: string;
  githubTarballBaseUrl?: string;
  fetchImpl?: typeof fetch;
  /** @deprecated kept for backwards compatibility */
  registryUrl?: string;
  /** @deprecated kept for backwards compatibility */
  npmGlobalPrefix?: string;
};

let selfUpdateInFlight = false;

export async function handleSelfUpdate(deps: SlashHandlerDeps, options: SelfUpdateOptions = {}): Promise<void> {
  if (selfUpdateInFlight) {
    await deps.sendReply('已有更新任务正在进行中，请等待当前更新完成后再试。');
    return;
  }
  selfUpdateInFlight = true;
  try {
    const pkgRoot = options.pkgRoot ?? resolve(import.meta.dirname, '..');
    const currentVersion = options.currentVersion ?? APP_VERSION;
    const mode = detectInstallMode(pkgRoot);

    if (mode === 'git') {
      await deps.sendReply('正在从 GitHub 拉取最新源码并检查更新…');
      const env = buildNodeToolEnv();
      let before: string;
      let after: string;
      try {
        before = (
          await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], { cwd: pkgRoot, env, windowsHide: true })
        ).stdout.trim();
        await execFileAsync('git', ['pull', '--ff-only'], { cwd: pkgRoot, env, windowsHide: true, timeout: 60_000 });
        after = (
          await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], { cwd: pkgRoot, env, windowsHide: true })
        ).stdout.trim();
      } catch (gitError) {
        await deps.sendReply(formatGitUpdateError(gitError));
        return;
      }
      if (before === after) {
        await deps.sendReply(`当前已是 GitHub 最新源码版本（v${currentVersion} · ${after}），无需更新。`);
        return;
      }
      await runNpm(['install', '--no-audit', '--no-fund'], pkgRoot, 120_000);
      await runNpm(['run', 'build'], pkgRoot, 120_000);
      const updatedPkgRaw = await readFile(join(pkgRoot, 'package.json'), 'utf8').catch(() => '{}');
      const toVersion = (JSON.parse(updatedPkgRaw) as { version?: string }).version?.trim() || currentVersion;
      await deps.onBeforeUpdateRestart?.({
        mode: 'git',
        fromVersion: currentVersion,
        toVersion,
        fromCommit: before,
        toCommit: after,
      });
      await deps.sendReply(`源码更新完成（${before} -> ${after}），正在热重启服务以加载新版…`);
      if (deps.triggerGracefulRestart) {
        setTimeout(() => deps.triggerGracefulRestart!(), 800);
      }
      return;
    }

    // Unified GitHub main branch update for both npm-global and standalone installations
    const repo = options.githubRepo ?? DEFAULT_GITHUB_REPO;
    const branch = options.githubBranch ?? DEFAULT_GITHUB_BRANCH;
    const apiBase = (options.githubApiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '');
    const tarballBase = (options.githubTarballBaseUrl ?? 'https://codeload.github.com').replace(/\/+$/, '');
    const fetchImpl = options.fetchImpl ?? fetch;

    const commitApiUrl = `${apiBase}/repos/${repo}/commits/${encodeURIComponent(branch)}`;
    const res = await fetchImpl(commitApiUrl, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `t3-code-qqbot/${currentVersion}`,
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      await deps.sendReply(`当前版本：v${currentVersion}。检查 GitHub 最新提交失败 (HTTP ${res.status})。`);
      return;
    }
    const meta = (await res.json()) as { sha?: string };
    const remoteSha = meta.sha?.trim() ?? '';
    if (!/^[0-9a-f]{7,40}$/i.test(remoteSha)) {
      await deps.sendReply(`当前版本：v${currentVersion}。GitHub 返回的提交信息无效。`);
      return;
    }
    const shortSha = remoteSha.slice(0, 7);
    const markerPath = join(pkgRoot, GITHUB_COMMIT_MARKER_FILE);
    const localCommit = (await readFile(markerPath, 'utf8').catch(() => '')).trim();
    const localShort = localCommit ? localCommit.slice(0, 7) : undefined;
    if (localCommit && localCommit.toLowerCase() === remoteSha.toLowerCase()) {
      await deps.sendReply(`当前已是 GitHub 最新提交（v${currentVersion} · ${shortSha}），无需更新。`);
      return;
    }

    await deps.sendReply(
      `发现 GitHub 新提交 ${shortSha}（当前 v${currentVersion}${localShort ? ` · ${localShort}` : ''}），正在从 GitHub 拉取最新源码并构建…`,
    );

    const tarballUrl = `${tarballBase}/${repo}/tar.gz/${remoteSha}`;
    const stageDir = await mkdtemp(join(tmpdir(), 't3-qqbot-github-update-'));
    try {
      const tgzPath = join(stageDir, `t3-code-qqbot-${shortSha}.tar.gz`);
      const extractDir = join(stageDir, 'extracted');
      await mkdir(extractDir, { recursive: true });

      const dl = await fetchImpl(tarballUrl, {
        headers: { 'User-Agent': `t3-code-qqbot/${currentVersion}` },
        signal: AbortSignal.timeout(60_000),
      });
      if (!dl.ok) throw new Error(`从 GitHub 下载更新包失败 (HTTP ${dl.status})`);
      const bytes = Buffer.from(await dl.arrayBuffer());
      await writeFile(tgzPath, bytes);

      await execFileAsync('tar', ['-xzf', tgzPath, '-C', extractDir], { windowsHide: true, timeout: 60_000 });
      const entries = await readdir(extractDir, { withFileTypes: true });
      const topDir = entries.find(e => e.isDirectory() && existsSync(join(extractDir, e.name, 'package.json')));
      if (!topDir) {
        throw new Error('下载的 GitHub 源码包结构不完整（未找到根目录 package.json）');
      }
      const unpackedRepoDir = join(extractDir, topDir.name);

      // Build cleanly inside isolated staging directory before touching pkgRoot
      await runNpm(['install', '--no-audit', '--no-fund'], unpackedRepoDir, 180_000);
      await runNpm(['run', 'build'], unpackedRepoDir, 120_000);
      if (!existsSync(join(unpackedRepoDir, 'dist', 'bridge.mjs')) || !existsSync(join(unpackedRepoDir, 'package.json'))) {
        throw new Error('GitHub 源码构建结果不完整（缺少 dist/bridge.mjs 或 package.json）');
      }

      const oldPkgRaw = await readFile(join(pkgRoot, 'package.json'), 'utf8').catch(() => '{}');
      const newPkgRaw = await readFile(join(unpackedRepoDir, 'package.json'), 'utf8');
      const oldDeps = JSON.stringify((JSON.parse(oldPkgRaw) as { dependencies?: unknown }).dependencies ?? {});
      const newDeps = JSON.stringify((JSON.parse(newPkgRaw) as { dependencies?: unknown }).dependencies ?? {});
      const latestVersion = (JSON.parse(newPkgRaw) as { version?: string }).version?.trim() || currentVersion;

      // Replace runtime files only — never touch config.json, credentials.json, or state/
      for (const entry of [
        'dist',
        'docs',
        'scripts',
        'package.json',
        'README.md',
        'LICENSE',
        'config.example.json',
        'credentials.example.json',
      ]) {
        const src = join(unpackedRepoDir, entry);
        if (!existsSync(src)) continue;
        const dst = join(pkgRoot, entry);
        await cp(src, dst, { recursive: true, force: true });
      }

      if (oldDeps !== newDeps) {
        await runNpm(['install', '--omit=dev', '--no-audit', '--no-fund'], pkgRoot, 180_000);
      }
      await writeFile(markerPath, `${remoteSha}\n`, 'utf8');

      await deps.onBeforeUpdateRestart?.({
        mode,
        fromVersion: currentVersion,
        toVersion: latestVersion,
        ...(localShort ? { fromCommit: localShort } : {}),
        toCommit: shortSha,
      });
      await deps.sendReply(
        `已从 GitHub 更新至 v${latestVersion}（${localShort ? `${localShort} -> ` : ''}${shortSha}），正在热重启服务以加载新版…`,
      );
      if (deps.triggerGracefulRestart) {
        setTimeout(() => deps.triggerGracefulRestart!(), 800);
      }
    } finally {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
  } finally {
    selfUpdateInFlight = false;
  }
}

export async function readActiveThreadOverride(stateDir: string, scopeHash: string): Promise<string | undefined> {
  const file = join(stateDir, 'bindings', `${scopeHash}.thread`);
  const text = await readFile(file, 'utf8').catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  });
  return text.trim() || undefined;
}

export async function writeActiveThreadOverride(
  stateDir: string,
  scopeHash: string,
  threadId: string | null,
): Promise<void> {
  const dir = join(stateDir, 'bindings');
  const file = join(dir, `${scopeHash}.thread`);
  if (!threadId) {
    await unlink(file).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    });
    return;
  }
  await mkdir(dir, { recursive: true });
  await writeFile(file, threadId + '\n', { mode: 0o600 });
}
