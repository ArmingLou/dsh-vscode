// src/service/http-direct.ts — 直连 HTTP 请求（显式绕过系统/环境代理）
// 背景：RSCode 扩展宿主运行在 Bun 中，其全局 fetch 会读取 HTTP_PROXY/HTTPS_PROXY/ALL_PROXY
// 等环境变量；访问回环地址（127.0.0.1）时若代理环境存在而 NO_PROXY 缺失，代理会代替直连
// 返回自己的错误页（如 502），导致「端口空闲」被误判为「被其他程序占用」。
//
// node:http/https 的 request 在 Node 下不读取代理环境变量；Bun 则不同：
// - Bun 1.4.x：node:http 默认仍可能被代理 env 影响，但显式传入自定义 Agent（keepAlive:false）
//   可保证直连（本模块即如此）；
// - Bun 1.3.x：上述所有 http.request 形式仍可能被代理，只有裸 net.connect 才稳定直连
//   （该版本行为差异已记录为已知限制；交付目标 RSCode 内置 Bun 1.4.5 不受影响）。
// 纯模块：不依赖 vscode，可用 node:test 直接单测。

import http from 'node:http';
import https from 'node:https';
import type { IncomingMessage } from 'node:http';

/** 直连请求结果（只保留探测/令牌交换需要的字段） */
export interface DirectHttpResponse {
  /** HTTP 状态码（不会跟随重定向） */
  status: number;
  /** Location 响应头（缺省为 null） */
  location: string | null;
  /** 全部 Set-Cookie 值（按出现顺序） */
  setCookies: string[];
  /** 响应体文本（UTF-8；超过 maxBodyBytes 时被截断） */
  body: string;
  /** 响应体是否因超过 maxBodyBytes 被截断 */
  bodyTruncated: boolean;
}

export interface DirectHttpGetOptions {
  /** 额外请求头（如 cookie） */
  headers?: Record<string, string>;
  /** 总超时（含连接与响应读取），超时后请求被销毁并 reject */
  timeoutMs?: number;
  /** 响应体读取上限（字节），超出后截断并结束读取；缺省 1 MiB */
  maxBodyBytes?: number;
}

/** 响应体默认上限：探测/令牌交换只需要少量文本，避免恶意/异常服务把内存打满 */
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

/**
 * 把 URL/配置中的 host 归一化为 http.request 可用的 hostname：
 * WHATWG URL 对 IPv6 字面量返回 "[::1]"，而 http.request 的 hostname 不能带方括号
 * （Node/Bun 会按 "[::1]" 字面量解析导致 ENOTFOUND）。统一在此去掉方括号。
 */
export function normalizeRequestHostname(host: string): string {
  if (host.startsWith('[') && host.endsWith(']')) return host.slice(1, -1);
  return host;
}

// keepAlive:false 且每次显式传入，避免复用可能被任何全局 agent 配置影响的连接池。
const httpAgent = new http.Agent({ keepAlive: false });
const httpsAgent = new https.Agent({ keepAlive: false });

/** 从已结束的响应构建结果（body 由调用方累积） */
function buildResponse(res: IncomingMessage, chunks: Buffer[], truncated: boolean): DirectHttpResponse {
  const raw = res.headers['set-cookie'];
  const setCookies = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  const location = res.headers.location;
  return {
    status: res.statusCode ?? 0,
    location: typeof location === 'string' ? location : null,
    setCookies,
    body: Buffer.concat(chunks).toString('utf8'),
    bodyTruncated: truncated,
  };
}

/**
 * 以显式直连方式 GET 一个 URL，不跟随重定向、不经过任何代理。
 * 网络错误/超时以 reject 返回（调用方按「连接失败」处理）。
 *
 * 超时/关闭的兜底语义（Bun 1.3.x 的 req.destroy(err) 只触发 close 不触发 error，
 * 旧实现会导致 Promise 永不 settle）：
 * - timer 回调先 settle(reject) 再销毁请求；
 * - req 的 close 事件在未 settle 时直接 reject；
 * - 所有出口共享 settled 守卫，保证只 settle 一次。
 */
export function directHttpGet(url: string, opts: DirectHttpGetOptions = {}): Promise<DirectHttpResponse> {
  const timeoutMs = opts.timeoutMs ?? 3000;
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  return new Promise<DirectHttpResponse>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let req: http.ClientRequest | null = null;
    const finish = (err: Error | null, value?: DirectHttpResponse): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (err !== null) reject(err);
      else if (value !== undefined) resolve(value);
    };
    let target: URL;
    try {
      target = new URL(url);
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    const isHttps = target.protocol === 'https:';
    if (!isHttps && target.protocol !== 'http:') {
      reject(new Error(`unsupported protocol: ${target.protocol}`));
      return;
    }
    const mod = isHttps ? https : http;
    const port = target.port === '' ? (isHttps ? 443 : 80) : Number(target.port);
    req = mod.request(
      {
        protocol: target.protocol,
        hostname: normalizeRequestHostname(target.hostname),
        port,
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        headers: opts.headers ?? {},
        agent: isHttps ? httpsAgent : httpAgent,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (total + buf.length > maxBodyBytes) {
            chunks.push(buf.subarray(0, Math.max(0, maxBodyBytes - total)));
            finish(null, buildResponse(res, chunks, true));
            res.destroy();
            req?.destroy();
            return;
          }
          total += buf.length;
          chunks.push(buf);
        });
        res.on('error', (err: Error) => finish(err instanceof Error ? err : new Error(String(err))));
        res.on('end', () => finish(null, buildResponse(res, chunks, false)));
      },
    );
    req.on('error', (err: Error) => finish(err instanceof Error ? err : new Error(String(err))));
    // Bun 1.3.x 下 destroy(err) 可能只触发 close：未 settle 时以「连接提前关闭」reject，
    // 保证调用方在超时/中断场景下一定会返回，不会永久挂起。
    req.on('close', () => finish(new Error('direct http request closed before completion')));
    timer = setTimeout(() => {
      finish(new Error(`direct http timeout after ${String(timeoutMs)}ms`));
      req?.destroy();
    }, timeoutMs);
    timer.unref?.();
    req.end();
  });
}
