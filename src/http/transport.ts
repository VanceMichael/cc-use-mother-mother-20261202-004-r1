import type { IncomingMessage, ServerResponse } from 'node:http';
import { Problem } from '../domain.js';
import type { Actor } from '../domain.js';
import type { Access } from './access.js';
import type { Store } from '../storage/database.js';
import type { Outcome } from '../storage/receipts.js';
import type { Input } from './validation.js';

export interface Context {
  store: Store;
  access: Access;
  actor: Actor;
  url: URL;
  input: Input;
  params: Record<string, string>;
  now: number;
}

const BODY_LIMIT = 32_768;
const JSON_MAX_DEPTH = 24;

function checkDepth(input: unknown): void {
  const stack = [{ value: input, depth: 0 }];
  while (stack.length) {
    const { value, depth } = stack.pop()!;
    if (value === null || typeof value !== 'object') continue;
    if (depth > JSON_MAX_DEPTH) throw new Problem(400, 'json_depth', 'JSON 层级过深');
    for (const child of Object.values(value)) stack.push({ value: child, depth: depth + 1 });
  }
}

export async function readJson(request: IncomingMessage): Promise<unknown> {
  if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    throw new Problem(415, 'content_type', '请求应使用 application/json');
  }
  const declared = Number(request.headers['content-length'] ?? 0);
  if (declared > BODY_LIMIT) throw new Problem(413, 'body_too_large', '请求体超过 32 KiB');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > BODY_LIMIT) throw new Problem(413, 'body_too_large', '请求体超过 32 KiB');
    chunks.push(chunk);
  }
  let parsed: unknown;
  try {
    const value = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    parsed = JSON.parse(value);
  } catch {
    throw new Problem(400, 'invalid_json', '请求体须为有效的 UTF-8 JSON');
  }
  checkDepth(parsed);
  return parsed;
}

export function representation(response: ServerResponse, result: Outcome & { replayed?: boolean }): void {
  const json = JSON.stringify(result.body);
  response.statusCode = result.status;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Content-Length', Buffer.byteLength(json));
  if (result.replayed) response.setHeader('Idempotency-Replayed', 'true');
  response.end(json);
}

export function errorOutcome(error: unknown): Outcome {
  if (error instanceof Problem) {
    return { status: error.status, body: { error: error.code, message: error.message, details: error.details } };
  }
  if (error instanceof Error && 'errcode' in error && typeof error.errcode === 'number' && (error.errcode & 255) === 5) {
    return { status: 503, body: { error: 'store_busy', message: '账本正在办理，请使用相同请求凭据重试' } };
  }
  console.error('服务器办理失败', error instanceof Error ? error.name : typeof error);
  return { status: 500, body: { error: 'internal_error', message: '服务器未能完成办理' } };
}
