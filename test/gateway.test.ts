import assert from 'node:assert/strict';
import test from 'node:test';
import { extractInboundPayload, forwardToBridge, MSG_TYPE_QUOTE } from '../src/gateway.ts';

test('extractInboundPayload normalizes URLs, preserves voice fallback + ASR, and strips command prefix', () => {
  const res = extractInboundPayload(
    {
      content: '  /ai 帮我看下这段语音',
      attachments: [
        {
          url: 'multimedia.nt.qq.com/raw.silk',
          voice_wav_url: '//qqbot.ugcimg.cn/transcoded.wav',
          content_type: 'voice',
          filename: 'voice.silk',
          asr_refer_text: '请检查日志',
        },
      ],
    },
    '/ai',
  );
  assert.equal(res.content, '帮我看下这段语音');
  assert.equal(res.attachments.length, 1);
  assert.equal(res.attachments[0].url, 'https://qqbot.ugcimg.cn/transcoded.wav');
  assert.equal(res.attachments[0].fallback_url, 'https://multimedia.nt.qq.com/raw.silk');
  assert.equal(res.attachments[0].asr_refer_text, '请检查日志');
  assert.equal(res.quote, undefined);
});

test('extractInboundPayload strips all leading <@!...> mention tags before command prefix', () => {
  const res1 = extractInboundPayload({ content: '<@!123456> /status' });
  assert.equal(res1.content, '/status');

  const res2 = extractInboundPayload({ content: ' <@!bot_openid> <@!other_id>  /ai /model 4n ' }, '/ai');
  assert.equal(res2.content, '/model 4n');

  const res3 = extractInboundPayload({ content: 'hello <@!123456> world' });
  assert.equal(res3.content, 'hello <@!123456> world');
});

test('extractInboundPayload allows pure quote-reply messages with empty content and preserves quote payload', () => {
  const res = extractInboundPayload({
    content: '   ',
    msgType: MSG_TYPE_QUOTE,
    attachments: [],
    msgElements: [
      {
        content: '请帮我复查这条历史消息',
      },
    ],
  });
  assert.equal(res.content, '');
  assert.equal(res.attachments.length, 0);
  assert.deepEqual(res.quote, { text: '请帮我复查这条历史消息' });
});

test('extractInboundPayload does NOT re-download quoted attachments on quote-reply messages (msgType=103)', () => {
  const res = extractInboundPayload({
    content: '把刚才那个视频前 5 秒剪掉',
    msgType: MSG_TYPE_QUOTE,
    attachments: [],
    msgElements: [
      {
        content: '原视频发这里了',
        attachments: [
          {
            url: 'https://video.nt.qq.com/expired-old-video.mp4',
            content_type: 'video/mp4',
            filename: 'speech.mp4',
          },
        ],
      },
    ],
  });
  assert.equal(res.content, '把刚才那个视频前 5 秒剪掉');
  assert.equal(res.attachments.length, 0);
  assert.deepEqual(res.quote, {
    text: '原视频发这里了',
    attachmentSummary: '[视频: speech.mp4]',
  });
});

test('extractInboundPayload merges msgElements attachments for non-quote messages and deduplicates by URL', () => {
  const res = extractInboundPayload({
    content: '',
    msgType: 0,
    attachments: [{ url: 'https://video.nt.qq.com/a.mp4', content_type: 'video/mp4', filename: 'a.mp4' }],
    msgElements: [
      {
        attachments: [
          { url: 'https://video.nt.qq.com/a.mp4', content_type: 'video/mp4', filename: 'a.mp4' },
          { url: 'https://video.nt.qq.com/b.mp4', content_type: 'video/mp4', filename: 'b.mp4', size: 25_000_000 },
        ],
      },
    ],
  });
  assert.equal(res.attachments.length, 2);
  assert.equal(res.attachments[1].size, 25_000_000);
});

test('forwardToBridge retries up to 2 times on network errors and HTTP 502/503', async () => {
  let attempts = 0;
  const res = await forwardToBridge(
    'http://127.0.0.1:18773/events',
    'secret',
    { t: 'C2C_MESSAGE_CREATE', d: { id: 'm1' } },
    {
      retryDelaysMs: [5, 5],
      fetchImpl: (async () => {
        attempts++;
        if (attempts === 1) throw new Error('fetch failed: ECONNREFUSED');
        if (attempts === 2) return new Response('restarting', { status: 503 });
        return new Response(null, { status: 202 });
      }) as unknown as typeof fetch,
    },
  );
  assert.equal(attempts, 3);
  assert.equal(res.status, 202);

  // Non-retryable 403 returns immediately without retry
  let calls403 = 0;
  const res403 = await forwardToBridge(
    'http://127.0.0.1:18773/events',
    'secret',
    { t: 'C2C_MESSAGE_CREATE', d: { id: 'm2' } },
    {
      retryDelaysMs: [5, 5],
      fetchImpl: (async () => {
        calls403++;
        return new Response(null, { status: 403 });
      }) as unknown as typeof fetch,
    },
  );
  assert.equal(calls403, 1);
  assert.equal(res403.status, 403);
});
