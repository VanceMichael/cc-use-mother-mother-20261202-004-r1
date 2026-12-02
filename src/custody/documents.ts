import { checkVersion, conflict, DAY, invalid, missing } from '../domain.js';
import type { Actor, Booking, DocumentKind, DocumentRecord, Run, Verdict } from '../domain.js';
import type { Store } from '../storage/database.js';
import { assertBookingState, assertOwner, audit, bumpBooking, getBooking } from '../booking/ledger.js';

export function documents(store: Store, id: string): DocumentRecord[] {
  return store.all<DocumentRecord>('SELECT * FROM documents WHERE bookingId=? ORDER BY kind,revision', id);
}

export function requiredDocuments(booking: Booking, run: Run): DocumentKind[] {
  const kinds: DocumentKind[] = ['manifest'];
  if (booking.kind === 'chilled') kinds.push('temperature-plan');
  if (run.gate === 'border') kinds.push('border-clearance');
  return kinds;
}

interface MissingDocument {
  kind: DocumentKind;
  reason: 'missing' | 'pending' | 'rejected' | 'expires' | 'not_yet_approved';
}

export function gateStatus(store: Store, booking: Booking, run: Run, at: number, physicalAt = at): MissingDocument[] {
  const result: MissingDocument[] = [];
  for (const kind of requiredDocuments(booking, run)) {
    const document = store.one<DocumentRecord>(
      `SELECT * FROM documents WHERE bookingId=? AND kind=? AND routeRevision=?
       ORDER BY revision DESC LIMIT 1`, booking.id, kind, booking.routeRevision,
    );
    if (!document) result.push({ kind, reason: 'missing' });
    else if (document.verdict === null) result.push({ kind, reason: 'pending' });
    else if (document.verdict === 'rejected') result.push({ kind, reason: 'rejected' });
    else if (document.reviewedAt! > physicalAt) result.push({ kind, reason: 'not_yet_approved' });
    else if (document.validUntil <= Math.max(at, run.depart)) result.push({ kind, reason: 'expires' });
  }
  return result;
}

export function submitDocument(
  store: Store,
  actor: Actor,
  id: string,
  version: number,
  kind: DocumentKind,
  reference: string,
  validUntil: number,
  now: number,
): DocumentRecord {
  const booking = getBooking(store, id);
  assertOwner(booking, actor);
  checkVersion(booking.version, version);
  assertBookingState(booking, 'held', 'confirmed');
  if (booking.status === 'held' && booking.holdUntil <= now) conflict('hold_expired', '该订舱预留已到期');
  if (validUntil <= now || validUntil > now + 90 * DAY) invalid('凭据有效期须在未来九十天内');
  const prior = store.one<{ revision: number }>(
    'SELECT MAX(revision) revision FROM documents WHERE bookingId=? AND kind=?', id, kind,
  );
  const revision = (prior?.revision ?? 0) + 1;
  store.run(
    `INSERT INTO documents(bookingId,kind,revision,routeRevision,reference,submittedAt,validUntil)
     VALUES(?,?,?,?,?,?,?)`, id, kind, revision, booking.routeRevision, reference, now, validUntil,
  );
  audit(store, bumpBooking(store, id), actor, 'document_submitted', now, { kind, revision, routeRevision: booking.routeRevision });
  return getDocument(store, id, kind, revision);
}

function getDocument(store: Store, id: string, kind: DocumentKind, revision: number): DocumentRecord {
  return store.one<DocumentRecord>(
    'SELECT * FROM documents WHERE bookingId=? AND kind=? AND revision=?', id, kind, revision,
  ) ?? missing('凭据版本');
}

export function reviewDocument(
  store: Store,
  actor: Actor,
  id: string,
  kind: DocumentKind,
  revision: number,
  verdict: Verdict,
  note: string,
  now: number,
): DocumentRecord {
  const booking = getBooking(store, id);
  assertBookingState(booking, 'held', 'confirmed');
  if (booking.status === 'held' && booking.holdUntil <= now) conflict('hold_expired', '该订舱预留已到期');
  const item = getDocument(store, id, kind, revision);
  const current = store.one<{ revision: number }>(
    'SELECT MAX(revision) revision FROM documents WHERE bookingId=? AND routeRevision=? AND kind=?',
    id, booking.routeRevision, kind,
  );
  if (item.routeRevision !== booking.routeRevision || current?.revision !== revision) {
    conflict('document_superseded', '凭据已被替代，请审阅当前路线的最新版本');
  }
  if (item.verdict !== null) conflict('document_reviewed', '该版本已审阅');
  if (verdict === 'accepted' && item.validUntil <= now) conflict('document_expired', '凭据已失效');
  store.run(
    `UPDATE documents SET verdict=?,reviewedAt=?,inspector=?,note=?
     WHERE bookingId=? AND kind=? AND revision=?`, verdict, now, actor.id, note, id, kind, revision,
  );
  audit(store, bumpBooking(store, id), actor, 'document_reviewed', now, { kind, revision, verdict });
  return getDocument(store, id, kind, revision);
}
