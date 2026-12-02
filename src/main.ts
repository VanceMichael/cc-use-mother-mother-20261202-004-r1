import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { accessFile, accessFrom } from './http/access.js';
import { httpServer } from './http/server.js';
import { Store } from './storage/database.js';

function launch(): void {
  const { values } = parseArgs({
    options: {
      db: { type: 'string' },
      access: { type: 'string' },
      host: { type: 'string' },
      port: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log('用法 npm start -- --db freight.sqlite --access access.json --host 127.0.0.1 --port 8080');
    return;
  }
  const portText = values.port ?? process.env.PORT ?? '8080';
  const port = Number(portText);
  if (!/^\d+$/.test(portText) || port < 0 || port > 65535) throw new Error('端口应为 0 至 65535 的整数');
  const host = values.host ?? '127.0.0.1';
  const accessPath = values.access ?? 'access.json';
  const localDemo = process.env.NODE_ENV !== 'production' && values.access === undefined
    && values.db === undefined && values.host === undefined && !existsSync(accessPath);
  const access = localDemo
    ? accessFrom([{ id: 'local-demo', role: 'dispatcher',
      secretDigest: createHash('sha256').update(randomBytes(32)).digest('hex') }])
    : accessFile(accessPath);
  const store = new Store(localDemo ? ':memory:' : (values.db ?? 'freight.sqlite'));
  const server = httpServer(store, access);
  function close(): void {
    server.close(error => {
      store.close();
      if (error) {
        console.error('关闭服务失败', error.message);
        process.exitCode = 1;
      }
    });
  }
  server.once('error', error => {
    console.error('监听失败', error.message);
    process.exitCode = 1;
    close();
  });
  const shutdown = () => {
    process.removeListener('SIGINT', shutdown);
    process.removeListener('SIGTERM', shutdown);
    close();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  server.listen(port, host, () => {
    const listening = server.address();
    if (listening && typeof listening !== 'string') {
      console.log(JSON.stringify({ address: listening.address, port: listening.port }));
    }
  });
}

try {
  launch();
} catch (error) {
  console.error('启动失败', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
