import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { loadConfig, loadCredentials } from './config.ts';

const execFileAsync = promisify(execFile);

export const DEFAULT_LINUX_SERVICE = 't3-code-qqbot';
export const DEFAULT_WINDOWS_TASK = 'T3 Code QQBot';

export type ServiceAction = 'install' | 'uninstall' | 'status' | 'start' | 'stop' | 'restart';

const PS_UTF8_HEADER = [
  '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
  '$OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
  "$ProgressPreference = 'SilentlyContinue'",
].join('\n');

export function sanitizeServiceName(raw: string, platform: NodeJS.Platform): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return platform === 'win32' ? DEFAULT_WINDOWS_TASK : DEFAULT_LINUX_SERVICE;
  }
  if (platform === 'win32') {
    if (!/^[A-Za-z0-9 _.-]{1,64}$/.test(trimmed)) {
      throw new Error(`无效的 Windows 计划任务名称 "${raw}"。仅支持字母、数字、空格、"_"、"-" 和 "."（最多 64 字符）。`);
    }
    return trimmed;
  }
  if (!/^[a-zA-Z0-9@._-]{1,64}$/.test(trimmed)) {
    throw new Error(`无效的 systemd 服务名称 "${raw}"。仅支持字母、数字、"."、"_"、"-" 和 "@"（最多 64 字符）。`);
  }
  return trimmed.endsWith('.service') ? trimmed.slice(0, -'.service'.length) : trimmed;
}

export function renderSystemdUnit(options: {
  nodePath: string;
  cliEntry: string;
  configPath: string;
  workingDir: string;
  description?: string;
}): string {
  const quote = (value: string) => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  return [
    '[Unit]',
    `Description=${options.description ?? 'T3 Code QQBot Bridge and Official WebSocket Gateway'}`,
    'After=default.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${quote(options.workingDir)}`,
    'Environment=NODE_NO_WARNINGS=1',
    `ExecStart=${quote(options.nodePath)} ${quote(options.cliEntry)} start --supervise --config ${quote(options.configPath)}`,
    'Restart=always',
    'RestartSec=5',
    'KillMode=control-group',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

function vbsStringLiteral(value: string): string {
  if (/[\r\n]/.test(value)) {
    throw new Error(`Windows 启动脚本参数不允许包含换行符：${JSON.stringify(value)}`);
  }
  return `"${value.replace(/"/g, '""')}"`;
}

export function detectPercentEnvPatterns(value: string): string[] {
  const matches = value.match(/%[^%\\/\r\n]+%/g);
  return matches ? [...new Set(matches)] : [];
}

export function findWindowsVbsPercentWarnings(options: {
  nodePath: string;
  cliEntry: string;
  configPath: string;
  workingDir: string;
  logPath: string;
}): { label: string; value: string; vars: string[] }[] {
  const entries: [string, string][] = [
    ['nodePath', options.nodePath],
    ['cliEntry', options.cliEntry],
    ['configPath', options.configPath],
    ['workingDir', options.workingDir],
    ['logPath', options.logPath],
  ];
  const warnings: { label: string; value: string; vars: string[] }[] = [];
  for (const [label, value] of entries) {
    const vars = detectPercentEnvPatterns(value);
    if (vars.length > 0) {
      warnings.push({ label, value, vars });
    }
  }
  return warnings;
}

export function renderWindowsLauncherVbs(options: {
  nodePath: string;
  cliEntry: string;
  configPath: string;
  workingDir: string;
  logPath: string;
}): string {
  return [
    'Option Explicit',
    'Dim sh, nodePath, cliEntry, configPath, logPath, cmd, exitCode',
    'Set sh = CreateObject("WScript.Shell")',
    `sh.CurrentDirectory = ${vbsStringLiteral(options.workingDir)}`,
    'sh.Environment("Process")("NODE_NO_WARNINGS") = "1"',
    `nodePath = ${vbsStringLiteral(options.nodePath)}`,
    `cliEntry = ${vbsStringLiteral(options.cliEntry)}`,
    `configPath = ${vbsStringLiteral(options.configPath)}`,
    `logPath = ${vbsStringLiteral(options.logPath)}`,
    'cmd = """" & nodePath & """ """ & cliEntry & """ start --supervise --config """ & configPath & """ --log-file """ & logPath & """"',
    'exitCode = sh.Run(cmd, 0, True)',
    'WScript.Quit exitCode',
    '',
  ].join('\r\n');
}

function encodeUtf16LeWithBom(content: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(content, 'utf16le')]);
}

