// test/cookie-store.test.ts — 会话 Cookie 存储按 key 串行化/代次防护的单元测试
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSerializedSessionCookieStore } from '../src/service/cookie-store';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test('cookie store：旧 save 慢返回不覆盖新 cookie，最终存储为新值', async () => {
  const store = new Map<string, string>();
  const gate = deferred();
  let slowStarted = false;
  const events: string[] = [];
  const wrapped = createSerializedSessionCookieStore({
    load: (host, port) => store.get(`${host}:${port}`) ?? null,
    save: async (host, port, cookie) => {
      events.push(`save-start:${cookie}`);
      if (cookie === 'dsh-auth-old=1') {
        slowStarted = true;
        await gate.promise; // 模拟 globalState.update 异步慢返回：落盘发生在 resolve 之后
      }
      store.set(`${host}:${port}`, cookie);
      events.push(`save-end:${cookie}`);
    },
    clear: async (host, port) => {
      events.push('clear');
      store.delete(`${host}:${port}`);
    },
  });

  const pOld = wrapped.save('127.0.0.1', 3080, 'dsh-auth-old=1');
  while (!slowStarted) await delay(1);
  const pNew = wrapped.save('127.0.0.1', 3080, 'dsh-auth-new=2');
  await delay(5);
  // 新 save 必须等待旧 save settle，不能先落盘再被旧 save 覆盖
  assert.equal(store.get('127.0.0.1:3080'), undefined, '旧 save 未返回前新 save 不得提前执行');
  assert.deepEqual(events, ['save-start:dsh-auth-old=1']);
  gate.resolve();
  await Promise.all([pOld, pNew]);
  assert.equal(store.get('127.0.0.1:3080'), 'dsh-auth-new=2', '最终存储应为新 cookie');
  assert.deepEqual(events, [
    'save-start:dsh-auth-old=1',
    'save-end:dsh-auth-old=1',
    'save-start:dsh-auth-new=2',
    'save-end:dsh-auth-new=2',
  ]);
});

test('cookie store：排队中的旧 save 被更新 save 取代时直接跳过', async () => {
  const store = new Map<string, string>();
  const gate = deferred();
  let firstStarted = false;
  const saved: string[] = [];
  const wrapped = createSerializedSessionCookieStore({
    load: (host, port) => store.get(`${host}:${port}`) ?? null,
    save: async (host, port, cookie) => {
      saved.push(cookie);
      if (cookie === 'v0') {
        firstStarted = true;
        await gate.promise;
      }
      store.set(`${host}:${port}`, cookie);
    },
    clear: async (host, port) => { store.delete(`${host}:${port}`); },
  });

  const p0 = wrapped.save('127.0.0.1', 3080, 'v0');
  while (!firstStarted) await delay(1);
  const p1 = wrapped.save('127.0.0.1', 3080, 'v1'); // 排队期间即被 v2 取代
  const p2 = wrapped.save('127.0.0.1', 3080, 'v2');
  gate.resolve();
  await Promise.all([p0, p1, p2]);
  assert.deepEqual(saved, ['v0', 'v2'], '被取代的 v1 应跳过，只落最新值');
  assert.equal(store.get('127.0.0.1:3080'), 'v2');
});

test('cookie store：clear 排在在飞 save 之后并 fence 旧 save', async () => {
  const store = new Map<string, string>();
  const gate = deferred();
  let slowStarted = false;
  const events: string[] = [];
  const wrapped = createSerializedSessionCookieStore({
    load: (host, port) => store.get(`${host}:${port}`) ?? null,
    save: async (host, port, cookie) => {
      events.push('save-start');
      slowStarted = true;
      await gate.promise;
      store.set(`${host}:${port}`, cookie);
      events.push('save-end');
    },
    clear: async (host, port) => {
      events.push('clear-start');
      store.delete(`${host}:${port}`);
      events.push('clear-end');
    },
  });

  const pSave = wrapped.save('127.0.0.1', 3080, 'dsh-auth-old=1');
  while (!slowStarted) await delay(1);
  const pClear = wrapped.clear('127.0.0.1', 3080);
  await delay(5);
  assert.deepEqual(events, ['save-start'], 'clear 必须等待在飞 save settle 后才能执行');
  gate.resolve();
  await Promise.all([pSave, pClear]);
  assert.equal(store.has('127.0.0.1:3080'), false, 'fence 后最终应已清除');
  assert.deepEqual(events, ['save-start', 'save-end', 'clear-start', 'clear-end']);
});

test('cookie store：按 key 隔离，不同 authority 互不阻塞', async () => {
  const store = new Map<string, string>();
  const gate = deferred();
  let slowStarted = false;
  const wrapped = createSerializedSessionCookieStore({
    load: (host, port) => store.get(`${host}:${port}`) ?? null,
    save: async (host, port, cookie) => {
      if (port === 3080) {
        slowStarted = true;
        await gate.promise;
      }
      store.set(`${host}:${port}`, cookie);
    },
    clear: async (host, port) => { store.delete(`${host}:${port}`); },
  });
  const pSlow = wrapped.save('127.0.0.1', 3080, 'a=1');
  while (!slowStarted) await delay(1);
  await wrapped.save('127.0.0.1', 3081, 'b=2'); // 另一 authority 不需等待
  assert.equal(store.get('127.0.0.1:3081'), 'b=2');
  gate.resolve();
  await pSlow;
  assert.equal(store.get('127.0.0.1:3080'), 'a=1');
});
