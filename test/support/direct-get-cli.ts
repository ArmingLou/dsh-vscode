// test/support/direct-get-cli.ts — 子进程直连测试入口
// 由 http-direct.test.ts 用 child_process.spawn 启动，用于在「启动前注入代理 env」
// 的真实子进程环境中验证 directHttpGet 仍能直连（进程内改 env 在部分运行时会假通过）。
import { directHttpGet } from '../../src/service/http-direct';

const url = process.argv[2];
if (url === undefined) {
  process.stdout.write(JSON.stringify({ error: 'missing url' }));
  process.exitCode = 2;
} else {
  directHttpGet(url, { timeoutMs: 5000 })
    .then((res) => {
      process.stdout.write(JSON.stringify({ status: res.status, body: res.body, bodyTruncated: res.bodyTruncated }));
    })
    .catch((err: unknown) => {
      process.stdout.write(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      process.exitCode = 1;
    });
}
