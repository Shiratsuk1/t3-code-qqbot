import { realpathSync } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import path, { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS,
  DEFAULT_DOWNLOAD_TOTAL_TIMEOUT_MS,
  DEFAULT_MAX_ATTACHMENTS_PER_MESSAGE,
  DEFAULT_MAX_INBOUND_ATTACHMENT_BYTES,
  DEFAULT_UPLOAD_TIMEOUT_MS,
  digest,
  isValidAttachmentHostPattern,
} from './protocol.ts';
import type {
  Credentials,
  RawPluginConfig,
  ResolvedBinding,
  ResolvedPluginConfig,
} from './types.ts';

export const APP_VERSION = '1.2.8';
export const SELF_UPDATE_EXIT_CODE = 75;

export const LEGACY_DEFAULT_ATTACHMENT_HOSTS = [
  'multimedia.nt.qq.com.cn',
  'multimedia.nt.qq.com',
  'gchat.qpic.cn',
  'c2cpicdw.qpic.cn',
];

/**
 * Default inbound attachment host allowlist is empty (= allow any public HTTPS host
 * protected by built-in SSRF checks: HTTPS-only, no non-default ports/userinfo, no IP
 * literals, no localhost, and DNS private/loopback/link-local/CGNAT IP blocking).
 * Users who need strict corporate allowlisting can populate `attachmentHosts` in config.json.
 */
export const DEFAULT_ATTACHMENT_HOSTS: string[] = [];

export const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isMainModule(metaUrl: string, argv1: string | undefined = process.argv[1]): boolean {
  if (!argv1) return false;
  const resolved = resolve(argv1);
  if (metaUrl === pathToFileURL(resolved).href) return true;
  try {
    return metaUrl === pathToFileURL(realpathSync(resolved)).href;
  } catch {
    return false;
  }
}

export function isLoopbackOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return (url.protocol === 'http:' || url.protocol === 'https:') && LOOPBACK_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

export function normalizePathForCompare(targetPath: string, platform: NodeJS.Platform = process.platform): string {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const normalized = pathImpl.resolve(targetPath);
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function samePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  return normalizePathForCompare(a, platform) === normalizePathForCompare(b, platform);
}

export function isSameOrInsidePath(
  candidate: string,
  parent: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const normCandidate = normalizePathForCompare(candidate, platform);
  const normParent = normalizePathForCompare(parent, platform);
  if (normCandidate === normParent) return true;
  const rel = pathImpl.relative(normParent, normCandidate);
  return Boolean(rel) && rel !== '..' && !rel.startsWith('..' + pathImpl.sep) && !pathImpl.isAbsolute(rel);
}

export function isPlaceholderValue(value: string | undefined): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  return /^(REPLACE_WITH_|YOUR_)/i.test(trimmed);
}

export function isPlaceholderScope(scope: string): boolean {
  const trimmed = scope.trim();
  const body = trimmed.replace(/^(c2c|group):/i, '');
  return isPlaceholderValue(trimmed) || isPlaceholderValue(body);
}

export function isHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function scopeToHash(scope: string): string {
  const trimmed = scope.trim();
  if (/^sha256:[a-f0-9]{64}$/i.test(trimmed)) {
    return trimmed.slice('sha256:'.length).toLowerCase();
  }
  if (!/^(c2c|group):.+$/i.test(trimmed)) {
    throw new Error(
      `无效的绑定 scope "${scope}"。应为 "c2c:<user_openid>"、"group:<group_openid>" 或 "sha256:<64位十六进制>"。`,
    );
  }
  if (isPlaceholderScope(trimmed)) {
    throw new Error(
      `绑定 scope "${trimmed}" 仍为占位符，请运行 "t3-qqbot bind" 绑定真实的 QQ openid。`,
    );
  }
  return digest(trimmed);
}

function resolveRelative(baseDir: string, maybeRelative: string): string {
  return isAbsolute(maybeRelative) ? resolve(maybeRelative) : resolve(baseDir, maybeRelative);
}

