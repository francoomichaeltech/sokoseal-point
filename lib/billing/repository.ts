import type {
  ErpSyncRecord,
  InventoryLedgerEntry,
  OrderRecord,
  OrderStatus,
  OutboxEventRecord,
  PaymentRecord,
} from "./domain";

/** Parameterized PostgreSQL queries used by the production repository layer. */
export const BILLING_SQL = {
  LOCK_ORDER_FOR_UPDATE:
    "SELECT id, status, currency, total_minor, idempotency_key FROM orders WHERE id = $1 FOR UPDATE",
  INSERT_PENDING_PAYMENT:
    "INSERT INTO payments (id, order_id, provider, idempotency_key, amount_minor, currency, status) VALUES ($1, $2, $3, $4, $5, $6, 'PENDING') ON CONFLICT (idempotency_key) DO NOTHING RETURNING *",
  FINALIZE_PAYMENT_CAPTURED:
    "UPDATE payments SET status = 'CAPTURED', external_tx_id = $2, updated_at = NOW() WHERE id = $1 RETURNING *",
  INSERT_INVENTORY_DEDUCTION:
    "INSERT INTO inventory_ledger (id, sku_id, order_id, delta_qty, reason) VALUES ($1, $2, $3, $4, 'SALE_DEDUCTION') ON CONFLICT (order_id, sku_id, reason) DO NOTHING",
  LOCK_NEXT_OUTBOX_SKIP_LOCKED:
    "SELECT * FROM outbox_events WHERE status = 'PENDING' AND next_retry_at <= NOW() ORDER BY created_at ASC FOR UPDATE SKIP LOCKED LIMIT 1",
  INSERT_ERP_SYNC_LOG:
    "INSERT INTO erp_sync_log (id, posting_key, order_id, erp_record_id, amount_minor) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (posting_key) DO NOTHING",
} as const;

export interface BillingTx {
  lockOrderForUpdate(orderId: string): Promise<OrderRecord | null>;
  findPaymentByIdempotencyKey(key: string): Promise<PaymentRecord | null>;
  insertPayment(payment: PaymentRecord): Promise<PaymentRecord>;
  updatePaymentCaptured(
    paymentId: string,
    externalTxId: string,
  ): Promise<PaymentRecord>;
  updateOrderStatus(orderId: string, status: OrderStatus): Promise<OrderRecord>;
  appendInventoryLedger(entry: InventoryLedgerEntry): Promise<void>;
  enqueueOutboxEvent(event: OutboxEventRecord): Promise<OutboxEventRecord>;
  lockNextPendingOutbox(): Promise<OutboxEventRecord | null>;
  updateOutboxStatus(
    eventId: string,
    status: OutboxEventRecord["status"],
    attempts: number,
    lastError: string | null,
  ): Promise<void>;
  findErpSyncByPostingKey(postingKey: string): Promise<ErpSyncRecord | null>;
  insertErpSync(record: ErpSyncRecord): Promise<void>;
}

export interface BillingRepository {
  isInsideTransaction(): boolean;
  withTransaction<T>(fn: (tx: BillingTx) => Promise<T>): Promise<T>;
  listPaidOrders(): Promise<readonly OrderRecord[]>;
  listErpSyncLogs(): Promise<readonly ErpSyncRecord[]>;
  listInventoryLedger(): Promise<readonly InventoryLedgerEntry[]>;
  listOutboxEvents(): Promise<readonly OutboxEventRecord[]>;
}

/** Deterministic in-memory transactional repository for unit & integration tests. */
export class InMemoryBillingRepository implements BillingRepository {
  private orders = new Map<string, OrderRecord>();
  private payments = new Map<string, PaymentRecord>();
  private paymentsByKey = new Map<string, string>();
  private ledger: InventoryLedgerEntry[] = [];
  private ledgerKeys = new Set<string>();
  private outbox = new Map<string, OutboxEventRecord>();
  private outboxByPostingKey = new Map<string, string>();
  private erpSync = new Map<string, ErpSyncRecord>();
  private activeTxDepth = 0;

