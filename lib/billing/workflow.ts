import {
  assertSafeMinorAmount,
  assertValidOrderTransition,
  buildErpPostingKey,
  buildPaymentIdempotencyKey,
  WorkflowConflictError,
  type OrderRecord,
  type PaymentRecord,
} from "./domain";
import type { BillingRepository } from "./repository";
import type { ErpClientAdapter, PaymentGatewayAdapter } from "./adapters";

export interface CheckoutResult {
  order: OrderRecord;
  payment: PaymentRecord;
  reusedIdempotentResult: boolean;
}

/**
 * Coordinates order checkout using a two-phase transaction pattern:
 * Tx1 locks order & persists PENDING payment -> external gateway charge runs OUTSIDE any DB tx
 * -> Tx2 finalizes PAID state, appends inventory_ledger deductions, and enqueues ERP outbox event.
 */
export class CheckoutWorkflowService {
  constructor(
    private readonly repo: BillingRepository,
    private readonly gateway: PaymentGatewayAdapter,
  ) {}

  async captureOrderPayment(
    orderId: string,
    attemptScope: string,
    provider = "mobile_money",
    timeoutMs = 8_000,
  ): Promise<CheckoutResult> {
    const idempotencyKey = buildPaymentIdempotencyKey(orderId, attemptScope);

    // Transaction 1: Lock order row, verify state & idempotency, insert PENDING payment, commit fast.
    const tx1 = await this.repo.withTransaction(async (tx) => {
      const order = await tx.lockOrderForUpdate(orderId);
      if (!order) {
        throw new Error(`Order not found: ${orderId}`);
      }
      assertSafeMinorAmount(order.totalMinor);

      const existing = await tx.findPaymentByIdempotencyKey(idempotencyKey);
      if (existing && existing.status === "CAPTURED") {
        return { order, payment: existing, alreadyCaptured: true };
      }

      if (order.status !== "PENDING_PAYMENT") {
        throw new WorkflowConflictError(
          `Order ${orderId} cannot be charged in status ${order.status}`,
        );
      }

      const pendingPayment = await tx.insertPayment({
        id: `pay_${orderId}_${attemptScope}`,
        orderId: order.id,
        provider,
        externalTxId: null,
        idempotencyKey,
        amountMinor: order.totalMinor,
        currency: order.currency,
        status: "PENDING",
      });

      return { order, payment: pendingPayment, alreadyCaptured: false };
    });

    if (tx1.alreadyCaptured) {
      return {
        order: tx1.order,
        payment: tx1.payment,
        reusedIdempotentResult: true,
      };
    }

    // External network call strictly OUTSIDE any database transaction.
    const charge = await this.gateway.charge({
      orderId: tx1.order.id,
      amountMinor: tx1.order.totalMinor,
      currency: tx1.order.currency,
      idempotencyKey,
      timeoutMs,
    });

    // Transaction 2: Atomically mark PAID, append inventory deductions, and enqueue ERP outbox event.
    return this.repo.withTransaction(async (tx) => {
      const order = await tx.lockOrderForUpdate(orderId);
      if (!order) throw new Error(`Order not found: ${orderId}`);

      assertValidOrderTransition(order.status, "PAID");

      const capturedPayment = await tx.updatePaymentCaptured(
        tx1.payment.id,
        charge.externalTxId,
      );
      const paidOrder = await tx.updateOrderStatus(order.id, "PAID");

      for (const item of order.items) {
        await tx.appendInventoryLedger({
          orderId: order.id,
          skuId: item.skuId,
          deltaQty: -Math.abs(item.qty),
          reason: "SALE_DEDUCTION",
        });
      }

      await tx.enqueueOutboxEvent({
        id: `outbox_${order.id}_ERP_POST`,
        orderId: order.id,
        eventType: "ERP_POST",
        postingKey: buildErpPostingKey(order.id, "ERP_POST"),
        amountMinor: order.totalMinor,
        currency: order.currency,
        status: "PENDING",
        attempts: 0,
        lastError: null,
      });

      return {
        order: paidOrder,
        payment: capturedPayment,
        reusedIdempotentResult: false,
      };
    });
  }
}