export function renderWindowsHandoverVbs(options: {
  psExe: string;
  encodedCommand: string;
  delayMs?: number;
}): string {
  const delayMs = Math.max(200, Math.min(10_000, options.delayMs ?? 1_500));
  return [
    'Option Explicit',
    'Dim sh, cmd, exitCode',
    'Set sh = CreateObject("WScript.Shell")',
    `WScript.Sleep ${delayMs}`,
    `cmd = ${vbsStringLiteral(options.psExe)} & " -NoProfile -NonInteractive -EncodedCommand " & ${vbsStringLiteral(options.encodedCommand)}`,
    'exitCode = sh.Run(cmd, 0, True)',
    'On Error Resume Next',
    'CreateObject("Scripting.FileSystemObject").DeleteFile WScript.ScriptFullName, True',
    'WScript.Quit exitCode',
    '',
  ].join('\r\n');
}

export function buildWindowsStopProcessesScript(targets: string[], selfPid: number = process.pid): string {
  const psSingle = (value: string) => `'${value.replace(/'/g, "''")}'`;
  const literals = targets.map(t => psSingle(t)).join(', ');
  return `
$targets = @(${literals})
$daemonPattern = '(?i)(?:^|[\\s"''\\\\/])(?:bridge(?:\\.(?:m?js|ts))?|gateway(?:\\.(?:m?js|ts))?|start|run-service\\.vbs|run-service\\.ps1)(?:$|[\\s"''])'
$allProcs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
$parentMap = @{}
foreach ($p in $allProcs) {
  $parentMap[[int]$p.ProcessId] = [int]$p.ParentProcessId
}
$skipPids = New-Object 'System.Collections.Generic.HashSet[int]'
foreach ($seed in @([int]$PID, ${selfPid})) {
  $cur = $seed
  $depth = 0
  while ($cur -gt 0 -and $depth -lt 32 -and $skipPids.Add($cur)) {
    if ($parentMap.ContainsKey($cur)) { $cur = $parentMap[$cur] } else { break }
    $depth++
  }
}
$allProcs |
  Where-Object {
    $_.Name -in @('wscript.exe', 'node.exe', 'powershell.exe', 'pwsh.exe') -and
    $_.CommandLine -and
    (-not $skipPids.Contains([int]$_.ProcessId)) -and
    ($_.CommandLine -match $daemonPattern)
  } |
  Where-Object {
    foreach ($needle in $targets) {
      if ($needle -and $_.CommandLine.IndexOf($needle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
        return $true
      }
    }
    return $false
  } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
`;
}

export function formatWindowsLastTaskResult(rawResult: string | number): string {
  const str = String(rawResult).trim();
  const num = Number(str);
  if (str === '0' || num === 0) return '正常 (0)';
  if (num === 267009 || str.toLowerCase() === '0x41301') return '运行中 (267009)';
  if (num === 267008 || str.toLowerCase() === '0x41300') return '已就绪 (267008)';
  if (num === 267011 || str.toLowerCase() === '0x41303') return '尚未运行过 (267011)';
  if (num === 267014 || str.toLowerCase() === '0x41306') return '已手动停止 (267014)';
  if (num === 1) return '异常退出 (1)';
  if (num === 2147942402 || num === -2147024894 || str.toLowerCase() === '0x80070002') {
    return '找不到目标文件 (0x80070002)';
  }
  return `退出码 (${str})`;
}

function translateWindowsTaskState(state: string): string {
  switch (state.trim().toLowerCase()) {
    case 'running':
      return '运行中 (Running)';
    case 'ready':
      return '已就绪 (Ready)';
    case 'disabled':
      return '已禁用 (Disabled)';
    case 'queued':
      return '排队中 (Queued)';
    default:
      return state.trim() || '未知';
  }
}

