import { createHash, randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { copyFile, mkdir, realpath, rename, stat, unlink } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { finished } from 'node:stream/promises';
import type { Attachment } from './types.ts';

/** Empirically verified against local T3 Code server (`PROVIDER_SEND_TURN_MAX_IMAGE_BYTES`). */
export const T3_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** Empirically verified against local T3 Code server (`PROVIDER_SEND_TURN_MAX_TOTAL_IMAGE_BYTES`). */
export const T3_MAX_TOTAL_IMAGE_BYTES = 80 * 1024 * 1024;
/** Empirically verified against local T3 Code server (`PROVIDER_SEND_TURN_MAX_FILE_BYTES`). */
export const T3_MAX_FILE_BYTES = 50 * 1024 * 1024;

/** Default inbound QQ attachment download ceiling (streamed to disk; > 50 MiB uses workspace-disk delivery). */
export const DEFAULT_MAX_INBOUND_ATTACHMENT_BYTES = 200 * 1024 * 1024;
export const DEFAULT_MAX_ATTACHMENTS_PER_MESSAGE = 10;
export const DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS = 30_000;
export const DEFAULT_DOWNLOAD_TOTAL_TIMEOUT_MS = 300_000;
export const DEFAULT_UPLOAD_TIMEOUT_MS = 120_000;

/** Backwards-compatible aliases. */
export const MAX_ATTACHMENT_BYTES = DEFAULT_MAX_INBOUND_ATTACHMENT_BYTES;
export const MAX_ATTACHMENTS_PER_MESSAGE = DEFAULT_MAX_ATTACHMENTS_PER_MESSAGE;

/**
 * Outbound per-type ceilings matching `@tencent-connect/qqbot-nodejs` `MEDIA_FILE_TYPE_INFO`
 * (chunked upload activates automatically in SDK above 5 MiB).
 */
export const QQ_MAX_UPLOAD_BYTES_BY_TYPE: Record<1 | 2 | 3 | 4, number> = {
  1: 30 * 1024 * 1024, // IMAGE
  2: 100 * 1024 * 1024, // VIDEO
  3: 20 * 1024 * 1024, // VOICE
  4: 100 * 1024 * 1024, // FILE
};

export type AttachmentErrorCode =
  | 'MISSING_URL'
  | 'INVALID_URL'
  | 'HOST_NOT_ALLOWED'
  | 'DNS_FAILED'
  | 'REDIRECT_REJECTED'
  | 'DOWNLOAD_HTTP'
  | 'DOWNLOAD_TIMEOUT'
  | 'SIZE_EXCEEDED'
  | 'OUTBOUND_INVALID_PATH'
  | 'OUTBOUND_OUTSIDE_WORKSPACE'
  | 'OUTBOUND_INVALID_FILE'
  | 'OUTBOUND_SIZE_EXCEEDED';

export type AttachmentErrorDetails = {
  host?: string;
  status?: number;
  sizeBytes?: number;
  maxBytes?: number;
  fileName?: string;
  timeoutMs?: number;
};

export class AttachmentError extends Error {
  readonly code: AttachmentErrorCode;
  readonly details: AttachmentErrorDetails;

  constructor(code: AttachmentErrorCode, message: string, details: AttachmentErrorDetails = {}) {
    super(message);
    this.name = 'AttachmentError';
    this.code = code;
    this.details = details;
  }
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
  if (bytes >= 1024 * 1024) {
    const mib = bytes / (1024 * 1024);
    return Number.isInteger(mib) ? `${mib} MiB` : `${mib.toFixed(1)} MiB`;
  }
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

export const digest = (value: string | Uint8Array): string =>
  createHash('sha256').update(value).digest('hex');

export const digestBuffer = (value: string | Uint8Array): Buffer =>
  createHash('sha256').update(value).digest();

const MIME_MAP: Record<string, string> = {
  // Images
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.ico': 'image/x-icon',
  // Videos
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.webm': 'video/webm',
  '.m4v': 'video/x-m4v',
  '.flv': 'video/x-flv',
  '.3gp': 'video/3gpp',
  '.ts': 'video/mp2t',
  // Audio
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.silk': 'audio/silk',
  '.amr': 'audio/amr',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  // Documents & structured text
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.xml': 'application/xml',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.py': 'text/x-python',
  '.log': 'text/plain',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  // Archives
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
};

const EXTENSION_FROM_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
  'image/avif': 'avif',
  'image/heic': 'heic',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/x-matroska': 'mkv',
  'video/x-msvideo': 'avi',
  'video/webm': 'webm',
  'video/x-m4v': 'm4v',
  'video/x-flv': 'flv',
  'video/3gpp': '3gp',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/silk': 'silk',
  'audio/amr': 'amr',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/flac': 'flac',
  'audio/webm': 'webm',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'application/json': 'json',
  'text/csv': 'csv',
  'application/zip': 'zip',
  'application/gzip': 'gz',
  'application/x-7z-compressed': '7z',
  'application/vnd.rar': 'rar',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
};

const ZIP_CONTAINER_EXTENSIONS = new Set([
  '.zip',
  '.docx',
  '.xlsx',
  '.pptx',
  '.odt',
  '.ods',
  '.odp',
  '.epub',
  '.jar',
  '.apk',
]);

const OUTBOUND_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);

const TWO_LEVEL_PUBLIC_SUFFIXES = new Set([
  'com.cn',
  'net.cn',
  'org.cn',
  'gov.cn',
  'edu.cn',
  'co.uk',
  'ac.uk',
  'org.uk',
  'co.jp',
  'com.hk',
  'com.tw',
  'com.au',
]);

export function isT3NativeImageMime(mimeType: string): boolean {
  return /^image\/(png|jpeg|webp|gif)$/i.test(mimeType.split(';')[0].trim());
}

