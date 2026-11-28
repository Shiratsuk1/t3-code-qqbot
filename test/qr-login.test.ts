import assert from 'node:assert/strict';
import test from 'node:test';
import { runQrBotLogin } from '../src/qr-login.ts';

test('runQrBotLogin returns credentials on success and rejects empty results', async () => {
  const ok = await runQrBotLogin({
    qrConnectFn: async () => [{ appId: '1020001', appSecret: 'secret-1', userOpenid: 'OPENID_A' }],
  });
  assert.deepEqual(ok, { appId: '1020001', appSecret: 'secret-1', userOpenid: 'OPENID_A' });

  const noOpenid = await runQrBotLogin({
    qrConnectFn: async () => [{ appId: '1020002', appSecret: 'secret-2' }],
  });
  assert.deepEqual(noOpenid, { appId: '1020002', appSecret: 'secret-2' });

  await assert.rejects(
    () => runQrBotLogin({ qrConnectFn: async () => [] }),
    /未返回有效的 AppID \/ AppSecret/,
  );
});

test('runQrBotLogin distinguishes timeout, SIGINT cancel, and network error even when SDK throws "已取消"', async () => {
  // 1. Timeout: SDK discards signal.reason and always rejects with Error("已取消")
  await assert.rejects(
    () =>
      runQrBotLogin({
        timeoutMs: 30,
        qrConnectFn: opts =>
          new Promise((_, reject) => {
            opts?.signal?.addEventListener('abort', () => reject(new Error('已取消')), { once: true });
          }),
      }),
    /扫码登录超时/,
  );

  // 2. SIGINT cancel
  await assert.rejects(
    () =>
      runQrBotLogin({
        timeoutMs: 5_000,
        qrConnectFn: opts =>
          new Promise((_, reject) => {
            opts?.signal?.addEventListener('abort', () => reject(new Error('已取消')), { once: true });
            setTimeout(() => {
              process.emit('SIGINT', 'SIGINT');
            }, 20);
          }),
      }),
    /已取消扫码登录/,
  );

  // 3. Network / platform failure
  await assert.rejects(
    () =>
      runQrBotLogin({
        timeoutMs: 5_000,
        qrConnectFn: async () => {
          throw new TypeError('fetch failed');
        },
      }),
    /连接 QQ 开放平台失败：fetch failed/,
  );
});
