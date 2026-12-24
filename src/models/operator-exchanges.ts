import { parseDirectRechargePayout, type DirectRechargePayout } from './direct-recharge-products.js';
import { parseDirectRechargeRecipientValue, type DirectRechargeRecipientValue } from './direct-recharges.js';
import {
  asObject,
  knownValue,
  optionalString,
  optionalTimestamp,
  requiredArray,
  requiredInteger,
  requiredString,
  requiredTimestamp,
  requiredUuid,
} from './model-parsing.js';
import { parseMoney, type Money } from './money.js';

const statuses = [
  'awaitingPayment',
  'paymentFailed',
  'inProgress',
  'rejectedAwaitingRefund',
  'rejectedWithRefund',
  'suspendedDataError',
  'completed',
  'reserved',
  'completing',
  'transferred',
  'pending',
  'partiallyRefundedAwaitingRefund',
  'partiallyRefunded',
  'refundAwaitingApproval',
] as const;

/** The state of an exchange as the operator of its transfer sees it. */
export type OperatorExchangeStatus = (typeof statuses)[number] | 'unknown';
/** How much of an exchange a refund covers. Partial refunds are not generally available yet. */
export type OperatorRefundType = 'full' | 'partial';
/** Where a refund request stands; `pending` waits for a decision by Anis staff. */
export type OperatorRefundStatus = 'pending' | 'approved' | 'rejected';

/** A refund to ask for. Persist it with its idempotency key before sending. */
export interface RequestOperatorRefundRequest {
  /** `full` for the whole exchange. */ type: OperatorRefundType;
  /** Partial only: the amount in the payout currency with exactly three decimals. */ refundedPayout?:
    | string
    | undefined;
  /** Why, in 1 to 100 characters. Anis staff read it; the buyer never sees it. */ reason: string;
}
/** A refund request Anis accepted for a decision. Nothing was refunded yet. */
export interface OperatorRefundAccepted {
  /** The exchange. */ exchangeId: string;
  /** Repeating the same key and request returns the same id. */ requestId: string;
  /** The state of the exchange now. */ exchangeStatus: OperatorExchangeStatus;
}
/** A refund this application asked for. */
export interface OperatorRefundRequest {
  /** The id the refund call returned. */ requestId: string;
  /** Full or partial. */ type: OperatorRefundType | 'unknown';
  /** The amount asked for, on a partial request only. */ refundedPayout?: string;
  /** The reason given. */ reason: string;
  /** Pending until Anis decides. */ status: OperatorRefundStatus | 'unknown';
  /** When it was asked for. */ requestedAt: Date;
  /** When Anis decided. */ decidedAt?: Date;
  /** Why Anis rejected it. */ rejectionReason?: string;
}
/** An exchange on a transfer this application operates: personal data of the recipient, never who bought it. */
export interface OperatorExchange {
  /** The exchange id. */ exchangeId: string;
  /** The exchange number people see. */ number: number;
  /** The state of the exchange. */ status: OperatorExchangeStatus;
  /** The transfer it was bought on. */ transfer: { id: string; title: string };
  /** What the recipient receives, in the transfer's own currency. */ payout: DirectRechargePayout;
  /** The price the buyer paid before the extra fee and commission. */ price: Money;
  /** An extra fee the buyer paid; zero when none. */ extraFee: Money;
  /** The commission the buyer paid. */ commission: Money;
  /** The whole amount the buyer paid. */ total: Money;
  /** Where it is delivered. */ location: { id: string; name?: string };
  /** Recipient values; an optional value the buyer left out is empty. */ recipient: readonly DirectRechargeRecipientValue[];
  /** The note, when there is one. */ note?: string;
  /** The delivery reference, when there is one. */ referenceNumber?: string;
  /** When it was requested. */ requestedAt: Date;
  /** When it was delivered. */ completedAt?: Date;
  /** How much of the payout was refunded so far. */ refundedPayout: string;
  /** The refunds this application asked for, newest first. */ refundRequests: readonly OperatorRefundRequest[];
}

/** Parses an exchange state with a future-value fallback. */
export function parseOperatorExchangeStatus(value: unknown): OperatorExchangeStatus {
  return knownValue(value, statuses);
}
/** Parses one refund request and its decision. */
export function parseOperatorRefundRequest(value: unknown): OperatorRefundRequest {
  const label = 'OperatorRefundRequest';
  const o = asObject(value, label);
  const refundedPayout = optionalString(o, 'refundedPayout', label);
  const decidedAt = optionalTimestamp(o, 'decidedAt', label);
  const rejectionReason = optionalString(o, 'rejectionReason', label);
  return {
    requestId: requiredUuid(o, 'requestId', label),
    type: knownValue(requiredString(o, 'type', label), ['full', 'partial']),
    reason: requiredString(o, 'reason', label),
    status: knownValue(requiredString(o, 'status', label), ['pending', 'approved', 'rejected']),
    requestedAt: requiredTimestamp(o, 'requestedAt', label),
    ...(refundedPayout === undefined ? {} : { refundedPayout }),
    ...(decidedAt === undefined ? {} : { decidedAt }),
    ...(rejectionReason === undefined ? {} : { rejectionReason }),
  };
}
/** Parses one exchange of an operated transfer. */
export function parseOperatorExchange(value: unknown): OperatorExchange {
  const label = 'OperatorExchange';
  const o = asObject(value, label);
  const transfer = asObject(o.transfer, `${label}.transfer`);
  const location = asObject(o.location, `${label}.location`);
  const locationName = optionalString(location, 'name', `${label}.location`);
  const note = optionalString(o, 'note', label);
  const referenceNumber = optionalString(o, 'referenceNumber', label);
  const completedAt = optionalTimestamp(o, 'completedAt', label);
  return {
    exchangeId: requiredUuid(o, 'exchangeId', label),
    number: requiredInteger(o, 'number', label),
    status: parseOperatorExchangeStatus(requiredString(o, 'status', label)),
    transfer: {
      id: requiredUuid(transfer, 'id', `${label}.transfer`),
      title: requiredString(transfer, 'title', `${label}.transfer`),
    },
    payout: parseDirectRechargePayout(o.payout),
    price: parseMoney(o.price),
    extraFee: parseMoney(o.extraFee),
    commission: parseMoney(o.commission),
    total: parseMoney(o.total),
    location: {
      id: requiredUuid(location, 'id', `${label}.location`),
      ...(locationName === undefined ? {} : { name: locationName }),
    },
    recipient: requiredArray(o, 'recipient', label, parseDirectRechargeRecipientValue),
    requestedAt: requiredTimestamp(o, 'requestedAt', label),
    refundedPayout: requiredString(o, 'refundedPayout', label),
    refundRequests: requiredArray(o, 'refundRequests', label, parseOperatorRefundRequest),
    ...(note === undefined ? {} : { note }),
    ...(referenceNumber === undefined ? {} : { referenceNumber }),
    ...(completedAt === undefined ? {} : { completedAt }),
  };
}
/** Parses the acknowledgement of a refund request. */
export function parseOperatorRefundAccepted(value: unknown): OperatorRefundAccepted {
  const label = 'OperatorRefundAccepted';
  const o = asObject(value, label);
  return {
    exchangeId: requiredUuid(o, 'exchangeId', label),
    requestId: requiredUuid(o, 'requestId', label),
    exchangeStatus: parseOperatorExchangeStatus(requiredString(o, 'exchangeStatus', label)),
  };
}
