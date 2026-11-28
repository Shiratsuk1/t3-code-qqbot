#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { closeSync, existsSync, fstatSync, openSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  APP_VERSION,
  isMainModule,
  loadConfig,
  loadCredentials,
  samePath,
  scopeToHash,
  SELF_UPDATE_EXIT_CODE,
} from './config.ts';
import { runConfigMenu, runConfigSet, runConfigShow, runInitWizard, runQrLoginCommand } from './menu.ts';
import { Observer } from './observe.ts';
import type { ProjectListItem } from './observe.ts';
import { digest } from './protocol.ts';
import { runServiceCommand } from './service.ts';
import { T3Cli } from './t3-cli.ts';
import type { RawPluginConfig, ResolvedPluginConfig } from './types.ts';

const BOOLEAN_FLAGS = new Set(['help', 'version', 'force', 'install-media-mcp', 'supervise', 'yes']);

const COMMAND_ALLOWED_FLAGS: Record<string, Set<string>> = {
  init: new Set(['dir', 'config', 'force', 'yes', 'help']),
  login: new Set(['config', 'help']),
  config: new Set(['config', 'help']),
  menu: new Set(['config', 'help']),
  start: new Set(['config', 'supervise', 'log-file', 'help']),
  service: new Set(['config', 'name', 'help']),
  bridge: new Set(['config', 'help']),
  gateway: new Set(['config', 'help']),
  bind: new Set(['config', 'scope', 'workspace', 'thread', 'install-media-mcp', 'help']),
  doctor: new Set(['config', 'help']),
  recover: new Set(['config', 'help']),
  help: new Set(['help']),
};

export function parseArgs(argv: string[]) {
  const positional: string[] = [];
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '-h') {
      flags.set('help', true);
      continue;
    }
    if (token === '-v') {
      flags.set('version', true);
      continue;
    }
    if (token === '-y') {
      flags.set('yes', true);
      continue;
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq !== -1) {
        flags.set(token.slice(2, eq), token.slice(eq + 1));
      } else {
        const name = token.slice(2);
        if (BOOLEAN_FLAGS.has(name)) {
          flags.set(name, true);
        } else {
          const next = argv[i + 1];
          if (next && !next.startsWith('-')) {
            flags.set(name, next);
            i++;
          } else {
            flags.set(name, true);
          }
        }
      }
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

export function validateCommandFlags(command: string, flags: Map<string, string | boolean>): void {
  const allowed = COMMAND_ALLOWED_FLAGS[command];
  if (!allowed) return;
  for (const flag of flags.keys()) {
    if (!allowed.has(flag)) {
      throw new Error(`命令 "${command}" 不支持选项 "--${flag}"。请运行 "t3-qqbot ${command} --help" 查看可用参数。`);
    }
  }
}

function getSiblingEntry(name: 'bridge' | 'gateway' | 'publish'): string {
  const currentExt = extname(import.meta.filename) === '.mjs' ? '.mjs' : '.ts';
  return join(import.meta.dirname, `${name}${currentExt}`);
}