export function mimeFromExtension(filePath: string): string {
  return MIME_MAP[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

export function sanitizeDisplayFileName(rawName: string | undefined, fallback: string): string {
  const base = rawName ? basename(rawName.trim()) : '';
  const cleaned = base
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const chosen = cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : fallback;
  return chosen.length > 200 ? chosen.slice(-200) : chosen;
}

function alignFileNameExtension(fileName: string, detectedExtension: string): string {
  const normalizedExt = detectedExtension.replace(/^\.+/, '').toLowerCase();
  if (!normalizedExt || normalizedExt === 'bin') return fileName;
  const currentExt = extname(fileName).toLowerCase();
  const targetExt = `.${normalizedExt}`;
  if (currentExt === targetExt) return fileName;
  if ((currentExt === '.jpeg' && targetExt === '.jpg') || (currentExt === '.jpg' && targetExt === '.jpeg')) {
    return fileName;
  }
  const stem = currentExt ? fileName.slice(0, -currentExt.length) : fileName;
  const aligned = `${stem || 'attachment'}${targetExt}`;
  return aligned.length > 200 ? `${aligned.slice(0, 200 - targetExt.length)}${targetExt}` : aligned;
}

function stripTrailingDots(host: string): string {
  return host.replace(/\.+$/, '');
}

function isIpOrLoopbackHost(rawHost: string): boolean {
  const host = stripTrailingDots(rawHost.trim().toLowerCase());
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.arpa')
  ) {
    return true;
  }
  if (host.includes(':') || host.startsWith('[')) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
  if (!host.includes('.')) return true;
  return false;
}

function parseIpv4Octets(raw: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(raw);
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return null;
  return [a, b, c, d];
}

function isBlockedIpv4Octets(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8 ("this" network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / Tailscale)
  if (a >= 224) return true; // multicast (224.0.0.0/4) / reserved (240.0.0.0/4)
  // Deliberately allows 198.18.0.0/15 (RFC 2544 / Clash & Mihomo TUN Fake-IP)
  return false;
}

function parseIpv6Groups(raw: string): number[] | null {
  if (!raw.includes(':')) return null;
  let working = raw;
  let ipv4Tail: [number, number] | null = null;
  const lastColon = working.lastIndexOf(':');
  const tail = working.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = parseIpv4Octets(tail);
    if (!octets) return null;
    ipv4Tail = [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
    working = working.slice(0, lastColon);
    if (working.endsWith(':')) {
      // Preserve `::` compression when IPv4 tail followed `::` (e.g. `::127.0.0.1`)
      working += ':';
    }
  }

  const targetGroups = ipv4Tail ? 6 : 8;
  const halves = working.split('::');
  if (halves.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      out.push(Number.parseInt(token, 16));
    }
    return out;
  };

  let groups: number[];
  if (halves.length === 1) {
    const parsed = parsePart(halves[0]);
    if (!parsed || parsed.length !== targetGroups) return null;
    groups = parsed;
  } else {
    const left = parsePart(halves[0]);
    const right = parsePart(halves[1]);
    if (!left || !right) return null;
    const missing = targetGroups - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...Array<number>(missing).fill(0), ...right];
  }

  if (ipv4Tail) {
    groups.push(ipv4Tail[0], ipv4Tail[1]);
  }
  return groups.length === 8 ? groups : null;
}

function isBlockedIpv4FromHextets(hi: number, lo: number): boolean {
  return isBlockedIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
}

/**
 * Returns true if an IPv4 or IPv6 address belongs to a loopback, private, link-local,
 * metadata, CGNAT, or embedded-IPv4 special range that must be blocked for SSRF protection.
 * Fails closed (returns true) for malformed/unparseable IP strings.
 * Deliberately allows `198.18.0.0/15` (RFC 2544 benchmark / Clash & Mihomo TUN Fake-IP).
 */
export function isBlockedIpAddress(rawIp: string): boolean {
  let ip = rawIp.trim().toLowerCase();
  if (!ip) return true;
  if (ip.startsWith('[') && ip.endsWith(']')) {
    ip = ip.slice(1, -1).trim();
  }
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) {
    ip = ip.slice(0, zoneIdx);
  }
  if (!ip) return true;

  const v4 = parseIpv4Octets(ip);
  if (v4) {
    return isBlockedIpv4Octets(v4[0], v4[1], v4[2], v4[3]);
  }

  const g = parseIpv6Groups(ip);
  if (!g) return true; // Fail closed on unparseable IP

  // Unspecified :: and loopback ::1
  const first6Zero = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
  if (first6Zero && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;

  // IPv4-mapped IPv6 (::ffff:0:0/96) — handles both canonical and expanded forms
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return isBlockedIpv4FromHextets(g[6], g[7]);
  }
  // IPv4-translated IPv6 (::ffff:0:0:0/96, RFC 2765)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
    return isBlockedIpv4FromHextets(g[6], g[7]);
  }
  // Deprecated IPv4-compatible IPv6 (::/96, excluding :: and ::1 already blocked above)
  if (first6Zero) {
    return true;
  }
  // NAT64 well-known prefix (64:ff9b::/96, RFC 6052) & local-use NAT64 (64:ff9b:1::/48)
  if (g[0] === 0x0064 && g[1] === 0xff9b) {
    if (g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return isBlockedIpv4FromHextets(g[6], g[7]);
    }
    if (g[2] === 1) return true;
  }
  // 6to4 (2002::/16) embeds IPv4 in groups 1 and 2
  if (g[0] === 0x2002) {
    return isBlockedIpv4FromHextets(g[1], g[2]);
  }
  // Teredo (2001:0000::/32) embeds obfuscated (XOR 0xffff) IPv4 in groups 6 and 7
  if (g[0] === 0x2001 && g[1] === 0x0000) {
    return isBlockedIpv4FromHextets(g[6] ^ 0xffff, g[7] ^ 0xffff);
  }
  // Discard prefix (100::/64)
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
  // ULA (fc00::/7)
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  // Link-local unicast (fe80::/10)
  if ((g[0] & 0xffc0) === 0xfe80) return true;
  // Deprecated site-local (fec0::/10)
  if ((g[0] & 0xffc0) === 0xfec0) return true;
  // Multicast (ff00::/8)
  if ((g[0] & 0xff00) === 0xff00) return true;

  return false;
}

export function isValidAttachmentHostPattern(rawPattern: string): boolean {
  const pattern = stripTrailingDots(rawPattern.trim().toLowerCase());
  if (!pattern || pattern.length > 253) return false;
  const isWildcard = pattern.startsWith('*.');
  const domain = isWildcard ? pattern.slice(2) : pattern;
  if (!domain || isIpOrLoopbackHost(domain)) return false;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(domain)) {
    return false;
  }
  const labels = domain.split('.');
  if (isWildcard) {
    const lastTwo = labels.slice(-2).join('.');
    const minLabels = TWO_LEVEL_PUBLIC_SUFFIXES.has(lastTwo) ? 3 : 2;
    if (labels.length < minLabels) return false;
  }
  return true;
}

export function isHostAllowed(hostname: string, allowlist: Iterable<string>): boolean {
  const host = stripTrailingDots(hostname.trim().toLowerCase());
  if (!host || isIpOrLoopbackHost(host)) return false;
  for (const rawEntry of allowlist) {
    const entry = stripTrailingDots(rawEntry.trim().toLowerCase());
    if (!entry) continue;
    if (entry.startsWith('*.')) {
      if (!isValidAttachmentHostPattern(entry)) continue;
      const suffix = entry.slice(2);
      if (host.endsWith(`.${suffix}`) && host.length > suffix.length + 1) {
        return true;
      }
    } else if (host === entry) {
      return true;
    }
  }
  return false;
}

