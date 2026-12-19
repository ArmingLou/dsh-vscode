// src/service/ws-frame.ts — 最小 WebSocket 帧编解码（RFC 6455）
// 仅实现隧道所需子集：文本/二进制/分片/继续、ping/pong、close。
// 客户端→服务端方向必须掩码（mask=true），服务端→客户端方向不得掩码。
// 纯函数/纯类，不依赖网络，便于单测。

import { randomBytes } from 'node:crypto';

/** 已解析的单个 WebSocket 帧 */
export interface WsFrame {
  /** FIN 位：是否为分片消息的最后一帧 */
  fin: boolean;
  /** 操作码：0=continuation, 1=text, 2=binary, 8=close, 9=ping, 10=pong */
  opcode: number;
  /** 去掩码后的负载 */
  payload: Buffer;
  /** 原始帧是否带掩码 */
  masked: boolean;
}

export const WS_OPCODE_CONTINUATION = 0x0;
export const WS_OPCODE_TEXT = 0x1;
export const WS_OPCODE_BINARY = 0x2;
export const WS_OPCODE_CLOSE = 0x8;
export const WS_OPCODE_PING = 0x9;
export const WS_OPCODE_PONG = 0xa;

/** 单帧负载上限（防御异常长度导致内存膨胀） */
export const WS_MAX_FRAME_BYTES = 8 * 1024 * 1024;

/** 编码一帧；默认 FIN=1、mask=true（客户端方向） */
export function encodeWsFrame(
  opcode: number,
  payload: Buffer,
  options: { fin?: boolean; mask?: boolean } = {},
): Buffer {
  const fin = options.fin ?? true;
  const mask = options.mask ?? true;
  const len = payload.length;
  const maskLen = mask ? 4 : 0;
  let extendedLen = 0;
  if (len >= 126 && len < 65536) {
    extendedLen = 2;
  } else if (len >= 65536) {
    extendedLen = 8;
  }
  const headerLen = 2 + extendedLen;
  const buf = Buffer.alloc(headerLen + maskLen + len);
  buf[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
  const maskBit = mask ? 0x80 : 0;
  let off = 2;
  if (len < 126) {
    buf[1] = maskBit | len;
  } else if (extendedLen === 2) {
    buf[1] = maskBit | 126;
    buf.writeUInt16BE(len, 2);
    off = 4;
  } else {
    buf[1] = maskBit | 127;
    buf.writeBigUInt64BE(BigInt(len), 2);
    off = 10;
  }
  if (mask) {
    const maskKey = randomBytes(4);
    maskKey.copy(buf, off);
    const dataOff = off + 4;
    for (let i = 0; i < len; i++) {
      buf[dataOff + i] = payload[i] ^ maskKey[i % 4];
    }
  } else {
    payload.copy(buf, off);
  }
  return buf;
}

/**
 * 增量帧解析器：push 任意分块，返回本次解析出的完整帧。
 * 校验：RSV 位必须为 0；控制帧必须 FIN=1 且负载 <=125；close 负载长度不得为 1。
 * 违规时抛错（调用方按协议错误关闭连接）。
 */
export class WsFrameParser {
  private buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): WsFrame[] {
    if (chunk.length > 0) {
      this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    }
    const frames: WsFrame[] = [];
    for (;;) {
      const b = this.buf;
      if (b.length < 2) break;
      if ((b[0] & 0x70) !== 0) throw new Error('ws frame with RSV bits set');
      const fin = (b[0] & 0x80) !== 0;
      const opcode = b[0] & 0x0f;
      const isControl = (opcode & 0x08) !== 0;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (b.length < 4) break;
        len = b.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (b.length < 10) break;
        const big = b.readBigUInt64BE(2);
        if (big > BigInt(WS_MAX_FRAME_BYTES)) {
          throw new Error(`ws frame too large: ${String(big)}`);
        }
        len = Number(big);
        off = 10;
      }
      if (len > WS_MAX_FRAME_BYTES) throw new Error(`ws frame too large: ${String(len)}`);
      if (isControl) {
        if (!fin) throw new Error('fragmented control frame');
        if (len > 125) throw new Error('control frame payload > 125');
        if (opcode === WS_OPCODE_CLOSE && len === 1) throw new Error('close frame payload length 1');
      }
      const maskLen = masked ? 4 : 0;
      if (b.length < off + maskLen + len) break;
      const raw = b.subarray(off + maskLen, off + maskLen + len);
      let payload: Buffer;
      if (masked) {
        const mask = b.subarray(off, off + 4);
        payload = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) payload[i] = raw[i] ^ mask[i % 4];
      } else {
        payload = Buffer.from(raw);
      }
      this.buf = b.subarray(off + maskLen + len);
      frames.push({ fin, opcode, payload, masked });
      if (this.buf.length === 0) break;
    }
    return frames;
  }
}

/** close 帧负载：可选 2 字节状态码 + UTF-8 原因 */
export function encodeClosePayload(code?: number, reason?: string): Buffer {
  if (code === undefined) return Buffer.alloc(0);
  const reasonBuf = Buffer.from(reason ?? '', 'utf8');
  const payload = Buffer.alloc(2 + reasonBuf.length);
  payload.writeUInt16BE(code & 0xffff, 0);
  reasonBuf.copy(payload, 2);
  return payload;
}

/** 解析 close 帧负载为状态码与原因 */
export function decodeClosePayload(payload: Buffer): { code: number; reason: string } {
  if (payload.length < 2) return { code: 1005, reason: '' };
  const code = payload.readUInt16BE(0);
  const reason = payload.subarray(2).toString('utf8');
  return { code, reason };
}
