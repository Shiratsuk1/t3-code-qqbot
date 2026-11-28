import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { createServiceFileLogger, getCommandHelp, parseArgs, validateCommandFlags } from '../src/cli.ts';
import { APP_VERSION } from '../src/config.ts';

function runCli(args: string[], cwd?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const cliPath = resolve(import.meta.dirname, '..', 'src', 'cli.ts');
  return new Promise(resolveRes => {
    execFile(process.execPath, [cliPath, ...args], { timeout: 10_000, cwd }, (err, stdout, stderr) => {
      const code = err && typeof (err as { code?: unknown }).code === 'number' ? Number((err as { code: number }).code) : err ? 1 : 0;
      resolveRes({ code, stdout, stderr });
    });
  });
}

test('parseArgs handles boolean flags without swallowing -h or positional arguments', () => {
  const res = parseArgs(['init', '--force', '-h']);
  assert.deepEqual(res.positional, ['init']);
  assert.equal(res.flags.get('force'), true);
  assert.equal(res.flags.get('help'), true);

  const verRes = parseArgs(['-v']);
  assert.equal(verRes.flags.get('version'), true);

  const bindRes = parseArgs(['bind', '--install-media-mcp', '--scope', 'c2c:abc', '--workspace', '/tmp/p']);
  assert.equal(bindRes.flags.get('install-media-mcp'), true);
  assert.equal(bindRes.flags.get('scope'), 'c2c:abc');
  assert.equal(bindRes.flags.get('workspace'), '/tmp/p');
});

test('validateCommandFlags rejects unknown flags and getCommandHelp returns subcommand-specific docs', () => {
  assert.doesNotThrow(() =>
    validateCommandFlags('init', new Map<string, string | boolean>([['config', './a.json'], ['yes', true]])),
  );
  assert.throws(
    () => validateCommandFlags('doctor', new Map<string, string | boolean>([['bogus', true]])),
    /命令 "doctor" 不支持选项 "--bogus"/,
  );
  assert.match(getCommandHelp('bind'), /--install-media-mcp/);
  assert.match(getCommandHelp('start'), /--log-file/);
  assert.match(getCommandHelp('init'), /--force/);
});

test('cli.ts executes cleanly when invoked through a symlink/junction (Linux/macOS global bin simulation)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 't3-qqbot-sym-'));
  const targetDir = resolve(import.meta.dirname, '..', 'src');
  const linkDir = join(dir, 'src-link');
  try {
    await symlink(targetDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    const out = await new Promise<string>((resolveOut, rejectOut) => {
      execFile(process.execPath, [join(linkDir, 'cli.ts'), '--help'], { timeout: 10_000 }, (err, stdout) => {
        if (err) rejectOut(err);
        else resolveOut(stdout);
      });
    });
    assert.ok(out.includes(`t3-code-qqbot v${APP_VERSION}`));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('createServiceFileLogger rotates log files cleanly when exceeding maxBytes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 't3-qqbot-logrot-'));
  const logPath = join(dir, 'service.log');
  try {
    const logger = await createServiceFileLogger(logPath, { maxBytes: 180, maxBackups: 2 });
    try {
      for (let i = 1; i <= 15; i++) {
        logger.writeLine(`line-${i}-abcdefghijklmnopqrstuvwxyz0123456789`);
      }
    } finally {
      await logger.close();
    }
    assert.equal(existsSync(logPath), true);
    assert.equal(existsSync(`${logPath}.1`), true);
    assert.equal(existsSync(`${logPath}.2`), true);
    assert.equal(existsSync(`${logPath}.3`), false);
    const activeContent = await readFile(logPath, 'utf8');
    assert.match(activeContent, /line-15/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('cli subcommands return friendly Chinese errors, respect init --config, and show subcommand help', async () => {
  // --version / -v
  const ver = await runCli(['--version']);
  assert.equal(ver.code, 0);
  assert.equal(ver.stdout.trim(), `t3-code-qqbot v${APP_VERSION}`);

  // Subcommand --help
  const bindHelp = await runCli(['bind', '--help']);
  assert.equal(bindHelp.code, 0);
  assert.match(bindHelp.stdout, /用法：t3-qqbot bind/);
  assert.match(bindHelp.stdout, /--install-media-mcp/);

  // Unknown flag rejected
  const unknownFlag = await runCli(['doctor', '--unknown-flag']);
  assert.notEqual(unknownFlag.code, 0);
  assert.match(unknownFlag.stderr, /不支持选项 "--unknown-flag"/);

  // Missing flag value for --config
  const missingFlagVal = await runCli(['doctor', '--config']);
  assert.notEqual(missingFlagVal.code, 0);
  assert.match(missingFlagVal.stderr, /--config/);

  // Unknown config subcommand must not silently fall through to TTY menu
  const badConfigSub = await runCli(['config', 'typo']);
  assert.notEqual(badConfigSub.code, 0);
  assert.match(badConfigSub.stderr, /未知的 config 子命令 "typo"/);

  // Invalid service action
  const badService = await runCli(['service', 'bogus']);
  assert.notEqual(badService.code, 0);
  assert.match(badService.stderr, /用法：t3-qqbot service/);

  const dir = await mkdtemp(join(tmpdir(), 't3-qqbot-cli-err-'));
  try {
    // init --yes --config <target>/config.json must write to target dir, NOT cwd
    const cwdDir = join(dir, 'cwd');
    const targetCfg = join(dir, 'target', 'config.json');
    await writeFile(join(dir, 'placeholder'), '', 'utf8');
    const initRes = await runCli(['init', '--yes', '--config', targetCfg], dir);
    assert.equal(initRes.code, 0);
    assert.equal(existsSync(targetCfg), true);
    assert.equal(existsSync(join(dir, 'target', 'credentials.json')), true);
    assert.equal(existsSync(join(cwdDir, 'config.json')), false);

    // Doctor with nonexistent config prints friendly Chinese message
    const missingCfg = join(dir, 'does-not-exist.json');
    const docMissing = await runCli(['doctor', '--config', missingCfg]);
    assert.notEqual(docMissing.code, 0);
    assert.match(docMissing.stderr, /未找到配置文件/);

    // Recover with valid config/creds but nonexistent runId prints friendly guidance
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
      JSON.stringify({ appId: 'app-1', appSecret: 'sec-1', bridgeSecret: 'br-1' }),
      'utf8',
    );
    const recMissing = await runCli(['recover', 'run-does-not-exist', '--config', cfgPath]);
    assert.notEqual(recMissing.code, 0);
    assert.match(recMissing.stderr, /未找到 runId "run-does-not-exist"/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