export function getCommandHelp(command?: string): string {
  const mainHelp = `t3-code-qqbot v${APP_VERSION} — 跨平台（Windows & Linux）T3 Code 官方 QQ 机器人插件

用法：
  t3-qqbot <命令> [选项]
  node dist/cli.mjs <命令> [选项]

常用命令：
  init [--dir <目录>] [--config <路径>] [--force] [--yes]
                                     交互式安装向导（扫码/手动填凭据、可选项、绑定与开机自守护；--yes 跳过交互）
  login [--config <路径>]            终端扫码一键绑定 QQ 机器人（自动获取 AppID、AppSecret 与 user_openid）
  config [show|set <键> <值>] [--config <路径>]
                                     打开交互式配置菜单（别名 menu），或直接查看/修改单项配置
  start [--config <路径>] [--supervise] [--log-file <路径>]
                                     一键同时启动桥接与 QQ 网关（--supervise 崩溃自动重启；--log-file 落盘并自动轮转日志）
  service <install|uninstall|status|start|stop|restart> [--config <路径>] [--name <名称>]
                                     注册与管理本机后台自守护（Windows 无窗口计划任务 / Linux systemd --user）
  bridge [--config <路径>]           仅启动 T3 桥接 HTTP 服务
  gateway [--config <路径>]          仅启动 QQ 官方 WebSocket 网关
  bind --scope <c2c:...|group:...> [--workspace <目录>] [--thread <会话ID>] [--install-media-mcp] [--config <路径>]
                                     校验并绑定 QQ 会话到 T3 工作区或指定会话
  doctor [--config <路径>]           执行 6 步全链路体检与连通性测试
  recover <runId> [--config <路径>]  对已中断回传的指定 T3 runId 补发 QQ 回复

通用选项：
  --config <路径>   指定 config.json 路径（默认 ./config.json 或 $T3_QQBOT_CONFIG）
  --version, -v     显示当前版本号
  --help, -h        显示帮助信息（可加在具体子命令后查看专属参数与示例，如 t3-qqbot bind --help）
`;

  if (!command || command === 'help') return mainHelp;

  const subHelp: Record<string, string> = {
    init: `用法：t3-qqbot init [--dir <目录>] [--config <路径>] [--force] [--yes]

说明：
  运行交互式初始化向导，生成 config.json 与 credentials.json，并引导扫码登录、绑定与后台自守护。

选项：
  --dir <目录>      指定配置初始化目录（默认当前目录）
  --config <路径>   直接指定目标 config.json 路径（未传 --dir 时自动取其所在目录）
  --force           强制覆盖重置现有配置文件（遇损坏 JSON 也会自动按默认模板重置）
  --yes, -y         非交互静默模式，直接写入默认配置模板与随机 bridgeSecret

示例：
  t3-qqbot init
  t3-qqbot init --dir ./my-qqbot --yes
  t3-qqbot init --config ./my-qqbot/config.json --force
`,
    login: `用法：t3-qqbot login [--config <路径>]

说明：
  在终端生成官方 QQ 机器人绑定二维码，手机 QQ 扫码后自动写入 AppID / AppSecret 并显示你的 c2c:<user_openid>。

选项：
  --config <路径>   指定 config.json 路径（默认 ./config.json）

示例：
  t3-qqbot login
  t3-qqbot login --config ./config.json
`,
    config: `用法：
  t3-qqbot config [--config <路径>]
  t3-qqbot config show [--config <路径>]
  t3-qqbot config set <配置键> <值> [--config <路径>]

说明：
  打开交互式配置菜单（也可使用别名 t3-qqbot menu），或在非交互环境中查看/修改单项配置。

选项：
  --config <路径>   指定 config.json 路径（默认 ./config.json）

示例：
  t3-qqbot config
  t3-qqbot config show
  t3-qqbot config set bridge.port 18774
  t3-qqbot config set bridge.enableStreaming false
`,
    menu: `用法：t3-qqbot menu [--config <路径>]

说明：
  t3-qqbot config 的别名，打开交互式配置菜单。
`,
    start: `用法：t3-qqbot start [--config <路径>] [--supervise] [--log-file <路径>]

说明：
  单机模式一键同时启动桥接（bridge）与 QQ 官方网关（gateway）。
  支持 /update 热更新平滑重启（退出码 75）。

选项：
  --config <路径>     指定 config.json 路径（默认 ./config.json）
  --supervise         启用守护监督模式，子进程意外崩溃时自动指数退避重启
  --log-file <路径>   将子进程标准输出/错误带时间戳写入日志文件（超 10 MiB 自动轮转保留 .1 / .2）

示例：
  t3-qqbot start
  t3-qqbot start --supervise --config ./config.json
  t3-qqbot start --supervise --log-file ./state/service.log
`,
    service: `用法：t3-qqbot service <install|uninstall|status|start|stop|restart> [--config <路径>] [--name <名称>]

说明：
  一键注册与管理本机后台自守护服务：
  - Windows：无窗口计划任务（wscript.exe + UTF-16 LE BOM run-service.vbs）
  - Linux：systemd 用户级常驻服务（~/.config/systemd/user/*.service）

选项：
  --config <路径>   指定 config.json 路径（默认 ./config.json）
  --name <名称>     自定义计划任务名或 systemd 服务名（默认 "T3 Code QQBot" / "t3-code-qqbot"）

示例：
  t3-qqbot service install
  t3-qqbot service status
  t3-qqbot service restart --name "My QQBot"
`,
    bridge: `用法：t3-qqbot bridge [--config <路径>]

说明：
  仅启动本地 T3 桥接 HTTP 服务（适合双机分离部署中的 T3 主机 B）。

选项：
  --config <路径>   指定 config.json 路径（默认 ./config.json）

示例：
  t3-qqbot bridge --config ./config.json
`,
    gateway: `用法：t3-qqbot gateway [--config <路径>]

说明：
  仅启动 QQ 官方 OpenAPI WebSocket 网关（适合双机分离部署中的白名单云主机 A，支持最小化 gateway.json）。

选项：
  --config <路径>   指定 config.json 或最小化 gateway.json 路径

示例：
  t3-qqbot gateway --config ./gateway.json
`,
    bind: `用法：t3-qqbot bind --scope <c2c:...|group:...> [--workspace <目录>] [--thread <会话ID>] [--install-media-mcp] [--config <路径>]

说明：
  校验本地工作区或 T3 会话后，将 QQ 对话与 T3 Code 项目绑定写入 config.json。

选项：
  --scope <标识>         必填。QQ 会话标识（如 c2c:<user_openid>、group:<group_openid> 或 sha256:<64位哈希>）
  --workspace <目录>     T3 Code 已注册的项目工作区路径（首次聊天自动新建会话）
  --thread <会话ID>      绑定到 T3 Code 中已存在的指定主会话 ID
  --install-media-mcp    同时配置或输出 qqbot_send_media 富媒体回传 MCP 配置
  --config <路径>        指定 config.json 路径（默认 ./config.json）

示例：
  t3-qqbot bind --scope c2c:YOUR_OPENID --workspace "D:\\Work\\demo" --install-media-mcp
  t3-qqbot bind --scope c2c:YOUR_OPENID --thread "mcp:thread-123" --install-media-mcp
`,
    doctor: `用法：t3-qqbot doctor [--config <路径>]

说明：
  执行 6 步全链路体检：Node.js 版本、配置文件、本地凭据、T3 CLI 解析、T3 服务可达与绑定工作区注册校验、原生附件上传回环。

选项：
  --config <路径>   指定 config.json 路径（默认 ./config.json）

示例：
  t3-qqbot doctor
  t3-qqbot doctor --config ./config.json
`,
    recover: `用法：t3-qqbot recover <runId> [--config <路径>]

说明：
  对中途断线未完成回传的指定 T3 runId 补发 QQ 回复（可在桥接在线时执行，不会重跑模型）。

选项：
  --config <路径>   指定 config.json 路径（默认 ./config.json）

示例：
  t3-qqbot recover run_01abc... --config ./config.json
`,
  };

  return subHelp[command] ?? mainHelp;
}

