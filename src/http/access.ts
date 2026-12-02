import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Problem } from '../domain.js';
import type { Actor, Role } from '../domain.js';
import { code, fields, oneOf, record } from './validation.js';

const roles = ['dispatcher', 'customer', 'carrier', 'inspector', 'billing'] as const satisfies readonly Role[];

export interface Access {
  authenticate(header: string | undefined): Actor;
  isCarrier(id: string): boolean;
}

function digest(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function accessFrom(value: unknown): Access {
  if (!Array.isArray(value) || value.length === 0) throw new Error('授权文件须含有身份列表');
  const identities = new Map<string, Actor>();
  const ids = new Map<string, Role>();
  for (const member of value) {
    const entry = record(member);
    fields(entry, ['id', 'role', 'secretDigest']);
    const id = code(entry.id, 'id');
    const role = oneOf(entry.role, 'role', roles);
    const hash = entry.secretDigest;
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('身份摘要格式错误');
    if (identities.has(hash) || ids.has(id)) throw new Error('身份编号或摘要重复');
    const actor = { id, role };
    identities.set(hash, actor);
    ids.set(id, role);
  }
  return {
    authenticate(header) {
      const matched = header?.match(/^Bearer ([A-Za-z0-9_-]{32,128})$/i);
      const actor = matched && identities.get(digest(matched[1]!));
      if (!actor) throw new Problem(401, 'unauthorized', '需要有效的访问凭据');
      return { ...actor };
    },
    isCarrier(id) {
      return ids.get(id) === 'carrier';
    },
  };
}

export function accessFile(path: string): Access {
  return accessFrom(JSON.parse(readFileSync(path, 'utf8')));
}