function isInsideBase(base: string, candidate: string): boolean {
  const rel = relative(base, candidate);
  return Boolean(rel) && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

const QQ_UPLOAD_TYPE_LABEL: Record<1 | 2 | 3 | 4, string> = {
  1: '图片',
  2: '视频',
  3: '语音',
  4: '文件',
};

export async function safeArtifact(
  root: string,
  file: string,
  options: { maxBytes?: number } = {},
): Promise<{
  localPath: string;
  fileType: 1 | 2 | 3 | 4;
  fileName: string;
  sizeBytes: number;
}> {
  if (!file || typeof file !== 'string' || file.includes('\0')) {
    throw new AttachmentError('OUTBOUND_INVALID_PATH', '无效的文件路径（路径为空或包含非法空字符）');
  }
  // Block Windows UNC / device namespace paths before any filesystem call (prevents SMB/NTLM leaks)
  if (/^(\\\\|\/\/)/.test(file)) {
    throw new AttachmentError('OUTBOUND_OUTSIDE_WORKSPACE', 'Artifact is outside this workspace directory');
  }
  const base = await realpath(root);
  // An absolute path may use the configured workspace alias (e.g. a Windows short path).
  const configuredBase = resolve(root);
  const workspacePath = isAbsolute(file) && isInsideBase(configuredBase, file)
    ? relative(configuredBase, file)
    : file;
  const lexicalCandidate = resolve(base, workspacePath);
  if (/^(\\\\|\/\/)/.test(lexicalCandidate) || !isInsideBase(base, lexicalCandidate)) {
    throw new AttachmentError('OUTBOUND_OUTSIDE_WORKSPACE', 'Artifact is outside this workspace directory');
  }

  const fallbackName = sanitizeDisplayFileName(file, basename(lexicalCandidate) || 'file');
  let localPath: string;
  try {
    localPath = await realpath(lexicalCandidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new AttachmentError(
        'OUTBOUND_INVALID_FILE',
        `找不到待发送文件 "${fallbackName}"，请确认路径在当前绑定工作区内且文件已生成`,
        { fileName: fallbackName },
      );
    }
    throw error;
  }
  if (!isInsideBase(base, localPath)) {
    throw new AttachmentError('OUTBOUND_OUTSIDE_WORKSPACE', 'Artifact is outside this workspace directory');
  }
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(localPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      const name = basename(localPath);
      throw new AttachmentError(
        'OUTBOUND_INVALID_FILE',
        `找不到待发送文件 "${name}"，请确认路径在当前绑定工作区内且文件已生成`,
        { fileName: name },
      );
    }
    throw error;
  }
  const fileName = basename(localPath);
  if (!info.isFile()) {
    throw new AttachmentError(
      'OUTBOUND_INVALID_FILE',
      `无法发送 "${fileName}"：目标是目录或非普通文件，请指定具体文件路径`,
      { fileName, sizeBytes: info.size },
    );
  }
  if (info.size <= 0) {
    throw new AttachmentError(
      'OUTBOUND_INVALID_FILE',
      `无法发送空文件 "${fileName}"（0 B，Invalid artifact size），请确认文件已写入有效内容`,
      { fileName, sizeBytes: info.size },
    );
  }
  const extension = extname(localPath).toLowerCase();
  const fileType: 1 | 2 | 3 | 4 = OUTBOUND_IMAGE_EXTENSIONS.has(extension)
    ? 1
    : extension === '.mp4'
      ? 2
      : extension === '.silk'
        ? 3
        : 4;
  const qqCeiling = QQ_MAX_UPLOAD_BYTES_BY_TYPE[fileType];
  const effectiveMaxBytes =
    options.maxBytes !== undefined ? Math.min(options.maxBytes, qqCeiling) : qqCeiling;
  if (info.size > effectiveMaxBytes) {
    const typeLabel = QQ_UPLOAD_TYPE_LABEL[fileType];
    throw new AttachmentError(
      'OUTBOUND_SIZE_EXCEEDED',
      `文件 "${fileName}"（${formatByteSize(info.size)}）超过${typeLabel}发送上限 ${formatByteSize(effectiveMaxBytes)}（QQ ${typeLabel}上限 ${formatByteSize(qqCeiling)}；图片 ≤ 30 MiB、语音 ≤ 20 MiB、.mp4 视频与普通文件 ≤ 100 MiB）`,
      { fileName, sizeBytes: info.size, maxBytes: effectiveMaxBytes },
    );
  }
  return { localPath, fileType, fileName, sizeBytes: info.size };
}

export function detectExtension(bytes: Buffer, fallbackName: string, contentType?: string): string {
  const header = bytes.subarray(0, 32);
  const fallbackSuffix = extname(fallbackName).toLowerCase();
  const normalizedMime = contentType ? contentType.split(';')[0].trim().toLowerCase() : '';

  if (header.length >= 8 && header.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') {
    return 'png';
  }
  if (header.length >= 3 && header.subarray(0, 3).toString('hex') === 'ffd8ff') {
    return 'jpg';
  }
  if (
    header.length >= 6 &&
    (header.toString('ascii', 0, 6) === 'GIF87a' || header.toString('ascii', 0, 6) === 'GIF89a')
  ) {
    return 'gif';
  }
  if (header.length >= 12 && header.toString('ascii', 0, 4) === 'RIFF') {
    const fourcc = header.toString('ascii', 8, 12);
    if (fourcc === 'WAVE') return 'wav';
    if (fourcc === 'WEBP') return 'webp';
    if (fourcc === 'AVI ') return 'avi';
  }
  if (
    header.length >= 14 &&
    header[0] === 0x42 &&
    header[1] === 0x4d &&
    header.readUInt32LE(6) === 0
  ) {
    return 'bmp';
  }
  if (
    header.length >= 9 &&
    header.subarray(header[0] === 2 ? 1 : 0).toString('ascii').startsWith('#!SILK_V3')
  ) {
    return 'silk';
  }
  if (
    header.length >= 6 &&
    (header.toString('ascii', 0, 6) === '#!AMR\n' ||
      (header.length >= 9 && header.toString('ascii', 0, 9) === '#!AMR-WB\n'))
  ) {
    return 'amr';
  }
  if (header.length >= 3 && header.toString('ascii', 0, 3) === 'ID3') {
    return 'mp3';
  }
  if (header.length >= 4 && header.toString('ascii', 0, 4) === 'OggS') {
    return 'ogg';
  }
  if (header.length >= 4 && header.toString('ascii', 0, 4) === 'fLaC') {
    return 'flac';
  }
  if (header.length >= 12 && header.toString('ascii', 4, 8) === 'ftyp') {
    const brand = header.toString('ascii', 8, 12);
    if (brand === 'qt  ') return 'mov';
    if (brand === 'M4A ') return 'm4a';
    if (brand === 'M4V ') return 'm4v';
    if (brand.startsWith('3gp') || brand.startsWith('3g2')) return '3gp';
    if (brand === 'heic' || brand === 'heix' || brand === 'mif1' || brand === 'msf1') return 'heic';
    if (brand === 'avif' || brand === 'avis') return 'avif';
    return 'mp4';
  }
  if (header.length >= 4 && header.subarray(0, 4).toString('hex') === '1a45dfa3') {
    if (fallbackSuffix === '.webm' || normalizedMime.includes('webm')) return 'webm';
    return 'mkv';
  }
  if (header.length >= 5 && header.toString('ascii', 0, 5) === '%PDF-') {
    return 'pdf';
  }
  if (header.length >= 4 && header.subarray(0, 4).toString('hex') === '504b0304') {
    if (ZIP_CONTAINER_EXTENSIONS.has(fallbackSuffix)) {
      return fallbackSuffix.slice(1);
    }
    return 'zip';
  }
  if (header.length >= 3 && header.subarray(0, 3).toString('hex') === '1f8b08') {
    return 'gz';
  }
  if (header.length >= 6 && header.subarray(0, 6).toString('hex') === '377abcaf271c') {
    return '7z';
  }
  if (header.length >= 6 && header.subarray(0, 6).toString('hex') === '526172211a07') {
    return 'rar';
  }

  if (/^\.[a-z0-9]{1,12}$/.test(fallbackSuffix)) {
    return fallbackSuffix.slice(1);
  }
  if (normalizedMime && EXTENSION_FROM_MIME[normalizedMime]) {
    return EXTENSION_FROM_MIME[normalizedMime];
  }
  return 'bin';
}