function printHelp(command?: string): void {
  console.log(getCommandHelp(command));
}

function getOptionalStringFlag(flags: Map<string, string | boolean>, name: string): string | undefined {
  if (!flags.has(name)) return undefined;
  const val = flags.get(name);
  if (typeof val !== 'string' || !val.trim()) {
    throw new Error(`选项 --${name} 需要提供参数值。请运行 "t3-qqbot --help" 查看用法。`);
  }
  return val;
}

async function cmdInit(flags: Map<string, string | boolean>): Promise<void> {
  const dirFlag = getOptionalStringFlag(flags, 'dir');
  const configFlag = getOptionalStringFlag(flags, 'config');
  const resolvedConfigFlag = configFlag ? resolve(configFlag) : undefined;
  const dir = resolve(dirFlag ?? (resolvedConfigFlag ? dirname(resolvedConfigFlag) : process.cwd()));
  const explicitConfigPath = !dirFlag && resolvedConfigFlag ? resolvedConfigFlag : undefined;
  await runInitWizard({
    dir,
    ...(explicitConfigPath ? { configPath: explicitConfigPath } : {}),
    force: flags.get('force') === true,
    nonInteractive: flags.get('yes') === true,
    cliEntry: import.meta.filename,
    bindAndInstallMcp: async args => {
      const bindFlags = new Map<string, string | boolean>([
        ['scope', args.scope],
        ['workspace', args.workspace],
        ...(args.threadId ? ([['thread', args.threadId]] as [string, string][]) : []),
        ...(args.installMediaMcp ? ([['install-media-mcp', true]] as [string, boolean][]) : []),
      ]);
      await cmdBind(args.configPath, bindFlags);
    },
  });
}

async function waitForBridgeOrExit(
  url: string,
  childExitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>,
  timeoutMs = 10_000,
): Promise<{ ready: boolean; exitedEarly?: { code: number | null; signal: NodeJS.Signals | null } }> {
  let exitedEarly: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  void childExitPromise.then(info => {
    exitedEarly = info;
  });

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (exitedEarly) return { ready: false, exitedEarly };
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1_500) });
      await res.body?.cancel().catch(() => {});
      if (exitedEarly) return { ready: false, exitedEarly };
      if (res.status === 200 || res.status === 503) return { ready: true };
    } catch {
      // Wait for server listen
    }
    await sleep(200);
  }
  return { ready: false, exitedEarly };
}

export interface ServiceFileLogger {
  writeLine(line: string): void;
  attach(stream: Readable | null): void;
  close(): Promise<void>;
}

const DEFAULT_LOG_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_LOG_MAX_BACKUPS = 2;

function formatLocalLogTimestamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export async function createServiceFileLogger(
  logFilePath: string,
  options: { maxBytes?: number; maxBackups?: number } = {},
): Promise<ServiceFileLogger> {
  const absPath = resolve(logFilePath);
  const maxBytes = Math.max(128, options.maxBytes ?? DEFAULT_LOG_MAX_BYTES);
  const maxBackups = Math.max(1, options.maxBackups ?? DEFAULT_LOG_MAX_BACKUPS);
  await mkdir(dirname(absPath), { recursive: true });

  let fd: number | null = openSync(absPath, 'a');
  let currentBytes = 0;
  try {
    currentBytes = fstatSync(fd).size;
  } catch {
    currentBytes = 0;
  }
  let closed = false;

  const rotateFiles = () => {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors during rotation
      }
      fd = null;
    }
    try {
      const oldest = `${absPath}.${maxBackups}`;
      if (existsSync(oldest)) {
        unlinkSync(oldest);
      }
      for (let i = maxBackups - 1; i >= 1; i--) {
        const src = `${absPath}.${i}`;
        const dst = `${absPath}.${i + 1}`;
        if (existsSync(src)) {
          renameSync(src, dst);
        }
      }
      if (existsSync(absPath)) {
        renameSync(absPath, `${absPath}.1`);
      }
    } catch {
      // Best-effort rotation; fall back to reopening current log file
    }
    try {
      fd = openSync(absPath, 'a');
      currentBytes = fstatSync(fd).size;
    } catch {
      fd = null;
    }
  };

  const writeLine = (line: string) => {
    if (closed || fd === null) return;
    const payload = `[${formatLocalLogTimestamp()}] ${line}\n`;
    const byteLen = Buffer.byteLength(payload, 'utf8');
    if (currentBytes > 0 && currentBytes + byteLen > maxBytes) {
      rotateFiles();
    }
    if (fd === null) return;
    try {
      writeSync(fd, payload, null, 'utf8');
      currentBytes += byteLen;
    } catch {
      // Avoid unhandled I/O errors crashing the supervisor
    }
  };

  const attach = (stream: Readable | null) => {
    if (!stream) return;
    stream.setEncoding('utf8');
    let pending = '';
    stream.on('data', (chunk: string) => {
      pending += chunk;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? '';
      for (const line of lines) {
        if (line.length > 0) writeLine(line);
      }
    });
    stream.on('end', () => {
      if (pending.length > 0) {
        writeLine(pending);
        pending = '';
      }
    });
  };

  const close = async () => {
    if (closed) return;
    closed = true;
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors
      }
      fd = null;
    }
  };

  return { writeLine, attach, close };
}

