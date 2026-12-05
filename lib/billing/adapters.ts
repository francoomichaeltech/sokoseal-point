import type { Currency } from "@/lib/money";

export interface PaymentChargeRequest {
  orderId: string;
  amountMinor: number;
  currency: Currency;
  idempotencyKey: string;
  timeoutMs: number;
}

export interface PaymentChargeResponse {
  provider: string;
  externalTxId: string;
}

/** Isolated external payment gateway adapter boundary (kept outside DB transactions). */
export interface PaymentGatewayAdapter {
  charge(req: PaymentChargeRequest): Promise<PaymentChargeResponse>;
}

export interface ErpJournalPostRequest {
  postingKey: string;
  orderId: string;
  amountMinor: number;
  currency: Currency;
}

export interface ErpJournalPostResponse {
  erpRecordId: string;
}

/** Isolated external ERP client adapter supporting deterministic posting-key lookup on retry. */
export interface ErpClientAdapter {
  lookupByPostingKey(postingKey: string): Promise<ErpJournalPostResponse | null>;
  postJournalEntry(req: ErpJournalPostRequest): Promise<ErpJournalPostResponse>;
}
