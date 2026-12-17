import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { ApiError } from '@tencent-connect/qqbot-nodejs';
import { digest } from '../src/protocol.ts';
import { createMediaPublisher, handleMcpRequest, MEDIA_TOOL_DEFINITION } from '../src/publish.ts';
import type { ResolvedPluginConfig } from '../src/types.ts';

test('publish MCP handler supports initialize, ping, tools/list, tools/call, and JSON-RPC errors', async () => {
  const initRes = (await handleMcpRequest(
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    async () => ({}),
  )) as any;
  assert.equal(initRes.id, 1);
  assert.equal(initRes.result.protocolVersion, '2025-06-18');
  assert.equal(initRes.result.serverInfo.name, 't3-code-qqbot-media');

  const listRes = (await handleMcpRequest({ id: 2, method: 'tools/list' }, async () => ({}))) as any;
  assert.equal(listRes.result.tools[0].name, MEDIA_TOOL_DEFINITION.name);
  assert.match(listRes.result.tools[0].description, /仅当用户明确要求.*发送到 QQ/);

  const okCall = (await handleMcpRequest(
    { id: 3, method: 'tools/call', params: { name: 'qqbot_send_media', arguments: { path: 'a.png' } } },
    async args => ({ content: [{ type: 'text', text: `sent ${args?.path}` }] }),
  )) as any;
  assert.equal(okCall.result.content[0].text, 'sent a.png');

  const unknownTool = (await handleMcpRequest(
    { id: 4, method: 'tools/call', params: { name: 'other_tool', arguments: {} } },
    async () => ({}),
  )) as any;
  assert.equal(unknownTool.error.code, -32602);

  const failCall = (await handleMcpRequest(
    { id: 5, method: 'tools/call', params: { name: 'qqbot_send_media', arguments: { path: '../x' } } },
    async () => {
      throw new Error('Artifact is outside this workspace directory');
    },
  )) as any;
  assert.equal(failCall.result.isError, true);
  assert.match(failCall.result.content[0].text, /outside this workspace/);

  const nonObject = (await handleMcpRequest(null, async () => ({}))) as any;
  assert.equal(nonObject.error.code, -32600);

  const unknown = (await handleMcpRequest({ id: 6, method: 'nope' }, async () => ({}))) as any;
  assert.equal(unknown.error.code, -32601);
});

test('publish stdio server handles pipelined initialize + tools/list + bad JSON + missing config gracefully', async () => {
  const script = resolve(import.meta.dirname, '..', 'src', 'publish.ts');
  const missingConfig = resolve(import.meta.dirname, '..', 'nonexistent-config-for-test.json');
  const stdout = await new Promise<string>((resolveOut, rejectOut) => {
    const child = execFile(process.execPath, [script, missingConfig], { timeout: 10_000 }, (err, out) => {
      if (err) rejectOut(err);
      else resolveOut(out);
    });
    child.stdin?.end(
      '\uFEFF{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}\n' +
        '{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n' +
        '{not valid json}\n' +
        'null\n' +
        '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"qqbot_send_media","arguments":{"path":"a.png"}}}\n',
      'utf8',
    );
  });
  const responses = stdout
    .trim()
    .split(/\r?\n/)
    .map(line => JSON.parse(line));
  assert.equal(responses.length, 5);
  assert.equal(responses[0].id, 1);
  assert.equal(responses[0].result.serverInfo.name, 't3-code-qqbot-media');
  assert.equal(responses[1].id, 2);
  assert.equal(responses[1].result.tools[0].name, 'qqbot_send_media');
  assert.equal(responses[2].error.code, -32700);
  assert.equal(responses[3].error.code, -32600);
  assert.equal(responses[4].id, 3);
  assert.equal(responses[4].result.isError, true);
});

