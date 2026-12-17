import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { ApiError, StreamInputState } from '@tencent-connect/qqbot-nodejs';
import type { StreamMessageRequest } from '@tencent-connect/qqbot-nodejs/protocol';
import {
  buildInboundMessageText,
  cleanupStaleStateFiles,
  createBridgeRuntime,
  formatUserFacingBridgeError,
  rotateLogFileIfNeeded,
  splitMarkdownChunks,
  startTypingKeepalive,
  UPDATE_RESTART_NOTICE_FILE,
} from '../src/bridge.ts';
import { APP_VERSION, parseConfig } from '../src/config.ts';
import { AttachmentError, digest } from '../src/protocol.ts';

test('bridge HTTP server enforces auth, validates events, and accepts bound scopes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 't3-qqbot-bridge-'));
  const config = parseConfig(
    {
      stateDir: join(dir, 'state'),
      t3: { origin: 'http://127.0.0.1:3773' },
      bridge: { host: '127.0.0.1', port: 18999 },
      bindings: [
        {
          scope: 'c2c:BOUND_USER',
          workspace: dir,
          threadId: 'thread-bound',
        },
      ],
    },
    join(dir, 'config.json'),
  );
  // Use ephemeral port 0 by overriding directly on resolved config
  config.bridge.port = 0;

  const acceptedEvents: string[] = [];
  const runtime = await createBridgeRuntime(
    config,
    { appId: 'app-1', appSecret: 'sec-1', bridgeSecret: 'secret-token' },
    {
      attachFileLogger: false,
      checkT3Health: async () => true,
      onAccepted: async (event, _target, _binding, scope) => {
        acceptedEvents.push(`${scope}:${event.id}:${event.content}`);
      },
    },
  );

  assert.ok(runtime.server);
  const addr = runtime.server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // Verify listen:false (used by --recover) works even while bridge server is running
    const recoverRuntime = await createBridgeRuntime(
      { ...config, bridge: { ...config.bridge, port: addr.port } },
      { appId: 'app-1', appSecret: 'sec-1', bridgeSecret: 'secret-token' },
      { attachFileLogger: false, listen: false },
    );
    assert.equal(recoverRuntime.server, null);
    await recoverRuntime.close();
    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);
    const healthQuery = await fetch(`${baseUrl}/health?probe=1`);
    assert.equal(healthQuery.status, 200);
    const ready = await fetch(`${baseUrl}/ready`);
    assert.equal(ready.status, 200);
    const readyQuery = await fetch(`${baseUrl}/ready?check=1`);
    assert.equal(readyQuery.status, 200);

    const noAuth = await fetch(`${baseUrl}/events`, { method: 'POST', body: '{}' });
    assert.equal(noAuth.status, 401);

    const unbound = await fetch(`${baseUrl}/events`, {
      method: 'POST',
      headers: { Authorization: 'Bearer secret-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        t: 'C2C_MESSAGE_CREATE',
        d: { id: 'msg-1', content: 'hello', author: { user_openid: 'STRANGER' } },
      }),
    });
    assert.equal(unbound.status, 403);

    const bound = await fetch(`${baseUrl}/events`, {
      method: 'POST',
      headers: { Authorization: 'Bearer secret-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        t: 'C2C_MESSAGE_CREATE',
        d: { id: 'msg-2', content: '测试中文', author: { user_openid: 'BOUND_USER' } },
      }),
    });
    assert.equal(bound.status, 202);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(acceptedEvents, ['c2c:BOUND_USER:msg-2:测试中文']);
  } finally {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('startTypingKeepalive fires immediately for C2C, refreshes on interval, skips group, and stops cleanly', async () => {
  const c2cCalls: number[] = [];
  const stopC2C = startTypingKeepalive(
    { scope: 'c2c', targetId: 'U1', msgId: 'M1' },
    async (_target, sec) => {
      c2cCalls.push(sec);
    },
    { durationSec: 60, intervalMs: 25 },
  );
  await new Promise(resolve => setTimeout(resolve, 65));
  stopC2C();
  const countAtStop = c2cCalls.length;
  assert.ok(countAtStop >= 2, `expected >=2 typing calls, got ${countAtStop}`);
  assert.equal(c2cCalls[0], 60);
  await new Promise(resolve => setTimeout(resolve, 45));
  assert.equal(c2cCalls.length, countAtStop);

  let groupCalls = 0;
  const stopGroup = startTypingKeepalive(
    { scope: 'group', targetId: 'G1', msgId: 'M2' },
    async () => {
      groupCalls++;
    },
    { intervalMs: 20 },
  );
  await new Promise(resolve => setTimeout(resolve, 35));
  stopGroup();
  assert.equal(groupCalls, 0);
});

test('buildInboundMessageText respects voiceTranscriptMode (fallback vs always) and falls back cleanly for audio-only turns', () => {
  // Default 'fallback' mode: native audio uploaded -> omit QQ ASR text to avoid text-anchoring bias
  assert.equal(
    buildInboundMessageText('', [{ url: 'https://qqbot.ugcimg.cn/a.wav', asr_refer_text: '你好呀' }], [
      { mimeType: 'audio/wav' },
    ]),
    '[语音消息]',
  );
  assert.equal(
    buildInboundMessageText('附言', [{ url: 'https://qqbot.ugcimg.cn/a.wav', asr_refer_text: '第一段' }], [
      { mimeType: 'audio/wav' },
    ]),
    '附言',
  );
  // Default 'fallback' mode: audio NOT uploaded (e.g., download failed) -> preserve QQ ASR transcript as fallback
  assert.equal(
    buildInboundMessageText('', [{ url: 'https://qqbot.ugcimg.cn/a.wav', asr_refer_text: '你好呀' }], []),
    '[语音转写参考] 你好呀',
  );
  // Explicit 'always' mode: include QQ ASR transcript alongside native audio with audio-priority hint
  assert.equal(
    buildInboundMessageText(
      '',
      [{ url: 'https://qqbot.ugcimg.cn/a.wav', asr_refer_text: '你好呀' }],
      [{ mimeType: 'audio/wav' }],
      [],
      undefined,
      'always',
    ),
    '[语音转写参考（仅供参考，若支持原生音频请以所附音频原声为准）] 你好呀',
  );
  assert.equal(
    buildInboundMessageText(
      '附言',
      [{ url: 'https://qqbot.ugcimg.cn/a.wav', asr_refer_text: '第一段' }],
      [{ mimeType: 'audio/wav' }],
      [],
      undefined,
      'always',
    ),
    '附言\n\n[语音转写参考（仅供参考，若支持原生音频请以所附音频原声为准）] 第一段',
  );
  assert.equal(
    buildInboundMessageText('', [{ url: 'https://qqbot.ugcimg.cn/a.wav' }], [{ mimeType: 'audio/wav' }]),
    '[语音消息]',
  );
  assert.equal(
    buildInboundMessageText('', [{ url: 'https://multimedia.nt.qq.com.cn/a.png' }], [{ mimeType: 'image/png' }]),
    '',
  );
  const withFallback = buildInboundMessageText(
    '请剪辑前 10 秒',
    [{ url: 'https://video.nt.qq.com/big.mp4' }],
    [],
    [
      {
        path: 'C:\\ws\\attachments\\k\\0-abc.mp4',
        fileName: 'speech.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 75 * 1024 * 1024,
        reason: 'exceeds 50 MiB',
      },
    ],
    { text: '旧消息文本', attachmentSummary: '[视频: old.mp4]' },
  );
  assert.match(withFallback, /\[引用消息\] 旧消息文本 \[视频: old\.mp4\]/);
  assert.match(withFallback, /请剪辑前 10 秒/);
  assert.match(withFallback, /speech\.mp4 \(75 MiB, video\/mp4\): C:\\ws\\attachments\\k\\0-abc\.mp4/);
});

test('formatUserFacingBridgeError surfaces actionable Chinese reasons for every attachment & T3 failure mode', () => {
  const sizeErr = new AttachmentError('SIZE_EXCEEDED', 'too big', {
    fileName: 'speech.mp4',
    sizeBytes: 250 * 1024 * 1024,
    maxBytes: 200 * 1024 * 1024,
  });
  assert.match(formatUserFacingBridgeError(sizeErr), /speech\.mp4.*250 MiB.*200 MiB/);

  const hostErr = new AttachmentError('HOST_NOT_ALLOWED', 'bad host', { host: 'cdn.example.net' });
  assert.match(formatUserFacingBridgeError(hostErr), /cdn\.example\.net.*attachmentHosts/);

  const ssrfErr = new AttachmentError('HOST_NOT_ALLOWED', 'Blocked QQ attachment origin resolving to private/loopback IP: evil.test (127.0.0.1)', { host: 'evil.test' });
  assert.match(formatUserFacingBridgeError(ssrfErr), /evil\.test.*反 SSRF/);

  const dnsErr = new AttachmentError('DNS_FAILED', 'ENOTFOUND', { host: 'missing.example.net', fileName: 'doc.pdf' });
  assert.match(formatUserFacingBridgeError(dnsErr), /doc\.pdf.*missing\.example\.net/);

  const timeoutErr = new AttachmentError('DOWNLOAD_TIMEOUT', 'stalled', { fileName: 'clip.mp4', timeoutMs: 30_000 });
  assert.match(formatUserFacingBridgeError(timeoutErr), /clip\.mp4.*30 秒/);

  const httpErr = new AttachmentError('DOWNLOAD_HTTP', '403', { status: 403 });
  assert.match(formatUserFacingBridgeError(httpErr), /HTTP 403/);

  const connErr = new Error('fetch failed: connect ECONNREFUSED 127.0.0.1:3773');
  const formattedConn = formatUserFacingBridgeError(connErr, {
    t3: { origin: 'http://127.0.0.1:3773', executable: 't3', prefix: [], env: {} },
    attachments: {
      maxInboundBytes: 200 * 1024 * 1024,
      maxPerMessage: 10,
      downloadIdleTimeoutMs: 30_000,
      downloadTotalTimeoutMs: 300_000,
      uploadTimeoutMs: 120_000,
    },
  });
  assert.match(formattedConn, /无法连接本地 T3 Code 服务（127\.0\.0\.1:3773）/);
  assert.doesNotMatch(formattedConn, /https?:\/\//);
});

test('observeRun sanitizes T3 internal links in C2C stream and completes in 1 bubble with 0 fallback sendText calls', async () => {
  const dir = await mkdtemp(join(tmpdir(), 't3-qqbot-stream-ok-'));
  const config = parseConfig(
    {
      stateDir: join(dir, 'state'),
      t3: { origin: 'http://127.0.0.1:3773' },
      bridge: { host: '127.0.0.1', port: 18999 },
      bindings: [{ scope: 'c2c:USER_1', workspace: dir, threadId: 'thread-1' }],
    },
    join(dir, 'config.json'),
  );

  const document = join(dir, '报告 终稿.docx');
  await writeFile(document, 'test document');
  const uploads: string[] = [];
  const streamFrames: StreamMessageRequest[] = [];
  const fallbackTexts: string[] = [];

  const runtime = await createBridgeRuntime(
    config,
    { appId: 'app-1', appSecret: 'sec-1', bridgeSecret: 'secret-token' },
    {
      listen: false,
      attachFileLogger: false,
      withReadSession: fn => fn('test-token'),
      sendC2CStreamMessage: async (_creds, _openid, req) => {
        streamFrames.push({ ...req });
        return { id: req.stream_msg_id ?? 'stream-bubble-1', timestamp: Date.now() };
      },
      sendText: async (_reply, text) => {
        fallbackTexts.push(text);
        return { id: 'plain-1' };
      },
      sendMedia: async ({ fileName }) => {
        uploads.push(fileName);
        return { message: { id: 'file' } };
      },
      readReplyImpl: async (_origin, _token, _threadId, _runId, opts = {}) => {
        const now = new Date().toISOString();
        opts.onUpdate?.({
          id: 'item-1',
          text: '请看 [hi](t3-thread://v2/demo-thread-001',
          updatedAt: now,
        });
        await new Promise(resolve => setTimeout(resolve, 15));
        const finalText = `请看 [hi](t3-thread://v2/demo-thread-001/mcp:123) 和 [报告](${decodeURI(pathToFileURL(document).href)})，已完成。`;
        await opts.onMessage?.({
          id: 'item-1',
          text: finalText,
          updatedAt: now,
        });
        return {
          body: finalText,
          status: 'completed',
          completedAt: now,
          lastBodyAt: Date.now(),
          backgroundTaskIds: [],
        };
      },
    },
  );

  try {
    await runtime.observeRun(
      'key-stream-ok',
      { scope: 'c2c', targetId: 'USER_1', msgId: 'MSG_1' },
      'thread-1',
      'run-1',
      0,
      true,
    );

    assert.equal(fallbackTexts.length, 0);
    assert.ok(streamFrames.length >= 2, `expected >= 2 stream frames, got ${streamFrames.length}`);
    for (const frame of streamFrames) {
      assert.doesNotMatch(frame.content_raw, /t3-thread:\/\//);
      assert.match(frame.content_raw, /「hi」/);
    }
    const first = streamFrames[0];
    const last = streamFrames[streamFrames.length - 1];
    assert.equal(first.input_state, StreamInputState.GENERATING);
    assert.equal(first.index, 0);
    assert.equal(last.input_state, StreamInputState.DONE);
    assert.equal(last.stream_msg_id, 'stream-bubble-1');
    assert.equal(last.msg_seq, first.msg_seq);
    assert.equal(last.content_raw, '请看 「hi」 和 「报告」，已完成。');
    assert.deepEqual(uploads, ['报告 终稿.docx']);
  } finally {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('observeRun logs structured ApiError details on complete() failure and supports orphan-bubble DONE recovery', async () => {
  const dir = await mkdtemp(join(tmpdir(), 't3-qqbot-stream-err-'));
  const config = parseConfig(
    {
      stateDir: join(dir, 'state'),
      t3: { origin: 'http://127.0.0.1:3773' },
      bridge: { host: '127.0.0.1', port: 18999 },
      bindings: [],
    },
    join(dir, 'config.json'),
  );

  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };

  // Case 1: complete() fails with ApiError and no Markdown links to strip -> logs httpStatus/bizCode/bizMessage and falls back to sendText
  const fallbackTexts1: string[] = [];
  const runtime1 = await createBridgeRuntime(
    config,
    { appId: 'app-1', appSecret: 'sec-1', bridgeSecret: 'secret-token' },
    {
      listen: false,
      attachFileLogger: false,
      withReadSession: fn => fn('test-token'),
      sendC2CStreamMessage: async (_creds, _openid, req) => {
        if (req.input_state === StreamInputState.DONE) {
          throw new ApiError(
            'stream done rejected',
            400,
            '/v2/users/USER_1/stream_messages',
            304003,
            'content rejected by platform',
          );
        }
        return { id: 'stream-bubble-err-1', timestamp: Date.now() };
      },
      sendText: async (_reply, text) => {
        fallbackTexts1.push(text);
        return { id: 'plain-fallback-1' };
      },
      readReplyImpl: async (_origin, _token, _threadId, _runId, opts = {}) => {
        const now = new Date().toISOString();
        opts.onUpdate?.({ id: 'item-err-1', text: '开头内容', updatedAt: now });
        await new Promise(resolve => setTimeout(resolve, 15));
        await opts.onMessage?.({ id: 'item-err-1', text: '完整纯文本回复', updatedAt: now });
        return {
          body: '完整纯文本回复',
          status: 'completed',
          completedAt: now,
          lastBodyAt: Date.now(),
          backgroundTaskIds: [],
        };
      },
    },
  );

  // Case 2: complete() fails on unwhitelisted https link while live bubble exists -> recovery DONE strips link and avoids fallback sendText
  const recoveryFrames: StreamMessageRequest[] = [];
  const fallbackTexts2: string[] = [];
  const runtime2 = await createBridgeRuntime(
    config,
    { appId: 'app-1', appSecret: 'sec-1', bridgeSecret: 'secret-token' },
    {
      listen: false,
      attachFileLogger: false,
      withReadSession: fn => fn('test-token'),
      sendC2CStreamMessage: async (_creds, _openid, req) => {
        recoveryFrames.push({ ...req });
        if (req.input_state === StreamInputState.DONE && req.content_raw.includes('https://')) {
          throw new ApiError(
            'url not in whitelist',
            400,
            '/v2/users/USER_2/stream_messages',
            304003,
            'unwhitelisted url',
          );
        }
        return { id: req.stream_msg_id ?? 'stream-bubble-rec-2', timestamp: Date.now() };
      },
      sendText: async (_reply, text) => {
        fallbackTexts2.push(text);
        return { id: 'plain-fallback-2' };
      },
      readReplyImpl: async (_origin, _token, _threadId, _runId, opts = {}) => {
        const now = new Date().toISOString();
        opts.onUpdate?.({ id: 'item-rec-2', text: '正在检索...', updatedAt: now });
        await new Promise(resolve => setTimeout(resolve, 15));
        const finalText = '详情见 [参考文档](https://unwhitelisted.example.com/guide)。';
        await opts.onMessage?.({ id: 'item-rec-2', text: finalText, updatedAt: now });
        return {
          body: finalText,
          status: 'completed',
          completedAt: now,
          lastBodyAt: Date.now(),
          backgroundTaskIds: [],
        };
      },
    },
  );

  try {
    await runtime1.observeRun(
      'key-err-1',
      { scope: 'c2c', targetId: 'USER_1', msgId: 'MSG_ERR_1' },
      'thread-1',
      'run-err-1',
      0,
      true,
    );
    assert.deepEqual(fallbackTexts1, ['完整纯文本回复']);
    const completionWarn = warnings.find(
      line => line.includes('key-err-1') && line.includes('run-err-1') && line.includes('httpStatus=400'),
    );
    assert.ok(completionWarn, `expected structured ApiError warning, got:\n${warnings.join('\n')}`);
    assert.match(completionWarn, /bizCode=304003/);
    assert.match(completionWarn, /bizMessage="content rejected by platform"/);

    await runtime2.observeRun(
      'key-rec-2',
      { scope: 'c2c', targetId: 'USER_2', msgId: 'MSG_REC_2' },
      'thread-2',
      'run-rec-2',
      0,
      true,
    );
    assert.equal(fallbackTexts2.length, 0);
    assert.equal(recoveryFrames.length, 3);
    const [firstFrame, failedDone, recoveredDone] = recoveryFrames;
    assert.equal(failedDone.input_state, StreamInputState.DONE);
    assert.equal(recoveredDone.input_state, StreamInputState.DONE);
    assert.equal(recoveredDone.stream_msg_id, 'stream-bubble-rec-2');
    assert.equal(recoveredDone.msg_seq, firstFrame.msg_seq);
    assert.equal(recoveredDone.index, failedDone.index + 1);
    assert.equal(recoveredDone.content_raw, '详情见 「参考文档」。');
  } finally {
    console.warn = origWarn;
    await runtime1.close();
    await runtime2.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('observeRun skips streaming when bridge.enableStreaming is false and delivers sanitized text via sendText', async () => {
  const dir = await mkdtemp(join(tmpdir(), 't3-qqbot-stream-off-'));
  const config = parseConfig(
    {
      stateDir: join(dir, 'state'),
      t3: { origin: 'http://127.0.0.1:3773' },
      bridge: { host: '127.0.0.1', port: 18999, enableStreaming: false },
      bindings: [],
    },
    join(dir, 'config.json'),
  );

  let streamCalls = 0;
  const sentTexts: string[] = [];

  const runtime = await createBridgeRuntime(
    config,
    { appId: 'app-1', appSecret: 'sec-1', bridgeSecret: 'secret-token' },
    {
      listen: false,
      attachFileLogger: false,
      withReadSession: fn => fn('test-token'),
      sendC2CStreamMessage: async () => {
        streamCalls++;
        return { id: 'should-not-happen', timestamp: Date.now() };
      },
      sendText: async (_reply, text) => {
        sentTexts.push(text);
        return { id: 'plain-direct-1' };
      },
      readReplyImpl: async (_origin, _token, _threadId, _runId, opts = {}) => {
        const now = new Date().toISOString();
        opts.onUpdate?.({ id: 'item-off-1', text: '草稿 [hi](t3-thread://v2/a', updatedAt: now });
        const finalText = '结果：[hi](t3-thread://v2/a/mcp:9) 完成。';
        await opts.onMessage?.({ id: 'item-off-1', text: finalText, updatedAt: now });
        return {
          body: finalText,
          status: 'completed',
          completedAt: now,
          lastBodyAt: Date.now(),
          backgroundTaskIds: [],
        };
      },
    },
  );

  try {
    await runtime.observeRun(
      'key-off-1',
      { scope: 'c2c', targetId: 'USER_OFF', msgId: 'MSG_OFF_1' },
      'thread-off',
      'run-off-1',
      0,
      true,
    );
    assert.equal(streamCalls, 0);
    assert.deepEqual(sentTexts, ['结果：「hi」 完成。']);
  } finally {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('observeRun deduplicates repeated alternating live-bubble stream logger errors without flooding', async () => {
  const dir = await mkdtemp(join(tmpdir(), 't3-qqbot-stream-dedup-'));
  const config = parseConfig(
    {
      stateDir: join(dir, 'state'),
      t3: { origin: 'http://127.0.0.1:3773' },
      bridge: { host: '127.0.0.1', port: 18999 },
      bindings: [],
    },
    join(dir, 'config.json'),
  );

  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };

  let generatingFailures = 0;
  const runtime = await createBridgeRuntime(
    config,
    { appId: 'app-1', appSecret: 'sec-1', bridgeSecret: 'secret-token' },
    {
      listen: false,
      attachFileLogger: false,
      withReadSession: fn => fn('test-token'),
      sendC2CStreamMessage: async (_creds, _openid, req) => {
        if (req.index === 0) {
          return { id: 'stream-dedup-1', timestamp: Date.now() };
        }
        if (req.input_state === StreamInputState.GENERATING) {
          generatingFailures++;
          throw new ApiError(
            'transient stream failure',
            400,
            '/v2/users/USER_DEDUP/stream_messages',
            304003,
            'transient reject',
          );
        }
        return { id: req.stream_msg_id ?? 'stream-dedup-1', timestamp: Date.now() };
      },
      sendText: async () => ({ id: 'plain-unused' }),
      readReplyImpl: async (_origin, _token, _threadId, _runId, opts = {}) => {
        const now = new Date().toISOString();
        // Frame 0 succeeds immediately -> establishes live bubble
        opts.onUpdate?.({ id: 'item-dedup-1', text: '第一段', updatedAt: now });
        await new Promise(resolve => setTimeout(resolve, 20));
        // Triggers 1st throttled flush failure (~500ms) -> emits alternating flush failed + throttle flush error
        opts.onUpdate?.({ id: 'item-dedup-1', text: '第一段 第二段', updatedAt: now });
        await new Promise(resolve => setTimeout(resolve, 560));
        // Triggers 2nd throttled flush failure (~500ms) -> same two alternating error strings must be deduplicated
        opts.onUpdate?.({ id: 'item-dedup-1', text: '第一段 第二段 第三段', updatedAt: now });
        await new Promise(resolve => setTimeout(resolve, 560));
        // Triggers 3rd failure on immediate flush -> still deduplicated
        opts.onUpdate?.({ id: 'item-dedup-1', text: '第一段 第二段 第三段 第四段', updatedAt: now });
        await new Promise(resolve => setTimeout(resolve, 30));
        await opts.onMessage?.({ id: 'item-dedup-1', text: '最终完成内容', updatedAt: now });
        return {
          body: '最终完成内容',
          status: 'completed',
          completedAt: now,
          lastBodyAt: Date.now(),
          backgroundTaskIds: [],
        };
      },
    },
  );

  try {
    await runtime.observeRun(
      'key-dedup-1',
      { scope: 'c2c', targetId: 'USER_DEDUP', msgId: 'MSG_DEDUP_1' },
      'thread-dedup',
      'run-dedup-1',
      0,
      true,
    );
    assert.ok(generatingFailures >= 3, `expected >= 3 failed generating flushes, got ${generatingFailures}`);
    const streamErrLogs = warnings.filter(line => line.startsWith('QQ stream error key-dedup-1 run-dedup-1'));
    assert.equal(
      streamErrLogs.length,
      2,
      `expected exactly 2 deduplicated stream error logs (flush failed + throttle flush error), got ${streamErrLogs.length}:\n${streamErrLogs.join('\n')}`,
    );
  } finally {
    console.warn = origWarn;
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('observeRun handles multi-chunk C2C streaming, .delivered receipt idempotency, and partial recovery', async () => {
  const dir = await mkdtemp(join(tmpdir(), 't3-qqbot-stream-chunk-'));
  const config = parseConfig(
    {
      stateDir: join(dir, 'state'),
      t3: { origin: 'http://127.0.0.1:3773' },
      bridge: { host: '127.0.0.1', port: 18999, maxMessageChars: 100 },
      bindings: [],
    },
    join(dir, 'config.json'),
  );

  const part1 = '甲'.repeat(100);
  const part2 = '乙'.repeat(45);
  const fullText = part1 + part2;

  const streamFrames: StreamMessageRequest[] = [];
  const plainTexts: string[] = [];
  let failSecondChunk = true;

  const runtime = await createBridgeRuntime(
    config,
    { appId: 'app-1', appSecret: 'sec-1', bridgeSecret: 'secret-token' },
    {
      listen: false,
      attachFileLogger: false,
      withReadSession: fn => fn('test-token'),
      sendC2CStreamMessage: async (_creds, _openid, req) => {
        streamFrames.push({ ...req });
        return { id: req.stream_msg_id ?? 'stream-chunk-bubble', timestamp: Date.now() };
      },
      sendText: async (_reply, text) => {
        if (failSecondChunk) {
          failSecondChunk = false;
          throw new Error('simulated transient network drop on chunk 2');
        }
        plainTexts.push(text);
        return { id: `plain-${plainTexts.length}` };
      },
      readReplyImpl: async (_origin, _token, _threadId, _runId, opts = {}) => {
        const now = new Date().toISOString();
        opts.onUpdate?.({ id: 'item-long', text: '甲'.repeat(40), updatedAt: now });
        await new Promise(resolve => setTimeout(resolve, 15));
        await opts.onMessage?.({ id: 'item-long', text: fullText, updatedAt: now });
        return {
          body: fullText,
          status: 'completed',
          completedAt: now,
          lastBodyAt: Date.now(),
          backgroundTaskIds: [],
        };
      },
    },
  );

  try {
    // First attempt: chunk 0 completes via stream DONE (receipt written), chunk 1 fails on sendText
    await assert.rejects(
      () =>
        runtime.observeRun(
          'key-chunk',
          { scope: 'c2c', targetId: 'USER_C', msgId: 'MSG_C' },
          'thread-c',
          'run-chunk-1',
          0,
          true,
        ),
      /simulated transient network drop/,
    );
    const doneFrame = streamFrames.find(f => f.input_state === StreamInputState.DONE);
    assert.ok(doneFrame);
    assert.equal(doneFrame.content_raw, part1);
    assert.equal(plainTexts.length, 0);

    // Recovery run (live=false): chunk 0 skipped due to .delivered receipt, only chunk 1 delivered!
    const framesBeforeRecover = streamFrames.length;
    await runtime.observeRun(
      'key-chunk',
      { scope: 'c2c', targetId: 'USER_C', msgId: 'MSG_C' },
      'thread-c',
      'run-chunk-1',
      0,
      false,
    );
    assert.equal(streamFrames.length, framesBeforeRecover);
    assert.deepEqual(plainTexts, [part2]);

    // Second recovery run: both chunks already delivered -> 0 duplicate sends
    await runtime.observeRun(
      'key-chunk',
      { scope: 'c2c', targetId: 'USER_C', msgId: 'MSG_C' },
      'thread-c',
      'run-chunk-1',
      0,
      false,
    );
    assert.equal(streamFrames.length, framesBeforeRecover);
    assert.deepEqual(plainTexts, [part2]);
  } finally {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('observeRun awaits in-flight frame-0 failure before complete() and falls back cleanly without sending doomed index=1 DONE frame', async () => {
  const dir = await mkdtemp(join(tmpdir(), 't3-qqbot-stream-race-'));
  const config = parseConfig(
    {
      stateDir: join(dir, 'state'),
      t3: { origin: 'http://127.0.0.1:3773' },
      bridge: { host: '127.0.0.1', port: 18999 },
      bindings: [],
    },
    join(dir, 'config.json'),
  );

  const streamFrames: StreamMessageRequest[] = [];
  const plainTexts: string[] = [];

  const runtime = await createBridgeRuntime(
    config,
    { appId: 'app-1', appSecret: 'sec-1', bridgeSecret: 'secret-token' },
    {
      listen: false,
      attachFileLogger: false,
      withReadSession: fn => fn('test-token'),
      sendC2CStreamMessage: async (_creds, _openid, req) => {
        streamFrames.push({ ...req });
        await new Promise(resolve => setTimeout(resolve, 40));
        throw new ApiError('streaming not enabled for bot', 403, '/v2/users/USER_R/stream_messages', 304001, 'forbidden');
      },
      sendText: async (_reply, text) => {
        plainTexts.push(text);
        return { id: 'plain-race-ok' };
      },
      readReplyImpl: async (_origin, _token, _threadId, _runId, opts = {}) => {
        const now = new Date().toISOString();
        // Trigger frame 0 (which takes 40ms before failing)
        opts.onUpdate?.({ id: 'item-race', text: '快', updatedAt: now });
        // Immediately complete message while frame 0 is still in flight
        await new Promise(resolve => setTimeout(resolve, 5));
        await opts.onMessage?.({ id: 'item-race', text: '快速完成回复', updatedAt: now });
        return {
          body: '快速完成回复',
          status: 'completed',
          completedAt: now,
          lastBodyAt: Date.now(),
          backgroundTaskIds: [],
        };
      },
    },
  );

  try {
    await runtime.observeRun(
      'key-race',
      { scope: 'c2c', targetId: 'USER_R', msgId: 'MSG_R' },
      'thread-r',
      'run-race-1',
      0,
      true,
    );
    // Must only have attempted index=0 GENERATING, NEVER a doomed index=1 DONE without stream_msg_id
    assert.equal(streamFrames.length, 1);
    assert.equal(streamFrames[0].index, 0);
    assert.equal(streamFrames[0].input_state, StreamInputState.GENERATING);
    assert.deepEqual(plainTexts, ['快速完成回复']);
  } finally {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('splitMarkdownChunks preserves paragraph breaks and closes/reopens fenced code blocks within maxChars', () => {
  const md = [
    '第一段说明文本。',
    '',
    '```ts',
    'const alpha = 1;',
    'const beta = 2;',
    'const gamma = 3;',
    'const delta = 4;',
    '```',
    '',
    '尾段总结。',
  ].join('\n');

  const chunks = splitMarkdownChunks(md, 48);
  assert.ok(chunks.length >= 2, `expected multiple chunks, got ${chunks.length}`);
  for (const chunk of chunks) {
    assert.ok(Array.from(chunk).length <= 48, `chunk exceeded 48 chars: ${chunk}`);
    const fences = chunk.match(/^```/gm) ?? [];
    assert.equal(fences.length % 2, 0, `unbalanced code fence in chunk:\n${chunk}`);
  }
  assert.ok(chunks.some(c => c.includes('```ts')));
});

test('observeRun handles fast terminal single-frame stream, streaming overflow hint, empty-sanitized fallback, and slow task notice', async () => {
  const dir = await mkdtemp(join(tmpdir(), 't3-qqbot-stream-ux-'));
  const config = parseConfig(
    {
      stateDir: join(dir, 'state'),
      t3: { origin: 'http://127.0.0.1:3773' },
      bridge: { host: '127.0.0.1', port: 18999, maxMessageChars: 100 },
      bindings: [],
    },
    join(dir, 'config.json'),
  );

  const streamFrames: StreamMessageRequest[] = [];
  const plainTexts: string[] = [];

  const runtime = await createBridgeRuntime(
    config,
    { appId: 'app-1', appSecret: 'sec-1', bridgeSecret: 'secret-token' },
    {
      listen: false,
      attachFileLogger: false,
      slowTaskNoticeMs: 25,
      withReadSession: fn => fn('test-token'),
      sendC2CStreamMessage: async (_creds, _openid, req) => {
        streamFrames.push({ ...req });
        return { id: req.stream_msg_id ?? 'single-stream-1', timestamp: Date.now() };
      },
      sendText: async (_reply, text) => {
        plainTexts.push(text);
        return { id: `plain-${plainTexts.length}` };
      },
      readReplyImpl: async (_origin, _token, _threadId, runId, opts = {}) => {
        const now = new Date().toISOString();
        if (runId === 'run-fast') {
          // Fast terminal: skips onUpdate completely -> should send single-frame index=0 DONE
          await opts.onMessage?.({ id: 'item-fast', text: '**极速回复**', updatedAt: now });
          return { body: '**极速回复**', status: 'completed', completedAt: now, lastBodyAt: Date.now(), backgroundTaskIds: [] };
        }
        if (runId === 'run-overflow') {
          opts.onUpdate?.({ id: 'item-ov', text: '甲'.repeat(150), updatedAt: now });
          await new Promise(r => setTimeout(r, 15));
          await opts.onMessage?.({ id: 'item-ov', text: '甲'.repeat(150), updatedAt: now });
          return { body: '甲'.repeat(150), status: 'completed', completedAt: now, lastBodyAt: Date.now(), backgroundTaskIds: [] };
        }
        if (runId === 'run-blank-link') {
          await opts.onMessage?.({ id: 'item-bl', text: '[](file:///C:/secret.txt)', updatedAt: now });
          return { body: '[](file:///C:/secret.txt)', status: 'completed', completedAt: now, lastBodyAt: Date.now(), backgroundTaskIds: [] };
        }
        // run-slow: waits past slowTaskNoticeMs before producing text
        await new Promise(r => setTimeout(r, 55));
        await opts.onMessage?.({ id: 'item-slow', text: '慢任务完成', updatedAt: now });
        return { body: '慢任务完成', status: 'completed', completedAt: now, lastBodyAt: Date.now(), backgroundTaskIds: [] };
      },
    },
  );

  try {
    // 1. Fast terminal single-frame stream
    await runtime.observeRun('k-fast', { scope: 'c2c', targetId: 'U1', msgId: 'M1' }, 't1', 'run-fast', 0, true);
    assert.equal(plainTexts.length, 0);
    assert.equal(streamFrames.length, 1);
    assert.equal(streamFrames[0].index, 0);
    assert.equal(streamFrames[0].input_state, StreamInputState.DONE);
    assert.equal(streamFrames[0].content_raw, '**极速回复**');

    // 2. Streaming overflow shows continuation hint within maxChars
    streamFrames.length = 0;
    await runtime.observeRun('k-ov', { scope: 'c2c', targetId: 'U1', msgId: 'M2' }, 't1', 'run-overflow', 0, true);
    assert.ok(streamFrames[0].content_raw.includes('内容较长，继续生成中'));
    assert.ok(Array.from(streamFrames[0].content_raw).length <= 100);

    // 3. Empty sanitized fallback prevents 0-message silent drop
    streamFrames.length = 0;
    await runtime.observeRun('k-bl', { scope: 'c2c', targetId: 'U1', msgId: 'M3' }, 't1', 'run-blank-link', 0, true);
    assert.equal(streamFrames[0].content_raw, '「内部链接」');

    // 4. Slow task notice fires when no text arrives within threshold
    plainTexts.length = 0;
    await runtime.observeRun('k-slow', { scope: 'group', targetId: 'G1', msgId: 'M4' }, 't1', 'run-slow', 0, true);
    assert.ok(plainTexts.some(t => t.includes('任务处理中，请稍候')));
    assert.ok(plainTexts.includes('慢任务完成'));
  } finally {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('observeRun closes orphan bubble with plain Markdown or minimal DONE when non-link DONE fails', async () => {
  const dir = await mkdtemp(join(tmpdir(), 't3-qqbot-orphan-'));
  const config = parseConfig(
    {
      stateDir: join(dir, 'state'),
      t3: { origin: 'http://127.0.0.1:3773' },
      bridge: { host: '127.0.0.1', port: 18999 },
      bindings: [],
    },
    join(dir, 'config.json'),
  );

  const frames: StreamMessageRequest[] = [];
  const plainTexts: string[] = [];

  const runtime = await createBridgeRuntime(
    config,
    { appId: 'app-1', appSecret: 'sec-1', bridgeSecret: 'secret-token' },
    {
      listen: false,
      attachFileLogger: false,
      withReadSession: fn => fn('test-token'),
      sendC2CStreamMessage: async (_creds, _openid, req) => {
        frames.push({ ...req });
        if (req.input_state === StreamInputState.DONE && req.content_raw.includes('**')) {
          throw new ApiError('markdown rejected', 400, '/v2/users/U1/stream_messages', 304003, 'bad markdown');
        }
        return { id: req.stream_msg_id ?? 'orphan-bubble-1', timestamp: Date.now() };
      },
      sendText: async (_reply, text) => {
        plainTexts.push(text);
        return { id: 'plain-1' };
      },
      readReplyImpl: async (_origin, _token, _threadId, _runId, opts = {}) => {
        const now = new Date().toISOString();
        opts.onUpdate?.({ id: 'item-1', text: '草稿', updatedAt: now });
        await new Promise(r => setTimeout(r, 15));
        await opts.onMessage?.({ id: 'item-1', text: '## **标题**\n正文内容', updatedAt: now });
        return { body: '## **标题**\n正文内容', status: 'completed', completedAt: now, lastBodyAt: Date.now(), backgroundTaskIds: [] };
      },
    },
  );

  try {
    await runtime.observeRun('k-md', { scope: 'c2c', targetId: 'U1', msgId: 'M1' }, 't1', 'run-md', 0, true);
    assert.equal(plainTexts.length, 0);
    assert.equal(frames.length, 3);
    assert.equal(frames[2].input_state, StreamInputState.DONE);
    assert.equal(frames[2].content_raw, '标题\n正文内容');
  } finally {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('startup recovery relays the main thread follow-up without forwarding raw or unrelated replies', async () => {
  const dir = await mkdtemp(join(tmpdir(), 't3-qqbot-recover-'));
  const stateDir = join(dir, 'state');
  await mkdir(stateDir, { recursive: true });
  const config = parseConfig(
    {
      stateDir,
      t3: { origin: 'http://127.0.0.1:3773' },
      bridge: { host: '127.0.0.1', port: 18999, proactiveBackgroundReports: true },
      bindings: [],
    },
    join(dir, 'config.json'),
  );

  // Pre-seed an unfinished .run.json
  await writeFile(
    join(stateDir, digest('run-startup-1') + '.run.json'),
    JSON.stringify({
      key: 'k-start',
      scope: 'c2c:U_REC',
      scopeHash: digest('c2c:U_REC'),
      reply: { scope: 'c2c', targetId: 'U_REC', msgId: 'EXPIRED_MSG' },
      thread: 'thread-rec',
      runId: 'run-startup-1',
      workspace: dir,
      sequence: 0,
    }),
  );

  const delivered: { msgId?: string; text: string }[] = [];
  let parentProjectionReads = 0;
  let checkedReceiptWhilePending = false;
  const runtime = await createBridgeRuntime(
    config,
    { appId: 'app-1', appSecret: 'sec-1', bridgeSecret: 'secret-token' },
    {
      listen: false,
      attachFileLogger: false,
      autoRecoverOnStartup: true,
      withReadSession: fn => fn('test-token'),
      getThreadProjectionImpl: async () => {
        const pending = ++parentProjectionReads <= 2;
        if (parentProjectionReads === 2) {
          checkedReceiptWhilePending = true;
          assert.equal(existsSync(join(stateDir, digest('run-startup-1') + '.delivered')), false);
        }
        return {
          runs: [
            { id: 'run-startup-1', status: 'completed' },
            { id: 'run-follow-up', status: 'completed', userMessageId: 'wake:message' },
            { id: 'run-unrelated', status: 'completed' },
          ],
          turnItems: [
            { id: 'bg-item-1', type: 'subagent', runId: 'run-startup-1', status: 'completed', text: '子任务原文' },
            ...(pending ? [] : [
              {
                id: 'turn-item:message:wake%3Amessage',
                type: 'notification',
                runId: 'run-follow-up',
                source: { kind: 'delegated_task', taskIds: ['bg-task-1'] },
              },
              {
                id: 'attached-notification',
                type: 'notification',
                runId: 'run-unrelated',
                source: { kind: 'delegated_task', taskIds: ['bg-task-1'] },
              },
            ]),
          ],
          messages: [
            { runId: 'run-unrelated', delegatedCompletion: { parentRunId: 'different-run', taskIds: ['other-task'] } },
          ],
          subagents: [
            {
              id: 'bg-task-1',
              origin: 'app_owned',
              runId: 'run-startup-1',
              status: 'completed',
              completionDelivery: { state: pending ? 'claimed' : 'delivered' },
            },
          ],
        };
      },
      sendText: async (reply, text) => {
        if (reply.msgId === 'EXPIRED_MSG') {
          throw new ApiError('msg_id expired', 400, '/v2/users/U_REC/messages', 40034005, 'msg_id expired');
        }
        delivered.push({ msgId: reply.msgId, text });
        return { id: `ok-${delivered.length}` };
      },
      readReplyImpl: async (_origin, _token, _threadId, runId, opts = {}) => {
        assert.ok(runId === 'run-startup-1' || runId === 'run-follow-up');
        const body = runId === 'run-startup-1' ? '恢复的主回复' : '主会话汇总子任务结果';
        const now = new Date().toISOString();
        await opts.onMessage?.({ id: `item:${runId}`, text: body, updatedAt: now });
        return {
          body,
          status: 'completed',
          completedAt: now,
          lastBodyAt: Date.now(),
          backgroundTaskIds: [],
        };
      },
    },
  );

  try {
    const runDeliveredPath = join(stateDir, digest('run-startup-1') + '.delivered');
    for (let i = 0; i < 120 && (delivered.length < 2 || !existsSync(runDeliveredPath)); i++) {
      await new Promise(r => setTimeout(r, 25));
    }
    assert.equal(delivered.length, 2);
    assert.equal(delivered[0].msgId, undefined);
    assert.equal(delivered[0].text, '恢复的主回复');
    assert.equal(delivered[1].msgId, undefined);
    assert.equal(delivered[1].text, '主会话汇总子任务结果');
    assert.ok(checkedReceiptWhilePending);
    assert.ok(existsSync(runDeliveredPath));
  } finally {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('bridge serializes inbound dispatch per scope, accepts pure-quote & unknown slash hints, and delays autoSettleThread until active runs reach 0', async () => {
  const dir = await mkdtemp(join(tmpdir(), 't3-qqbot-serial-'));
  const config = parseConfig(
    {
      stateDir: join(dir, 'state'),
      t3: { origin: 'http://127.0.0.1:3773' },
      bridge: { host: '127.0.0.1', port: 18999, autoSettleThread: true, enableStreaming: false },
      bindings: [{ scope: 'c2c:U_SER', workspace: dir, threadId: 'thread-ser' }],
    },
    join(dir, 'config.json'),
  );
  config.bridge.port = 0;

  const dispatchedTexts: string[] = [];
  const sentTexts: string[] = [];
  let settleCount = 0;
  let releaseRun1!: () => void;
  let releaseRun2!: () => void;
  let runSeq = 0;

  const runtime = await createBridgeRuntime(
    config,
    { appId: 'app-1', appSecret: 'sec-1', bridgeSecret: 'secret-token' },
    {
      attachFileLogger: false,
      autoRecoverOnStartup: false,
      checkT3Health: async () => true,
      withReadSession: fn => fn('test-token'),
      sendText: async (_reply, text) => {
        sentTexts.push(text);
        return { id: `m-${sentTexts.length}` };
      },
      dispatchMessageImpl: async (_origin, _token, msg) => {
        const mySeq = ++runSeq;
        // Make first dispatch slower than second to prove serial queue preserves arrival order!
        if (mySeq === 1) await new Promise(r => setTimeout(r, 35));
        dispatchedTexts.push(msg.text);
        return {
          runId: `run-ser-${mySeq}`,
          sequence: mySeq,
          delivery: mySeq === 1 ? 'started' : 'queued',
        };
      },
      readReplyImpl: async (_origin, _token, _threadId, runId, opts = {}) => {
        const now = new Date().toISOString();
        if (runId === 'run-ser-1') {
          await new Promise<void>(r => {
            releaseRun1 = r;
          });
        } else {
          await new Promise<void>(r => {
            releaseRun2 = r;
          });
        }
        await opts.onMessage?.({ id: `item-${runId}`, text: `done:${runId}`, updatedAt: now });
        return { body: `done:${runId}`, status: 'completed', completedAt: now, lastBodyAt: Date.now(), backgroundTaskIds: [] };
      },
      settleThreadImpl: async () => {
        settleCount++;
      },
    },
  );

  const addr = runtime.server!.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Unknown slash command returns lightweight Chinese hint instead of dispatching to AI
    const rUnknown = await fetch(`${baseUrl}/events`, {
      method: 'POST',
      headers: { Authorization: 'Bearer secret-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        t: 'C2C_MESSAGE_CREATE',
        d: { id: 'msg-unk', content: '/modle 4h', author: { user_openid: 'U_SER' } },
      }),
    });
    assert.equal(rUnknown.status, 202);
    await new Promise(r => setTimeout(r, 30));
    assert.ok(sentTexts.some(t => t.includes('未识别的指令') && t.includes('/help')));
    assert.equal(dispatchedTexts.length, 0);

    // 2. Two rapid messages (pure quote + follow-up text): serialized dispatch order + queued notice + deferred autoSettleThread
    const p1 = fetch(`${baseUrl}/events`, {
      method: 'POST',
      headers: { Authorization: 'Bearer secret-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        t: 'C2C_MESSAGE_CREATE',
        d: { id: 'msg-q1', content: '', quote: { text: '纯引用第一条' }, author: { user_openid: 'U_SER' } },
      }),
    });
    await new Promise(r => setTimeout(r, 5));
    const p2 = fetch(`${baseUrl}/events`, {
      method: 'POST',
      headers: { Authorization: 'Bearer secret-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        t: 'C2C_MESSAGE_CREATE',
        d: { id: 'msg-q2', content: '第二条文本', author: { user_openid: 'U_SER' } },
      }),
    });
    await Promise.all([p1, p2]);

    for (
      let i = 0;
      i < 80 &&
      (dispatchedTexts.length < 2 ||
        !sentTexts.some(t => t.includes('已加入队列，等待当前任务完成')) ||
        !releaseRun1 ||
        !releaseRun2);
      i++
    ) {
      await new Promise(r => setTimeout(r, 15));
    }
    assert.deepEqual(dispatchedTexts, ['[引用消息] 纯引用第一条', '第二条文本']);
    assert.ok(sentTexts.some(t => t.includes('已加入队列，等待当前任务完成')));

    // Finishing run 1 while run 2 is still active must NOT trigger autoSettleThread yet
    releaseRun1();
    await new Promise(r => setTimeout(r, 30));
    assert.equal(settleCount, 0);

    // Finishing run 2 brings active count to 0 -> triggers autoSettleThread once
    releaseRun2();
    for (let i = 0; i < 40 && settleCount === 0; i++) {
      await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(settleCount, 1);
  } finally {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('rotateLogFileIfNeeded rotates >maxBytes keeping .1/.2 and cleanupStaleStateFiles removes >7d files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 't3-qqbot-maint-'));
  try {
    const logPath = join(dir, 'bridge.log');
    await writeFile(logPath, 'A'.repeat(200));
    assert.equal(rotateLogFileIfNeeded(logPath, 500), false);
    assert.equal(rotateLogFileIfNeeded(logPath, 100), true);
    assert.ok(existsSync(`${logPath}.1`));
    await writeFile(logPath, 'B'.repeat(200));
    assert.equal(rotateLogFileIfNeeded(logPath, 100), true);
    assert.ok(existsSync(`${logPath}.1`));
    assert.ok(existsSync(`${logPath}.2`));

    const oldRec = join(dir, 'old.received');
    const oldDel = join(dir, 'old.delivered');
    const oldRun = join(dir, 'old.run.json');
    const freshRec = join(dir, 'fresh.received');
    const keepOther = join(dir, 'keep.txt');
    await Promise.all([
      writeFile(oldRec, ''),
      writeFile(oldDel, '1'),
      writeFile(oldRun, '{}'),
      writeFile(freshRec, ''),
      writeFile(keepOther, 'x'),
    ]);
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60_000);
    await Promise.all([
      utimes(oldRec, eightDaysAgo, eightDaysAgo),
      utimes(oldDel, eightDaysAgo, eightDaysAgo),
      utimes(oldRun, eightDaysAgo, eightDaysAgo),
      utimes(keepOther, eightDaysAgo, eightDaysAgo),
    ]);

    const removed = await cleanupStaleStateFiles(dir);
    assert.equal(removed, 3);
    assert.equal(existsSync(oldRec), false);
    assert.equal(existsSync(oldDel), false);
    assert.equal(existsSync(oldRun), false);
    assert.equal(existsSync(freshRec), true);
    assert.equal(existsSync(keepOther), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('bridge steers active run without queued notice, follows unread-steer requeue, suppresses C2C slow notice, and pre-filters pruned startup recovery runs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 't3-qqbot-steer-'));
  const stateDir = join(dir, 'state');
  await mkdir(stateDir, { recursive: true });
  const config = parseConfig(
    {
      stateDir,
      t3: { origin: 'http://127.0.0.1:3773' },
      bridge: { host: '127.0.0.1', port: 18999, enableStreaming: false },
      bindings: [{ scope: 'c2c:U_STEER', workspace: dir, threadId: 'thread-steer' }],
    },
    join(dir, 'config.json'),
  );
  config.bridge.port = 0;

  // Pre-seed two old .run.json files: one pruned from T3, one already completely delivered via chunk receipt
  await writeFile(
    join(stateDir, digest('run-pruned') + '.run.json'),
    JSON.stringify({
      key: 'k-pruned',
      scope: 'c2c:U_STEER',
      scopeHash: digest('c2c:U_STEER'),
      reply: { scope: 'c2c', targetId: 'U_STEER', msgId: 'M_OLD_1' },
      thread: 'thread-steer',
      runId: 'run-pruned',
      workspace: dir,
      sequence: 1,
    }),
  );
  await writeFile(
    join(stateDir, digest('run-done-legacy') + '.run.json'),
    JSON.stringify({
      key: 'k-legacy',
      scope: 'c2c:U_STEER',
      scopeHash: digest('c2c:U_STEER'),
      reply: { scope: 'c2c', targetId: 'U_STEER', msgId: 'M_OLD_2' },
      thread: 'thread-steer',
      runId: 'run-done-legacy',
      workspace: dir,
      sequence: 2,
    }),
  );
  await writeFile(join(stateDir, digest(`run-done-legacy\0item-legacy\0${0}`) + '.delivered'), 'qq-old');

  const sentTexts: string[] = [];
  const observedRunIds: string[] = [];
  let releaseRun1!: () => void;
  let dispatchNum = 0;
  let steerKey = '';
  let run1Finished = false;

  const runtime = await createBridgeRuntime(
    config,
    { appId: 'app-1', appSecret: 'sec-1', bridgeSecret: 'secret-token' },
    {
      attachFileLogger: false,
      autoRecoverOnStartup: true,
      slowTaskNoticeMs: 25,
      checkT3Health: async () => true,
      withReadSession: fn => fn('test-token'),
      sendText: async (_reply, text) => {
        sentTexts.push(text);
        return { id: `m-${sentTexts.length}` };
      },
      getThreadProjectionImpl: async () => ({
        runs: [
          { id: 'run-done-legacy', userMessageId: 'qq-message:k-legacy', status: 'completed' },
          ...(run1Finished && steerKey
            ? [{ id: 'run-followup-2', userMessageId: `qq-message:${steerKey}`, status: 'running' }]
            : []),
        ],
        turnItems: [
          {
            id: 'item-legacy',
            runId: 'run-done-legacy',
            type: 'assistant_message',
            status: 'completed',
            text: '旧消息已送达',
          },
        ],
      }),
      dispatchMessageImpl: async (_origin, _token, msg) => {
        dispatchNum++;
        assert.equal(msg.mode, 'steer');
        if (dispatchNum === 1) {
          return { runId: 'run-live-1', sequence: 10, delivery: 'started' };
        }
        steerKey = msg.key;
        return { runId: 'run-live-1', sequence: 11, delivery: 'steered' };
      },
      readReplyImpl: async (_origin, _token, _threadId, runId, opts = {}) => {
        observedRunIds.push(runId);
        const now = new Date().toISOString();
        if (runId === 'run-live-1') {
          // Wait past slowTaskNoticeMs (25ms) in C2C to verify slow-task bubble is suppressed
          await new Promise(r => setTimeout(r, 45));
          await new Promise<void>(r => {
            releaseRun1 = r;
          });
          run1Finished = true;
          await opts.onMessage?.({ id: 'item-live-1', text: '第一轮答复', updatedAt: now });
          return { body: '第一轮答复', status: 'completed', completedAt: now, lastBodyAt: Date.now(), backgroundTaskIds: [] };
        }
        await opts.onMessage?.({ id: 'item-fu-2', text: '未读 steer 续跑答复', updatedAt: now });
        return { body: '未读 steer 续跑答复', status: 'completed', completedAt: now, lastBodyAt: Date.now(), backgroundTaskIds: [] };
      },
    },
  );

  const addr = runtime.server!.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // Wait for startup pre-check to mark both old runs delivered without calling observeRun
    for (
      let i = 0;
      i < 40 &&
      (!existsSync(join(stateDir, digest('run-pruned') + '.delivered')) ||
        !existsSync(join(stateDir, digest('run-done-legacy') + '.delivered')));
      i++
    ) {
      await new Promise(r => setTimeout(r, 20));
    }
    assert.ok(existsSync(join(stateDir, digest('run-pruned') + '.delivered')));
    assert.ok(existsSync(join(stateDir, digest('run-done-legacy') + '.delivered')));
    assert.deepEqual(observedRunIds, []);

    // Send first C2C message -> starts run-live-1
    await fetch(`${baseUrl}/events`, {
      method: 'POST',
      headers: { Authorization: 'Bearer secret-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        t: 'C2C_MESSAGE_CREATE',
        d: { id: 'msg-s1', content: '咕嘎', author: { user_openid: 'U_STEER' } },
      }),
    });
    for (let i = 0; i < 40 && !releaseRun1; i++) {
      await new Promise(r => setTimeout(r, 15));
    }
    assert.ok(releaseRun1);

    // Send second C2C message while run-live-1 is active -> steers run-live-1 without queued notice
    await fetch(`${baseUrl}/events`, {
      method: 'POST',
      headers: { Authorization: 'Bearer secret-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        t: 'C2C_MESSAGE_CREATE',
        d: { id: 'msg-s2', content: 'dengx', author: { user_openid: 'U_STEER' } },
      }),
    });
    for (let i = 0; i < 40 && dispatchNum < 2; i++) {
      await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(dispatchNum, 2);

    // Release run-live-1 -> triggers delivery of run-live-1 AND automatic observation of unread-steer follow-up run-followup-2
    releaseRun1();
    for (let i = 0; i < 60 && !sentTexts.includes('未读 steer 续跑答复'); i++) {
      await new Promise(r => setTimeout(r, 15));
    }

    assert.deepEqual(observedRunIds, ['run-live-1', 'run-followup-2']);
    assert.equal(sentTexts.some(t => t.includes('已加入队列')), false);
    assert.equal(sentTexts.some(t => t.includes('任务处理中')), false);
    assert.deepEqual(sentTexts, ['第一轮答复', '未读 steer 续跑答复']);
  } finally {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('bridge relays a linked workspace document once and skips code examples and files outside the workspace', async () => {
  const dir = await mkdtemp(join(tmpdir(), 't3-qqbot-reply-file-'));
  const workspace = join(dir, 'project');
  await mkdir(workspace);
  const document = join(workspace, '活动 剧本.docx');
  const example = join(workspace, 'example.docx');
  const outside = join(dir, 'outside.docx');
  await Promise.all([document, example, outside].map(path => writeFile(path, 'document contents')));
  const link = (path: string) => `[剧本](${pathToFileURL(path).href})`;
  const body = [link(document), link(document), `\`${link(example)}\``, link(outside)].join('\n');
  const delivered: string[] = [];
  const media: { fileName: string; fileType: number; targetId: string }[] = [];
  const config = parseConfig({
    stateDir: join(dir, 'state'),
    t3: { origin: 'http://127.0.0.1:3773' },
    bridge: { host: '127.0.0.1', port: 18999 },
    bindings: [{ scope: 'c2c:U_FILES', workspace, threadId: 'thread-files' }],
  }, join(dir, 'config.json'));
  const runtime = await createBridgeRuntime(config, { appId: 'app', appSecret: 'secret', bridgeSecret: 'token' }, {
    listen: false,
    withReadSession: fn => fn('test-token'),
    sendText: async (_reply, text) => {
      delivered.push(text);
      return { id: 'text' };
    },
    sendMedia: async ({ fileName, fileType, target }) => {
      media.push({ fileName, fileType, targetId: target.targetId });
      return { message: { id: 'file' } };
    },
    readReplyImpl: async (_origin, _token, _thread, _run, opts = {}) => {
      const updatedAt = new Date().toISOString();
      await opts.onMessage?.({ id: 'item-1', text: body, updatedAt });
      await opts.onMessage?.({ id: 'item-2', text: decodeURI(link(document)), updatedAt });
      return { body, status: 'completed', completedAt: updatedAt, lastBodyAt: Date.now(), backgroundTaskIds: [] };
    },
  });
  try {
    await runtime.observeRun('key', { scope: 'c2c', targetId: 'U_FILES', msgId: 'msg' }, 'thread-files', 'run-files', undefined, false);
    assert.deepEqual(media, [{ fileName: '活动 剧本.docx', fileType: 4, targetId: 'U_FILES' }]);
    assert.ok(delivered.some(text => text.includes('有文件未能发送')));
    assert.ok(!delivered.join('\n').includes(pathToFileURL(outside).href));
  } finally {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('bridge handles /log end-to-end by uploading sanitized diagnostic .txt via sendMedia(fileType=4)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 't3-qqbot-log-e2e-'));
  const stateDir = join(dir, 'state');
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, 'bridge.log'), '2026-11-29T08:00:00Z [INFO] bridge sample line\n');
  const config = parseConfig(
    {
      stateDir,
      t3: { origin: 'http://127.0.0.1:3773' },
      bridge: { host: '127.0.0.1', port: 18999 },
      bindings: [{ scope: 'c2c:U_LOG', workspace: dir, threadId: 'thread-log-e2e' }],
    },
    join(dir, 'config.json'),
  );
  config.bridge.port = 0;

  const uploadedMedia: { fileType: number; fileName: string; sizeBytes: number; content?: string }[] = [];
  const runtime = await createBridgeRuntime(
    config,
    { appId: 'app-1', appSecret: 'sec-1', bridgeSecret: 'secret-token' },
    {
      attachFileLogger: false,
      autoRecoverOnStartup: false,
      checkT3Health: async () => true,
      sendMedia: async payload => {
        uploadedMedia.push({
          fileType: payload.fileType,
          fileName: payload.fileName,
          sizeBytes: payload.sizeBytes,
          content: payload.content,
        });
        return { message: { id: 'media-log-1' } };
      },
    },
  );

  const addr = runtime.server!.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const res = await fetch(`${baseUrl}/events`, {
      method: 'POST',
      headers: { Authorization: 'Bearer secret-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        t: 'C2C_MESSAGE_CREATE',
        d: { id: 'msg-log-1', content: '/log', author: { user_openid: 'U_LOG' } },
      }),
    });
    assert.equal(res.status, 202);
    for (let i = 0; i < 40 && uploadedMedia.length === 0; i++) {
      await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(uploadedMedia.length, 1);
    assert.equal(uploadedMedia[0].fileType, 4);
    assert.match(uploadedMedia[0].fileName, /^t3-qqbot-diag-\d{8}-\d{6}\.txt$/);
    assert.ok(uploadedMedia[0].sizeBytes > 100);
    assert.match(uploadedMedia[0].content ?? '', /已打包脱敏诊断日志/);
  } finally {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('bridge sends proactive ready notice on startup after /update restart, falls back on expired msg_id, and ignores stale markers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 't3-qqbot-update-notice-'));
  const stateDir = join(dir, 'state');
  await mkdir(stateDir, { recursive: true });
  const config = parseConfig(
    {
      stateDir,
      t3: { origin: 'http://127.0.0.1:3773' },
      bridge: { host: '127.0.0.1', port: 18999 },
      bindings: [],
    },
    join(dir, 'config.json'),
  );

  // Case 1: Fresh marker with expired passive msg_id -> falls back to proactive push and deletes marker
  const markerPath = join(stateDir, UPDATE_RESTART_NOTICE_FILE);
  await writeFile(
    markerPath,
    JSON.stringify({
      reply: { scope: 'c2c', targetId: 'U_UPD', msgId: 'EXPIRED_UPD_MSG' },
      mode: 'npm-global',
      fromVersion: '1.2.7',
      toVersion: APP_VERSION,
      requestedAt: Date.now(),
    }),
  );

  const delivered: { msgId?: string; text: string }[] = [];
  const runtime1 = await createBridgeRuntime(
    config,
    { appId: 'app-1', appSecret: 'sec-1', bridgeSecret: 'secret-token' },
    {
      listen: false,
      attachFileLogger: false,
      autoRecoverOnStartup: false,
      sendUpdateNoticeOnStartup: true,
      sendText: async (reply, text) => {
        if (reply.msgId === 'EXPIRED_UPD_MSG') {
          throw new ApiError('msg_id expired', 400, '/v2/users/U_UPD/messages', 40034005, 'msg_id expired');
        }
        delivered.push({ msgId: reply.msgId, text });
        return { id: 'upd-ok-1' };
      },
    },
  );

  try {
    for (let i = 0; i < 40 && delivered.length === 0; i++) {
      await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].msgId, undefined);
    assert.match(delivered[0].text, new RegExp(`热重启完成，新版服务已就绪（v1\\.2\\.7 -> v${APP_VERSION.replace(/\./g, '\\.')}）`));
    assert.equal(existsSync(markerPath), false);
  } finally {
    await runtime1.close();
  }

  // Case 2: Stale marker (> 15 min) is silently unlinked without sending
  await writeFile(
    markerPath,
    JSON.stringify({
      reply: { scope: 'c2c', targetId: 'U_UPD', msgId: 'OLD_MSG' },
      mode: 'git',
      fromVersion: '1.2.7',
      toVersion: APP_VERSION,
      fromCommit: 'aaa1111',
      toCommit: 'bbb2222',
      requestedAt: Date.now() - 20 * 60_000,
    }),
  );
  const staleDelivered: string[] = [];
  const runtime2 = await createBridgeRuntime(
    config,
    { appId: 'app-1', appSecret: 'sec-1', bridgeSecret: 'secret-token' },
    {
      listen: false,
      attachFileLogger: false,
      autoRecoverOnStartup: false,
      sendUpdateNoticeOnStartup: true,
      sendText: async (_reply, text) => {
        staleDelivered.push(text);
        return { id: 'unused' };
      },
    },
  );
  try {
    await new Promise(r => setTimeout(r, 40));
    assert.equal(staleDelivered.length, 0);
    assert.equal(existsSync(markerPath), false);
  } finally {
    await runtime2.close();
    await rm(dir, { recursive: true, force: true });
  }
});
