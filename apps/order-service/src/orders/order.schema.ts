import { model, models, Schema, type Model } from 'mongoose';
import { createId } from '@orderflow/common';

export const ORDER_STATUSES = [
  'PENDING',
  'CONFIRMED',
  'PROCESSING',
  'SHIPPED',
  'DELIVERED',
  'CANCELLED',
  'FAILED',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const PAYMENT_STATUSES = [
  'PENDING',
  'SUCCESS',
  'FAILED',
  'REFUNDED',
  'PARTIALLY_REFUNDED',
] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export interface OrderItem {
  productId: string;
  sku: string;
  name: string;
  quantity: number;
  unitPriceCents: number;
  lineTotalCents: number;
}

export interface OrderHistoryEntry {
  status: OrderStatus;
  note?: string;
  at: Date;
}

/**
 * Order-side mirror of the Inventory reservation state. It is intentionally
 * separate from the order lifecycle: a paid order can exist while its
 * reservation still needs confirming, and stock must never be reported as sold
 * merely because a payment succeeded.
 */
export const RESERVATION_STATUSES = ['ACTIVE', 'CONFIRMED', 'RELEASED', 'FAILED'] as const;
export type ReservationStatus = (typeof RESERVATION_STATUSES)[number];

export const RESERVATION_SYNC_OPERATIONS = ['CONFIRM', 'RELEASE'] as const;
export type ReservationSyncOperation = (typeof RESERVATION_SYNC_OPERATIONS)[number];

/**
 * Durable marker for an Inventory operation that could not be completed
 * inline. The existing recovery worker leases the marker and retries the
 * idempotent Inventory call; the order is never rolled back just because the
 * Inventory service was temporarily unavailable.
 */
export interface ReservationSync {
  operation: ReservationSyncOperation;
  reason?: string;
  lastError?: string;
  attempts: number;
  lastAttemptAt?: Date;
  leaseUntil?: Date;
  owner?: string;
}

/**
 * Additive audit trail for verified payment synchronizations. Existing orders
 * simply have no entries until their next verified sync; no migration is
 * required because the array is appended on demand.
 */
export interface PaymentAuditEntry {
  paymentId: string;
  status: PaymentStatus;
  source: 'PAYMENT_SERVICE';
  at: Date;
  /** Present when a recovery worker had to make a decision without a user. */
  note?: string;
}

export interface Order {
  _id: string;
  orderId: string;
  userId: string;
  items: OrderItem[];
  totalAmount: number;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  history: OrderHistoryEntry[];
  paymentAudit: PaymentAuditEntry[];
  /** Inventory reservation bound to this order, once it exists. */
  reservationId?: string;
  reservationStatus?: ReservationStatus;
  /** Present only while an Inventory operation still needs to be retried. */
  reservationSync?: ReservationSync;
  createdAt: Date;
  updatedAt: Date;
}

export const ORDER_MODEL = Symbol('ORDER_MODEL');
export type OrderModel = Model<Order>;

const OrderItemSchema = new Schema<OrderItem>(
  {
    productId: { type: String, required: true },
    sku: { type: String, required: true },
    name: { type: String, required: true },
    quantity: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    unitPriceCents: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
    lineTotalCents: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
  },
  { _id: false },
);

const HistorySchema = new Schema<OrderHistoryEntry>(
  {
    status: { type: String, required: true, enum: ORDER_STATUSES },
    note: { type: String, maxlength: 500 },
    at: { type: Date, required: true, default: () => new Date() },
  },
  { _id: false },
);

const PaymentAuditSchema = new Schema<PaymentAuditEntry>(
  {
    paymentId: { type: String, required: true, maxlength: 120 },
    status: { type: String, required: true, enum: PAYMENT_STATUSES },
    source: { type: String, required: true, enum: ['PAYMENT_SERVICE'] },
    at: { type: Date, required: true, default: () => new Date() },
    note: { type: String, maxlength: 500 },
  },
  { _id: false },
);

const ReservationSyncSchema = new Schema<ReservationSync>(
  {
    operation: { type: String, required: true, enum: RESERVATION_SYNC_OPERATIONS },
    reason: { type: String, maxlength: 200 },
    lastError: { type: String, maxlength: 500 },
    attempts: { type: Number, required: true, min: 0, default: 0 },
    lastAttemptAt: { type: Date },
    leaseUntil: { type: Date },
    owner: { type: String, maxlength: 200 },
  },
  { _id: false },
);

export interface OrderIndexDefinition {
  keys: Record<string, 1 | -1>;
  options: { name: string; unique?: boolean };
}

/**
 * Index definitions shared by the schema and the explicit migration.
 * Declaring them once avoids drift between the runtime schema and migration.
 */
export const ORDER_INDEXES: readonly OrderIndexDefinition[] = [
  { keys: { userId: 1, createdAt: -1 }, options: { name: 'userId_1_createdAt_-1' } },
  { keys: { status: 1, createdAt: -1 }, options: { name: 'status_1_createdAt_-1' } },
  {
    keys: { 'reservationSync.operation': 1, 'reservationSync.leaseUntil': 1 },
    options: { name: 'reservationSync_operation_1_reservationSync.leaseUntil_1' },
  },
];

export const ORDER_COLLECTION = 'orders';

const OrderSchema = new Schema<Order>(
  {
    _id: { type: String, default: createId },
    orderId: { type: String, required: true, unique: true },
    userId: { type: String, required: true, index: true },
    items: { type: [OrderItemSchema], required: true },
    totalAmount: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
    status: { type: String, required: true, enum: ORDER_STATUSES, default: 'PENDING' },
    paymentStatus: { type: String, required: true, enum: PAYMENT_STATUSES, default: 'PENDING' },
    history: { type: [HistorySchema], required: true },
    paymentAudit: { type: [PaymentAuditSchema], default: [] },
    reservationId: { type: String, maxlength: 120 },
    reservationStatus: { type: String, enum: RESERVATION_STATUSES },
    reservationSync: { type: ReservationSyncSchema },
  },
  { timestamps: true, strict: true, collection: ORDER_COLLECTION },
);

for (const index of ORDER_INDEXES) {
  OrderSchema.index(index.keys, index.options);
}

export function orderModelFactory(): OrderModel {
  return (models.Order as OrderModel | undefined) ?? model<Order>('Order', OrderSchema);
}