export function formatWindowsTaskStatusOutput(rawStdout: string, taskName: string): string {
  const trimmed = rawStdout.trim();
  if (!trimmed || trimmed === 'NOT_INSTALLED') {
    return `Windows 计划任务 "${taskName}"：未安装（可运行 "t3-qqbot service install" 注册后台自守护）`;
  }
  const fields = new Map<string, string>();
  for (const segment of trimmed.split(';')) {
    const eq = segment.indexOf('=');
    if (eq > 0) {
      fields.set(segment.slice(0, eq).trim(), segment.slice(eq + 1).trim());
    }
  }
  if (!fields.has('STATE')) {
    return `Windows 计划任务 "${taskName}"：${trimmed}`;
  }
  const stateText = translateWindowsTaskState(fields.get('STATE') ?? '');
  const lastRun = fields.get('LAST_RUN') || '无记录';
  const lastResult = formatWindowsLastTaskResult(fields.get('LAST_RESULT') ?? '');
  return `Windows 计划任务 "${taskName}"：状态=${stateText} | 上次运行=${lastRun} | 上次结果=${lastResult}`;
}

export function stripClixmlNoise(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('#< CLIXML')) {
    return trimmed;
  }
  const matches = [...trimmed.matchAll(/<S S="Error">([\s\S]*?)<\/S>/g)];
  if (matches.length === 0) {
    return trimmed.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }
  return matches
    .map(m =>
      m[1]
        .replace(/_x000D__x000A_/g, '\n')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"'),
    )
    .join('')
    .trim();
}

export function formatWindowsServiceError(error: unknown, taskName: string): Error {
  const errObj = error as { stderr?: string; stdout?: string; message?: string };
  const rawDetail = stripClixmlNoise(String(errObj?.stderr || errObj?.message || error));
  if (
    /0x80070002|No MSFT_ScheduledTask objects found|cannot find the file|找不到指定的文件/i.test(rawDetail)
  ) {
    return new Error(
      `未找到名为 "${taskName}" 的 Windows 计划任务。请先运行 "t3-qqbot service install" 注册后台服务。`,
    );
  }
  if (/0x80070005|Access is denied|拒绝访问/i.test(rawDetail)) {
    return new Error(
      `操作 Windows 计划任务 "${taskName}" 权限不足（拒绝访问）。请确认当前用户拥有该任务的操作权限。`,
    );
  }
  const firstLine = rawDetail.split(/\r?\n/).find(line => line.trim())?.trim() || '未知错误';
  return new Error(`操作 Windows 计划任务 "${taskName}" 失败：${firstLine}`);
}

export type LegacyWindowsMigrationResult = {
  migrated: boolean;
  migratedTasks: string[];
  handoverTriggered: boolean;
};

/**
 * Automatically upgrades any Windows Scheduled Task still pointing at legacy `state\run-service.ps1`
 * to the zero-window GUI `wscript.exe` + `state\run-service.vbs` launcher.
 * When `handover` is true and a legacy powershell.exe wrapper process is currently active,
 * spawns a detached zero-window wscript handover helper to close the old console host and restart
 * the upgraded Scheduled Task cleanly.
 */
