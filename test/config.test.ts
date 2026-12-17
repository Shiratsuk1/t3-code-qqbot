import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_ATTACHMENT_HOSTS,
  LEGACY_DEFAULT_ATTACHMENT_HOSTS,
  findBindingForScope,
  isLoopbackOrigin,
  isSameOrInsidePath,
  loadCredentials,
  loadGatewayConfig,
  parseConfig,
  samePath,
  scopeToHash,
} from '../src/config.ts';
import { digest, isHostAllowed } from '../src/protocol.ts';

test('scopeToHash accepts plain c2c/group scopes and sha256 hashes and rejects placeholders', () => {
  const plain = scopeToHash('c2c:USER_OPENID_123');
  assert.equal(plain, digest('c2c:USER_OPENID_123'));
  assert.equal(scopeToHash(`sha256:${plain.toUpperCase()}`), plain);
  assert.equal(scopeToHash('group:GROUP_OPENID_456'), digest('group:GROUP_OPENID_456'));
  assert.throws(() => scopeToHash('invalid-scope'), /无效的绑定 scope/);
  assert.throws(() => scopeToHash('c2c:REPLACE_WITH_YOUR_USER_OPENID'), /占位符.*t3-qqbot bind/);
  assert.throws(() => scopeToHash('group:YOUR_GROUP_OPENID'), /占位符.*t3-qqbot bind/);
});

test('isLoopbackOrigin allows loopback only', () => {
  assert.equal(isLoopbackOrigin('http://127.0.0.1:3773'), true);
  assert.equal(isLoopbackOrigin('http://localhost:3773'), true);
  assert.equal(isLoopbackOrigin('http://[::1]:3773'), true);
  assert.equal(isLoopbackOrigin('http://192.168.1.5:3773'), false);
  assert.equal(isLoopbackOrigin('https://example.com'), false);
});

