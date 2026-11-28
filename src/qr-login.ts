import { qrConnect } from '@tencent-connect/qqbot-connector';
import type { QrConnectCredentials } from '@tencent-connect/qqbot-connector';

export type QrBindResult = {
  appId: string;
  appSecret: string;
  userOpenid?: string;
};

export type QrLoginOptions = {
  timeoutMs?: number;
  qrConnectFn?: typeof qrConnect;
};

/**
 * Displays an official QQ Bot binding QR code in the terminal via
 * `@tencent-connect/qqbot-connector` and waits for the user to scan it.
 */
export async function runQrBotLogin(options: QrLoginOptions = {}): Promise<QrBindResult> {
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 5 * 60_000;
  const connectImpl = options.qrConnectFn ?? qrConnect;
  let abortReason: 'timeout' | 'cancel' | null = null;

  const timer = setTimeout(() => {
    abortReason = 'timeout';
    controller.abort();
  }, timeoutMs);

  const onSigint = () => {
    abortReason = 'cancel';
    controller.abort();
  };
  process.once('SIGINT', onSigint);

  console.log('\n正在获取 QQ 机器人绑定二维码（按 Ctrl+C 可取消）...\n');
  try {
    const list: QrConnectCredentials[] = await connectImpl({
      signal: controller.signal,
      source: 't3-code-qqbot',
    });
    const picked = list[0];
    if (!picked?.appId || !picked?.appSecret) {
      throw new Error('扫码完成但未返回有效的 AppID / AppSecret。');
    }
    return {
      appId: picked.appId,
      appSecret: picked.appSecret,
      ...(picked.userOpenid ? { userOpenid: picked.userOpenid } : {}),
    };
  } catch (error) {
    if (abortReason === 'timeout') {
      const durationLabel =
        timeoutMs >= 60_000
          ? `${Math.round(timeoutMs / 60_000)} 分钟`
          : `${Math.max(1, Math.ceil(timeoutMs / 1_000))} 秒`;
      throw new Error(`扫码登录超时（${durationLabel}），请重新执行 "t3-qqbot login" 或 "t3-qqbot init"。`);
    }
    if (abortReason === 'cancel') {
      throw new Error('已取消扫码登录。');
    }
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('未返回有效的 AppID / AppSecret')) {
      throw error;
    }
    throw new Error(`连接 QQ 开放平台失败：${message}`);
  } finally {
    clearTimeout(timer);
    process.off('SIGINT', onSigint);
  }
}
