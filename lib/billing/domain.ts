import type { Currency } from "@/lib/money";

export type OrderStatus =
  | "DRAFT"
  | "PENDING_PAYMENT"
  | "PAID"
  | "FULFILLED"
  | "REFUNDED"
  | "FAILED"
  | "EXPIRED";

export type PaymentStatus = "PENDING" | "CAPTURED" | "FAILED" | "REFUNDED";

export type OutboxStatus = "PENDING" | "PROCESSING" | "POSTED" | "DEAD_LETTER";

export class WorkflowConflictError extends Error {
  readonly statusCode = 409;
  constructor(message: string) {
    super(message);
    this.name = "WorkflowConflictError";
  }
}

export class InvalidAmountError extends Error {
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = "InvalidAmountError";
  }
}

const ALLOWED_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  DRAFT: ["PENDING_PAYMENT", "EXPIRED"],
  PENDING_PAYMENT: ["PAID", "FAILED", "EXPIRED"],
  PAID: ["FULFILLED", "REFUNDED"],
  FULFILLED: ["REFUNDED"],
  REFUNDED: [],
  FAILED: ["PENDING_PAYMENT"],
  EXPIRED: [],
};

/** Pure state-machine guard with zero database or network dependencies. */
export function assertValidOrderTransition(
  current: OrderStatus,
  next: OrderStatus,
): void {
  if (!ALLOWED_TRANSITIONS[current].includes(next)) {
    throw new WorkflowConflictError(
      `Illegal order transition from ${current} to ${next}`,
    );
  }
}

/** Enforces integer minor-unit arithmetic (cents / whole shillings), rejecting floats. */
export function assertSafeMinorAmount(amountMinor: number): number {
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    throw new InvalidAmountError(
      `Amount must be a positive safe integer in minor units, received: ${amountMinor}`,
    );
  }
  return amountMinor;
}

export function buildPaymentIdempotencyKey(
  orderId: string,
  attemptScope: string,
): string {
  return `pay:${orderId}:${attemptScope}`;
}

export function buildErpPostingKey(orderId: string, eventType: string): string {
  return `erp:${orderId}:${eventType}`;
}

export interface OrderItemInput {
  skuId: string;
  qty: number;
  unitPriceMinor: number;
}

export interface OrderRecord {
  id: string;
  status: OrderStatus;
  currency: Currency;
  totalMinor: number;
  idempotencyKey: string;
  items: readonly OrderItemInput[];
}

export interface PaymentRecord {
  id: string;
  orderId: string;
  provider: string;
  externalTxId: string | null;
  idempotencyKey: string;
  amountMinor: number;
  currency: Currency;
  status: PaymentStatus;
}

export interface InventoryLedgerEntry {
  orderId: string;
  skuId: string;
  deltaQty: number;
  reason: "SALE_DEDUCTION" | "REFUND_RESTOCK" | "ADJUSTMENT";
}

export interface OutboxEventRecord {
  id: string;
  orderId: string;
  eventType: "ERP_POST";
  postingKey: string;
  amountMinor: number;
  currency: Currency;
  status: OutboxStatus;
  attempts: number;
  lastError: string | null;
}

export interface ErpSyncRecord {
  postingKey: string;
  orderId: string;
  erpRecordId: string;
  amountMinor: number;
}