export function parseConfig(raw: RawPluginConfig, configPath: string): ResolvedPluginConfig {
  const absConfigPath = resolve(configPath);
  const configDir = dirname(absConfigPath);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('配置文件必须是 JSON 对象。');
  }
  if (typeof raw.stateDir !== 'string' || !raw.stateDir.trim()) {
    throw new Error('配置缺少有效的 "stateDir"（不能为空）。');
  }
  if (!raw.t3 || typeof raw.t3 !== 'object' || Array.isArray(raw.t3)) {
    throw new Error('配置缺少有效的 "t3" 对象。');
  }
  if (!raw.t3.origin || typeof raw.t3.origin !== 'string' || !raw.t3.origin.trim()) {
    throw new Error('配置缺少 "t3.origin"。');
  }
  if (!isLoopbackOrigin(raw.t3.origin.trim())) {
    throw new Error(`配置项 "t3.origin" 必须指向本机回环地址（127.0.0.1 / localhost / ::1），当前为：${raw.t3.origin}`);
  }
  if (raw.t3.env !== undefined && (typeof raw.t3.env !== 'object' || raw.t3.env === null || Array.isArray(raw.t3.env))) {
    throw new Error('配置项 "t3.env" 必须是键值对对象（不能是数组或空值）。');
  }
  const port = raw.bridge?.port ?? 18773;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`无效的桥接监听端口 bridge.port：${port}（应为 1-65535 之间的整数）。`);
  }
  const host = raw.bridge?.host ?? '127.0.0.1';
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(`出于安全考虑，桥接监听地址 bridge.host 必须为本机回环地址（127.0.0.1 / localhost / ::1），当前为：${host}`);
  }
  const maxMessageChars = raw.bridge?.maxMessageChars ?? 1600;
  if (!Number.isInteger(maxMessageChars) || maxMessageChars < 100 || maxMessageChars > 4000) {
    throw new Error(`无效的 bridge.maxMessageChars（${maxMessageChars}）；应为 100 到 4000 之间的整数。`);
  }
  if (raw.bridge?.enableStreaming !== undefined && typeof raw.bridge.enableStreaming !== 'boolean') {
    throw new Error(`无效的 bridge.enableStreaming（${String(raw.bridge.enableStreaming)}）；应为布尔值 true 或 false。`);
  }
  const voiceTranscriptMode = raw.bridge?.voiceTranscriptMode ?? 'fallback';
  if (voiceTranscriptMode !== 'fallback' && voiceTranscriptMode !== 'always') {
    throw new Error(
      `无效的 bridge.voiceTranscriptMode（${String(voiceTranscriptMode)}）；应为 "fallback" 或 "always"。`,
    );
  }
  const rawBindings = Array.isArray(raw.bindings) ? raw.bindings : [];
  const bindings: ResolvedBinding[] = rawBindings.map((binding, index) => {
    if (!binding || typeof binding !== 'object' || typeof binding.scope !== 'string' || !binding.scope.trim()) {
      throw new Error(`第 ${index + 1} 条绑定配置缺少 "scope"。`);
    }
    const trimmedScope = binding.scope.trim();
    if (isPlaceholderScope(trimmedScope)) {
      throw new Error(
        `第 ${index + 1} 条绑定配置仍包含占位符 scope "${trimmedScope}"，请运行 "t3-qqbot bind" 绑定真实的 QQ openid。`,
      );
    }
    if (typeof binding.workspace !== 'string' || !binding.workspace.trim()) {
      throw new Error(`第 ${index + 1} 条绑定配置（${trimmedScope}）缺少 "workspace"。`);
    }
    const threadId =
      typeof binding.threadId === 'string' &&
      binding.threadId.trim() &&
      !isPlaceholderValue(binding.threadId)
        ? binding.threadId.trim()
        : undefined;
    return {
      rawScope: trimmedScope,
      scopeHash: scopeToHash(trimmedScope),
      workspace: resolveRelative(configDir, binding.workspace.trim()),
      threadId,
      modelSelection: binding.modelSelection,
    };
  });

  const bridgeUrl = raw.gateway?.bridgeUrl?.trim() || `http://${host === '::1' ? '[::1]' : host}:${port}/events`;
  if (!isHttpUrl(bridgeUrl)) {
    throw new Error(`无效的 gateway.bridgeUrl（"${bridgeUrl}"）；必须为合法的 http:// 或 https:// 地址。`);
  }

  const configuredHosts =
    Array.isArray(raw.attachmentHosts) && raw.attachmentHosts.length > 0
      ? [...new Set(raw.attachmentHosts.map(h => String(h).trim().toLowerCase()).filter(Boolean))]
      : [];
  for (const hostPattern of configuredHosts) {
    if (!isValidAttachmentHostPattern(hostPattern)) {
      throw new Error(
        `无效的 attachmentHosts 条目 "${hostPattern}"。请填写精确的 HTTPS 域名或安全子域通配符（如 "*.nt.qq.com"）。`,
      );
    }
  }
  const configuredHostSet = new Set(configuredHosts);
  // Upgrade legacy configs that still carry ONLY the exact old auto-generated 4-host default list
  // to the default SSRF-guarded open HTTPS mode (empty allowlist), while preserving
  // any customized allowlists (even those that extend the legacy 4 hosts with extra domains).
  const isExactLegacyDefault =
    configuredHosts.length === LEGACY_DEFAULT_ATTACHMENT_HOSTS.length &&
    LEGACY_DEFAULT_ATTACHMENT_HOSTS.every(legacyHost => configuredHostSet.has(legacyHost));
  const attachmentHosts =
    configuredHosts.length === 0 || isExactLegacyDefault
      ? [...DEFAULT_ATTACHMENT_HOSTS]
      : configuredHosts;

  const parseBoundedInt = (
    value: number | undefined,
    fallback: number,
    min: number,
    max: number,
    label: string,
  ): number => {
    const resolved = value ?? fallback;
    if (!Number.isInteger(resolved) || resolved < min || resolved > max) {
      throw new Error(`无效的配置项 ${label}（${resolved}）；应为 ${min} 到 ${max} 之间的整数。`);
    }
    return resolved;
  };

  const maxInboundBytes = parseBoundedInt(
    raw.attachments?.maxInboundBytes,
    DEFAULT_MAX_INBOUND_ATTACHMENT_BYTES,
    1024 * 1024,
    2 * 1024 * 1024 * 1024,
    'attachments.maxInboundBytes',
  );
  const maxOutboundBytes =
    raw.attachments?.maxOutboundBytes !== undefined
      ? parseBoundedInt(
          raw.attachments.maxOutboundBytes,
          100 * 1024 * 1024,
          1024 * 1024,
          100 * 1024 * 1024,
          'attachments.maxOutboundBytes',
        )
      : undefined;
  const maxPerMessage = parseBoundedInt(
    raw.attachments?.maxPerMessage,
    DEFAULT_MAX_ATTACHMENTS_PER_MESSAGE,
    1,
    100,
    'attachments.maxPerMessage',
  );
  const downloadIdleTimeoutMs = parseBoundedInt(
    raw.attachments?.downloadIdleTimeoutMs,
    DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS,
    5_000,
    300_000,
    'attachments.downloadIdleTimeoutMs',
  );
  const downloadTotalTimeoutMs = parseBoundedInt(
    raw.attachments?.downloadTotalTimeoutMs,
    DEFAULT_DOWNLOAD_TOTAL_TIMEOUT_MS,
    10_000,
    1_800_000,
    'attachments.downloadTotalTimeoutMs',
  );
  if (downloadTotalTimeoutMs < downloadIdleTimeoutMs) {
    throw new Error(
      `配置项 attachments.downloadTotalTimeoutMs（${downloadTotalTimeoutMs}ms）不能小于 attachments.downloadIdleTimeoutMs（${downloadIdleTimeoutMs}ms）。`,
    );
  }
  const uploadTimeoutMs = parseBoundedInt(
    raw.attachments?.uploadTimeoutMs,
    DEFAULT_UPLOAD_TIMEOUT_MS,
    5_000,
    600_000,
    'attachments.uploadTimeoutMs',
  );

  return {
    configPath: absConfigPath,
    configDir,
    stateDir: resolveRelative(configDir, raw.stateDir.trim()),
    credentialsFile: raw.credentialsFile?.trim() ? resolveRelative(configDir, raw.credentialsFile.trim()) : undefined,
    t3: {
      origin: raw.t3.origin.trim(),
      executable: raw.t3.executable?.trim() || 'auto',
      prefix: Array.isArray(raw.t3.prefix) ? raw.t3.prefix.map(String) : [],
      env: raw.t3.env ? { ...raw.t3.env } : {},
      home: raw.t3.home?.trim() ? resolveRelative(configDir, raw.t3.home.trim()) : undefined,
      muteMobileCompletionThreadId: raw.t3.muteMobileCompletionThreadId?.trim() || undefined,
    },
    bridge: {
      host,
      port,
      proactiveBackgroundReports: Boolean(raw.bridge?.proactiveBackgroundReports),
      maxMessageChars,
      autoSettleThread: Boolean(raw.bridge?.autoSettleThread),
      enableSlashCommands: raw.bridge?.enableSlashCommands ?? true,
      enableStreaming: raw.bridge?.enableStreaming ?? true,
      voiceTranscriptMode,
      testStaging: raw.bridge?.testStaging ? resolveRelative(configDir, raw.bridge.testStaging) : undefined,
    },
    gateway: {
      bridgeUrl,
      requireMentionInGroup: raw.gateway?.requireMentionInGroup ?? true,
      stripPrefix: raw.gateway?.stripPrefix ?? '',
    },
    attachmentHosts,
    attachments: {
      maxInboundBytes,
      ...(maxOutboundBytes !== undefined ? { maxOutboundBytes } : {}),
      maxPerMessage,
      downloadIdleTimeoutMs,
      downloadTotalTimeoutMs,
      uploadTimeoutMs,
    },
    bindings,
  };
}

