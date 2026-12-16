import { model, models, Schema, type Model } from 'mongoose';
import { createId } from '@orderflow/common';

/**
 * Durable Order-side record of a single payment attempt. One order may have
 * several attempts over its lifetime, but at most one is active at a time.
 *
 * The collection is intentionally separate from `orders`: increment 3.1.4.1
 * must not change the legacy order document or checkout flow.
 */
export const PAYMENT_ATTEMPT_COLLECTION = 'payment_attempts';

/**
 * Orders do not persist a currency column today. This mirrors
 * `OrdersService.ORDER_CURRENCY` and is intentionally a single source of truth
 * for attempt issuance until multi-currency support exists.
 */
export const PAYMENT_ATTEMPT_CURRENCY = 'USD';

export const PAYMENT_ATTEMPT_STATUSES = [
  'PENDING',
  'AUTHORIZED',
  'FENCING',
  'ABANDONED',
  'EXPIRED',
  'PAID',
] as const;
export type PaymentAttemptStatus = (typeof PAYMENT_ATTEMPT_STATUSES)[number];

/** Statuses that hold `activeAttemptKey` and block a second active attempt. */
export const ACTIVE_PAYMENT_ATTEMPT_STATUSES = ['PENDING', 'AUTHORIZED', 'FENCING'] as const;

/** Statuses that must atomically clear `activeAttemptKey`. */
export const TERMINAL_PAYMENT_ATTEMPT_STATUSES = ['ABANDONED', 'EXPIRED', 'PAID'] as const;
export type TerminalPaymentAttemptStatus = (typeof TERMINAL_PAYMENT_ATTEMPT_STATUSES)[number];

export const PAYMENT_ATTEMPT_FENCE_REASONS = [
  'ORDER_CANCELLED',
  'ORDER_NOT_PAYABLE',
  'WINDOW_EXPIRED',
  'PAYMENT_ABANDONED',
  'RECOVERY',
] as const;
export type PaymentAttemptFenceReason = (typeof PAYMENT_ATTEMPT_FENCE_REASONS)[number];

export interface PaymentAttempt {
  _id: string;
  /** Same value as `_id`; explicit so API and recovery queries read clearly. */
  attemptId: string;
  orderId: string;
  userId: string;
  attemptNumber: number;
  /** Deterministic: `payment-attempt:<orderId>:<attemptNumber>`. */
  idempotencyKey: string;
  /** Always derived from the persisted order total, in minor units. */
  amountCents: number;
  currency: string;
  /** Stable across token refreshes for the same attempt. */
  authorizationId: string;
  status: PaymentAttemptStatus;

  /** Bound only by authorize/reconcile in later increments; never inferred. */
  paymentIntentId?: string;
  deadlineAt: Date;
  issuedAt: Date;

  authorizedAt?: Date;
  fencedAt?: Date;
  fenceId?: string;
  fenceReason?: PaymentAttemptFenceReason;
  abandonedAt?: Date;
  expiredAt?: Date;
  paidAt?: Date;

  lastReconciledAt?: Date;
  recoveryLeaseUntil?: Date;
  recoveryOwner?: string;
  recoveryAttempts?: number;

  /**
   * Equals `orderId` while the attempt is PENDING, AUTHORIZED or FENCING.
   * Terminal transitions must `$unset` this field in the same update, never
   * write `null`, so the sparse unique index keeps its invariant.
   */
  activeAttemptKey?: string;

  createdAt: Date;
  updatedAt: Date;
}

export const PAYMENT_ATTEMPT_MODEL = Symbol('PAYMENT_ATTEMPT_MODEL');
export type PaymentAttemptModel = Model<PaymentAttempt>;

export interface PaymentAttemptIndexDefinition {
  keys: Record<string, 1>;
  options: { name: string; unique?: boolean; sparse?: boolean };
}

/**
 * Exact index definitions shared by the schema and the explicit migration.
 * Declaring them once avoids drift between `schema.indexes()` and the
 * standalone migration.
 */
