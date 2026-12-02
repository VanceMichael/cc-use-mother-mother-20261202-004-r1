export const schema = `
CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  carrier TEXT NOT NULL,
  origin TEXT NOT NULL,
  destination TEXT NOT NULL,
  depart INTEGER NOT NULL,
  arrive INTEGER NOT NULL,
  cutoff INTEGER NOT NULL,
  slots INTEGER NOT NULL CHECK(slots > 0),
  kg INTEGER NOT NULL CHECK(kg > 0),
  chilledSlots INTEGER NOT NULL CHECK(chilledSlots BETWEEN 0 AND slots),
  perBox INTEGER NOT NULL CHECK(perBox >= 0),
  perTonne INTEGER NOT NULL CHECK(perTonne >= 0),
  gate TEXT NOT NULL CHECK(gate IN ('none', 'border')),
  version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'suspended')),
  CHECK(origin <> destination AND cutoff < depart AND depart < arrive)
) STRICT;
CREATE INDEX runs_origin_depart ON runs(origin, depart);

CREATE TABLE bookings (
  id TEXT PRIMARY KEY,
  customer TEXT NOT NULL,
  origin TEXT NOT NULL,
  destination TEXT NOT NULL,
  ready INTEGER NOT NULL,
  deadline INTEGER NOT NULL,
  boxes INTEGER NOT NULL CHECK(boxes > 0),
  kg INTEGER NOT NULL CHECK(kg > 0),
  kind TEXT NOT NULL CHECK(kind IN ('standard', 'chilled')),
  status TEXT NOT NULL CHECK(status IN ('held', 'confirmed', 'disrupted', 'expired', 'cancelled', 'delivered')),
  version INTEGER NOT NULL DEFAULT 1,
  routeRevision INTEGER NOT NULL DEFAULT 1,
  holdUntil INTEGER NOT NULL,
  createdAt INTEGER NOT NULL,
  confirmedAt INTEGER,
  disruptionReason TEXT
) STRICT;
CREATE INDEX bookings_owner ON bookings(customer, createdAt, id);
CREATE INDEX bookings_expiry ON bookings(holdUntil) WHERE status IN ('held','disrupted') AND confirmedAt IS NULL;

CREATE TABLE legs (
  bookingId TEXT NOT NULL REFERENCES bookings(id),
  revision INTEGER NOT NULL,
  position INTEGER NOT NULL,
  runId TEXT NOT NULL REFERENCES runs(id),
  status TEXT NOT NULL CHECK(status IN ('reserved', 'loaded', 'arrived', 'released')),
  cost INTEGER NOT NULL CHECK(cost >= 0),
  loadedAt INTEGER,
  arrivedAt INTEGER,
  PRIMARY KEY (bookingId, revision, position),
  UNIQUE(bookingId, revision, runId)
) STRICT;
CREATE INDEX legs_capacity ON legs(runId, status);

CREATE TABLE documents (
  bookingId TEXT NOT NULL REFERENCES bookings(id),
  kind TEXT NOT NULL CHECK(kind IN ('manifest', 'border-clearance', 'temperature-plan')),
  revision INTEGER NOT NULL,
  routeRevision INTEGER NOT NULL,
  reference TEXT NOT NULL,
  submittedAt INTEGER NOT NULL,
  validUntil INTEGER NOT NULL,
  verdict TEXT CHECK(verdict IN ('accepted', 'rejected')),
  reviewedAt INTEGER,
  inspector TEXT,
  note TEXT,
  PRIMARY KEY(bookingId, kind, revision)
) STRICT;
CREATE INDEX documents_current ON documents(bookingId, routeRevision, kind, revision DESC);

CREATE TABLE movements (
  bookingId TEXT NOT NULL REFERENCES bookings(id),
  runId TEXT NOT NULL REFERENCES runs(id),
  routeRevision INTEGER NOT NULL,
  position INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('load', 'arrive', 'deliver')),
  actor TEXT NOT NULL,
  at INTEGER NOT NULL,
  receipt TEXT NOT NULL,
  recordedAt INTEGER NOT NULL,
  PRIMARY KEY(bookingId, routeRevision, position, kind),
  UNIQUE(actor, receipt),
  FOREIGN KEY(bookingId, routeRevision, position) REFERENCES legs(bookingId, revision, position)
) STRICT;

CREATE TABLE incidents (
  id TEXT PRIMARY KEY,
  bookingId TEXT NOT NULL REFERENCES bookings(id),
  reportedBy TEXT NOT NULL,
  runId TEXT NOT NULL REFERENCES runs(id),
  revision INTEGER NOT NULL,
  position INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('seal','damage','temperature')),
  evidence TEXT NOT NULL,
  observedAt INTEGER NOT NULL,
  openedAt INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('open','cleared')),
  inspector TEXT,
  inspectedAt INTEGER,
  inspectionStation TEXT,
  resolution TEXT,
  FOREIGN KEY(bookingId,revision,position) REFERENCES legs(bookingId,revision,position)
) STRICT;
CREATE INDEX incidents_booking ON incidents(bookingId,openedAt,id);
CREATE UNIQUE INDEX incidents_unresolved ON incidents(bookingId,kind) WHERE state='open';
CREATE INDEX incidents_queue ON incidents(id) WHERE state='open';

CREATE TABLE booking_audit (
  seq INTEGER PRIMARY KEY,
  bookingId TEXT NOT NULL REFERENCES bookings(id),
  version INTEGER NOT NULL,
  action TEXT NOT NULL,
  actor TEXT NOT NULL,
  at INTEGER NOT NULL,
  detail TEXT NOT NULL
) STRICT;
CREATE INDEX booking_audit_lookup ON booking_audit(bookingId, seq);

CREATE TABLE run_audit (
  seq INTEGER PRIMARY KEY,
  runId TEXT NOT NULL REFERENCES runs(id),
  actor TEXT NOT NULL,
  at INTEGER NOT NULL,
  action TEXT NOT NULL,
  reason TEXT NOT NULL
) STRICT;

CREATE TABLE invoices (
  id TEXT PRIMARY KEY,
  bookingId TEXT UNIQUE NOT NULL REFERENCES bookings(id),
  issuer TEXT NOT NULL,
  issuedAt INTEGER NOT NULL,
  total INTEGER NOT NULL CHECK(total >= 0),
  paid INTEGER NOT NULL CHECK(paid BETWEEN 0 AND total),
  state TEXT NOT NULL CHECK(state IN ('open', 'paid')),
  version INTEGER NOT NULL DEFAULT 1
) STRICT;

CREATE INDEX invoices_issued ON invoices(issuedAt,id);

CREATE TABLE charges (
  invoiceId TEXT NOT NULL REFERENCES invoices(id),
  position INTEGER NOT NULL,
  runId TEXT NOT NULL REFERENCES runs(id),
  carrier TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK(amount >= 0),
  PRIMARY KEY(invoiceId, position)
) STRICT;

CREATE INDEX charges_carrier ON charges(carrier,invoiceId);

CREATE TABLE payments (
  invoiceId TEXT NOT NULL REFERENCES invoices(id),
  reference TEXT PRIMARY KEY,
  amount INTEGER NOT NULL CHECK(amount > 0),
  receivedAt INTEGER NOT NULL,
  actor TEXT NOT NULL
) STRICT;
CREATE INDEX payments_invoice ON payments(invoiceId, receivedAt, reference);

CREATE TABLE request_receipts (
  actor TEXT NOT NULL,
  key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  status INTEGER NOT NULL,
  response TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY(actor, key)
) STRICT;
`;