async function cmdStart(configPath: string, supervise = false, logFilePath?: string): Promise<void> {
  const logger = logFilePath ? await createServiceFileLogger(logFilePath) : undefined;
  const logInfo = (message: string) => {
    if (logger) logger.writeLine(message);
    else console.info(message);
  };
  const logError = (message: string) => {
    if (logger) logger.writeLine(message);
    else console.error(message);
  };

  if (!supervise) {
    try {
      while (true) {
        const outcome = await runStartOnce(configPath, logger);
        if (outcome === 'self-update') {
          logInfo('检测到 /update 热更新完成，前台模式正在执行平滑重启（重启桥接与网关）...');
          continue;
        }
        break;
      }
    } catch (error) {
      if (logger) {
        logError(`致命错误：${error instanceof Error ? error.message : String(error)}`);
      }
      throw error;
    } finally {
      await logger?.close();
    }
    return;
  }

  let stopping = false;
  const markStop = () => {
    stopping = true;
  };
  process.once('SIGINT', markStop);
  process.once('SIGTERM', markStop);

  let consecutiveFailures = 0;
  try {
    while (!stopping) {
      const startedAt = Date.now();
      try {
        const outcome = await runStartOnce(configPath, logger);
        if (stopping || outcome === 'stopped') break;
        if (outcome === 'self-update') {
          consecutiveFailures = 0;
          continue;
        }
      } catch (error) {
        if (stopping) break;
        const uptimeMs = Date.now() - startedAt;
        consecutiveFailures = uptimeMs > 60_000 ? 1 : consecutiveFailures + 1;
        const backoffMs = Math.min(30_000, 3_000 * Math.pow(2, consecutiveFailures - 1));
        logError(
          `守护监督捕获异常（${error instanceof Error ? error.message : String(error)}），将在 ${backoffMs / 1000} 秒后重启...`,
        );
        await sleep(backoffMs);
      }
    }
  } finally {
    process.off('SIGINT', markStop);
    process.off('SIGTERM', markStop);
    await logger?.close();
  }
}