  seedOrder(order: OrderRecord): void {
    this.orders.set(order.id, { ...order, items: [...order.items] });
  }

  isInsideTransaction(): boolean {
    return this.activeTxDepth > 0;
  }

  async withTransaction<T>(fn: (tx: BillingTx) => Promise<T>): Promise<T> {
    this.activeTxDepth += 1;
    try {
      const tx: BillingTx = {
        lockOrderForUpdate: async (orderId) => {
          const found = this.orders.get(orderId);
          return found ? { ...found, items: [...found.items] } : null;
        },
        findPaymentByIdempotencyKey: async (key) => {
          const id = this.paymentsByKey.get(key);
          if (!id) return null;
          const found = this.payments.get(id);
          return found ? { ...found } : null;
        },
        insertPayment: async (payment) => {
          const existingId = this.paymentsByKey.get(payment.idempotencyKey);
          if (existingId) {
            return { ...this.payments.get(existingId)! };
          }
          this.payments.set(payment.id, { ...payment });
          this.paymentsByKey.set(payment.idempotencyKey, payment.id);
          return { ...payment };
        },
        updatePaymentCaptured: async (paymentId, externalTxId) => {
          const current = this.payments.get(paymentId);
          if (!current) throw new Error(`Payment not found: ${paymentId}`);
          const updated: PaymentRecord = {
            ...current,
            status: "CAPTURED",
            externalTxId,
          };
          this.payments.set(paymentId, updated);
          return { ...updated };
        },
        updateOrderStatus: async (orderId, status) => {
          const current = this.orders.get(orderId);
          if (!current) throw new Error(`Order not found: ${orderId}`);
          const updated: OrderRecord = { ...current, status };
          this.orders.set(orderId, updated);
          return { ...updated };
        },
        appendInventoryLedger: async (entry) => {
          const uniq = `${entry.orderId}:${entry.skuId}:${entry.reason}`;
          if (this.ledgerKeys.has(uniq)) return;
          this.ledgerKeys.add(uniq);
          this.ledger.push({ ...entry });
        },
        enqueueOutboxEvent: async (event) => {
          const existingId = this.outboxByPostingKey.get(event.postingKey);
          if (existingId) return { ...this.outbox.get(existingId)! };
          this.outbox.set(event.id, { ...event });
          this.outboxByPostingKey.set(event.postingKey, event.id);
          return { ...event };
        },
        lockNextPendingOutbox: async () => {
          for (const evt of this.outbox.values()) {
            if (evt.status === "PENDING") {
              const locked: OutboxEventRecord = { ...evt, status: "PROCESSING" };
              this.outbox.set(evt.id, locked);
              return { ...locked };
            }
          }
          return null;
        },
        updateOutboxStatus: async (eventId, status, attempts, lastError) => {
          const current = this.outbox.get(eventId);
          if (!current) throw new Error(`Outbox event not found: ${eventId}`);
          this.outbox.set(eventId, { ...current, status, attempts, lastError });
        },
        findErpSyncByPostingKey: async (postingKey) => {
          const found = this.erpSync.get(postingKey);
          return found ? { ...found } : null;
        },
        insertErpSync: async (record) => {
          if (!this.erpSync.has(record.postingKey)) {
            this.erpSync.set(record.postingKey, { ...record });
          }
        },
      };
      return await fn(tx);
    } finally {
      this.activeTxDepth -= 1;
    }
  }

  async listPaidOrders(): Promise<readonly OrderRecord[]> {
    return [...this.orders.values()].filter(
      (o) => o.status === "PAID" || o.status === "FULFILLED",
    );
  }

  async listErpSyncLogs(): Promise<readonly ErpSyncRecord[]> {
    return [...this.erpSync.values()];
  }

  async listInventoryLedger(): Promise<readonly InventoryLedgerEntry[]> {
    return [...this.ledger];
  }

  async listOutboxEvents(): Promise<readonly OutboxEventRecord[]> {
    return [...this.outbox.values()];
  }
}