export async function loadConfig(configPath: string): Promise<ResolvedPluginConfig> {
  const absPath = resolve(configPath);
  let rawText: string;
  try {
    rawText = await readFile(absPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const friendly = new Error(
        `未找到配置文件：${absPath}。请先运行 "t3-qqbot init" 初始化，或通过 "--config <路径>" 指定配置文件。`,
      ) as NodeJS.ErrnoException;
      friendly.code = 'ENOENT';
      throw friendly;
    }
    throw error;
  }
  let parsed: RawPluginConfig;
  try {
    parsed = JSON.parse(rawText.replace(/^\uFEFF/, '')) as RawPluginConfig;
  } catch (error) {
    throw new Error(
      `配置文件 JSON 格式损坏（${absPath}）：${error instanceof Error ? error.message : String(error)}。可手动修复或运行 "t3-qqbot init --force" 重置。`,
    );
  }
  return parseConfig(parsed, absPath);
}

export type ResolvedGatewayOnlyConfig = {
  configPath: string;
  configDir: string;
  stateDir?: string;
  credentialsFile?: string;
  gateway: {
    bridgeUrl: string;
    requireMentionInGroup: boolean;
    stripPrefix: string;
  };
};

/**
 * Lightweight config loader for standalone split-host `gateway` deployments.
 * Does not require `stateDir`, `t3.origin`, or `bindings`.
 */
