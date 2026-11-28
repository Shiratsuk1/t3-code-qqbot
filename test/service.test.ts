import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_LINUX_SERVICE,
  DEFAULT_WINDOWS_TASK,
  buildWindowsStopProcessesScript,
  detectPercentEnvPatterns,
  findWindowsVbsPercentWarnings,
  formatWindowsLastTaskResult,
  formatWindowsServiceError,
  formatWindowsTaskStatusOutput,
  renderSystemdUnit,
  renderWindowsHandoverVbs,
  renderWindowsLauncherVbs,
  runServiceCommand,
  sanitizeServiceName,
  stripClixmlNoise,
  wrapPsEncodedScript,
} from '../src/service.ts';

test('sanitizeServiceName validates platform-specific service/task names', () => {
  assert.equal(sanitizeServiceName('', 'win32'), DEFAULT_WINDOWS_TASK);
  assert.equal(sanitizeServiceName('', 'linux'), DEFAULT_LINUX_SERVICE);
  assert.equal(sanitizeServiceName('my-qqbot.service', 'linux'), 'my-qqbot');
  assert.equal(sanitizeServiceName('My QQBot 2', 'win32'), 'My QQBot 2');
  assert.throws(() => sanitizeServiceName('bad;rm -rf /', 'linux'), /无效的 systemd 服务名称/);
  assert.throws(() => sanitizeServiceName('bad"name', 'win32'), /无效的 Windows 计划任务名称/);
});

test('renderSystemdUnit outputs valid systemd user unit with --supervise and quoted WorkingDirectory', () => {
  const unit = renderSystemdUnit({
    nodePath: '/usr/bin/node',
    cliEntry: '/opt/t3-qqbot/dist/cli.mjs',
    configPath: '/home/alice/my bot/config.json',
    workingDir: '/home/alice/my bot',
  });
  assert.match(unit, /WorkingDirectory="\/home\/alice\/my bot"/);
  assert.match(
    unit,
    /ExecStart="\/usr\/bin\/node" "\/opt\/t3-qqbot\/dist\/cli\.mjs" start --supervise --config "\/home\/alice\/my bot\/config\.json"/,
  );
  assert.match(unit, /Restart=always/);
  assert.match(unit, /KillMode=control-group/);
  assert.doesNotMatch(unit, /network-online\.target/);
});

test('renderWindowsLauncherVbs launches node.exe hidden via WScript.Shell.Run(..., 0, True) with --log-file', () => {
  const vbs = renderWindowsLauncherVbs({
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    cliEntry: 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\node_modules\\t3-code-qqbot\\dist\\cli.mjs',
    configPath: 'C:\\Users\\张三\\t3 "qqbot"\\config.json',
    workingDir: 'C:\\Users\\张三\\t3 "qqbot"',
    logPath: 'C:\\Users\\张三\\t3 "qqbot"\\state\\service.log',
  });
  assert.match(vbs, /CreateObject\("WScript\.Shell"\)/);
  assert.match(vbs, /sh\.Environment\("Process"\)\("NODE_NO_WARNINGS"\) = "1"/);
  assert.match(vbs, /t3 ""qqbot""/);
  assert.match(vbs, /start --supervise --config/);
  assert.match(vbs, /--log-file/);
  assert.match(vbs, /sh\.Run\(cmd, 0, True\)/);
  assert.match(vbs, /WScript\.Quit exitCode/);
  assert.doesNotMatch(vbs, /powershell/i);
  assert.throws(
    () =>
      renderWindowsLauncherVbs({
        nodePath: 'node.exe',
        cliEntry: 'cli.mjs',
        configPath: 'bad\npath',
        workingDir: 'C:\\work',
        logPath: 'service.log',
      }),
    /不允许包含换行符/,
  );
});

test('renderWindowsHandoverVbs runs hidden encoded PowerShell command and self-deletes', () => {
  const vbs = renderWindowsHandoverVbs({
    psExe: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    encodedCommand: 'QQBCAA==',
    delayMs: 1200,
  });
  assert.match(vbs, /WScript\.Sleep 1200/);
  assert.match(vbs, /-NoProfile -NonInteractive -EncodedCommand/);
  assert.match(vbs, /sh\.Run\(cmd, 0, True\)/);
  assert.match(vbs, /DeleteFile WScript\.ScriptFullName, True/);
});

