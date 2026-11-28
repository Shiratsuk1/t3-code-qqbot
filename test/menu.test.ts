import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  applyConfigSet,
  createDefaultRawConfig,
  loadInitialConfigForWizard,
  maskSecret,
  runConfigSet,
  runInitWizard,
} from '../src/menu.ts';

test('maskSecret redacts secrets cleanly in Simplified Chinese', () => {
  assert.equal(maskSecret(undefined), '(未设置)');
  assert.equal(maskSecret('REPLACE_WITH_QQ_BOT_APP_ID'), '(占位符)');
  assert.equal(maskSecret('YOUR_APP_ID'), '(占位符)');
  assert.equal(maskSecret('12345'), '***');
  assert.equal(maskSecret('102123456789'), '102***789');
});

test('applyConfigSet updates typed fields, syncs default bridgeUrl, and rejects bad values', () => {
  const base = createDefaultRawConfig();
  const updatedPort = applyConfigSet(base, 'bridge.port', '19001');
  assert.equal(updatedPort.bridge.port, 19001);
  assert.equal(updatedPort.gateway?.bridgeUrl, 'http://127.0.0.1:19001/events');

  const updatedBool = applyConfigSet(updatedPort, 'gateway.requireMentionInGroup', 'false');
  assert.equal(updatedBool.gateway?.requireMentionInGroup, false);

  const updatedPrefix = applyConfigSet(updatedBool, 'gateway.stripPrefix', '/ai');
  assert.equal(updatedPrefix.gateway?.stripPrefix, '/ai');

  const updatedSettle = applyConfigSet(updatedPrefix, 'bridge.autoSettleThread', 'true');
  assert.equal(updatedSettle.bridge.autoSettleThread, true);

  const updatedStream = applyConfigSet(updatedSettle, 'bridge.enableStreaming', 'false');
  assert.equal(updatedStream.bridge.enableStreaming, false);

  const updatedMute = applyConfigSet(updatedStream, 't3.muteMobileCompletionThreadId', 'mcp:thread-123');
  assert.equal(updatedMute.t3.muteMobileCompletionThreadId, 'mcp:thread-123');

  const updatedAtt = applyConfigSet(updatedMute, 'attachments.maxInboundBytes', String(300 * 1024 * 1024));
  assert.equal(updatedAtt.attachments?.maxInboundBytes, 300 * 1024 * 1024);

  // IPv6 loopback host formats bracketed [::1] in synced gateway.bridgeUrl
  const ipv6Host = applyConfigSet(base, 'bridge.host', '::1');
  assert.equal(ipv6Host.gateway?.bridgeUrl, 'http://[::1]:18773/events');
  const ipv6Port = applyConfigSet(ipv6Host, 'bridge.port', '19002');
  assert.equal(ipv6Port.gateway?.bridgeUrl, 'http://[::1]:19002/events');

  assert.throws(() => applyConfigSet(base, 'bridge.port', 'not-a-port'), /必须是整数/);
  assert.throws(() => applyConfigSet(base, 'gateway.requireMentionInGroup', 'maybe'), /无效的布尔值/);
  assert.throws(() => applyConfigSet(base, 'unknown.key', '1'), /未知的配置键/);
});

test('runConfigSet validates and atomically persists changes to disk', async () => {
  const dir = await mkdtemp(join(tmpdir(), 't3-qqbot-menu-'));
  const cfgPath = join(dir, 'config.json');
  try {
    await runConfigSet(cfgPath, 'bridge.maxMessageChars', '1200');
    const saved = JSON.parse(await readFile(cfgPath, 'utf8'));
    assert.equal(saved.bridge.maxMessageChars, 1200);

    await assert.rejects(() => runConfigSet(cfgPath, 't3.origin', 'http://10.0.0.1:3773'), /本机回环地址/);
    await assert.rejects(() => runConfigSet(cfgPath, 'gateway.bridgeUrl', 'not-a-url'), /gateway\.bridgeUrl/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('loadInitialConfigForWizard safely resets corrupt config.json with or without --force', async () => {
  const dir = await mkdtemp(join(tmpdir(), 't3-qqbot-corrupt-'));
  const cfgPath = join(dir, 'config.json');
  try {
    await writeFile(cfgPath, '{ corrupted json', 'utf8');

    const forced = await loadInitialConfigForWizard(cfgPath, true, true);
    assert.equal(forced.resetReason, 'force');
    assert.equal(forced.raw.bridge.port, 18773);

    const recovered = await loadInitialConfigForWizard(cfgPath, true, false);
    assert.equal(recovered.resetReason, 'corrupt');
    assert.equal(recovered.raw.bridge.port, 18773);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('runInitWizard in nonInteractive mode creates config.json and credentials.json safely', async () => {
  const dir = await mkdtemp(join(tmpdir(), 't3-qqbot-initwiz-'));
  try {
    await runInitWizard({ dir, force: false, nonInteractive: true, cliEntry: 'dist/cli.mjs' });
    const cfg = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'));
    const creds = JSON.parse(await readFile(join(dir, 'credentials.json'), 'utf8'));
    assert.equal(cfg.bridge.port, 18773);
    assert.equal(creds.bridgeSecret.length, 64);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
