import { invalid, MAX_TIME } from '../domain.js';
import type { BookingStatus, Cargo, HeldRequest, RunDraft } from '../domain.js';
import type { MovementInput } from '../custody/movements.js';

export type Input = Record<string, unknown>;

export function record(value: unknown): Input {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid('需要 JSON 对象');
  return value as Input;
}

export function fields(input: Input, names: string[]): void {
  for (const key of Object.keys(input)) {
    if (!names.includes(key)) invalid('未知字段 ' + key);
  }
}

export function text(value: unknown, name: string, max = 240): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    invalid(name + ' 应为非空文本，且长度不超过 ' + max);
  }
  return value;
}

export function code(value: unknown, name: string): string {
  const result = text(value, name, 64);
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(result)) invalid(name + ' 格式无效');
  return result;
}

export function integer(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    invalid(name + ' 应为 ' + min + ' 至 ' + max + ' 的整数');
  }
  return value;
}

export function oneOf<const T extends string>(value: unknown, name: string, values: readonly T[]): T {
  if (typeof value !== 'string' || !values.includes(value as T)) invalid(name + ' 取值无效');
  return value as T;
}

export function timestamp(value: unknown, name: string): number {
  return integer(value, name, 1, MAX_TIME);
}

export function version(value: unknown): number {
  return integer(value, 'version', 1, Number.MAX_SAFE_INTEGER);
}

export function capacity(input: Input) {
  return {
    slots: integer(input.slots, 'slots', 1, 10_000),
    kg: integer(input.kg, 'kg', 1, 50_000_000),
    chilledSlots: integer(input.chilledSlots, 'chilledSlots', 0, 10_000),
  };
}

export function runDraft(input: Input): RunDraft {
  fields(input, [
    'id', 'carrier', 'origin', 'destination', 'depart', 'arrive', 'cutoff',
    'slots', 'kg', 'chilledSlots', 'perBox', 'perTonne', 'gate',
  ]);
  return {
    id: code(input.id, 'id'),
    carrier: code(input.carrier, 'carrier'),
    origin: code(input.origin, 'origin'),
    destination: code(input.destination, 'destination'),
    depart: timestamp(input.depart, 'depart'),
    arrive: timestamp(input.arrive, 'arrive'),
    cutoff: timestamp(input.cutoff, 'cutoff'),
    ...capacity(input),
    perBox: integer(input.perBox, 'perBox', 0, 10_000_000),
    perTonne: integer(input.perTonne, 'perTonne', 0, 10_000_000),
    gate: oneOf(input.gate, 'gate', ['none', 'border']),
  };
}

const cargoKeys = ['origin', 'destination', 'ready', 'deadline', 'boxes', 'kg', 'kind'];

export function cargo(input: Input): Cargo {
  return {
    origin: code(input.origin, 'origin'),
    destination: code(input.destination, 'destination'),
    ready: timestamp(input.ready, 'ready'),
    deadline: timestamp(input.deadline, 'deadline'),
    boxes: integer(input.boxes, 'boxes', 1, 10_000),
    kg: integer(input.kg, 'kg', 1, 50_000_000),
    kind: oneOf(input.kind, 'kind', ['standard', 'chilled']),
  };
}

export function queryCargo(input: Input): Cargo {
  fields(input, [...cargoKeys, 'limit']);
  return cargo(input);
}

function routeArray(value: unknown, name: string): unknown[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 3) invalid(name + ' 应包含一至三个项目');
  return value;
}

export function routeSelection(input: Input) {
  return {
    runIds: routeArray(input.runIds, 'runIds').map(id => code(id, 'runId')),
    runVersions: routeArray(input.runVersions, 'runVersions').map(version),
  };
}

export function held(input: Input): HeldRequest {
  fields(input, [...cargoKeys, 'runIds', 'runVersions']);
  return { ...cargo(input), ...routeSelection(input) };
}

export function movement(input: Input): MovementInput {
  fields(input, ['runId', 'kind', 'at', 'version', 'receipt']);
  return {
    runId: code(input.runId, 'runId'),
    kind: oneOf(input.kind, 'kind', ['load', 'arrive', 'deliver']),
    version: version(input.version),
    at: timestamp(input.at, 'at'),
    receipt: code(input.receipt, 'receipt'),
  };
}

export function bookingStatus(value: string | null): BookingStatus | undefined {
  return value === null ? undefined :
    oneOf(value, 'status', ['held', 'confirmed', 'disrupted', 'expired', 'cancelled', 'delivered'] as const);
}

export function queryInt(url: URL, name: string, defaultValue: number, min: number, max: number): number {
  const value = url.searchParams.get(name);
  if (value === null) return defaultValue;
  if (!/^\d+$/.test(value)) invalid(name + ' 须为整数');
  return integer(Number(value), name, min, max);
}

export function queryFields(url: URL, ...allowed: string[]): void {
  for (const key of url.searchParams.keys()) {
    if (!allowed.includes(key) || url.searchParams.getAll(key).length !== 1) invalid('查询参数无效 ' + key);
  }
}