async function runStartOnce(configPath: string, logger?: ServiceFileLogger): Promise<'stopped' | 'self-update'> {
  const logInfo = (message: string) => {
    if (logger) logger.writeLine(message);
    else console.info(message);
  };
  const logError = (message: string) => {
    if (logger) logger.writeLine(message);
    else console.error(message);
  };

  const config = await loadConfig(configPath);
  await loadCredentials(config);

  const bridgeEntry = getSiblingEntry('bridge');
  const gatewayEntry = getSiblingEntry('gateway');

  logInfo(`正在启动 T3 QQBot 桥接服务（${bridgeEntry}）...`);
  const bridgeChild = spawn(process.execPath, [bridgeEntry, config.configPath], {
    stdio: logger ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    env: process.env,
    windowsHide: true,
  });
  if (logger) {
    logger.attach(bridgeChild.stdout);
    logger.attach(bridgeChild.stderr);
  }

  const bridgeExitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolveExit => {
    bridgeChild.once('exit', (code, signal) => resolveExit({ code, signal }));
  });

  const healthUrl = `http://${config.bridge.host === '::1' ? '[::1]' : config.bridge.host}:${config.bridge.port}/health`;
  const startup = await waitForBridgeOrExit(healthUrl, bridgeExitPromise, 10_000);
  if (!startup.ready) {
    if (bridgeChild.exitCode === null && !bridgeChild.killed) {
      bridgeChild.kill('SIGTERM');
    }
    if (startup.exitedEarly) {
      throw new Error(
        `桥接服务在启动阶段退出（code=${startup.exitedEarly.code}, signal=${startup.exitedEarly.signal}）`,
      );
    }
    throw new Error(`桥接服务未能在规定时间内监听 ${healthUrl}`);
  }

  logInfo(`正在启动 T3 QQBot 官方网关（${gatewayEntry}）...`);
  const gatewayChild = spawn(process.execPath, [gatewayEntry, config.configPath], {
    stdio: logger ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    env: process.env,
    windowsHide: true,
  });
  if (logger) {
    logger.attach(gatewayChild.stdout);
    logger.attach(gatewayChild.stderr);
  }

  const gatewayExitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolveExit => {
    gatewayChild.once('exit', (code, signal) => resolveExit({ code, signal }));
  });

  let shuttingDown = false;
  const terminateChildren = (fromSigint: boolean) => {
    // On Windows Ctrl+C (SIGINT), the OS delivers CTRL_C_EVENT to the shared console group;
    // give children a brief moment to handle SIGINT cleanly before forcing termination.
    if (process.platform === 'win32' && fromSigint) {
      setTimeout(() => {
        if (bridgeChild.exitCode === null) bridgeChild.kill();
        if (gatewayChild.exitCode === null) gatewayChild.kill();
      }, 1_000).unref();
    } else {
      if (bridgeChild.exitCode === null) bridgeChild.kill('SIGTERM');
      if (gatewayChild.exitCode === null) gatewayChild.kill('SIGTERM');
    }
  };

  return await new Promise<'stopped' | 'self-update'>((resolveRun, rejectRun) => {
    const finish = (outcomeOrError: 'stopped' | 'self-update' | Error) => {
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
      if (outcomeOrError instanceof Error) rejectRun(outcomeOrError);
      else resolveRun(outcomeOrError);
    };

    const shutdownClean = (fromSigint: boolean) => {
      if (shuttingDown) return;
      shuttingDown = true;
      terminateChildren(fromSigint);
      void Promise.race([Promise.all([bridgeExitPromise, gatewayExitPromise]), sleep(2_500)]).then(() =>
        finish('stopped'),
      );
    };

    const onSigint = () => shutdownClean(true);
    const onSigterm = () => shutdownClean(false);
    process.once('SIGINT', onSigint);
    process.once('SIGTERM', onSigterm);

    void bridgeExitPromise.then(({ code, signal }) => {
      if (shuttingDown) return;
      shuttingDown = true;
      if (code === SELF_UPDATE_EXIT_CODE) {
        logInfo(`桥接服务请求热更新重启（退出码 ${code}），正在立即拉起新版进程...`);
        terminateChildren(false);
        void Promise.race([gatewayExitPromise, sleep(2_000)]).then(() => finish('self-update'));
        return;
      }
      const err = new Error(`桥接服务意外退出（code=${code}, signal=${signal}）`);
      logError(err.message);
      terminateChildren(false);
      void Promise.race([gatewayExitPromise, sleep(2_000)]).then(() => finish(err));
    });

    void gatewayExitPromise.then(({ code, signal }) => {
      if (shuttingDown) return;
      shuttingDown = true;
      const err = new Error(`QQ 网关意外退出（code=${code}, signal=${signal}）`);
      logError(err.message);
      terminateChildren(false);
      void Promise.race([bridgeExitPromise, sleep(2_000)]).then(() => finish(err));
    });
  });
}

async function installAntigravityMcp(
  mcpFile: string,
  mcpServerEntry: { command: string; args: string[] },
): Promise<void> {
  const existingRaw = await readFile(mcpFile, 'utf8').catch(err => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw err;
  });
  const mcpConfig = existingRaw.trim() ? JSON.parse(existingRaw.replace(/^\uFEFF/, '')) : {};
  mcpConfig.mcpServers ??= {};
  await mkdir(dirname(mcpFile), { recursive: true });
  if (existingRaw.trim()) {
    await writeFile(`${mcpFile}.pre-t3-qqbot`, existingRaw, { flag: 'wx' }).catch(err => {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    });
  }
  mcpConfig.mcpServers['qqbot-media'] = mcpServerEntry;
  await writeFile(`${mcpFile}.next`, JSON.stringify(mcpConfig, null, 2) + '\n', 'utf8');
  await rename(`${mcpFile}.next`, mcpFile);
}