export async function loadGatewayConfig(configPath?: string): Promise<ResolvedGatewayOnlyConfig> {
  if (!configPath) {
    const bridgeUrl = process.env.QQ_BRIDGE_URL?.trim() || 'http://127.0.0.1:18773/events';
    if (!isHttpUrl(bridgeUrl)) {
      throw new Error(`无效的 QQ_BRIDGE_URL（"${bridgeUrl}"）；必须为合法的 http:// 或 https:// 地址。`);
    }
    return {
      configPath: '',
      configDir: process.cwd(),
      gateway: {
        bridgeUrl,
        requireMentionInGroup: true,
        stripPrefix: '',
      },
    };
  }
  const absPath = resolve(configPath);
  const configDir = dirname(absPath);
  let rawText: string;
  try {
    rawText = await readFile(absPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const friendly = new Error(
        `未找到网关配置文件：${absPath}。请检查 "--config <路径>" 或先运行 "t3-qqbot init"。`,
      ) as NodeJS.ErrnoException;
      friendly.code = 'ENOENT';
      throw friendly;
    }
    throw error;
  }
  let raw: Partial<RawPluginConfig>;
  try {
    raw = JSON.parse(rawText.replace(/^\uFEFF/, '')) as Partial<RawPluginConfig>;
  } catch (error) {
    throw new Error(
      `网关配置文件 JSON 格式损坏（${absPath}）：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('网关配置文件必须是 JSON 对象。');
  }
  const host = raw.bridge?.host ?? '127.0.0.1';
  const port = raw.bridge?.port ?? 18773;
  const defaultBridgeUrl = `http://${host === '::1' ? '[::1]' : host}:${port}/events`;
  const bridgeUrl = raw.gateway?.bridgeUrl?.trim() || defaultBridgeUrl;
  if (!isHttpUrl(bridgeUrl)) {
    throw new Error(`无效的 gateway.bridgeUrl（"${bridgeUrl}"）；必须为合法的 http:// 或 https:// 地址。`);
  }

  let credentialsFile = raw.credentialsFile?.trim() ? resolveRelative(configDir, raw.credentialsFile.trim()) : undefined;
  if (!credentialsFile) {
    const siblingCreds = join(configDir, 'credentials.json');
    const exists = await access(siblingCreds).then(() => true, () => false);
    if (exists) credentialsFile = siblingCreds;
  }

  return {
    configPath: absPath,
    configDir,
    stateDir: raw.stateDir?.trim() ? resolveRelative(configDir, raw.stateDir.trim()) : undefined,
    credentialsFile,
    gateway: {
      bridgeUrl,
      requireMentionInGroup: raw.gateway?.requireMentionInGroup ?? true,
      stripPrefix: raw.gateway?.stripPrefix ?? '',
    },
  };
}

export async function loadCredentials(
  config: Pick<ResolvedPluginConfig, 'credentialsFile'>,
  env: NodeJS.ProcessEnv = process.env,
  options: { requireBridgeSecret?: boolean } = {},
): Promise<Credentials> {
  const requireBridgeSecret = options.requireBridgeSecret ?? true;
  const envAppId = env.QQ_APP_ID?.trim() || '';
  const envAppSecret = env.QQ_APP_SECRET?.trim() || '';
  const envBridgeSecret = env.QQ_BRIDGE_SECRET?.trim() || '';
  const explicitCredsFile = env.QQ_CREDENTIALS_FILE?.trim();

  const envHasAll = Boolean(envAppId && envAppSecret && (!requireBridgeSecret || envBridgeSecret));
  let fileCreds: Partial<Credentials> = {};

  const credentialsPath = explicitCredsFile || (envHasAll ? undefined : config.credentialsFile);
  if (credentialsPath) {
    try {
      const raw = await readFile(credentialsPath, 'utf8');
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`凭据文件必须是 JSON 对象：${credentialsPath}。`);
      }
      fileCreds = parsed as Partial<Credentials>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        if (!explicitCredsFile && envHasAll) {
          fileCreds = {};
        } else {
          const envHint = requireBridgeSecret
            ? 'QQ_APP_ID / QQ_APP_SECRET / QQ_BRIDGE_SECRET'
            : 'QQ_APP_ID / QQ_APP_SECRET';
          const friendly = new Error(
            `未找到 QQ 机器人凭据文件：${credentialsPath}。请先运行 "t3-qqbot login"（扫码绑定）或 "t3-qqbot init" 初始化凭据，也可通过环境变量（${envHint}）提供。`,
          ) as NodeJS.ErrnoException;
          friendly.code = 'ENOENT';
          throw friendly;
        }
      } else if (error instanceof SyntaxError) {
        throw new Error(`凭据文件 JSON 格式损坏（${credentialsPath}）：${error.message}。请检查或重新运行 "t3-qqbot login"。`);
      } else {
        throw error;
      }
    }
  }

  const appId = envAppId || (typeof fileCreds.appId === 'string' ? fileCreds.appId.trim() : '');
  const appSecret = envAppSecret || (typeof fileCreds.appSecret === 'string' ? fileCreds.appSecret.trim() : '');
  const bridgeSecret =
    envBridgeSecret || (typeof fileCreds.bridgeSecret === 'string' ? fileCreds.bridgeSecret.trim() : '');

  const missingFields: string[] = [];
  if (!appId) missingFields.push('appId');
  if (!appSecret) missingFields.push('appSecret');
  if (requireBridgeSecret && !bridgeSecret) missingFields.push('bridgeSecret');
  if (missingFields.length > 0) {
    throw new Error(
      `缺少 QQ 机器人凭据字段：${missingFields.join('、')}。请运行 "t3-qqbot login" 扫码绑定、编辑 credentials.json，或设置对应环境变量。`,
    );
  }

  const placeholderFields: string[] = [];
  if (isPlaceholderValue(appId)) placeholderFields.push('appId');
  if (isPlaceholderValue(appSecret)) placeholderFields.push('appSecret');
  if (requireBridgeSecret && isPlaceholderValue(bridgeSecret)) placeholderFields.push('bridgeSecret');
  if (placeholderFields.length > 0) {
    throw new Error(
      `凭据中以下字段仍为占位符：${placeholderFields.join('、')}。请先运行 "t3-qqbot login" 扫码绑定，或编辑 credentials.json 填入真实凭据。`,
    );
  }
  return { appId, appSecret, bridgeSecret };
}

export function findBindingForScope(
  config: ResolvedPluginConfig,
  scope: string,
): ResolvedBinding | undefined {
  const hash = digest(scope);
  return config.bindings.find(binding => binding.scopeHash === hash);
}
