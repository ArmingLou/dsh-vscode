// src/service/ws-shim.ts — 注入到 DSH 页面的 WebSocket shim（document-start 执行）
//
// 默认（auto）仅在“http 页面 + WebKit 非 Chromium”（RSCode/macOS WKWebView、Linux WebKitGTK）时生效，
// 把同源 ws:// 连接替换为走代理的 HTTP 隧道（/__dsh_vscode/ws/*），绕开 WebKit 对
// 混合内容 ws://127.0.0.1 的原生拦截。普通 Chromium/Electron/Edge 继续使用原生 WebSocket。
// 用户可通过 dsh.wsTransport（native/tunnel）严格覆盖上述自动判断，详见下方模式说明。
//
// 关键并发语义（与 ws-tunnel.ts 配合）：
//   - send() 用实例内 Promise 链串行化，保证 DSH 并发 send 的到达顺序；
//   - close() 排在已排队 send 之后，并对同一 path 登记 close 屏障，
//     新 WebSocket 的 open 会等待旧 close 请求完成（或超时）后再发起；
//   - 页面 pagehide/beforeunload 用 navigator.sendBeacon 关闭会话，避免 DSH 单 peer 单 mux 残留 409；
//   - 所有 fetch 都带超时（AbortController），open/close 超时不会永久挂起；
//   - 上游正常 close(1000/1001/1005) 不触发 error，wasClean=true。
//
// 传输选择（对应配置项 dsh.wsTransport）：
//   auto   — 保持历史行为：仅 WebKit 非 Chromium 自动走隧道，其余原生 ws；
//   native — 强制原生 WebSocket，完全不替换（即使 WebKit 下会被混合内容拦截，由用户负责）；
//   tunnel — 强制隧道，即使 Chromium/Electron 也走 /__dsh_vscode/ws/*。
// 代理在页面 <head> 最前面注入 window.__DSH_WS_TRANSPORT__，本脚本据此决策。
// 调试：页面 URL 加 ?dsh_native_ws=1 仍可强制原生（优先级最高，覆盖任何配置），便于对比。
// 生成的是普通 ES5 风格脚本（无模板字符串/无箭头函数），兼容旧 WebKit。

/** WebSocket 传输模式（dsh.wsTransport） */
export type WsTransport = 'auto' | 'native' | 'tunnel';

/** 判断任意值是否为合法的传输模式 */
export function isWsTransport(value: unknown): value is WsTransport {
  return value === 'auto' || value === 'native' || value === 'tunnel';
}