test('createMediaPublisher exposes close(), sanitizes caption, skips corrupted .run.json, and formats diagnostics', async () => {
  const dir = await mkdtemp(join(tmpdir(), 't3-qqbot-pub-'));
  const workspace = join(dir, 'workspace');
  const stateDir = join(dir, 'state');
  const subdir = join(workspace, 'subdir');
  await mkdir(subdir, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(workspace, 'chart.png'), Buffer.from('89504e470d0a1a0a0000', 'hex'));
  await writeFile(join(workspace, '报告.docx'), 'test document');
  await writeFile(join(workspace, 'empty.png'), Buffer.alloc(0));
  const hugeSilk = join(workspace, 'huge.silk');
  const fh = await open(hugeSilk, 'w');
  await fh.truncate(21 * 1024 * 1024);
  await fh.close();

  const scopeHashBad = digest('c2c:user-bad');
  const scopeHashGood = digest('c2c:user-good');
  // Write a corrupted .run.json for run-bad and a valid .run.json for run-good
  await writeFile(join(stateDir, `${digest('run-bad')}.run.json`), '{corrupted-json', 'utf8');
  await writeFile(
    join(stateDir, `${digest('run-good')}.run.json`),
    JSON.stringify({
      key: 'k-good',
      scope: 'c2c:user-good',
      scopeHash: scopeHashGood,
      reply: { scope: 'c2c', targetId: 'user-good', msgId: 'msg-1' },
      thread: 'thread-good',
      runId: 'run-good',
      workspace,
      sequence: 1,
    }),
    'utf8',
  );

  const config: ResolvedPluginConfig = {
    configPath: join(dir, 'config.json'),
    configDir: dir,
    stateDir,
    t3: { origin: 'http://127.0.0.1:3773', executable: 'auto', prefix: [], env: {} },
    bridge: {
      host: '127.0.0.1',
      port: 8787,
      proactiveBackgroundReports: true,
      maxMessageChars: 3500,
      autoSettleThread: true,
      enableSlashCommands: true,
      enableStreaming: true,
      voiceTranscriptMode: 'fallback',
    },
    gateway: { bridgeUrl: 'http://127.0.0.1:8787', requireMentionInGroup: true, stripPrefix: '' },
    attachmentHosts: [],
    attachments: {
      maxInboundBytes: 200 * 1024 * 1024,
      maxOutboundBytes: 200 * 1024 * 1024,
      maxPerMessage: 10,
      downloadIdleTimeoutMs: 30_000,
      downloadTotalTimeoutMs: 300_000,
      uploadTimeoutMs: 120_000,
    },
    bindings: [
      { rawScope: 'c2c:user-bad', scopeHash: scopeHashBad, workspace, threadId: 'thread-bad' },
      { rawScope: 'c2c:user-good', scopeHash: scopeHashGood, workspace, threadId: 'thread-good' },
    ],
  };

  let closedCount = 0;
  let activeMode: 'normal' | 'none' = 'normal';
  const loggedErrors: string[] = [];
  const sentPayloads: { content?: string; fileName: string; fileType: number }[] = [];
  let failSendWith: Error | null = null;

  const publisher = createMediaPublisher(config, {
    cwd: workspace,
    logError: msg => loggedErrors.push(msg),
    readOnly: {
      async read(threadId: string) {
        if (activeMode === 'none') {
          return { items: [], recentRuns: [], thread: { activeRunId: null, pendingRequestCount: 0 } };
        }
        return {
          items: [],
          recentRuns: [],
          thread: {
            activeRunId: threadId === 'thread-bad' ? 'run-bad' : 'run-good',
            pendingRequestCount: 0,
          },
        };
      },
      async close() {
        closedCount++;
      },
    },
    async sendMedia(payload) {
      if (failSendWith) throw failSendWith;
      sentPayloads.push({ content: payload.content, fileName: payload.fileName, fileType: payload.fileType });
      return { message: { id: 'qq-msg-1' } };
    },
  });

  try {
    // 1. Corrupted .run.json is skipped & logged; valid sibling binding succeeds; caption is sanitized
    const res = await publisher({
      path: 'chart.png',
      caption: '请查收 [报告](file:///C:/secret/report.md) 及 http://127.0.0.1:3773/health',
    });
    assert.match(res.content[0].text, /chart\.png/);
    assert.equal(loggedErrors.length, 1);
    assert.match(loggedErrors[0], /跳过损坏的运行路由文件/);
    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].content, '请查收 「报告」 及 127.0.0.1:3773/health');

    const docx = await handleMcpRequest({
      id: 7,
      method: 'tools/call',
      params: { name: 'qqbot_send_media', arguments: { path: join(workspace, '报告.docx') } },
    }, publisher);
    assert.deepEqual(docx, { jsonrpc: '2.0', id: 7, result: { content: [{ type: 'text', text: 'File "报告.docx" delivered to QQ.' }] } });
    assert.equal(sentPayloads[1].fileType, 4);

    // 2. QQ API failure uses formatQQApiError (retaining httpStatus & bizCode) + Chinese hint
    failSendWith = new ApiError('bad media', 400, '/v2/users/U1/files', 304023, 'invalid file');
    await assert.rejects(
      () => publisher({ path: 'chart.png' }),
      err =>
        err instanceof Error &&
        /httpStatus=400/.test(err.message) &&
        /bizCode=304023/.test(err.message) &&
        /QQ 媒体发送失败/.test(err.message),
    );
    failSendWith = null;

    // 3. Empty file (0 B), directory, missing file, oversize produce distinct Chinese diagnostics
    await assert.rejects(() => publisher({ path: 'empty.png' }), /空文件.*0 B/);
    await assert.rejects(() => publisher({ path: 'subdir' }), /目录或非普通文件/);
    await assert.rejects(() => publisher({ path: 'nope.png' }), /找不到待发送文件/);
    await assert.rejects(() => publisher({ path: 'huge.silk' }), /语音.*20 MiB/);

    // 4. No active turn gives actionable Chinese explanation
    activeMode = 'none';
    await assert.rejects(() => publisher({ path: 'chart.png' }), /未找到活跃的 QQ 对话轮次/);

    // 5. close() delegates to readOnly.close()
    await publisher.close();
    assert.equal(closedCount, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