async function configureOrPrintMediaMcp(options: {
  config: Pick<ResolvedPluginConfig, 'configPath' | 't3'>;
  autoInstall: boolean;
  providerInstanceId?: string;
  threadId?: string;
}): Promise<void> {
  const publishEntry = getSiblingEntry('publish');
  const mcpServerEntry = { command: process.execPath, args: [publishEntry, options.config.configPath] };
  const t3Home = options.config.t3.home || process.env.T3CODE_HOME || join(homedir(), '.t3');

  if (options.autoInstall) {
    if (options.providerInstanceId?.startsWith('antigravity')) {
      const mcpFile = join(
        t3Home,
        'userdata',
        'providers',
        'antigravity',
        digest(options.providerInstanceId),
        'config',
        'mcp_config.json',
      );
      await installAntigravityMcp(mcpFile, mcpServerEntry);
      console.log(`已自动将 "qqbot-media" MCP 服务注册到：${mcpFile}`);
    } else {
      const agyRoot = join(t3Home, 'userdata', 'providers', 'antigravity');
      const agyDirs = await readdir(agyRoot, { withFileTypes: true })
        .then(entries => entries.filter(e => e.isDirectory()).map(e => e.name))
        .catch(() => [] as string[]);
      if (!options.threadId && agyDirs.length === 1) {
        const mcpFile = join(agyRoot, agyDirs[0], 'config', 'mcp_config.json');
        await installAntigravityMcp(mcpFile, mcpServerEntry);
        console.log(`已自动将 "qqbot-media" MCP 服务注册到：${mcpFile}`);
      } else {
        if (!options.threadId && agyDirs.length > 1) {
          console.log(
            `\n在 ${agyRoot} 下检测到 ${agyDirs.length} 个 Antigravity Provider 实例。请搭配 --thread <会话ID> 与 --install-media-mcp 自动注册到指定实例，或手动添加下方配置：`,
          );
        } else {
          console.log('\n请按你的 Provider 类型手动注册 "qqbot-media" MCP 服务：');
        }
        console.log('\nClaude Code / JSON 格式 MCP 客户端：');
        console.log(JSON.stringify({ mcpServers: { 'qqbot-media': mcpServerEntry } }, null, 2));
        console.log('\nCodex CLI（~/.codex/config.toml）：');
        console.log(`[mcp_servers.qqbot-media]`);
        console.log(`command = ${JSON.stringify(mcpServerEntry.command)}`);
        console.log(`args = ${JSON.stringify(mcpServerEntry.args)}`);
      }
    }
  } else {
    console.log('\n可选：如需让 AI 代理将图片/文件回传到 QQ，可带 --install-media-mcp 重新运行 bind，或手动添加下方 MCP 配置：');
    console.log(JSON.stringify({ mcpServers: { 'qqbot-media': mcpServerEntry } }, null, 2));
    console.log('\nCodex CLI（~/.codex/config.toml）：');
    console.log(`[mcp_servers.qqbot-media]`);
    console.log(`command = ${JSON.stringify(mcpServerEntry.command)}`);
    console.log(`args = ${JSON.stringify(mcpServerEntry.args)}`);
  }
}

async function cmdBind(configPath: string, flags: Map<string, string | boolean>): Promise<void> {
  const scope = (getOptionalStringFlag(flags, 'scope') ?? '').trim();
  const workspaceFlag = (getOptionalStringFlag(flags, 'workspace') ?? '').trim();
  const threadId = (getOptionalStringFlag(flags, 'thread') ?? '').trim();
  const installMediaMcp = flags.get('install-media-mcp') === true;

  if (!scope) {
    throw new Error('缺少必填参数 --scope（例如：--scope c2c:<user_openid> 或 --scope group:<group_openid>）。');
  }
  if (!threadId && !workspaceFlag) {
    throw new Error('请至少提供 --workspace <项目目录> 或 --thread <会话ID> 之一。');
  }
  const scopeHash = scopeToHash(scope);

  const config = await loadConfig(configPath);
  const t3Cli = new T3Cli(config.t3);
  const observer = new Observer(
    config.t3.origin,
    () =>
      t3Cli.issueSession({
        scopes: ['orchestration:read'],
        subject: 'mcp-client',
        ttl: '5m',
        label: 'T3 QQBot bind check',
      }),
    sessionId => t3Cli.revokeSession(sessionId),
  );

  let resolvedWorkspace = workspaceFlag ? resolve(workspaceFlag) : '';
  let providerInstanceId: string | undefined;

  try {
    const { projects } = await observer.call<{ projects: ProjectListItem[] }>('t3_project_list', { limit: 100 });

    if (threadId) {
      const snap = await observer.read(threadId);
      const project = projects.find(row => row.id === snap.thread.projectId);
      if (!project) {
        throw new Error(`会话 "${threadId}" 未匹配到任何已在 T3 Code 注册的项目。`);
      }
      if (resolvedWorkspace && !samePath(project.workspaceRoot, resolvedWorkspace)) {
        throw new Error(`会话 "${threadId}" 属于工作区 "${project.workspaceRoot}"，与指定的 "${resolvedWorkspace}" 不一致。`);
      }
      resolvedWorkspace = project.workspaceRoot;
      providerInstanceId = snap.thread.providerInstanceId;
    } else {
      const project = projects.find(row => samePath(row.workspaceRoot, resolvedWorkspace));
      if (!project) {
        throw new Error(
          `工作区 "${resolvedWorkspace}" 尚未在 T3 Code 中注册。请先在 T3 Code 中打开该项目后再执行绑定。`,
        );
      }
      resolvedWorkspace = project.workspaceRoot;
    }
  } finally {
    await observer.close().catch(() => {});
  }

  const rawText = await readFile(config.configPath, 'utf8');
  const rawJson = JSON.parse(rawText.replace(/^\uFEFF/, '')) as RawPluginConfig;
  rawJson.bindings = Array.isArray(rawJson.bindings) ? rawJson.bindings : [];
  const nextEntry = {
    scope,
    workspace: resolvedWorkspace,
    ...(threadId ? { threadId } : {}),
  };
  const existingIdx = rawJson.bindings.findIndex(item => {
    try {
      return scopeToHash(item.scope) === scopeHash;
    } catch {
      return false;
    }
  });
  if (existingIdx >= 0) {
    rawJson.bindings[existingIdx] = nextEntry;
  } else {
    rawJson.bindings.push(nextEntry);
  }

  const tmpConfig = `${config.configPath}.next`;
  await writeFile(tmpConfig, JSON.stringify(rawJson, null, 2) + '\n', 'utf8');
  await rename(tmpConfig, config.configPath);
  console.log(`已更新绑定配置：${config.configPath}`);
  console.log(`  QQ 会话 (scope)：   ${scope}`);
  console.log(`  工作区 (workspace)：${resolvedWorkspace}`);
  console.log(`  主会话 (threadId)： ${threadId || '（首次聊天自动创建）'}`);

  await configureOrPrintMediaMcp({
    config,
    autoInstall: installMediaMcp,
    providerInstanceId,
    threadId: threadId || undefined,
  });
  console.log('\n请重启桥接或后台守护服务（如 t3-qqbot service restart）使新绑定生效。');
  console.log('如已打开 T3 会话，请重启或新开会话以刷新 qqbot_send_media MCP 缓存。');
}