export const WS_SHIM_JS = String.raw`(function () {
  try {
    var loc = window.location;
    var nativeWS = window.WebSocket;
    if (!nativeWS) return;
    if (loc.protocol !== 'http:') return;
    var search = loc.search || '';
    // URL 调试参数优先级最高：显式要求原生时直接放弃注入。
    if (search.indexOf('dsh_native_ws=1') >= 0) return;
    // 读取代理注入的模式标记；缺失/非法时回落 auto（保持旧行为）。
    var transport = 'auto';
    try {
      var configured = window.__DSH_WS_TRANSPORT__;
      if (configured === 'native' || configured === 'tunnel' || configured === 'auto') transport = configured;
    } catch (e0) { transport = 'auto'; }
    // native：强制原生 WebSocket，不替换 window.WebSocket（WebKit 下可能被拦截，由用户承担）。
    if (transport === 'native') return;
    // tunnel：无条件注入隧道；auto：仅 WebKit 非 Chromium。
    if (transport !== 'tunnel') {
      var ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
      var isWebKit = ua.indexOf('AppleWebKit/') >= 0;
      var isChromium = ua.indexOf('Chrome/') >= 0 || ua.indexOf('Chromium/') >= 0 ||
        ua.indexOf('Edg/') >= 0 || ua.indexOf('Electron/') >= 0;
      if (!isWebKit || isChromium) return;
    }

    var BASE = loc.origin + '/__dsh_vscode/ws';
    var OPEN_TIMEOUT = 8000;
    var CLOSE_TIMEOUT = 2500;
    var SEND_TIMEOUT = 10000;
    var RECV_TIMEOUT = 60000;

    // 同一 path 的 close 屏障：DSH close(4000) 后立即 new WebSocket 时，新 open 等旧 close 完成
    var pendingCloseByPath = {};
    // 活跃会话（页面卸载时统一 sendBeacon 关闭）
    var activeSessions = [];

    function fetchJson(url, init, timeoutMs) {
      var controller = null;
      var timer = null;
      if (typeof AbortController === 'function') {
        try {
          controller = new AbortController();
          init = init || {};
          init.signal = controller.signal;
        } catch (e) { controller = null; }
      }
      if (controller !== null) {
        timer = setTimeout(function () {
          try { controller.abort(); } catch (e) { /* ignore */ }
        }, timeoutMs);
        // Node/Bun 测试环境下不阻止进程退出（浏览器中 setTimeout 返回数字，无 unref）
        if (timer && typeof timer.unref === 'function') timer.unref();
      }
      return fetch(url, init).then(function (r) {
        if (timer !== null) { clearTimeout(timer); timer = null; }
        if (!r || !r.ok) {
          var err = new Error('http ' + (r ? r.status : '?'));
          err.status = r ? r.status : 0;
          throw err;
        }
        return r.json().then(null, function () {
          var err2 = new Error('invalid json response');
          err2.status = r.status;
          throw err2;
        });
      }, function (e) {
        if (timer !== null) { clearTimeout(timer); timer = null; }
        throw e;
      });
    }

    function postJson(url, payload, timeoutMs) {
      return fetchJson(url, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload || {})
      }, timeoutMs);
    }

    function makeEvent(type, props) {
      var ev = null;
      try {
        if (type === 'message' && typeof MessageEvent === 'function') {
          ev = new MessageEvent('message', { data: props.data });
        } else if (type === 'close' && typeof CloseEvent === 'function') {
          ev = new CloseEvent('close', { code: props.code, reason: props.reason, wasClean: props.wasClean });
        }
      } catch (e) { ev = null; }
      if (!ev) {
        try { ev = new Event(type); } catch (e2) { ev = { type: type }; }
      }
      if (props) {
        for (var k in props) {
          if (Object.prototype.hasOwnProperty.call(props, k)) {
            try { ev[k] = props[k]; } catch (e3) { /* 只读属性忽略 */ }
          }
        }
      }
      return ev;
    }

    function emit(target, type, props) {
      var ev = makeEvent(type, props);
      var handler = target['on' + type];
      if (typeof handler === 'function') {
        try { handler.call(target, ev); } catch (e) { setTimeout(function () { throw e; }, 0); }
      }
      var list = target.__listeners[type];
      if (list) {
        var copy = list.slice();
        for (var i = 0; i < copy.length; i++) {
          try { copy[i].call(target, ev); } catch (e2) { /* 单个监听器异常不影响其它 */ }
        }
      }
    }

    function removeActive(session) {
      for (var i = activeSessions.length - 1; i >= 0; i--) {
        if (activeSessions[i] === session) activeSessions.splice(i, 1);
      }
    }

    function flushAllSessions() {
      var list = activeSessions.slice();
      activeSessions.length = 0;
      for (var i = 0; i < list.length; i++) {
        var s = list[i];
        if (!s || !s.__id || s.__closed) continue;
        var url = BASE + '/close?id=' + encodeURIComponent(s.__id);
        var body = JSON.stringify({ code: 1000, reason: 'pagehide' });
        var sent = false;
        try {
          if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function' &&
              typeof Blob === 'function') {
            sent = navigator.sendBeacon(url, new Blob([body], { type: 'application/json' }));
          }
        } catch (e) { sent = false; }
        if (!sent) {
          try {
            fetch(url, {
              method: 'POST',
              keepalive: true,
              headers: { 'content-type': 'application/json' },
              body: body
            });
          } catch (e2) { /* 页面卸载中尽力而为 */ }
        }
      }
    }

    window.addEventListener('pagehide', flushAllSessions);
    window.addEventListener('beforeunload', flushAllSessions);

    function TunnelWebSocket(url, protocols) {
      this.url = String(url);
      this.readyState = 0;
      this.protocol = Array.isArray(protocols) ? (protocols[0] || '') : (protocols ? String(protocols) : '');
      this.extensions = '';
      this.bufferedAmount = 0;
      this.binaryType = 'blob';
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      this.__listeners = {};
      this.__id = null;
      this.__closed = false;
      this.__closing = false;
      this.__path = null;
      this.__sendChain = Promise.resolve();

      var self = this;
      var target;
      try {
        target = new URL(this.url, loc.href);
      } catch (e) {
        return new nativeWS(url, protocols);
      }
      if ((target.protocol !== 'ws:' && target.protocol !== 'wss:') || target.host !== loc.host) {
        return new nativeWS(url, protocols);
      }
      var path = target.pathname + target.search;
      this.__path = path;

      var barrier = pendingCloseByPath[path] || Promise.resolve();
      barrier.then(function () {
        if (self.__closed) return null;
        return postJson(BASE + '/open', { path: path, protocols: protocols || null }, OPEN_TIMEOUT);
      }).then(function (info) {
        if (self.__closed) {
          // 打开期间用户已 close：拿到 id 后补发 close，避免服务端留下会话
          if (info && typeof info.id === 'string') {
            postJson(BASE + '/close?id=' + encodeURIComponent(info.id), { code: 1000 }, CLOSE_TIMEOUT).catch(function () {});
          }
          return;
        }
        if (!info || typeof info.id !== 'string' || !info.id) throw new Error('tunnel open rejected');
        self.__id = info.id;
        activeSessions.push(self);
        if (typeof info.protocol === 'string' && info.protocol) self.protocol = info.protocol;
        if (self.__closing) {
          self.__requestClose(1000, '', true);
          return;
        }
        self.readyState = 1;
        emit(self, 'open', {});
        self.__poll();
      }).catch(function (err) {
        if (self.__closed) return;
        self.__abort(1006, 'tunnel open failed' + (err && err.message ? ': ' + err.message : ''));
      });
    }

    TunnelWebSocket.prototype.__poll = function () {
      var self = this;
      if (self.readyState !== 1 || self.__closed || self.__closing || self.__id === null) return;
      fetchJson(BASE + '/recv?id=' + encodeURIComponent(self.__id), { cache: 'no-store' }, RECV_TIMEOUT).then(function (batch) {
        if (self.__closed || self.__closing) return;
        if (!batch || typeof batch !== 'object') {
          self.__abort(1006, 'tunnel recv invalid response');
          return;
        }
        var messages = Array.isArray(batch.messages) ? batch.messages : [];
        for (var i = 0; i < messages.length; i++) {
          if (typeof messages[i] === 'string') emit(self, 'message', { data: messages[i] });
        }
        if (batch.closed) {
          self.__remoteClose(
            batch.clean === true,
            typeof batch.code === 'number' ? batch.code : 1006,
            batch.reason || ''
          );
          return;
        }
        if (self.readyState === 1 && !self.__closing) self.__poll();
      }).catch(function (err) {
        if (self.__closed || self.__closing) return;
        // 客户端长轮询超时（服务端 <=20s 返回）：重试轮询；真实网络/HTTP 错误则关闭
        if (err && err.name === 'AbortError') {
          setTimeout(function () {
            if (!self.__closed && !self.__closing) self.__poll();
          }, 50);
          return;
        }
        self.__abort(1006, 'tunnel recv failed' + (err && err.message ? ': ' + err.message : ''));
      });
    };

    TunnelWebSocket.prototype.send = function (data) {
      if (this.readyState === 0) {
        throw new Error('Failed to execute send on WebSocket: Still in CONNECTING state.');
      }
      if (this.readyState !== 1 || this.__closed || this.__closing) return;
      if (typeof data !== 'string') {
        // 隧道只承载文本帧（DSH mux 为 JSON）；明确抛错而不是 String(data) 成 "[object ...]"
        throw new TypeError('WebSocket shim: only string frames are supported');
      }
      var id = this.__id;
      var text = data;
      var self = this;
      this.bufferedAmount += text.length;
      var job = function () {
        // 已进入 CLOSING 但尚未 CLOSED 时，已排队的 send 仍需按序发出（close 排在其后）
        if (self.__closed || id === null) {
          self.bufferedAmount = Math.max(0, self.bufferedAmount - text.length);
          return;
        }
        return postJson(BASE + '/send?id=' + encodeURIComponent(id), { data: text }, SEND_TIMEOUT).then(function () {
          self.bufferedAmount = Math.max(0, self.bufferedAmount - text.length);
        }, function (err) {
          self.bufferedAmount = Math.max(0, self.bufferedAmount - text.length);
          if (self.__closed || self.__closing) return;
          self.__abort(1006, 'tunnel send failed' + (err && err.message ? ': ' + err.message : ''));
        });
      };
      this.__sendChain = this.__sendChain.then(job, job);
    };

    TunnelWebSocket.prototype.close = function (code, reason) {
      if (this.readyState === 2 || this.readyState === 3 || this.__closed) return;
      var c = (typeof code === 'number' && code >= 1000 && code <= 4999) ? code : 1000;
      var r = reason ? String(reason) : '';
      this.__closing = true;
      this.readyState = 2;
      this.__requestClose(c, r, true);
    };

    TunnelWebSocket.prototype.__requestClose = function (code, reason, clean) {
      var self = this;
      var id = this.__id;
      var path = this.__path;
      if (id === null) {
        // 还没拿到服务端会话：异步关闭（与原生 close 事件异步派发一致，避免重入）；
        // open 稍后返回时会补发 close
        setTimeout(function () {
          self.__finish(code, reason, !!clean);
        }, 0);
        return Promise.resolve();
      }
      // close 必须排在已排队 send 之后，避免 close 帧先于数据帧到达上游
      var barrier = this.__sendChain.catch(function () {}).then(function () {
        return postJson(BASE + '/close?id=' + encodeURIComponent(id), { code: code, reason: reason }, CLOSE_TIMEOUT);
      }).catch(function () {}).then(function () {
        self.__finish(code, reason, !!clean);
      });
      if (path !== null && !pendingCloseByPath[path]) pendingCloseByPath[path] = barrier;
      var registered = path !== null ? pendingCloseByPath[path] : null;
      barrier.then(function () {
        if (path !== null && registered !== null && pendingCloseByPath[path] === registered) {
          delete pendingCloseByPath[path];
        }
      });
      return barrier;
    };

    TunnelWebSocket.prototype.__remoteClose = function (clean, code, reason) {
      if (this.__closed) return;
      // 收到上游 close 帧（任何应用码，如 4000）一律按 clean close 处理，不触发 error
      if (clean === true || this.__closing) {
        this.__finish(code, reason, true);
        return;
      }
      // 未收到 close 帧的传输层异常
      this.__abort(code, reason);
    };

    TunnelWebSocket.prototype.__abort = function (code, reason) {
      if (this.__closed) return;
      if (this.__closing) {
        // 用户已主动 close：仍按 clean close 结束，不再发 error
        this.__finish(1000, '', true);
        return;
      }
      emit(this, 'error', { message: reason || 'websocket error' });
      this.__finish(code, reason, false);
    };

    TunnelWebSocket.prototype.__finish = function (code, reason, clean) {
      if (this.__closed) return;
      this.__closed = true;
      this.readyState = 3;
      this.__id = null;
      removeActive(this);
      emit(this, 'close', { code: code, reason: reason || '', wasClean: !!clean });
    };

    TunnelWebSocket.prototype.addEventListener = function (type, fn) {
      if (typeof fn !== 'function') return;
      var list = this.__listeners[type] || (this.__listeners[type] = []);
      if (list.indexOf(fn) < 0) list.push(fn);
    };

    TunnelWebSocket.prototype.removeEventListener = function (type, fn) {
      var list = this.__listeners[type];
      if (!list) return;
      var i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    };

    TunnelWebSocket.CONNECTING = 0;
    TunnelWebSocket.OPEN = 1;
    TunnelWebSocket.CLOSING = 2;
    TunnelWebSocket.CLOSED = 3;
    TunnelWebSocket.prototype.CONNECTING = 0;
    TunnelWebSocket.prototype.OPEN = 1;
    TunnelWebSocket.prototype.CLOSING = 2;
    TunnelWebSocket.prototype.CLOSED = 3;

    window.WebSocket = TunnelWebSocket;
  } catch (e) { /* 任何异常都不影响 DSH 页面正常加载 */ }
})();`;
