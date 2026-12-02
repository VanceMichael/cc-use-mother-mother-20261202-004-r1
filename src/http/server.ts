import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Problem } from '../domain.js';
import { receive } from '../storage/receipts.js';
import type { Store } from '../storage/database.js';
import type { Access } from './access.js';
import { dispatch, matchRoute } from './routes.js';
import { errorOutcome, readJson, representation } from './transport.js';
import { record } from './validation.js';

function requestKey(value: string | string[] | undefined): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:-]{1,120}$/.test(value)) {
    throw new Problem(400, 'idempotency_key', '写入操作需要有效的 Idempotency-Key');
  }
  return value;
}

function urlFrom(request: IncomingMessage): URL {
  const target = request.url ?? '';
  if (!target.startsWith('/') || target.startsWith('//') || target.includes('\\')) {
    throw new Problem(400, 'invalid_target', '请求路径无效');
  }
  return new URL(target, 'http://localhost');
}

export function httpServer(store: Store, access: Access, clock: () => number = Date.now) {
  async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const url = urlFrom(request);
      if (url.pathname === '/health' && request.method === 'GET') {
        store.one('SELECT 1');
        representation(response, { status: 200, body: { status: 'ok' } });
        return;
      }
      const actor = access.authenticate(request.headers.authorization);
      const { route, allowed, params } = matchRoute(url, request.method);
      if (!route) {
        if (allowed.length) {
          response.setHeader('Allow', allowed.join(', '));
          throw new Problem(405, 'method_not_allowed', '此入口不支持该方法');
        }
        throw new Problem(404, 'not_found', '办理入口不存在');
      }
      if (request.method === 'POST' && url.search) {
        throw new Problem(422, 'invalid_query', '提交入口只接收 JSON 请求体');
      }
      const key = route.mode === 'write' ? requestKey(request.headers['idempotency-key']) : null;
      const input = request.method === 'POST' ? record(await readJson(request)) : {};
      const now = clock();
      const context = { url, actor, access, params, store, input, now };
      const operation = () => dispatch(route, context);
      const result = key === null
        ? store.read(operation)
        : store.write(() => receive(store, actor, key, url.pathname, input, now, operation));
      representation(response, result);
    } catch (error) {
      if (!response.destroyed && !response.headersSent) {
        const result = errorOutcome(error);
        if (result.status === 401) response.setHeader('WWW-Authenticate', 'Bearer');
        if (result.status === 413) response.setHeader('Connection', 'close');
        if (result.status === 503) response.setHeader('Retry-After', '1');
        representation(response, result);
      }
    } finally {
      request.resume();
    }
  }

  return createServer({ maxHeaderSize: 8192, requestTimeout: 15_000, headersTimeout: 10_000 }, (request, response) => {
    void serve(request, response).catch(() => response.destroy());
  });
}