export async function migrateLegacyWindowsServiceTask(options: {
  cliEntry: string;
  configPath: string;
  handover?: boolean;
  taskNameHint?: string;
}): Promise<LegacyWindowsMigrationResult> {
  if (process.platform !== 'win32') {
    return { migrated: false, migratedTasks: [], handoverTriggered: false };
  }

  const config = await loadConfig(options.configPath).catch(() => null);
  if (!config) {
    return { migrated: false, migratedTasks: [], handoverTriggered: false };
  }

  const legacyPs1Path = join(config.stateDir, 'run-service.ps1');
  if (!options.taskNameHint && !existsSync(legacyPs1Path)) {
    return { migrated: false, migratedTasks: [], handoverTriggered: false };
  }

  const psSingle = (value: string) => `'${value.replace(/'/g, "''")}'`;
  const launcherPath = join(config.stateDir, 'run-service.vbs');
  const logPath = join(config.stateDir, 'service.log');
  const wscriptExe = join(process.env.WINDIR || 'C:\\Windows', 'System32', 'wscript.exe');
  const psExe = join(process.env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

  const inspectScript = `
$ErrorActionPreference = 'Stop'
$legacy = ${psSingle(legacyPs1Path)}
$hint = ${psSingle(options.taskNameHint ?? '')}
$matched = @()
Get-ScheduledTask -TaskPath '\\' -ErrorAction SilentlyContinue | ForEach-Object {
  $t = $_
  $hit = $false
  foreach ($a in $t.Actions) {
    $exec = [string]$a.Execute
    $arg = [string]$a.Arguments
    if ($arg.IndexOf($legacy, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
      $hit = $true
    } elseif ($hint -and $t.TaskName -eq $hint -and $exec -match '(powershell|pwsh)(\\.exe)?$' -and $arg -match 'run-service\\.ps1') {
      $hit = $true
    }
  }
  if ($hit) { $matched += $t.TaskName }
}
$hasLegacyProc = $false
Get-CimInstance Win32_Process -Filter "Name='powershell.exe' OR Name='pwsh.exe'" -ErrorAction SilentlyContinue | ForEach-Object {
  if ($_.CommandLine -and $_.CommandLine.IndexOf($legacy, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -and $_.ProcessId -ne $PID) {
    $hasLegacyProc = $true
  }
}
[pscustomobject]@{ tasks = $matched; hasLegacyProc = $hasLegacyProc } | ConvertTo-Json -Compress
`;

  const { stdout } = await runPsEncoded(inspectScript);
  const parsed = JSON.parse(stdout.trim() || '{}') as {
    tasks?: string[] | string;
    hasLegacyProc?: boolean;
  };
  const migratedTasks = Array.isArray(parsed.tasks)
    ? parsed.tasks.filter(Boolean)
    : typeof parsed.tasks === 'string' && parsed.tasks
      ? [parsed.tasks]
      : [];

  if (migratedTasks.length === 0) {
    if (existsSync(legacyPs1Path)) {
      await unlink(legacyPs1Path).catch(() => {});
    }
    return { migrated: false, migratedTasks: [], handoverTriggered: false };
  }

  await mkdir(config.stateDir, { recursive: true });
  const vbsOpts = {
    nodePath: process.execPath,
    cliEntry: options.cliEntry,
    configPath: config.configPath,
    workingDir: config.configDir,
    logPath,
  };
  const launcherContent = renderWindowsLauncherVbs(vbsOpts);
  await writeFile(launcherPath, encodeUtf16LeWithBom(launcherContent));

  const taskLiterals = migratedTasks.map(name => psSingle(name)).join(', ');
  const updateTasksScript = `
$ErrorActionPreference = 'Stop'
$wscriptExe = ${psSingle(wscriptExe)}
$launcher = ${psSingle(launcherPath)}
$workDir = ${psSingle(config.configDir)}
$action = New-ScheduledTaskAction -Execute $wscriptExe -Argument "//B //Nologo \`"$launcher\`"" -WorkingDirectory $workDir
foreach ($taskName in @(${taskLiterals})) {
  Set-ScheduledTask -TaskName $taskName -Action $action | Out-Null
}
`;
  await runPsEncoded(updateTasksScript);
  await unlink(legacyPs1Path).catch(() => {});

  let handoverTriggered = false;
  if (options.handover && parsed.hasLegacyProc) {
    const primaryTask = migratedTasks[0];
    const handoverPs = `
${PS_UTF8_HEADER}
$ErrorActionPreference = 'SilentlyContinue'
$taskName = ${psSingle(primaryTask)}
Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
${buildWindowsStopProcessesScript([config.configPath, legacyPs1Path])}
Start-Sleep -Milliseconds 600
Start-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
`;
    const encodedHandover = Buffer.from(handoverPs, 'utf16le').toString('base64');
    const handoverVbsPath = join(config.stateDir, 'migrate-handover.vbs');
    const handoverVbs = renderWindowsHandoverVbs({
      psExe,
      encodedCommand: encodedHandover,
      delayMs: 1_500,
    });
    await writeFile(handoverVbsPath, encodeUtf16LeWithBom(handoverVbs));
    const child = spawn(wscriptExe, ['//B', '//Nologo', handoverVbsPath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    handoverTriggered = true;
  }

  return { migrated: true, migratedTasks, handoverTriggered };
}

export function wrapPsEncodedScript(script: string): string {
  return `${PS_UTF8_HEADER}\n${script}`;
}

async function runPsEncoded(script: string): Promise<{ stdout: string; stderr: string }> {
  const encoded = Buffer.from(wrapPsEncodedScript(script), 'utf16le').toString('base64');
  const psExe = join(process.env.WINDIR || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return execFileAsync(psExe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    windowsHide: true,
    timeout: 30_000,
    maxBuffer: 2_000_000,
  });
}

async function probeBridgeHealth(host: string, port: number): Promise<string> {
  const url = `http://${host === '::1' ? '[::1]' : host}:${port}/health`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2_000) });
    const text = await res.text().catch(() => '');
    return `HTTP ${res.status}${text ? ` ${text}` : ''}`;
  } catch {
    return '不可达（服务可能未运行或仍在启动）';
  }
}

