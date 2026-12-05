import { describe, expect, it } from "vitest";
import {
  assertSafeMinorAmount,
  assertValidOrderTransition,
  InvalidAmountError,
  WorkflowConflictError,
} from "@/lib/billing/domain";
import { InMemoryBillingRepository } from "@/lib/billing/repository";
import type {
  ErpClientAdapter,
  PaymentGatewayAdapter,
} from "@/lib/billing/adapters";
import {
  CheckoutWorkflowService,
  OutboxErpWorker,
  reconcileStoreAndErp,
} from "@/lib/billing/workflow";

describe("billing domain guards", () => {
  it("rejects floating-point and non-positive amounts", () => {
    expect(assertSafeMinorAmount(15000)).toBe(15000);
    expect(() => assertSafeMinorAmount(19.99)).toThrow(InvalidAmountError);
    expect(() => assertSafeMinorAmount(0)).toThrow(InvalidAmountError);
    expect(() => assertSafeMinorAmount(-500)).toThrow(InvalidAmountError);
  });

  it("enforces legal order state machine transitions", () => {
    expect(() =>
      assertValidOrderTransition("PENDING_PAYMENT", "PAID"),
    ).not.toThrow();
    expect(() => assertValidOrderTransition("DRAFT", "REFUNDED")).toThrow(
      WorkflowConflictError,
    );
    expect(() => assertValidOrderTransition("PAID", "PAID")).toThrow(
      WorkflowConflictError,
    );
  });
});

describe("CheckoutWorkflowService + OutboxErpWorker", () => {
  it("executes external payment call OUTSIDE database transactions and prevents double charges on retry", async () => {
    const repo = new InMemoryBillingRepository();
    repo.seedOrder({
      id: "ord_101",
      status: "PENDING_PAYMENT",
      currency: "TZS",
      totalMinor: 25000,
      idempotencyKey: "order:ord_101",
      items: [{ skuId: "sku_sugar_1kg", qty: 2, unitPriceMinor: 12500 }],
    });

    let gatewayCalls = 0;
    let sawActiveTxDuringGatewayCall = false;

    const gateway: PaymentGatewayAdapter = {
      async charge() {
        gatewayCalls += 1;
        sawActiveTxDuringGatewayCall = repo.isInsideTransaction();
        return { provider: "mobile_money", externalTxId: "tx_mpesa_999" };
      },
    };

    const checkout = new CheckoutWorkflowService(repo, gateway);

    const first = await checkout.captureOrderPayment("ord_101", "attempt_1");
    const retry = await checkout.captureOrderPayment("ord_101", "attempt_1");

    expect(sawActiveTxDuringGatewayCall).toBe(false);
    expect(gatewayCalls).toBe(1);
    expect(first.order.status).toBe("PAID");
    expect(first.reusedIdempotentResult).toBe(false);
    expect(retry.reusedIdempotentResult).toBe(true);
    expect(await repo.listInventoryLedger()).toHaveLength(1);
    expect(await repo.listOutboxEvents()).toHaveLength(1);
  });

  it("prevents duplicate ERP journal postings when retrying after an ambiguous timeout", async () => {
    const repo = new InMemoryBillingRepository();
    repo.seedOrder({
      id: "ord_202",
      status: "PENDING_PAYMENT",
      currency: "TZS",
      totalMinor: 40000,
      idempotencyKey: "order:ord_202",
      items: [{ skuId: "sku_oil_2l", qty: 1, unitPriceMinor: 40000 }],
    });

    const gateway: PaymentGatewayAdapter = {
      async charge() {
        return { provider: "mobile_money", externalTxId: "tx_mpesa_202" };
      },
    };

    const checkout = new CheckoutWorkflowService(repo, gateway);
    await checkout.captureOrderPayment("ord_202", "attempt_1");

    // Simulate ERP receiving the first write, persisting it, then timing out before replying.
    const erpDatabase = new Map<string, string>();
    let erpWriteCount = 0;

    const erp: ErpClientAdapter = {
      async lookupByPostingKey(postingKey) {
        const existing = erpDatabase.get(postingKey);
        return existing ? { erpRecordId: existing } : null;
      },
      async postJournalEntry(req) {
        erpWriteCount += 1;
        erpDatabase.set(req.postingKey, "erp_je_202");
        if (erpWriteCount === 1) {
          throw new Error("ETIMEDOUT: ambiguous response after ERP commit");
        }
        return { erpRecordId: "erp_je_202" };
      },
    };

    const worker = new OutboxErpWorker(repo, erp);

    // Attempt 1 fails with ambiguous timeout -> reconciliation sees 1 missing ERP sync.
    expect(await worker.processNext()).toBe("RETRY_SCHEDULED");
    const beforeRetry = await reconcileStoreAndErp(repo);
    expect(beforeRetry.balanced).toBe(false);
    expect(beforeRetry.missingInErpOrderIds).toEqual(["ord_202"]);

    // Attempt 2 queries ERP by postingKey -> finds existing journal entry without writing twice!
    expect(await worker.processNext()).toBe("POSTED");
    expect(erpWriteCount).toBe(1);

    const afterRetry = await reconcileStoreAndErp(repo);
    expect(afterRetry.balanced).toBe(true);
    expect(afterRetry.syncedErpCount).toBe(1);
  });
});
