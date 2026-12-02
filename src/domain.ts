export type Role = 'dispatcher' | 'customer' | 'carrier' | 'inspector' | 'billing';

export interface Actor {
  id: string;
  role: Role;
}

export type Kind = 'standard' | 'chilled';
export type RunStatus = 'open' | 'suspended';
export type BookingStatus = 'held' | 'confirmed' | 'disrupted' | 'expired' | 'cancelled' | 'delivered';
export type LegStatus = 'reserved' | 'loaded' | 'arrived' | 'released';
export type Gate = 'none' | 'border';
export type DocumentKind = 'manifest' | 'border-clearance' | 'temperature-plan';
export type Verdict = 'accepted' | 'rejected';

export interface Run {
  id: string;
  carrier: string;
  origin: string;
  destination: string;
  depart: number;
  arrive: number;
  cutoff: number;
  slots: number;
  kg: number;
  chilledSlots: number;
  perBox: number;
  perTonne: number;
  gate: Gate;
  version: number;
  status: RunStatus;
}

export type RunDraft = Omit<Run, 'version' | 'status'>;

export interface Cargo {
  origin: string;
  destination: string;
  ready: number;
  deadline: number;
  boxes: number;
  kg: number;
  kind: Kind;
}

export interface HeldRequest extends Cargo {
  runIds: string[];
  runVersions: number[];
}

export interface Capacity {
  slots: number;
  kg: number;
  chilledSlots: number;
}

export interface Booking extends Cargo {
  id: string;
  customer: string;
  status: BookingStatus;
  version: number;
  routeRevision: number;
  holdUntil: number;
  createdAt: number;
  confirmedAt: number | null;
  disruptionReason: string | null;
}

export interface Leg {
  bookingId: string;
  revision: number;
  position: number;
  runId: string;
  status: LegStatus;
  cost: number;
  loadedAt: number | null;
  arrivedAt: number | null;
}

export interface DocumentRecord {
  bookingId: string;
  kind: DocumentKind;
  revision: number;
  routeRevision: number;
  reference: string;
  submittedAt: number;
  validUntil: number;
  verdict: Verdict | null;
  reviewedAt: number | null;
  inspector: string | null;
  note: string | null;
}

export interface Movement {
  bookingId: string;
  runId: string;
  routeRevision: number;
  position: number;
  kind: 'load' | 'arrive' | 'deliver';
  actor: string;
  at: number;
  receipt: string;
  recordedAt: number;
}

export interface Audit {
  seq: number;
  bookingId: string;
  version: number;
  action: string;
  actor: string;
  at: number;
  detail: string;
}

export interface Invoice {
  id: string;
  bookingId: string;
  issuer: string;
  issuedAt: number;
  total: number;
  paid: number;
  state: 'open' | 'paid';
  version: number;
}

export interface Charge {
  invoiceId: string;
  position: number;
  runId: string;
  carrier: string;
  amount: number;
}

export interface Payment {
  invoiceId: string;
  reference: string;
  amount: number;
  receivedAt: number;
  actor: string;
}

export class Problem extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

export function invalid(message: string): never {
  throw new Problem(422, 'invalid_input', message);
}

export function conflict(code: string, message: string, details?: unknown): never {
  throw new Problem(409, code, message, details);
}

export function missing(entity: string): never {
  throw new Problem(404, 'not_found', entity + '不存在');
}

export function forbidden(): never {
  throw new Problem(403, 'forbidden', '无权办理此操作');
}

export function requireRole(actor: Actor, ...roles: Role[]): void {
  if (!roles.includes(actor.role)) forbidden();
}

export function checkVersion(current: number, requested: number): void {
  if (current !== requested) {
    conflict('stale_version', '业务记录已变化，请刷新后重试', { currentVersion: current });
  }
}

export const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;
export const MAX_TIME = Date.UTC(2100, 0, 1);