async function cmdDoctor(configPath: string): Promise<void> {
  const major = Number(process.versions.node.split('.')[0]);
  console.log(
    `[1/6] Node.js 版本：v${process.versions.node}（${process.platform}/${process.arch}）${major >= 24 ? '正常' : '需要 >= 24'}`,
  );
  if (major < 24) throw new Error('需要 Node.js 24.0.0 或更高版本。');

  const config = await loadConfig(configPath);
  console.log(`[2/6] 配置文件加载成功：${config.configPath}（共 ${config.bindings.length} 条绑定）`);

  await loadCredentials(config);
  console.log('[3/6] 本地凭据校验通过（仅校验本地非空与非占位符；AppID/AppSecret 与公网 IP 白名单在启动网关时验证）');

  const t3Cli = new T3Cli(config.t3);
  const resolvedCli = await t3Cli.resolve();
  console.log(
    `[4/6] T3 CLI 解析成功：${resolvedCli.executable}${resolvedCli.prefix.length ? ' ' + resolvedCli.prefix.join(' ') : ''}`,
  );

  const probe = await fetch(config.t3.origin, { signal: AbortSignal.timeout(3_000) }).catch(() => null);
  if (!probe?.ok) {
    throw new Error(`无法连接本地 T3 Code 服务（${config.t3.origin}）。请先启动 T3 Code，或检查 config.json 中的 t3.origin。`);
  }
  await probe.body?.cancel();
  console.log(`[5/6] T3 Code 本地服务可达：${config.t3.origin}`);

  const observer = new Observer(
    config.t3.origin,
    () =>
      t3Cli.issueSession({
        scopes: ['orchestration:read', 'orchestration:operate'],
        subject: 'mcp-client',
        ttl: '5m',
        label: 'T3 QQBot doctor',
      }),
    sessionId => t3Cli.revokeSession(sessionId),
  );

  try {
    if (config.bindings.length === 0) {
      console.log('      提示：当前尚未配置任何会话绑定。请先启动服务获取 scope，再运行 "t3-qqbot bind" 完成绑定。');
    } else {
      const hasWorkspaceOnlyBinding = config.bindings.some(b => !b.threadId);
      const registeredProjects = hasWorkspaceOnlyBinding
        ? (await observer.call<{ projects: ProjectListItem[] }>('t3_project_list', { limit: 100 })).projects ?? []
        : [];

      for (const binding of config.bindings) {
        if (binding.threadId) {
          const snap = await observer.read(binding.threadId);
          console.log(
            `      绑定 ${binding.rawScope} -> 会话 ${binding.threadId}（project=${snap.thread.projectId}, items=${snap.thread.itemCount}）正常`,
          );
        } else {
          const wsStat = await stat(binding.workspace).catch(() => null);
          if (!wsStat || !wsStat.isDirectory()) {
            throw new Error(
              `绑定 ${binding.rawScope} 的工作区目录不存在或不是有效目录：${binding.workspace}。请检查路径或重新运行 "t3-qqbot bind"。`,
            );
          }
          const matchedProject = registeredProjects.find(row => samePath(row.workspaceRoot, binding.workspace));
          if (!matchedProject) {
            throw new Error(
              `绑定 ${binding.rawScope} 的工作区尚未在 T3 Code 中注册：${binding.workspace}。请先在 T3 Code 中打开该项目，或运行 "t3-qqbot bind" 重新绑定。`,
            );
          }
          console.log(
            `      绑定 ${binding.rawScope} -> 工作区 ${binding.workspace}（已注册于 T3 Code，首次聊天自动新建会话）正常`,
          );
        }
      }
    }

    const probePng = join(tmpdir(), `t3-qqbot-doctor-${process.pid}.png`);
    await writeFile(
      probePng,
      Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/6X+Xo8AAAAASUVORK5CYII=', 'base64'),
    );
    try {
      const attachment = await observer.upload(probePng, 'doctor-check.png', 'image/png');
      await observer.call('t3_attachment_discard', { attachmentId: attachment.id });
      console.log('[6/6] T3 原生附件上传与回收回环测试：正常');
    } finally {
      await unlink(probePng).catch(() => {});
    }
  } finally {
    await observer.close().catch(() => {});
  }

  console.log('\n全部 6 项体检均已通过。');
}