const MAX_ATTACHMENT_REDIRECTS = 2;

export type DnsLookupFn = (hostname: string) => Promise<{ address: string }[]>;

function parseAllowedAttachmentUrl(rawUrl: string, hosts: readonly string[]): URL {
  const trimmed = rawUrl.trim();
  const normalized = trimmed.startsWith('//')
    ? `https:${trimmed}`
    : !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) && /^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(\/|$)/.test(trimmed)
      ? `https://${trimmed}`
      : trimmed;
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    throw new AttachmentError('INVALID_URL', `Invalid QQ attachment URL: ${rawUrl}`);
  }
  const hasExplicitAllowlist = hosts.length > 0;
  if (
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    isIpOrLoopbackHost(url.hostname.toLowerCase()) ||
    (hasExplicitAllowlist && !isHostAllowed(url.hostname, hosts))
  ) {
    throw new AttachmentError('HOST_NOT_ALLOWED', `Unrecognized QQ attachment origin: ${url.hostname}`, {
      host: url.hostname,
    });
  }
  return url;
}

async function verifyPublicDnsResolution(
  hostname: string,
  lookupImpl: DnsLookupFn,
  fileName?: string,
): Promise<void> {
  let records: { address: string }[];
  try {
    records = await lookupImpl(hostname);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new AttachmentError(
      'DNS_FAILED',
      `Failed to resolve QQ attachment origin: ${hostname} (${reason})`,
      { host: hostname, fileName },
    );
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new AttachmentError(
      'DNS_FAILED',
      `DNS returned no records for QQ attachment origin: ${hostname}`,
      { host: hostname, fileName },
    );
  }
  for (const record of records) {
    if (isBlockedIpAddress(record.address)) {
      throw new AttachmentError(
        'HOST_NOT_ALLOWED',
        `Blocked QQ attachment origin resolving to private/loopback IP: ${hostname} (${record.address})`,
        { host: hostname, fileName },
      );
    }
  }
}

export type SaveAttachmentOptions = {
  fetchImpl?: typeof fetch;
  lookupImpl?: DnsLookupFn;
  maxBytes?: number;
  idleTimeoutMs?: number;
  totalTimeoutMs?: number;
  signal?: AbortSignal;
};

export type SavedAttachment = {
  path: string;
  format: string;
  sizeBytes: number;
  fileName: string;
};

async function destroyAndCleanupTempFile(ws: ReturnType<typeof createWriteStream>, partPath: string): Promise<void> {
  if (!ws.closed) {
    const closePromise = once(ws, 'close').catch(() => {});
    ws.destroy();
    await closePromise;
  }
  await unlink(partPath).catch(() => {});
}