async function runWindowsServiceAction(
  action: ServiceAction,
  options: { taskName: string; cliEntry: string; configPath: string },
): Promise<void> {
  const psSingle = (value: string) => `'${value.replace(/'/g, "''")}'`;

  if (action === 'install') {
    const config = await loadConfig(options.configPath);
    try {
      await loadCredentials(config);
    } catch (error) {
      throw new Error(
        `注册后台服务前凭据校验未通过：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    await mkdir(config.stateDir, { recursive: true });
    const launcherPath = join(config.stateDir, 'run-service.vbs');
    const legacyPs1Path = join(config.stateDir, 'run-service.ps1');
    const logPath = join(config.stateDir, 'service.log');
    const vbsOpts = {
      nodePath: process.execPath,
      cliEntry: options.cliEntry,
      configPath: config.configPath,
      workingDir: config.configDir,
      logPath,
    };
    const percentWarnings = findWindowsVbsPercentWarnings(vbsOpts);
    for (const warn of percentWarnings) {
      console.warn(
        `警告：路径 ${warn.label}（${warn.value}）包含环境变量样式片段（${warn.vars.join('、')}）。Windows WScript.Shell.Run 会展开 %VAR%，可能导致后台启动失败，建议移至不含 "%" 的目录。`,
      );
    }
    const launcherContent = renderWindowsLauncherVbs(vbsOpts);
    await writeFile(launcherPath, encodeUtf16LeWithBom(launcherContent));
    await unlink(legacyPs1Path).catch(() => {});

    const wscriptExe = join(process.env.WINDIR || 'C:\\Windows', 'System32', 'wscript.exe');
    const registerScript = `
$ErrorActionPreference = 'Stop'
$taskName = ${psSingle(options.taskName)}
$existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existing) {
  Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
}
${buildWindowsStopProcessesScript([config.configPath, launcherPath, legacyPs1Path])}
$wscriptExe = ${psSingle(wscriptExe)}
$launcher = ${psSingle(launcherPath)}
$workDir = ${psSingle(config.configDir)}
$action = New-ScheduledTaskAction -Execute $wscriptExe -Argument "//B //Nologo \`"$launcher\`"" -WorkingDirectory $workDir
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Description 'T3 Code QQBot Bridge & Official WebSocket Gateway' -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
Write-Output "INSTALLED_AND_STARTED"
`;
    try {
      await runPsEncoded(registerScript);
    } catch (error) {
      throw formatWindowsServiceError(error, options.taskName);
    }
    console.log(`已安装并启动 Windows 无窗口后台守护服务 "${options.taskName}"（wscript.exe + run-service.vbs）。`);
    console.log(`  配置文件：${config.configPath}`);
    console.log(`  启动脚本：${launcherPath}`);
    console.log(`  日志文件：${logPath}`);
    console.log(`            ${join(config.stateDir, 'bridge.log')}`);
    console.log(`            ${join(config.stateDir, 'gateway.log')}`);
    return;
  }

  if (action === 'stop' || action === 'uninstall') {
    const absConfig = resolve(options.configPath);
    const config = await loadConfig(absConfig).catch(() => null);
    const stateDir = config?.stateDir ?? join(dirname(absConfig), 'state');
    const launcherPath = join(stateDir, 'run-service.vbs');
    const legacyPs1Path = join(stateDir, 'run-service.ps1');
    const script = `
$ErrorActionPreference = 'Stop'
$taskName = ${psSingle(options.taskName)}
$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($task) {
  Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  ${action === 'uninstall' ? 'Unregister-ScheduledTask -TaskName $taskName -Confirm:$false' : ''}
}
${buildWindowsStopProcessesScript([absConfig, launcherPath, legacyPs1Path])}
`;
    try {
      await runPsEncoded(script);
    } catch (error) {
      throw formatWindowsServiceError(error, options.taskName);
    }
    if (action === 'uninstall') {
      await unlink(launcherPath).catch(() => {});
      await unlink(legacyPs1Path).catch(() => {});
      console.log(`已卸载 Windows 后台守护服务 "${options.taskName}"。`);
    } else {
      console.log(`已停止 Windows 后台守护服务 "${options.taskName}"。`);
    }
    return;
  }

  if (action === 'start') {
    const migrated = await migrateLegacyWindowsServiceTask({
      cliEntry: options.cliEntry,
      configPath: options.configPath,
      taskNameHint: options.taskName,
      handover: false,
    }).catch(() => ({ migrated: false, migratedTasks: [] as string[], handoverTriggered: false }));
    if (migrated.migrated) {
      console.log(
        `已自动将旧版 Windows 计划任务（${migrated.migratedTasks.join('、')}）从 run-service.ps1 迁移至无窗口 wscript 启动器。`,
      );
    }
    try {
      await runPsEncoded(`$ErrorActionPreference='Stop'; Start-ScheduledTask -TaskName ${psSingle(options.taskName)}`);
    } catch (error) {
      throw formatWindowsServiceError(error, options.taskName);
    }
    console.log(`已启动 Windows 后台守护服务 "${options.taskName}"。`);
    return;
  }

  if (action === 'restart') {
    await runWindowsServiceAction('stop', options);
    await runWindowsServiceAction('start', options);
    return;
  }

  if (action === 'status') {
    let stdout = '';
    try {
      ({ stdout } = await runPsEncoded(`
$task = Get-ScheduledTask -TaskName ${psSingle(options.taskName)} -ErrorAction SilentlyContinue
if (-not $task) {
  Write-Output "NOT_INSTALLED"
} else {
  $info = Get-ScheduledTaskInfo -TaskName ${psSingle(options.taskName)}
  Write-Output ("STATE=" + $task.State + ";LAST_RUN=" + $info.LastRunTime + ";LAST_RESULT=" + $info.LastTaskResult)
}
`));
    } catch (error) {
      throw formatWindowsServiceError(error, options.taskName);
    }
    console.log(formatWindowsTaskStatusOutput(stdout, options.taskName));
    const config = await loadConfig(options.configPath).catch(() => null);
    if (config) {
      const health = await probeBridgeHealth(config.bridge.host, config.bridge.port);
      const displayHost = config.bridge.host === '::1' ? '[::1]' : config.bridge.host;
      console.log(`桥接健康检查（http://${displayHost}:${config.bridge.port}/health）：${health}`);
      console.log(`服务日志：${join(config.stateDir, 'service.log')}`);
    }
  }
}

async function runLinuxServiceAction(
  action: ServiceAction,
  options: { serviceName: string; cliEntry: string; configPath: string },
): Promise<void> {
  const unitName = `${options.serviceName}.service`;
  const unitDir = join(homedir(), '.config', 'systemd', 'user');
  const unitPath = join(unitDir, unitName);

  if (action === 'install') {
    const config = await loadConfig(options.configPath);
    try {
      await loadCredentials(config);
    } catch (error) {
      throw new Error(
        `注册后台服务前凭据校验未通过：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    await mkdir(config.stateDir, { recursive: true });
    await mkdir(unitDir, { recursive: true });
    const unitContent = renderSystemdUnit({
      nodePath: process.execPath,
      cliEntry: options.cliEntry,
      configPath: config.configPath,
      workingDir: config.configDir,
    });
    await writeFile(unitPath, unitContent, 'utf8');
    await execFileAsync('systemctl', ['--user', 'daemon-reload']);
    await execFileAsync('systemctl', ['--user', 'enable', '--now', unitName]);
    console.log(`已安装并启动 Linux systemd 用户服务 "${unitName}"。`);
    console.log(`  服务单元：${unitPath}`);
    console.log(`  配置文件：${config.configPath}`);
    console.log(`  查看日志：journalctl --user -u ${unitName} -f`);

    const user = process.env.USER || '';
    if (user) {
      const linger = await execFileAsync('loginctl', ['show-user', user, '-p', 'Linger'])
        .then(r => r.stdout.trim())
        .catch(() => '');
      if (linger && !linger.includes('Linger=yes')) {
        console.log(`\n提示：如需在退出 SSH 后继续保持后台运行，请执行一次：`);
        console.log(`  sudo loginctl enable-linger "${user}"`);
      }
    }
    return;
  }

  if (action === 'uninstall') {
    await execFileAsync('systemctl', ['--user', 'disable', '--now', unitName]).catch(() => {});
    await unlink(unitPath).catch(() => {});
    await execFileAsync('systemctl', ['--user', 'daemon-reload']).catch(() => {});
    console.log(`已卸载 Linux systemd 用户服务 "${unitName}"。`);
    return;
  }

  if (action === 'start' || action === 'stop' || action === 'restart') {
    const actionLabel: Record<'start' | 'stop' | 'restart', string> = {
      start: '启动',
      stop: '停止',
      restart: '重启',
    };
    await execFileAsync('systemctl', ['--user', action, unitName]);
    console.log(`已${actionLabel[action]} Linux systemd 用户服务 "${unitName}"。`);
    return;
  }

  if (action === 'status') {
    const statusOut = await execFileAsync('systemctl', ['--user', 'status', '--no-pager', unitName])
      .then(r => r.stdout)
      .catch(err => err.stdout || err.stderr || String(err));
    console.log(statusOut.trim());
    const config = await loadConfig(options.configPath).catch(() => null);
    if (config) {
      const health = await probeBridgeHealth(config.bridge.host, config.bridge.port);
      const displayHost = config.bridge.host === '::1' ? '[::1]' : config.bridge.host;
      console.log(`桥接健康检查（http://${displayHost}:${config.bridge.port}/health）：${health}`);
    }
  }
}

export async function runServiceCommand(
  actionRaw: string | undefined,
  options: { cliEntry: string; configPath: string; name?: string },
): Promise<void> {
  const valid: ServiceAction[] = ['install', 'uninstall', 'status', 'start', 'stop', 'restart'];
  if (!actionRaw || !valid.includes(actionRaw as ServiceAction)) {
    throw new Error(`用法：t3-qqbot service <${valid.join('|')}> [--config <路径>] [--name <名称>]`);
  }
  const action = actionRaw as ServiceAction;

  if (process.platform === 'win32') {
    const taskName = sanitizeServiceName(options.name ?? DEFAULT_WINDOWS_TASK, 'win32');
    await runWindowsServiceAction(action, {
      taskName,
      cliEntry: options.cliEntry,
      configPath: options.configPath,
    });
    return;
  }

  if (process.platform === 'linux') {
    const serviceName = sanitizeServiceName(options.name ?? DEFAULT_LINUX_SERVICE, 'linux');
    await runLinuxServiceAction(action, {
      serviceName,
      cliEntry: options.cliEntry,
      configPath: options.configPath,
    });
    return;
  }

  throw new Error(
    `当前自动后台守护注册仅支持 Windows 和 Linux（检测到：${process.platform}）。请使用 launchd 或进程管理工具运行 "t3-qqbot start --supervise"。`,
  );
}
