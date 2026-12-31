// src/service/cookie-store.ts — 会话 Cookie 存储的按 key 串行化封装（防止异步保存乱序覆盖）
import type { SessionCookieStore } from './manager';

/**
 * 为任意 SessionCookieStore 增加「按 key 串行 + 代次序号」语义：
 * - 同一 host:port 的 save/clear 严格按调用顺序依次执行（后一次等待前一次 settle）；
 * - 每次 save/clear 都会递增该 key 的代次；排队中的旧操作在真正执行前发现已被更新
 *   代次取代时直接跳过，避免旧 save 晚返回覆盖新 cookie；
 * - 已经开始执行的旧 save 若晚于新操作返回，新操作会排在它之后执行，最终存储仍为新值。
 * load 不排队（只读当前已落盘值），保持与既有行为一致。
 */
export function createSerializedSessionCookieStore(inner: SessionCookieStore): SessionCookieStore {
  interface KeyState {
    tail: Promise<void>;
    gen: number;
  }
  const states = new Map<string, KeyState>();
  const keyOf = (host: string, port: number): string => `${host}:${port}`;
  const getState = (key: string): KeyState => {
    let state = states.get(key);
    if (!state) {
      state = { tail: Promise.resolve(), gen: 0 };
      states.set(key, state);
    }
    return state;
  };
  const enqueue = (
    host: string,
    port: number,
    mutate: () => void | Promise<void>,
  ): Promise<void> => {
    const key = keyOf(host, port);
    const state = getState(key);
    const gen = ++state.gen;
    const run = async (): Promise<void> => {
      if (gen !== state.gen) return; // 尚未开始即已被更新的保存/清除取代：跳过旧写入
      await mutate();
    };
    const next = state.tail.then(run, run);
    // 队列自身吞掉异常以保持后续串行继续执行；调用方仍通过 next 感知本次失败
    state.tail = next.then(() => undefined, () => undefined);
    return next;
  };
  return {
    load: (host, port) => inner.load(host, port),
    save: (host, port, cookie) => enqueue(host, port, () => inner.save(host, port, cookie)),
    clear: (host, port) => enqueue(host, port, () => inner.clear(host, port)),
  };
}