async function runSibling(entry: 'bridge' | 'gateway', args: string[]): Promise<void> {
  const script = getSiblingEntry(entry);
  let shuttingDown = false;
  await new Promise<void>((resolveDone, rejectDone) => {
    const child = spawn(process.execPath, [script, ...args], {
      stdio: 'inherit',
      env: process.env,
      windowsHide: true,
    });
    const forwardSignal = (signal: NodeJS.Signals) => {
      shuttingDown = true;
      if (process.platform !== 'win32' || signal !== 'SIGINT') {
        child.kill(signal);
      }
    };
    process.once('SIGINT', forwardSignal);
    process.once('SIGTERM', forwardSignal);
    child.once('error', rejectDone);
    child.once('exit', (code, signal) => {
      process.off('SIGINT', forwardSignal);
      process.off('SIGTERM', forwardSignal);
      if (code === 0 || (shuttingDown && signal)) {
        resolveDone();
        return;
      }
      if (entry === 'bridge' && code === SELF_UPDATE_EXIT_CODE) {
        console.info(`更新已完成，请重新启动 bridge 进程生效（退出码 ${SELF_UPDATE_EXIT_CODE}）。`);
        process.exitCode = SELF_UPDATE_EXIT_CODE;
        resolveDone();
        return;
      }
      rejectDone(new Error(`${entry} 进程异常退出（code=${code}, signal=${signal}）`));
    });
  });
}

async function main(): Promise<void> {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const command = positional[0];
  if (flags.get('version') === true) {
    console.log(`t3-code-qqbot v${APP_VERSION}`);
    return;
  }
  if (!command) {
    printHelp();
    return;
  }
  if (command === 'help') {
    printHelp(positional[1]);
    return;
  }
  if (flags.get('help') === true) {
    printHelp(command);
    return;
  }

  if (!COMMAND_ALLOWED_FLAGS[command]) {
    throw new Error(`未知命令 "${command}"。请运行 "t3-qqbot --help" 查看可用命令列表。`);
  }
  validateCommandFlags(command, flags);

  const configFlag = getOptionalStringFlag(flags, 'config');
  const configPath = resolve(configFlag ?? (process.env.T3_QQBOT_CONFIG || 'config.json'));

  if (command === 'init') {
    await cmdInit(flags);
    return;
  }
  if (command === 'login') {
    await runQrLoginCommand(configPath);
    return;
  }
  if (command === 'config' || command === 'menu') {
    const sub = positional[1];
    if (sub === 'show') {
      await runConfigShow(configPath);
      return;
    }
    if (sub === 'set') {
      const key = positional[2];
      const value = positional[3];
      if (!key || value === undefined) {
        throw new Error('用法：t3-qqbot config set <配置键> <值> [--config <路径>]');
      }
      await runConfigSet(configPath, key, value);
      return;
    }
    if (sub !== undefined) {
      throw new Error(`未知的 config 子命令 "${sub}"。用法：t3-qqbot config [show|set <配置键> <值>] [--config <路径>]`);
    }
    await runConfigMenu({
      configPath,
      cliEntry: import.meta.filename,
      runDoctor: cmdDoctor,
      configureMediaMcp: async ({ configPath: cfgPath, autoInstall }) => {
        const cfg = await loadConfig(cfgPath);
        await configureOrPrintMediaMcp({ config: cfg, autoInstall });
      },
    });
    return;
  }
  if (command === 'start') {
    const logFile = getOptionalStringFlag(flags, 'log-file');
    await cmdStart(configPath, flags.get('supervise') === true, logFile);
    return;
  }
  if (command === 'service') {
    await runServiceCommand(positional[1], {
      cliEntry: import.meta.filename,
      configPath,
      name: getOptionalStringFlag(flags, 'name'),
    });
    return;
  }
  if (command === 'bridge') {
    await runSibling('bridge', [configPath]);
    return;
  }
  if (command === 'gateway') {
    await runSibling('gateway', [configPath]);
    return;
  }
  if (command === 'recover') {
    const runId = positional[1];
    if (!runId) throw new Error('用法：t3-qqbot recover <runId> [--config <路径>]');
    await runSibling('bridge', [configPath, '--recover', runId]);
    return;
  }
  if (command === 'bind') {
    await cmdBind(configPath, flags);
    return;
  }
  if (command === 'doctor') {
    await cmdDoctor(configPath);
    return;
  }
}

if (isMainModule(import.meta.url)) {
  main().catch(error => {
    console.error('错误：', error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
