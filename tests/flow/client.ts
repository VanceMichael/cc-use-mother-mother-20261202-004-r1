import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { Role } from '../../src/domain.js';
import { accessFrom } from '../../src/http/access.js';
import { httpServer } from '../../src/http/server.js';
import { Store } from '../../src/storage/database.js';

export const startTime = Date.UTC(2027, 0, 10, 8);
export const min = 60_000;
export const when = (offset: number) => startTime + offset * min;
const identities = {
  desk: 'dispatcher', alpha: 'customer', beta: 'customer', east: 'carrier', west: 'carrier',
  inspection: 'inspector', finance: 'billing',
} as const satisfies Record<string, Role>;

export type Client = keyof typeof identities;

export function credentials() {
  const tokens = Object.fromEntries(Object.keys(identities)
    .map(id => [id, randomBytes(32).toString('base64url')])) as Record<Client, string>;
  const access = Object.entries(identities).map(([id, role]) => ({
    id,
    role,
    secretDigest: createHash('sha256').update(tokens[id as Client]).digest('hex'),
  }));
  return { tokens, access };
}

export function run(id: string, origin: string, destination: string, depart: number, arrive: number, opts = {}) {
  return {
    id, carrier: 'east', origin, destination,
    depart: when(depart), arrive: when(arrive), cutoff: when(depart - 10),
    slots: 2, kg: 2000, chilledSlots: 1, perBox: 200, perTonne: 600, gate: 'none',
    ...opts,
  };
}

export function cargo(opts = {}) {
  return { origin: 'A', destination: 'C', ready: when(0), deadline: when(360), boxes: 1, kg: 650, kind: 'standard', ...opts };
}

export class Desk {
  private store!: Store;
  private server!: Server;
  private base!: string;
  private time = startTime;
  private readonly keyring = credentials();

  private constructor(public readonly path: string, private readonly directory: string) {}

  static async create(): Promise<Desk> {
    const temp = await mkdtemp(join(tmpdir(), 'rail-desk-'));
    const desk = new Desk(join(temp, 'freight.sqlite'), temp);
    await desk.open();
    return desk;
  }

  async open() {
    this.store = new Store(this.path);
    this.server = httpServer(this.store, accessFrom(this.keyring.access), () => this.time);
    this.server.listen(0, '127.0.0.1');
    await once(this.server, 'listening');
    this.base = 'http://127.0.0.1:' + (this.server.address() as AddressInfo).port;
  }

  async stop() {
    await new Promise<void>((resolve, reject) => this.server.close(error => error ? reject(error) : resolve()));
    this.store.close();
  }

  async restart() {
    await this.stop();
    await this.open();
  }

  async close() {
    await this.stop();
    await rm(this.directory, { recursive: true, force: true });
  }

  timeAt(offset: number) {
    this.time = when(offset);
  }

  async raw(actor: Client | null, path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    if (actor) headers.set('authorization', 'Bearer ' + this.keyring.tokens[actor]);
    return fetch(this.base + path, { ...init, headers });
  }

  async call(actor: Client, path: string, body?: object, key: string = randomUUID()) {
    const response = body === undefined
      ? await this.raw(actor, path)
      : await this.raw(actor, path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': key },
        body: JSON.stringify(body),
      });
    return { status: response.status, replayed: response.headers.get('idempotency-replayed'), body: await response.json() };
  }

  async ok(actor: Client, path: string, body?: object, expected = 200) {
    const response = await this.call(actor, path, body);
    assert.equal(response.status, expected, JSON.stringify(response.body));
    return response.body;
  }

  async error(actor: Client, path: string, body: object | undefined, expected: number, error: string) {
    const response = await this.call(actor, path, body);
    assert.equal(response.status, expected, JSON.stringify(response.body));
    assert.equal(response.body.error, error);
    return response.body;
  }

  async add(...runs: object[]) {
    for (const item of runs) await this.ok('desk', '/runs', item, 201);
  }

  async hold(actor: 'alpha' | 'beta', ids: string[], opts = {}, versions = ids.map(() => 1)) {
    return this.ok(actor, '/bookings', {
      ...cargo(opts),
      runIds: ids,
      runVersions: versions,
    }, 201);
  }

  booking(id: string) {
    return this.ok('alpha', '/bookings/' + id);
  }

  async confirm(id: string) {
    const booking = await this.booking(id);
    return this.ok('alpha', '/bookings/' + id + '/confirm', { version: booking.version });
  }

  async approve(id: string, kind: string, validUntil = when(480)) {
    const current = await this.booking(id);
    const item = await this.ok('alpha', '/bookings/' + id + '/documents', {
      version: current.version, kind, reference: kind + '-sample', validUntil,
    }, 201);
    return this.ok('inspection', '/bookings/' + id + '/document-reviews', {
      kind, revision: item.revision, verdict: 'accepted', note: '凭据核对通过',
    });
  }

  async move(id: string, by: 'east' | 'west', runId: string, kind: string, offset: number) {
    this.timeAt(offset);
    const staged = await this.booking(id);
    return this.ok(by, '/bookings/' + id + '/movements', {
      runId, kind, version: staged.version, at: when(offset), receipt: runId + '-' + kind + '-' + id,
    }, 201);
  }
}