test('parseConfig resolves relative paths, normalizes hosts, validates bounds, and rejects invalid inputs', () => {
  const basePath = join(tmpdir(), 't3-qqbot-cfg-test', 'config.json');
  const parsed = parseConfig(
    {
      stateDir: './state',
      credentialsFile: './credentials.json',
      t3: { origin: 'http://127.0.0.1:3773' },
      bridge: { port: 18773 },
      attachmentHosts: ['MULTIMEDIA.NT.QQ.COM'],
      bindings: [
        {
          scope: 'c2c:TEST_USER',
          workspace: './my-workspace',
          threadId: 'REPLACE_WITH_T3_THREAD_ID',
        },
      ],
    },
    basePath,
  );
  assert.deepEqual(parsed.attachmentHosts, ['multimedia.nt.qq.com']);
  assert.equal(parsed.bindings.length, 1);
  assert.equal(parsed.bindings[0].threadId, undefined);
  assert.equal(findBindingForScope(parsed, 'c2c:TEST_USER')?.rawScope, 'c2c:TEST_USER');
  assert.equal(findBindingForScope(parsed, 'c2c:OTHER_USER'), undefined);

  const defaultHosts = parseConfig(
    { stateDir: './state', t3: { origin: 'http://127.0.0.1:3773' }, bridge: { port: 18773 }, bindings: [] },
    basePath,
  );
  // Default attachmentHosts is empty (= allow any public HTTPS host with built-in SSRF IP guard)
  assert.deepEqual(defaultHosts.attachmentHosts, []);
  assert.deepEqual(defaultHosts.attachmentHosts, DEFAULT_ATTACHMENT_HOSTS);
  assert.equal(defaultHosts.bridge.enableStreaming, true);
  assert.equal(defaultHosts.bridge.voiceTranscriptMode, 'fallback');

  const voiceAlways = parseConfig(
    {
      stateDir: './state',
      t3: { origin: 'http://127.0.0.1:3773' },
      bridge: { port: 18773, voiceTranscriptMode: 'always' },
      bindings: [],
    },
    basePath,
  );
  assert.equal(voiceAlways.bridge.voiceTranscriptMode, 'always');

  assert.throws(
    () =>
      parseConfig(
        {
          stateDir: './state',
          t3: { origin: 'http://127.0.0.1:3773' },
          bridge: { port: 18773, voiceTranscriptMode: 'never' as unknown as 'fallback' },
          bindings: [],
        },
        basePath,
      ),
    /bridge\.voiceTranscriptMode/,
  );

  const streamingDisabled = parseConfig(
    {
      stateDir: './state',
      t3: { origin: 'http://127.0.0.1:3773' },
      bridge: { port: 18773, enableStreaming: false },
      bindings: [],
    },
    basePath,
  );
  assert.equal(streamingDisabled.bridge.enableStreaming, false);

  // Legacy configs carrying ONLY the exact old 4 auto-generated default hosts auto-upgrade to open HTTPS mode
  const upgradedLegacyHosts = parseConfig(
    {
      stateDir: './state',
      t3: { origin: 'http://127.0.0.1:3773' },
      bridge: { port: 18773 },
      attachmentHosts: [...LEGACY_DEFAULT_ATTACHMENT_HOSTS.map(h => h.toUpperCase()), 'gchat.qpic.cn'],
      bindings: [],
    },
    basePath,
  );
  assert.deepEqual(upgradedLegacyHosts.attachmentHosts, []);

  // Legacy 4 hosts PLUS user-added custom domain MUST be preserved (not wiped)
  const extendedCustomHosts = parseConfig(
    {
      stateDir: './state',
      t3: { origin: 'http://127.0.0.1:3773' },
      bridge: { port: 18773 },
      attachmentHosts: [...LEGACY_DEFAULT_ATTACHMENT_HOSTS, 'custom.example.com'],
      bindings: [],
    },
    basePath,
  );
  assert.deepEqual(extendedCustomHosts.attachmentHosts, [...LEGACY_DEFAULT_ATTACHMENT_HOSTS, 'custom.example.com']);

  // Explicit custom allowlist (not matching the legacy default set) is still respected
  assert.equal(isHostAllowed('multimedia.nt.qq.com', parsed.attachmentHosts), true);
  assert.equal(isHostAllowed('grouptalk.c2c.qq.com', parsed.attachmentHosts), false);

  // Attachments config defaults and custom overrides (maxOutboundBytes capped at 100 MiB)
  assert.equal(defaultHosts.attachments.maxInboundBytes, 200 * 1024 * 1024);
  assert.equal(defaultHosts.attachments.maxPerMessage, 10);
  const customAtt = parseConfig(
    {
      stateDir: './state',
      t3: { origin: 'http://127.0.0.1:3773' },
      bridge: { port: 18773 },
      attachments: {
        maxInboundBytes: 300 * 1024 * 1024,
        maxOutboundBytes: 100 * 1024 * 1024,
        maxPerMessage: 20,
        downloadIdleTimeoutMs: 45_000,
        downloadTotalTimeoutMs: 600_000,
        uploadTimeoutMs: 180_000,
      },
      bindings: [],
    },
    basePath,
  );
  assert.equal(customAtt.attachments.maxInboundBytes, 300 * 1024 * 1024);
  assert.equal(customAtt.attachments.maxOutboundBytes, 100 * 1024 * 1024);
  assert.equal(customAtt.attachments.maxPerMessage, 20);

  // P1-04: maxOutboundBytes > 100 MiB rejected
  assert.throws(
    () =>
      parseConfig(
        {
          stateDir: './state',
          t3: { origin: 'http://127.0.0.1:3773' },
          bridge: { port: 18773 },
          attachments: { maxOutboundBytes: 100 * 1024 * 1024 + 1 },
          bindings: [],
        },
        basePath,
      ),
    /attachments\.maxOutboundBytes/,
  );

  // P1-20: placeholder scope rejected with bind guidance
  assert.throws(
    () =>
      parseConfig(
        {
          stateDir: './state',
          t3: { origin: 'http://127.0.0.1:3773' },
          bridge: { port: 18773 },
          bindings: [{ scope: 'c2c:REPLACE_WITH_YOUR_USER_OPENID', workspace: './ws' }],
        },
        basePath,
      ),
    /占位符.*t3-qqbot bind/,
  );

  // P2-4: whitespace stateDir rejected
  assert.throws(
    () =>
      parseConfig(
        {
          stateDir: '   ',
          t3: { origin: 'http://127.0.0.1:3773' },
          bridge: { port: 18773 },
          bindings: [],
        },
        basePath,
      ),
    /stateDir/,
  );

  // P2-4: invalid gateway.bridgeUrl rejected
  assert.throws(
    () =>
      parseConfig(
        {
          stateDir: './state',
          t3: { origin: 'http://127.0.0.1:3773' },
          bridge: { port: 18773 },
          gateway: { bridgeUrl: 'not-a-url' },
          bindings: [],
        },
        basePath,
      ),
    /gateway\.bridgeUrl/,
  );

  // P2-4: downloadTotalTimeoutMs < downloadIdleTimeoutMs rejected
  assert.throws(
    () =>
      parseConfig(
        {
          stateDir: './state',
          t3: { origin: 'http://127.0.0.1:3773' },
          bridge: { port: 18773 },
          attachments: { downloadIdleTimeoutMs: 60_000, downloadTotalTimeoutMs: 10_000 },
          bindings: [],
        },
        basePath,
      ),
    /downloadTotalTimeoutMs.*downloadIdleTimeoutMs/,
  );

  // P2-4: t3.env rejects array
  assert.throws(
    () =>
      parseConfig(
        {
          stateDir: './state',
          t3: { origin: 'http://127.0.0.1:3773', env: ['a', 'b'] as unknown as Record<string, string> },
          bridge: { port: 18773 },
          bindings: [],
        },
        basePath,
      ),
    /t3\.env/,
  );

  assert.throws(
    () =>
      parseConfig(
        {
          stateDir: './state',
          t3: { origin: 'http://127.0.0.1:3773' },
          bridge: { port: 18773 },
          attachmentHosts: ['*.com'],
          bindings: [],
        },
        basePath,
      ),
    /无效的 attachmentHosts/,
  );

  assert.throws(
    () =>
      parseConfig(
        {
          stateDir: './state',
          t3: { origin: 'http://127.0.0.1:3773' },
          bridge: { port: 18773 },
          attachments: { maxInboundBytes: 100 },
          bindings: [],
        },
        basePath,
      ),
    /attachments\.maxInboundBytes/,
  );

  assert.throws(
    () =>
      parseConfig(
        {
          stateDir: './state',
          t3: { origin: 'http://10.0.0.5:3773' },
          bridge: { port: 18773 },
          bindings: [],
        },
        basePath,
      ),
    /本机回环地址/,
  );

  assert.throws(
    () =>
      parseConfig(
        {
          stateDir: './state',
          t3: { origin: 'http://127.0.0.1:3773' },
          bridge: { port: 18773, maxMessageChars: 0 },
          bindings: [],
        },
        basePath,
      ),
    /bridge\.maxMessageChars/,
  );

  assert.throws(
    () =>
      parseConfig(
        {
          stateDir: './state',
          t3: { origin: 'http://127.0.0.1:3773' },
          bridge: { port: 18773, enableStreaming: 'false' as unknown as boolean },
          bindings: [],
        },
        basePath,
      ),
    /bridge\.enableStreaming/,
  );
});

