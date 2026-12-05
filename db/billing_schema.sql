-- SokoSeal Point — Order, Payment, Inventory Ledger & Transactional Outbox Schema (PostgreSQL 16)
-- All monetary amounts are stored as BIGINT integer minor units (e.g., USD cents, whole TZS).

CREATE TABLE IF NOT EXISTS orders (
  id                UUID PRIMARY KEY,
  status            TEXT NOT NULL CHECK (status IN ('DRAFT', 'PENDING_PAYMENT', 'PAID', 'FULFILLED', 'REFUNDED', 'FAILED', 'EXPIRED')),
  currency          TEXT NOT NULL CHECK (currency IN ('USD', 'TZS')),
  total_minor       BIGINT NOT NULL CHECK (total_minor > 0),
  idempotency_key   TEXT NOT NULL UNIQUE,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS payments (
  id                UUID PRIMARY KEY,
  order_id          UUID NOT NULL REFERENCES orders(id),
  provider          TEXT NOT NULL,
  external_tx_id    TEXT,
  idempotency_key   TEXT NOT NULL UNIQUE,
  amount_minor      BIGINT NOT NULL CHECK (amount_minor > 0),
  currency          TEXT NOT NULL CHECK (currency IN ('USD', 'TZS')),
  status            TEXT NOT NULL CHECK (status IN ('PENDING', 'CAPTURED', 'FAILED', 'REFUNDED')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (provider, external_tx_id)
);

-- Append-only inventory ledger: never DELETE or overwrite historical movements.
CREATE TABLE IF NOT EXISTS inventory_ledger (
  id                UUID PRIMARY KEY,
  sku_id            TEXT NOT NULL,
  order_id          UUID NOT NULL REFERENCES orders(id),
  delta_qty         INTEGER NOT NULL CHECK (delta_qty <> 0),
  reason            TEXT NOT NULL CHECK (reason IN ('SALE_DEDUCTION', 'REFUND_RESTOCK', 'ADJUSTMENT')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (order_id, sku_id, reason)
);

-- Transactional outbox for reliable async ERP & CRM synchronization.
CREATE TABLE IF NOT EXISTS outbox_events (
  id                UUID PRIMARY KEY,
  order_id          UUID NOT NULL REFERENCES orders(id),
  event_type        TEXT NOT NULL,
  posting_key       TEXT NOT NULL UNIQUE,
  payload_json      JSONB NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('PENDING', 'PROCESSING', 'POSTED', 'DEAD_LETTER')),
  attempts          INTEGER NOT NULL DEFAULT 0,
  next_retry_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_error        TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS erp_sync_log (
  id                UUID PRIMARY KEY,
  posting_key       TEXT NOT NULL UNIQUE,
  order_id          UUID NOT NULL REFERENCES orders(id),
  erp_record_id     TEXT NOT NULL,
  amount_minor      BIGINT NOT NULL CHECK (amount_minor > 0),
  synced_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_outbox_pending_retry
  ON outbox_events (status, next_retry_at)
  WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_orders_status_updated
  ON orders (status, updated_at);