/**
 * Outbox worker preventing duplicate ERP journal postings after ambiguous network timeouts.
 */
export class OutboxErpWorker {
  constructor(
    private readonly repo: BillingRepository,
    private readonly erp: ErpClientAdapter,
    private readonly maxAttempts = 5,
  ) {}

  async processNext(): Promise<"IDLE" | "POSTED" | "RETRY_SCHEDULED" | "DEAD_LETTER"> {
    const claimed = await this.repo.withTransaction((tx) =>
      tx.lockNextPendingOutbox(),
    );
    if (!claimed) return "IDLE";

    try {
      // Check local sync log first, then query ERP by deterministic postingKey on retries.
      const localSync = await this.repo.withTransaction((tx) =>
        tx.findErpSyncByPostingKey(claimed.postingKey),
      );
      if (localSync) {
        await this.repo.withTransaction((tx) =>
          tx.updateOutboxStatus(claimed.id, "POSTED", claimed.attempts, null),
        );
        return "POSTED";
      }

      const existingRemote =
        claimed.attempts > 0
          ? await this.erp.lookupByPostingKey(claimed.postingKey)
          : null;

      const remote =
        existingRemote ??
        (await this.erp.postJournalEntry({
          postingKey: claimed.postingKey,
          orderId: claimed.orderId,
          amountMinor: claimed.amountMinor,
          currency: claimed.currency,
        }));

      await this.repo.withTransaction(async (tx) => {
        await tx.insertErpSync({
          postingKey: claimed.postingKey,
          orderId: claimed.orderId,
          erpRecordId: remote.erpRecordId,
          amountMinor: claimed.amountMinor,
        });
        await tx.updateOutboxStatus(
          claimed.id,
          "POSTED",
          claimed.attempts + 1,
          null,
        );
      });
      return "POSTED";
    } catch (err) {
      const nextAttempts = claimed.attempts + 1;
      const message = err instanceof Error ? err.message : String(err);
      const nextStatus =
        nextAttempts >= this.maxAttempts ? "DEAD_LETTER" : "PENDING";

      await this.repo.withTransaction((tx) =>
        tx.updateOutboxStatus(claimed.id, nextStatus, nextAttempts, message),
      );
      return nextStatus === "DEAD_LETTER" ? "DEAD_LETTER" : "RETRY_SCHEDULED";
    }
  }
}

export interface ReconciliationReport {
  paidOrderCount: number;
  syncedErpCount: number;
  missingInErpOrderIds: string[];
  amountMismatchOrderIds: string[];
  balanced: boolean;
}

/** Compares PAID store orders against synced ERP records to surface drift. */
export async function reconcileStoreAndErp(
  repo: BillingRepository,
): Promise<ReconciliationReport> {
  const [paidOrders, erpLogs] = await Promise.all([
    repo.listPaidOrders(),
    repo.listErpSyncLogs(),
  ]);

  const erpByOrder = new Map(erpLogs.map((log) => [log.orderId, log]));
  const missingInErpOrderIds: string[] = [];
  const amountMismatchOrderIds: string[] = [];

  for (const order of paidOrders) {
    const synced = erpByOrder.get(order.id);
    if (!synced) {
      missingInErpOrderIds.push(order.id);
    } else if (synced.amountMinor !== order.totalMinor) {
      amountMismatchOrderIds.push(order.id);
    }
  }

  return {
    paidOrderCount: paidOrders.length,
    syncedErpCount: erpLogs.length,
    missingInErpOrderIds,
    amountMismatchOrderIds,
    balanced:
      missingInErpOrderIds.length === 0 && amountMismatchOrderIds.length === 0,
  };
}