test('loadGatewayConfig supports minimal split-host gateway config and rejects arrays or invalid URLs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 't3-qqbot-gwcfg-'));
  try {
    const gwConfigPath = join(dir, 'gateway.json');
    const credsPath = join(dir, 'credentials.json');
    await writeFile(
      gwConfigPath,
      JSON.stringify({ gateway: { bridgeUrl: 'http://127.0.0.1:18773/events' } }),
      'utf8',
    );
    await writeFile(
      credsPath,
      JSON.stringify({ appId: 'a', appSecret: 's', bridgeSecret: 'b' }),
      'utf8',
    );
    const loaded = await loadGatewayConfig(gwConfigPath);
    assert.equal(loaded.gateway.bridgeUrl, 'http://127.0.0.1:18773/events');
    assert.equal(loaded.credentialsFile, credsPath);
    assert.equal(loaded.stateDir, undefined);

    const arrConfigPath = join(dir, 'array.json');
    await writeFile(arrConfigPath, '[]', 'utf8');
    await assert.rejects(() => loadGatewayConfig(arrConfigPath), /JSON 对象/);

    const badUrlPath = join(dir, 'bad-url.json');
    await writeFile(badUrlPath, JSON.stringify({ gateway: { bridgeUrl: 'ftp://bad/events' } }), 'utf8');
    await assert.rejects(() => loadGatewayConfig(badUrlPath), /gateway\.bridgeUrl/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('samePath and isSameOrInsidePath handle platform case sensitivity and path separators', () => {
  assert.equal(samePath('C:\\Work\\Proj', 'c:\\work\\proj', 'win32'), true);
  assert.equal(samePath('/opt/Proj', '/opt/proj', 'linux'), false);
  assert.equal(isSameOrInsidePath('/opt/proj/sub/dir', '/opt/proj', 'linux'), true);
  assert.equal(isSameOrInsidePath('/opt/proj2', '/opt/proj', 'linux'), false);
});

test('loadCredentials supports file, env override, precise missing/placeholder errors, and friendly ENOENT', async () => {
  const dir = await mkdtemp(join(tmpdir(), 't3-qqbot-creds-'));
  try {
    const file = join(dir, 'credentials.json');
    await writeFile(
      file,
      JSON.stringify({ appId: 'file-app', appSecret: 'file-secret', bridgeSecret: 'file-bridge' }),
      'utf8',
    );
    const fromFile = await loadCredentials({ credentialsFile: file }, {});
    assert.deepEqual(fromFile, {
      appId: 'file-app',
      appSecret: 'file-secret',
      bridgeSecret: 'file-bridge',
    });

    // Missing default credentialsFile does NOT fail when env vars provide all required fields
    const missingFile = join(dir, 'missing.json');
    const envOnly = await loadCredentials(
      { credentialsFile: missingFile },
      { QQ_APP_ID: 'env-app', QQ_APP_SECRET: 'env-sec', QQ_BRIDGE_SECRET: 'env-br' },
    );
    assert.deepEqual(envOnly, {
      appId: 'env-app',
      appSecret: 'env-sec',
      bridgeSecret: 'env-br',
    });

    // Missing file without env vars produces friendly Chinese guidance instead of raw ENOENT
    await assert.rejects(
      () => loadCredentials({ credentialsFile: missingFile }, {}),
      /未找到 QQ 机器人凭据文件.*t3-qqbot login.*t3-qqbot init/,
    );

    // publish.ts mode: requireBridgeSecret=false succeeds without bridgeSecret
    const mediaOnly = await loadCredentials(
      { credentialsFile: missingFile },
      { QQ_APP_ID: 'env-app', QQ_APP_SECRET: 'env-sec' },
      { requireBridgeSecret: false },
    );
    assert.equal(mediaOnly.appId, 'env-app');
    assert.equal(mediaOnly.appSecret, 'env-sec');

    // Precisely lists ONLY missing field (appSecret)
    await writeFile(
      file,
      JSON.stringify({ appId: 'file-app', appSecret: '', bridgeSecret: 'file-bridge' }),
      'utf8',
    );
    await assert.rejects(
      () => loadCredentials({ credentialsFile: file }, {}),
      err => {
        const msg = err instanceof Error ? err.message : String(err);
        return msg.includes('appSecret') && !msg.includes('appId') && !msg.includes('bridgeSecret');
      },
    );

    // Precisely lists ONLY placeholder field (appId)
    await writeFile(
      file,
      JSON.stringify({ appId: 'REPLACE_WITH_APP', appSecret: 's', bridgeSecret: 'b' }),
      'utf8',
    );
    await assert.rejects(
      () => loadCredentials({ credentialsFile: file }, {}),
      err => {
        const msg = err instanceof Error ? err.message : String(err);
        return msg.includes('占位符') && msg.includes('appId') && !msg.includes('appSecret');
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