export const PAYMENT_ATTEMPT_INDEXES: readonly PaymentAttemptIndexDefinition[] = [
  { keys: { attemptId: 1 }, options: { name: 'attemptId_1', unique: true } },
  {
    keys: { orderId: 1, attemptNumber: 1 },
    options: { name: 'orderId_1_attemptNumber_1', unique: true },
  },
  { keys: { idempotencyKey: 1 }, options: { name: 'idempotencyKey_1', unique: true } },
  { keys: { authorizationId: 1 }, options: { name: 'authorizationId_1', unique: true } },
  {
    keys: { paymentIntentId: 1 },
    options: { name: 'paymentIntentId_1', unique: true, sparse: true },
  },
  { keys: { fenceId: 1 }, options: { name: 'fenceId_1', unique: true, sparse: true } },
  {
    keys: { activeAttemptKey: 1 },
    options: { name: 'activeAttemptKey_1', unique: true, sparse: true },
  },
  { keys: { orderId: 1, status: 1 }, options: { name: 'orderId_1_status_1' } },
  { keys: { status: 1, deadlineAt: 1 }, options: { name: 'status_1_deadlineAt_1' } },
  { keys: { status: 1, updatedAt: 1 }, options: { name: 'status_1_updatedAt_1' } },
];

/**
 * Reject `null` and empty strings on sparse fields. A sparse unique index
 * excludes absent fields, but still indexes explicit `null` values, so these
 * fields must be omitted rather than cleared with `null`.
 */
const omitNullAndEmpty = {
  validator: (value: unknown): boolean => value !== null && value !== '',
  message: 'must be omitted instead of null or an empty string',
};

const PaymentAttemptSchema = new Schema<PaymentAttempt>(
  {
    _id: { type: String, default: createId },
    attemptId: { type: String, required: true, immutable: true, maxlength: 120 },
    orderId: { type: String, required: true, immutable: true, maxlength: 120 },
    userId: { type: String, required: true, immutable: true, maxlength: 120 },
    attemptNumber: {
      type: Number,
      required: true,
      immutable: true,
      min: 1,
      validate: Number.isSafeInteger,
    },
    idempotencyKey: { type: String, required: true, immutable: true, maxlength: 200 },
    amountCents: {
      type: Number,
      required: true,
      immutable: true,
      min: 0,
      validate: Number.isSafeInteger,
    },
    currency: {
      type: String,
      required: true,
      immutable: true,
      maxlength: 3,
      match: /^[A-Z]{3}$/,
    },
    authorizationId: { type: String, required: true, immutable: true, maxlength: 200 },
    status: {
      type: String,
      required: true,
      enum: PAYMENT_ATTEMPT_STATUSES,
      default: 'PENDING',
    },

    paymentIntentId: { type: String, maxlength: 120, validate: omitNullAndEmpty },
    deadlineAt: { type: Date, required: true, immutable: true },
    issuedAt: { type: Date, required: true, immutable: true },

    authorizedAt: { type: Date },
    fencedAt: { type: Date },
    fenceId: { type: String, maxlength: 200, validate: omitNullAndEmpty },
    fenceReason: { type: String, enum: PAYMENT_ATTEMPT_FENCE_REASONS },
    abandonedAt: { type: Date },
    expiredAt: { type: Date },
    paidAt: { type: Date },

    lastReconciledAt: { type: Date },
    recoveryLeaseUntil: { type: Date },
    recoveryOwner: { type: String, maxlength: 120 },
    recoveryAttempts: { type: Number, min: 0, validate: Number.isSafeInteger },

    activeAttemptKey: { type: String, maxlength: 120, validate: omitNullAndEmpty },
  },
  { timestamps: true, strict: true, collection: PAYMENT_ATTEMPT_COLLECTION },
);

for (const index of PAYMENT_ATTEMPT_INDEXES) {
  PaymentAttemptSchema.index(index.keys, index.options);
}

/**
 * Terminal transitions must clear `activeAttemptKey` in the same atomic update.
 * Later increments must use this helper (or return the identical update shape)
 * so the unique sparse index cannot be bypassed.
 */
export function terminalPaymentAttemptUpdate(
  status: TerminalPaymentAttemptStatus,
  at: Date,
): { $set: Record<string, unknown>; $unset: { activeAttemptKey: '' } } {
  const timestampField =
    status === 'ABANDONED' ? 'abandonedAt' : status === 'EXPIRED' ? 'expiredAt' : 'paidAt';

  return {
    $set: { status, [timestampField]: at },
    $unset: { activeAttemptKey: '' },
  };
}

export function paymentAttemptModelFactory(): PaymentAttemptModel {
  return (
    (models.PaymentAttempt as PaymentAttemptModel | undefined) ??
    model<PaymentAttempt>('PaymentAttempt', PaymentAttemptSchema)
  );
}
