// src/service/users-leases.ts — 共享文件租约式使用者登记（跨窗口、不依赖 globalState / process.pid）
// 目录形如 <dshHome>/data/dsh-vscode/users/，每个窗口只写自己的 <selfId>.json：
// 登记/心跳 = 原子替换自己的文件；计数 = 扫描目录并剔除过期（心跳 TTL）与损坏项。
// 不做跨文件的 read-modify-write，因此多窗口真实并发（同/不同 pid）也不会互相覆盖。
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { UsersLease, UsersLeaseStore } from './manager';

/** 默认心跳 TTL（毫秒）：心跳 12s，留 3 个周期余量覆盖休眠/卡顿，崩溃残留最多约 45-60s 自愈 */
export const DEFAULT_LEASE_TTL_MS = 60000;

export interface FileUsersLeaseStoreOptions {
  /** 租约目录（扩展按 DSH_HOME 解析：<dshHome>/data/dsh-vscode/users） */
  dir: string;
  /** 心跳 TTL（毫秒，默认 60s；单测注入短值） */
  ttlMs?: number;
  /** 时钟（毫秒；单测注入控制过期） */
  now?: () => number;
}

interface LeaseFileShape {
  id?: unknown;
  pid?: unknown;
  startedAt?: unknown;
  heartbeatAt?: unknown;
  authority?: unknown;
}

/** 校验并归一化租约文件内容；无法识别返回 null（视为损坏项） */
function parseLease(raw: string): UsersLease | null {
  let value: LeaseFileShape;
  try {
    value = JSON.parse(raw) as LeaseFileShape;
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object') return null;
  if (typeof value.id !== 'string' || value.id.length === 0) return null;
  if (typeof value.pid !== 'number' || !Number.isFinite(value.pid)) return null;
  if (typeof value.heartbeatAt !== 'number' || !Number.isFinite(value.heartbeatAt)) return null;
  const startedAt = typeof value.startedAt === 'number' && Number.isFinite(value.startedAt)
    ? value.startedAt
    : value.heartbeatAt;
  const authority = typeof value.authority === 'string' && value.authority.length > 0
    ? value.authority
    : undefined;
  return { id: value.id, pid: value.pid, startedAt, heartbeatAt: value.heartbeatAt, authority };
}

/** 是否 ENOENT（目录/文件不存在） */
function isNotFound(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOENT';
}

export class FileUsersLeaseStore implements UsersLeaseStore {
  private readonly dir: string;
  private readonly ttlMs: number;
  private readonly clock: () => number;

  constructor(opts: FileUsersLeaseStoreOptions) {
    this.dir = opts.dir;
    this.ttlMs = opts.ttlMs ?? DEFAULT_LEASE_TTL_MS;
    this.clock = opts.now ?? Date.now;
  }

  private fileFor(id: string): string {
    return join(this.dir, `${id}.json`);
  }

  /** 扫描租约目录：目录不存在视为空；目录/文件读取失败抛错（manager 转 null 保守处理） */
  async list(): Promise<UsersLease[] | null> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (err) {
      if (isNotFound(err)) return [];
      throw err;
    }
    const now = this.clock();
    const result: UsersLease[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const path = join(this.dir, name);
      let raw: string;
      try {
        raw = await readFile(path, 'utf8');
      } catch (err) {
        if (isNotFound(err)) continue; // 扫描后被并发删除：跳过
        throw err; // 其他读取失败 → 交由调用方按「不确定」保守处理
      }
      const lease = parseLease(raw);
      if (lease === null) {
        // 损坏项：剔除（best effort 删除，失败不影响本轮计数）
        void unlink(path).catch(() => { /* 忽略 */ });
        continue;
      }
      if (now - lease.heartbeatAt > this.ttlMs) {
        // 过期（崩溃/强杀残留）：剔除并 best effort 清理
        void unlink(path).catch(() => { /* 忽略 */ });
        continue;
      }
      result.push(lease);
    }
    return result;
  }

  /** 写入/刷新自己的租约：先写临时文件再 rename，避免其他窗口读到半截 JSON */
  async write(lease: UsersLease): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const path = this.fileFor(lease.id);
    const tmp = join(this.dir, `.${lease.id}.${process.pid}.${randomUUID()}.tmp`);
    await writeFile(tmp, JSON.stringify(lease), 'utf8');
    await rename(tmp, path);
  }

  /** 删除自己的租约（不存在则忽略；目录不存在也忽略） */
  async remove(id: string): Promise<void> {
    try {
      await unlink(this.fileFor(id));
    } catch (err) {
      if (isNotFound(err)) return;
      throw err;
    }
  }
}