export async function saveAttachment(
  item: Attachment,
  directory: string,
  index: number,
  hosts: Iterable<string>,
  fetchOrOptions: typeof fetch | SaveAttachmentOptions = fetch,
): Promise<SavedAttachment> {
  if (!item.url) {
    throw new AttachmentError('MISSING_URL', 'Missing QQ attachment URL');
  }
  const opts: SaveAttachmentOptions =
    typeof fetchOrOptions === 'function' ? { fetchImpl: fetchOrOptions } : fetchOrOptions;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const hostList = [...hosts];
  const lookupImpl: DnsLookupFn | undefined =
    opts.lookupImpl ?? (fetchImpl === fetch ? host => dnsLookup(host, { all: true }) : undefined);
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_INBOUND_ATTACHMENT_BYTES;
  const idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS;
  const totalTimeoutMs = opts.totalTimeoutMs ?? DEFAULT_DOWNLOAD_TOTAL_TIMEOUT_MS;
  const displayHint = item.filename?.trim() || undefined;

  let currentUrl = parseAllowedAttachmentUrl(item.url, hostList);
  if (lookupImpl) {
    await verifyPublicDnsResolution(currentUrl.hostname, lookupImpl, displayHint);
  }
  const overallController = new AbortController();
  const overallTimer = setTimeout(() => {
    overallController.abort(
      new AttachmentError(
        'DOWNLOAD_TIMEOUT',
        `QQ attachment download exceeded total timeout (${Math.round(totalTimeoutMs / 1000)}s)`,
        { fileName: displayHint, timeoutMs: totalTimeoutMs },
      ),
    );
  }, totalTimeoutMs);
  overallTimer.unref?.();

  const onExternalAbort = () => overallController.abort(opts.signal?.reason ?? new Error('Download aborted'));
  if (opts.signal?.aborted) {
    clearTimeout(overallTimer);
    throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error('Download aborted');
  }
  opts.signal?.addEventListener('abort', onExternalAbort, { once: true });

  let response: Response | undefined;
  try {
    for (let hop = 0; hop <= MAX_ATTACHMENT_REDIRECTS; hop++) {
      const connectController = new AbortController();
      const connectTimer = setTimeout(() => {
        connectController.abort(
          new AttachmentError(
            'DOWNLOAD_TIMEOUT',
            `QQ attachment connect timed out (${Math.round(idleTimeoutMs / 1000)}s)`,
            { fileName: displayHint, timeoutMs: idleTimeoutMs },
          ),
        );
      }, idleTimeoutMs);
      connectTimer.unref?.();
      const onOverall = () => connectController.abort(overallController.signal.reason);
      overallController.signal.addEventListener('abort', onOverall, { once: true });

      try {
        response = await fetchImpl(currentUrl, { redirect: 'manual', signal: connectController.signal });
      } catch (err) {
        if (connectController.signal.aborted && connectController.signal.reason instanceof AttachmentError) {
          throw connectController.signal.reason;
        }
        if (overallController.signal.aborted && overallController.signal.reason instanceof AttachmentError) {
          throw overallController.signal.reason;
        }
        throw err;
      } finally {
        clearTimeout(connectTimer);
        overallController.signal.removeEventListener('abort', onOverall);
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => {});
        if (!location || hop === MAX_ATTACHMENT_REDIRECTS) {
          throw new AttachmentError(
            'REDIRECT_REJECTED',
            `QQ attachment redirect rejected (HTTP ${response.status})`,
            { status: response.status, fileName: displayHint },
          );
        }
        let nextHref: string;
        try {
          nextHref = new URL(location, currentUrl).href;
        } catch {
          throw new AttachmentError(
            'REDIRECT_REJECTED',
            `QQ attachment redirect target is invalid (HTTP ${response.status})`,
            { status: response.status, fileName: displayHint },
          );
        }
        currentUrl = parseAllowedAttachmentUrl(nextHref, hostList);
        if (lookupImpl) {
          await verifyPublicDnsResolution(currentUrl.hostname, lookupImpl, displayHint);
        }
        continue;
      }
      break;
    }

    if (!response || !response.ok || !response.body) {
      await response?.body?.cancel().catch(() => {});
      throw new AttachmentError('DOWNLOAD_HTTP', `QQ attachment HTTP ${response?.status ?? 0}`, {
        status: response?.status ?? 0,
        fileName: displayHint,
      });
    }

    const contentLengthRaw = response.headers.get('content-length');
    if (contentLengthRaw && /^\d+$/.test(contentLengthRaw.trim())) {
      const declaredSize = Number(contentLengthRaw.trim());
      if (Number.isSafeInteger(declaredSize) && declaredSize > maxBytes) {
        await response.body.cancel().catch(() => {});
        throw new AttachmentError(
          'SIZE_EXCEEDED',
          `QQ attachment exceeds ${formatByteSize(maxBytes)} limit (${formatByteSize(declaredSize)})`,
          { fileName: displayHint, sizeBytes: declaredSize, maxBytes },
        );
      }
    }

    await mkdir(directory, { recursive: true });
    const partPath = join(directory, `.tmp-${index}-${randomUUID()}.part`);
    const ws = createWriteStream(partPath, { flags: 'wx' });
    let writeStreamError: Error | null = null;
    ws.on('error', err => {
      writeStreamError = err;
    });

    const hasher = createHash('sha256');
    const headerChunks: Buffer[] = [];
    let headerLen = 0;
    let size = 0;
    const reader = response.body.getReader();

    let onOverallAbortInLoop: (() => void) | undefined;
    const overallAbortPromise = new Promise<never>((_, rejectAbort) => {
      const failWithAbort = () => {
        const reason = overallController.signal.reason;
        // Reject BEFORE reader.cancel(): cancelling a ReadableStream reader synchronously resolves
        // pending reader.read() with { done: true }, which would otherwise win Promise.race!
        rejectAbort(reason instanceof Error ? reason : new Error('Download aborted'));
        void reader.cancel().catch(() => {});
      };
      if (overallController.signal.aborted) {
        failWithAbort();
        return;
      }
      onOverallAbortInLoop = failWithAbort;
      overallController.signal.addEventListener('abort', failWithAbort, { once: true });
    });
    // Prevent unhandled rejection when download completes or fails via another path first
    overallAbortPromise.catch(() => {});

    try {
      while (true) {
        if (overallController.signal.aborted) {
          throw overallController.signal.reason instanceof Error
            ? overallController.signal.reason
            : new Error('Download aborted');
        }
        let idleTimer: NodeJS.Timeout | undefined;
        let readResult: { done: boolean; value?: Uint8Array };
        try {
          readResult = await Promise.race([
            overallAbortPromise,
            reader.read(),
            new Promise<never>((_, rejectTimeout) => {
              idleTimer = setTimeout(() => {
                rejectTimeout(
                  new AttachmentError(
                    'DOWNLOAD_TIMEOUT',
                    `QQ attachment download stalled for ${Math.round(idleTimeoutMs / 1000)}s`,
                    { fileName: displayHint, timeoutMs: idleTimeoutMs },
                  ),
                );
              }, idleTimeoutMs);
              idleTimer.unref?.();
            }),
          ]);
        } finally {
          if (idleTimer) clearTimeout(idleTimer);
        }

        if (overallController.signal.aborted) {
          throw overallController.signal.reason instanceof Error
            ? overallController.signal.reason
            : new Error('Download aborted');
        }
        if (readResult.done) break;
        const chunk = readResult.value;
        if (!chunk || chunk.byteLength === 0) continue;

        size += chunk.byteLength;
        if (size > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new AttachmentError(
            'SIZE_EXCEEDED',
            `QQ attachment exceeds ${formatByteSize(maxBytes)} limit`,
            { fileName: displayHint, sizeBytes: size, maxBytes },
          );
        }

        hasher.update(chunk);
        if (headerLen < 64) {
          const slice = Buffer.from(chunk.buffer, chunk.byteOffset, Math.min(chunk.byteLength, 64 - headerLen));
          headerChunks.push(slice);
          headerLen += slice.length;
        }

        if (writeStreamError) throw writeStreamError;
        if (!ws.write(chunk)) {
          await Promise.race([once(ws, 'drain'), overallAbortPromise]);
          if (writeStreamError) throw writeStreamError;
        }
      }

      ws.end();
      await finished(ws);
      if (writeStreamError) throw writeStreamError;

      const headerBuf = headerChunks.length ? Buffer.concat(headerChunks) : Buffer.alloc(0);
      const responseMime = response.headers.get('content-type') ?? undefined;
      const extension = detectExtension(
        headerBuf,
        item.filename ?? currentUrl.pathname,
        item.content_type || responseMime,
      );
      const finalName = `${index}-${hasher.digest('hex').slice(0, 12)}.${extension}`;
      const finalPath = join(directory, finalName);
      await rename(partPath, finalPath);
      const displayName = alignFileNameExtension(
        sanitizeDisplayFileName(item.filename, finalName),
        extension,
      );
      return {
        path: finalPath,
        format: extension,
        sizeBytes: size,
        fileName: displayName,
      };
    } catch (error) {
      await reader.cancel().catch(() => {});
      await destroyAndCleanupTempFile(ws, partPath);
      throw error;
    } finally {
      if (onOverallAbortInLoop) {
        overallController.signal.removeEventListener('abort', onOverallAbortInLoop);
      }
    }
  } finally {
    clearTimeout(overallTimer);
    opts.signal?.removeEventListener('abort', onExternalAbort);
  }
}

export async function copyStagedAttachment(
  root: string,
  file: string,
  directory: string,
  index: number,
  options: { maxBytes?: number } = {},
): Promise<SavedAttachment> {
  const source = await safeArtifact(root, file, {
    maxBytes: options.maxBytes ?? DEFAULT_MAX_INBOUND_ATTACHMENT_BYTES,
  });
  const path = join(directory, `${index}-${basename(source.localPath)}`);
  await mkdir(directory, { recursive: true });
  await copyFile(source.localPath, path);
  const ext = extname(source.localPath).toLowerCase();
  return {
    path,
    format: /^\.[a-z0-9]{1,12}$/.test(ext) ? ext.slice(1) : 'bin',
    sizeBytes: source.sizeBytes,
    fileName: source.fileName,
  };
}

export type SanitizeOutboundQQTextOptions = {
  streaming?: boolean;
  stripAllMarkdownLinks?: boolean;
  onLocalFileLink?: (url: string) => void;
};