test('buildWindowsStopProcessesScript skips ancestor PID chain and matches only daemon commands', () => {
  const script = buildWindowsStopProcessesScript(['C:\\work\\config.json'], 12345);
  assert.match(script, /ParentProcessId/);
  assert.match(script, /12345/);
  assert.match(script, /HashSet\[int\]/);
  assert.match(script, /\$daemonPattern/);
  assert.match(script, /run-service\\\.vbs/);
  assert.match(script, /run-service\\\.ps1/);
});

test('wrapPsEncodedScript injects UTF-8 encoding and suppresses CLIXML progress noise', () => {
  const wrapped = wrapPsEncodedScript('Write-Output "测试"');
  assert.match(wrapped, /\[Console\]::OutputEncoding = \[System\.Text\.UTF8Encoding\]::new\(\$false\)/);
  assert.match(wrapped, /\$ProgressPreference = 'SilentlyContinue'/);
});

test('formatWindowsServiceError, stripClixmlNoise, and formatWindowsTaskStatusOutput translate Windows errors and codes', () => {
  const clixml =
    '#< CLIXML\n<Objs Version="1.1.0.1"><S S="Error">Start-ScheduledTask : 0x80070002_x000D__x000A_</S></Objs>';
  assert.equal(stripClixmlNoise(clixml), 'Start-ScheduledTask : 0x80070002');
  const notFound = formatWindowsServiceError({ stderr: clixml }, 'T3 Code QQBot');
  assert.match(notFound.message, /未找到名为 "T3 Code QQBot" 的 Windows 计划任务/);
  assert.match(notFound.message, /t3-qqbot service install/);

  const accessDenied = formatWindowsServiceError({ message: '0x80070005 Access is denied' }, 'My Task');
  assert.match(accessDenied.message, /权限不足/);

  assert.equal(formatWindowsLastTaskResult(267009), '运行中 (267009)');
  assert.equal(formatWindowsLastTaskResult(0), '正常 (0)');
  assert.match(
    formatWindowsTaskStatusOutput('NOT_INSTALLED', 'T3 Code QQBot'),
    /未安装/,
  );
  assert.match(
    formatWindowsTaskStatusOutput('STATE=Running;LAST_RUN=2026-11-28 10:00:00;LAST_RESULT=267009', 'T3 Code QQBot'),
    /状态=运行中 \(Running\).*上次结果=运行中 \(267009\)/,
  );
});

test('detectPercentEnvPatterns and findWindowsVbsPercentWarnings flag paired %VAR% segments', () => {
  assert.deepEqual(detectPercentEnvPatterns('C:\\Users\\Alice\\config.json'), []);
  assert.deepEqual(detectPercentEnvPatterns('C:\\dir %TEMP% test\\%USERPROFILE%\\config.json'), [
    '%TEMP%',
    '%USERPROFILE%',
  ]);
  const warnings = findWindowsVbsPercentWarnings({
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    cliEntry: 'C:\\tool\\dist\\cli.mjs',
    configPath: 'C:\\dir %TEMP% test\\config.json',
    workingDir: 'C:\\dir %TEMP% test',
    logPath: 'C:\\dir %TEMP% test\\state\\service.log',
  });
  assert.equal(warnings.length, 3);
  assert.equal(warnings[0].label, 'configPath');
});

test('runServiceCommand install rejects missing or placeholder credentials before registering service', async () => {
  const dir = await mkdtemp(join(tmpdir(), 't3-qqbot-svc-creds-'));
  try {
    const cfgPath = join(dir, 'config.json');
    const credsPath = join(dir, 'credentials.json');
    await writeFile(
      cfgPath,
      JSON.stringify({
        stateDir: './state',
        credentialsFile: './credentials.json',
        t3: { origin: 'http://127.0.0.1:3773' },
        bridge: { host: '127.0.0.1', port: 18773 },
        bindings: [],
      }),
      'utf8',
    );
    await writeFile(
      credsPath,
      JSON.stringify({
        appId: 'REPLACE_WITH_QQ_BOT_APP_ID',
        appSecret: 'REPLACE_WITH_QQ_BOT_APP_SECRET',
        bridgeSecret: 'valid-secret',
      }),
      'utf8',
    );
    await assert.rejects(
      () => runServiceCommand('install', { cliEntry: 'dist/cli.mjs', configPath: cfgPath, name: 'TestTask' }),
      /凭据校验未通过.*占位符/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