const URI_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;
const BARE_URI_PREFIX_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//;
const NON_SLASH_AUTOLINK_SCHEMES = new Set(['mailto', 'tel', 'javascript', 'data', 'blob']);
const SCHEME_CHAR_RE = /[a-zA-Z0-9+.-]/;
const BARE_URI_STOP_CHAR_RE = /[\s<>，。；：！？、（）《》【】「」『』“”‘’]/;
const BARE_URI_TRAILING_PUNCT_RE = /^[.,;:!?'"\}]$/;
const PUBLIC_LINK_SCHEMES = new Set(['http', 'https']);
const FILE_EXT_END_RE = /\.(?:[a-zA-Z][a-zA-Z0-9]{0,9}|7z)(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?$/;

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isNonPublicHttpUrl(rawUrl: string): boolean {
  let parsed: URL | null = null;
  try {
    parsed = new URL(rawUrl);
  } catch {
    const hostMatch = /^https?:\/\/(\[[^\]]*\]|[^/?#\s]+)/i.exec(rawUrl);
    if (!hostMatch) return false;
    let rawHost = hostMatch[1].toLowerCase();
    if (!rawHost.startsWith('[')) {
      rawHost = rawHost.replace(/:\d+$/, '');
    }
    rawHost = stripTrailingDots(rawHost);
    if (
      rawHost === 'localhost' ||
      rawHost.endsWith('.localhost') ||
      rawHost.endsWith('.local') ||
      rawHost.endsWith('.internal')
    ) {
      return true;
    }
    if (rawHost.startsWith('[') || rawHost.includes(':') || /^\d{1,3}(\.\d{1,3}){3}$/.test(rawHost)) {
      return isBlockedIpAddress(rawHost);
    }
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = stripTrailingDots(parsed.hostname.toLowerCase());
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  if (host.startsWith('[') || host.includes(':') || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    return isBlockedIpAddress(host);
  }
  return false;
}

function desensitizeNonPublicHttpUrl(rawUrl: string): string {
  return rawUrl.replace(/^https?:\/\//i, '');
}

function isAlreadyBracketWrapped(label: string): boolean {
  if (!label.startsWith('「') || !label.endsWith('」') || label.length < 2) {
    return false;
  }
  let depth = 0;
  for (let i = 0; i < label.length; i++) {
    if (label[i] === '「') {
      depth++;
    } else if (label[i] === '」') {
      depth--;
      if (depth === 0 && i < label.length - 1) {
        return false;
      }
      if (depth < 0) {
        return false;
      }
    }
  }
  return depth === 0;
}

function formatSanitizedLinkLabel(rawLabel: string, fallback = '「内部链接」'): string {
  const label = rawLabel.trim();
  if (!label) return fallback;
  return isAlreadyBracketWrapped(label) ? label : `「${label}」`;
}

function extendBareFileUriEnd(text: string, initialEnd: number, prefixEnd: number): number {
  const initialSlice = text.slice(prefixEnd, initialEnd);
  if (FILE_EXT_END_RE.test(initialSlice)) {
    return initialEnd;
  }
  let bestEnd = initialEnd;
  let scan = initialEnd;
  for (let step = 0; step < 8; step++) {
    if (scan >= text.length || text[scan] !== ' ') break;
    const tokStart = scan + 1;
    if (tokStart >= text.length || BARE_URI_STOP_CHAR_RE.test(text[tokStart])) break;
    if (BARE_URI_PREFIX_RE.test(text.slice(tokStart, tokStart + 40))) break;

    let tokEnd = tokStart;
    let parenDepth = 0;
    let bracketDepth = 0;
    while (tokEnd < text.length) {
      const cur = text[tokEnd];
      if (BARE_URI_STOP_CHAR_RE.test(cur)) break;
      if (cur === '(') {
        parenDepth++;
      } else if (cur === ')') {
        if (parenDepth === 0) break;
        parenDepth--;
      } else if (cur === '[') {
        bracketDepth++;
      } else if (cur === ']') {
        if (bracketDepth === 0) break;
        bracketDepth--;
      }
      tokEnd++;
    }
    let tokTrimmedEnd = tokEnd;
    while (tokTrimmedEnd > tokStart) {
      const lastChar = text[tokTrimmedEnd - 1];
      if (lastChar && BARE_URI_TRAILING_PUNCT_RE.test(lastChar)) {
        tokTrimmedEnd--;
        continue;
      }
      break;
    }
    if (tokTrimmedEnd <= tokStart) break;

    const token = text.slice(tokStart, tokTrimmedEnd);
    if (FILE_EXT_END_RE.test(token)) {
      bestEnd = tokTrimmedEnd;
      break;
    }
    if (token.includes('/') || token.includes('\\')) {
      bestEnd = tokTrimmedEnd;
    }
    if (tokTrimmedEnd < tokEnd) {
      // Hit trailing sentence punctuation right after this token
      break;
    }
    scan = tokEnd;
  }
  return bestEnd;
}

function findClosingBackticks(text: string, startAfterOpen: number, tickLen: number, limit: number): number {
  let k = startAfterOpen;
  while (k < limit) {
    if (text[k] === '`') {
      let run = 1;
      while (k + run < limit && text[k + run] === '`') run++;
      if (run === tickLen) return k;
      k += run;
      continue;
    }
    k++;
  }
  return -1;
}

function parseOptionalLinkTitleEnd(text: string, start: number): number {
  let k = start;
  while (k < text.length && (text[k] === ' ' || text[k] === '\t')) k++;
  if (k < text.length && text[k] === ')') return k;
  if (k >= text.length) return -1;
  const quote = text[k];
  if (quote !== '"' && quote !== "'") return -1;
  k++;
  while (k < text.length && text[k] !== '\n') {
    if (text[k] === '\\' && k + 1 < text.length) {
      k += 2;
      continue;
    }
    if (text[k] === quote) {
      k++;
      while (k < text.length && (text[k] === ' ' || text[k] === '\t')) k++;
      return k < text.length && text[k] === ')' ? k : -1;
    }
    k++;
  }
  return -1;
}

function tryParseMarkdownLink(
  text: string,
  startIndex: number,
  options: SanitizeOutboundQQTextOptions,
): { end: number; replacement: string } | null {
  const hasBang = text[startIndex] === '!';
  const bracketStart = hasBang ? startIndex + 1 : startIndex;
  if (text[bracketStart] !== '[') return null;

  let j = bracketStart + 1;
  let bracketDepth = 1;
  while (j < text.length) {
    const ch = text[j];
    if (ch === '\\' && j + 1 < text.length) {
      j += 2;
      continue;
    }
    if (ch === '`') {
      let tickLen = 1;
      while (j + tickLen < text.length && text[j + tickLen] === '`') tickLen++;
      const closeTick = findClosingBackticks(text, j + tickLen, tickLen, text.length);
      if (closeTick !== -1 && !text.slice(j, closeTick).includes('\n\n')) {
        j = closeTick + tickLen;
        continue;
      }
      j += tickLen;
      continue;
    }
    if (ch === '\n' && text[j + 1] === '\n') {
      return null;
    }
    if (ch === '[') {
      bracketDepth++;
      j++;
      continue;
    }
    if (ch === ']') {
      bracketDepth--;
      if (bracketDepth === 0) break;
      j++;
      continue;
    }
    j++;
  }

  if (bracketDepth !== 0) return null;
  const openParen = j + 1;
  if (openParen >= text.length || text[openParen] !== '(') return null;

  const label = text.slice(bracketStart + 1, j);
  let destStart = openParen + 1;
  while (destStart < text.length && (text[destStart] === ' ' || text[destStart] === '\t')) destStart++;

  const isAngle = destStart < text.length && text[destStart] === '<';
  const schemeStart = isAngle ? destStart + 1 : destStart;
  if (schemeStart >= text.length || !isAsciiLetter(text.charCodeAt(schemeStart))) return null;

  const schemeMatch = URI_SCHEME_RE.exec(text.slice(schemeStart, schemeStart + 40));
  if (!schemeMatch) return null;

  const scheme = schemeMatch[1].toLowerCase();
  const afterColonIdx = schemeStart + schemeMatch[0].length;
  const isPublicScheme = PUBLIC_LINK_SCHEMES.has(scheme);

  const buildReplacement = (rawDest: string, fullSlice: string): string => {
    if (scheme === 'file' && /^file:\/\/\/(?!\/)/i.test(rawDest)) {
      options.onLocalFileLink?.(rawDest);
    }
    const nonPublicHttp = isPublicScheme && isNonPublicHttpUrl(rawDest);
    const shouldRewrite = !isPublicScheme || nonPublicHttp || Boolean(options.stripAllMarkdownLinks);
    if (!shouldRewrite) return fullSlice;
    const fallback = nonPublicHttp ? desensitizeNonPublicHttpUrl(rawDest) || '「内部链接」' : '「内部链接」';
    return formatSanitizedLinkLabel(label, fallback);
  };

  if (isAngle) {
    let k = afterColonIdx;
    while (k < text.length && text[k] !== '\n') {
      if (text[k] === '\\' && k + 1 < text.length) {
        k += 2;
        continue;
      }
      if (text[k] === '<') return null;
      if (text[k] === '>') {
        if (k === afterColonIdx) return null;
        const closeParen = parseOptionalLinkTitleEnd(text, k + 1);
        if (closeParen === -1) return null;
        const rawDest = text.slice(schemeStart, k).trim();
        return {
          end: closeParen + 1,
          replacement: buildReplacement(rawDest, text.slice(startIndex, closeParen + 1)),
        };
      }
      k++;
    }
    if (k === text.length && options.streaming) {
      const partialDest = text.slice(schemeStart, text.length).trim();
      const nonPublicHttp = isPublicScheme && isNonPublicHttpUrl(partialDest);
      const shouldRewrite = !isPublicScheme || nonPublicHttp || Boolean(options.stripAllMarkdownLinks);
      if (shouldRewrite) {
        const fallback = nonPublicHttp ? desensitizeNonPublicHttpUrl(partialDest) || '「内部链接」' : '「内部链接」';
        return { end: text.length, replacement: formatSanitizedLinkLabel(label, fallback) };
      }
    }
    return null;
  }

  // Reject prose like `[A](note: see below)` where whitespace immediately follows `:`
  if (afterColonIdx < text.length && /\s/.test(text[afterColonIdx])) {
    return null;
  }

  let k = afterColonIdx;
  let parenDepth = 0;
  while (k < text.length) {
    const ch = text[k];
    if (ch === '\\' && k + 1 < text.length) {
      k += 2;
      continue;
    }
    if (ch === '\n') return null;
    if (ch === '(') {
      parenDepth++;
      k++;
      continue;
    }
    if (ch === ')') {
      if (parenDepth === 0) {
        if (k === afterColonIdx) return null;
        const rawDest = text.slice(schemeStart, k).trim();
        return {
          end: k + 1,
          replacement: buildReplacement(rawDest, text.slice(startIndex, k + 1)),
        };
      }
      parenDepth--;
      k++;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      const titleClose = parseOptionalLinkTitleEnd(text, k);
      if (titleClose !== -1 && k > afterColonIdx) {
        const rawDest = text.slice(schemeStart, k).trim();
        return {
          end: titleClose + 1,
          replacement: buildReplacement(rawDest, text.slice(startIndex, titleClose + 1)),
        };
      }
      if (scheme === 'file' || (!isPublicScheme && text.slice(afterColonIdx, afterColonIdx + 2) === '//')) {
        k++;
        continue;
      }
      return null;
    }
    k++;
  }

  if (k === text.length && options.streaming) {
    const partialDest = text.slice(schemeStart, text.length).trim();
    const nonPublicHttp = isPublicScheme && isNonPublicHttpUrl(partialDest);
    const shouldRewrite = !isPublicScheme || nonPublicHttp || Boolean(options.stripAllMarkdownLinks);
    if (shouldRewrite) {
      const fallback = nonPublicHttp ? desensitizeNonPublicHttpUrl(partialDest) || '「内部链接」' : '「内部链接」';
      return { end: text.length, replacement: formatSanitizedLinkLabel(label, fallback) };
    }
  }
  return null;
}

/**
 * Sanitizes outbound QQ text so non-public internal protocol links (such as
 * `t3-thread://`, `file://`, `conversation://`, `vscode://`, `mailto:`, `javascript:`, etc.)
 * and non-public local/private `http(s)` URLs (`localhost`, `127.0.0.1`, RFC1918, `[::1]`, etc.)
 * are rewritten or desensitized while preserving fenced/indented code blocks, inline code spans,
 * and normal public `http(s)://` links.
 */
export function sanitizeOutboundQQText(
  text: string,
  options: SanitizeOutboundQQTextOptions = {},
): string {
  if (!text) return text;

  let out = '';
  let i = 0;
  let atLineStart = true;
  let prevLineWasBlank = true;
  let inIndentedCode = false;
  let inFence: { char: '`' | '~'; len: number } | null = null;

  while (i < text.length) {
    if (atLineStart) {
      const lineEndIdx = text.indexOf('\n', i);
      const lineSliceEnd = lineEndIdx === -1 ? text.length : lineEndIdx + 1;
      const lineContentEnd =
        lineEndIdx === -1
          ? text.length
          : lineEndIdx > i && text[lineEndIdx - 1] === '\r'
            ? lineEndIdx - 1
            : lineEndIdx;
      const line = text.slice(i, lineContentEnd);

      if (inFence) {
        const closeMatch = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
        if (closeMatch && closeMatch[1][0] === inFence.char && closeMatch[1].length >= inFence.len) {
          inFence = null;
        }
        out += text.slice(i, lineSliceEnd);
        i = lineSliceEnd;
        atLineStart = true;
        prevLineWasBlank = false;
        inIndentedCode = false;
        continue;
      }

      if (/^[ \t]*$/.test(line)) {
        out += text.slice(i, lineSliceEnd);
        i = lineSliceEnd;
        atLineStart = true;
        prevLineWasBlank = true;
        inIndentedCode = false;
        continue;
      }

      if ((prevLineWasBlank || inIndentedCode) && /^(?: {4}|\t)/.test(line)) {
        out += text.slice(i, lineSliceEnd);
        i = lineSliceEnd;
        atLineStart = true;
        prevLineWasBlank = false;
        inIndentedCode = true;
        continue;
      }

      const openMatch = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (openMatch) {
        const fenceChar = openMatch[1][0] as '`' | '~';
        const info = openMatch[2];
        // CommonMark: backtick fence info string cannot contain backticks (avoid matching inline ```` ```code``` ````)
        if (fenceChar === '~' || !info.includes('`')) {
          inFence = { char: fenceChar, len: openMatch[1].length };
          out += text.slice(i, lineSliceEnd);
          i = lineSliceEnd;
          atLineStart = true;
          prevLineWasBlank = false;
          inIndentedCode = false;
          continue;
        }
      }
      prevLineWasBlank = false;
      inIndentedCode = false;
      atLineStart = false;
    }

    const ch = text[i];
    if (ch === '\n') {
      out += '\n';
      i++;
      atLineStart = true;
      continue;
    }

    if (ch === '\\' && i + 1 < text.length && text[i + 1] !== '\n' && text[i + 1] !== '\r') {
      out += ch + text[i + 1];
      i += 2;
      continue;
    }

    if (ch === '`') {
      let tickLen = 1;
      while (i + tickLen < text.length && text[i + tickLen] === '`') tickLen++;
      const closeTick = findClosingBackticks(text, i + tickLen, tickLen, text.length);
      if (closeTick !== -1 && !text.slice(i, closeTick).includes('\n\n')) {
        out += text.slice(i, closeTick + tickLen);
        i = closeTick + tickLen;
      } else if (options.streaming && !text.slice(i + tickLen).includes('\n\n')) {
        // Streaming mode: preserve unclosed inline backtick span verbatim to EOF to avoid flicker
        out += text.slice(i);
        i = text.length;
      } else {
        out += text.slice(i, i + tickLen);
        i += tickLen;
      }
      continue;
    }

    if (ch === '[' || (ch === '!' && text[i + 1] === '[')) {
      const parsed = tryParseMarkdownLink(text, i, options);
      if (parsed) {
        out += parsed.replacement;
        i = parsed.end;
        continue;
      }
    }

    if (ch === '<' && i + 1 < text.length && isAsciiLetter(text.charCodeAt(i + 1))) {
      const slice = text.slice(i + 1, i + 41);
      const autolinkSlashMatch = BARE_URI_PREFIX_RE.exec(slice);
      const autolinkColonMatch = !autolinkSlashMatch ? URI_SCHEME_RE.exec(slice) : null;
      const autolinkMatch =
        autolinkSlashMatch ??
        (autolinkColonMatch && NON_SLASH_AUTOLINK_SCHEMES.has(autolinkColonMatch[1].toLowerCase())
          ? autolinkColonMatch
          : null);
      if (autolinkMatch) {
        const scheme = autolinkMatch[1].toLowerCase();
        const bodyStart = i + 1 + autolinkMatch[0].length;
        let end = bodyStart;
        while (end < text.length && !/[\s<>]/.test(text[end])) end++;
        const isClosed = end < text.length && text[end] === '>' && end > bodyStart;
        const isStreamingOpen = end === text.length && Boolean(options.streaming);
        if (isClosed || isStreamingOpen) {
          const rawUri = text.slice(i + 1, end);
          if (!PUBLIC_LINK_SCHEMES.has(scheme)) {
            out += '「内部链接」';
            i = isClosed ? end + 1 : text.length;
            continue;
          }
          if (isNonPublicHttpUrl(rawUri)) {
            out += desensitizeNonPublicHttpUrl(rawUri) || '「内部链接」';
            i = isClosed ? end + 1 : text.length;
            continue;
          }
          if (isClosed) {
            out += text.slice(i, end + 1);
            i = end + 1;
            continue;
          }
        }
      }
    }

    if (isAsciiLetter(text.charCodeAt(i)) && (i === 0 || !SCHEME_CHAR_RE.test(text[i - 1]))) {
      const bareMatch = BARE_URI_PREFIX_RE.exec(text.slice(i, i + 40));
      if (bareMatch) {
        const scheme = bareMatch[1].toLowerCase();
        const prefixEnd = i + bareMatch[0].length;
        let end = prefixEnd;
        let parenDepth = 0;
        let bracketDepth = 0;
        while (end < text.length) {
          const cur = text[end];
          if (BARE_URI_STOP_CHAR_RE.test(cur)) break;
          if (cur === '(') {
            parenDepth++;
          } else if (cur === ')') {
            if (parenDepth === 0) break;
            parenDepth--;
          } else if (cur === '[') {
            bracketDepth++;
          } else if (cur === ']') {
            if (bracketDepth === 0) break;
            bracketDepth--;
          }
          end++;
        }

        let trimmedEnd = end;
        while (trimmedEnd > prefixEnd) {
          const lastChar = text[trimmedEnd - 1];
          if (lastChar && BARE_URI_TRAILING_PUNCT_RE.test(lastChar)) {
            trimmedEnd--;
            continue;
          }
          break;
        }

        if (scheme === 'file' && trimmedEnd === end && end > prefixEnd) {
          trimmedEnd = extendBareFileUriEnd(text, end, prefixEnd);
        }

        if (PUBLIC_LINK_SCHEMES.has(scheme)) {
          const publicEnd = trimmedEnd > prefixEnd ? trimmedEnd : prefixEnd;
          const rawUrl = text.slice(i, publicEnd);
          if (trimmedEnd > prefixEnd && isNonPublicHttpUrl(rawUrl)) {
            out += desensitizeNonPublicHttpUrl(rawUrl) || '「内部链接」';
            i = publicEnd;
            continue;
          }
          // Consume the entire public http(s):// URL atomically so query parameters like
          // `https://example.com/open?target=vscode://file/a` are never partially mangled.
          out += rawUrl;
          i = publicEnd;
          continue;
        }

        if (trimmedEnd > prefixEnd || options.streaming) {
          out += '「内部链接」';
          i = trimmedEnd;
          continue;
        }
        out += bareMatch[0];
        i = prefixEnd;
        continue;
      }
    }

    out += ch;
    i++;
  }

  return out;
}

/**
 * Formats QQ Open Platform SDK errors (including `ApiError` fields such as
 * `httpStatus`, `bizCode`, `bizMessage`, `code`, `path`, and `message`) for diagnostics.
 */
export function formatQQApiError(error: unknown): string {
  if (error === null || error === undefined) return 'unknown error';
  if (typeof error !== 'object') return String(error);

  const err = error as Record<string, unknown>;
  const parts: string[] = [];

  if (typeof err.httpStatus === 'number') {
    parts.push(`httpStatus=${err.httpStatus}`);
  }
  const bizCode = err.bizCode ?? err.err_code;
  if (typeof bizCode === 'number' || (typeof bizCode === 'string' && bizCode.trim())) {
    parts.push(`bizCode=${bizCode}`);
  }
  if (typeof err.bizMessage === 'string' && err.bizMessage.trim()) {
    parts.push(`bizMessage=${JSON.stringify(err.bizMessage.trim())}`);
  }
  if (
    (typeof err.code === 'number' || (typeof err.code === 'string' && err.code.trim())) &&
    err.code !== bizCode
  ) {
    parts.push(`code=${err.code}`);
  }
  if (typeof err.path === 'string' && err.path.trim()) {
    parts.push(`path=${err.path.trim()}`);
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof err.message === 'string'
        ? err.message
        : '';
  if (message.trim()) {
    parts.push(`message=${message.trim()}`);
  }

  if (parts.length > 0) return parts.join(' ');
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}
