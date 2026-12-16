import { model, models, Schema, type Model } from 'mongoose';
import { createId } from '@orderflow/common';

/**
 * Durable Inventory-side record of a stock hold for one order.
 *
 * One document per order. Product counters are still the source of truth for
 * availability, but this document is the durable source of truth for which
 * order holds stock and whether that hold can still be confirmed or released.
 */
export const RESERVATION_COLLECTION = 'inventory_reservations';

export const RESERVATION_STATUSES = [
  'ACTIVE',
  /** Intermediate state while an expiry worker holds a lease. */
  'EXPIRING',
  'CONFIRMED',
  'RELEASED',
  'EXPIRED',
] as const;
export type ReservationStatus = (typeof RESERVATION_STATUSES)[number];

/** Statuses that still hold reserved stock. */
export const HOLDING_RESERVATION_STATUSES = ['ACTIVE', 'EXPIRING'] as const;

/** Statuses that will never change again. */
export const TERMINAL_RESERVATION_STATUSES = ['CONFIRMED', 'RELEASED', 'EXPIRED'] as const;

export interface ReservationItem {
  productId: string;
  quantity: number;
}

export interface Reservation {
  _id: string;
  /** Same value as `_id`; explicit so API and recovery queries read clearly. */
  reservationId: string;
  orderId: string;
  userId: string;
  items: ReservationItem[];
  status: ReservationStatus;
  expiresAt: Date;

  confirmedAt?: Date;
  releasedAt?: Date;
  expiredAt?: Date;
  /** `EXPIRY` for the worker, otherwise the caller-supplied release reason. */
  releaseReason?: string;

  /** Lease held by the expiry worker while `status` is `EXPIRING`. */
  expiryLeaseUntil?: Date;
  expiryOwner?: string;
  expiryAttempts?: number;

  createdAt: Date;
  updatedAt: Date;
}

export const RESERVATION_MODEL = Symbol('RESERVATION_MODEL');
export type ReservationModel = Model<Reservation>;

export interface ReservationIndexDefinition {
  keys: Record<string, 1>;
  options: { name: string; unique?: boolean };
}

/**
 * Index definitions shared by the schema and the explicit, non-destructive
 * index migration. `orderId` uniqueness is the idempotency key for reserve.
 */
export const RESERVATION_INDEXES: readonly ReservationIndexDefinition[] = [
  { keys: { reservationId: 1 }, options: { name: 'reservationId_1', unique: true } },
  { keys: { orderId: 1 }, options: { name: 'orderId_1', unique: true } },
  { keys: { status: 1, expiresAt: 1 }, options: { name: 'status_1_expiresAt_1' } },
  {
    keys: { status: 1, expiryLeaseUntil: 1 },
    options: { name: 'status_1_expiryLeaseUntil_1' },
  },
];

const ReservationItemSchema = new Schema<ReservationItem>(
  {
    productId: { type: String, required: true, maxlength: 120 },
    quantity: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
  },
  { _id: false },
);

const ReservationSchema = new Schema<Reservation>(
  {
    _id: { type: String, default: createId },
    reservationId: { type: String, required: true, immutable: true, maxlength: 120 },
    orderId: { type: String, required: true, immutable: true, maxlength: 120 },
    userId: { type: String, required: true, immutable: true, maxlength: 120 },
    items: {
      type: [ReservationItemSchema],
      required: true,
      validate: {
        validator: (items: ReservationItem[]): boolean => Array.isArray(items) && items.length > 0,
        message: 'a reservation must contain at least one item',
      },
    },
    status: {
      type: String,
      required: true,
      enum: RESERVATION_STATUSES,
      default: 'ACTIVE',
    },
    expiresAt: { type: Date, required: true },

    confirmedAt: { type: Date },
    releasedAt: { type: Date },
    expiredAt: { type: Date },
    releaseReason: { type: String, maxlength: 200 },

    expiryLeaseUntil: { type: Date },
    expiryOwner: { type: String, maxlength: 200 },
    expiryAttempts: { type: Number, min: 0, validate: Number.isSafeInteger },
  },
  { timestamps: true, strict: true, collection: RESERVATION_COLLECTION },
);

for (const index of RESERVATION_INDEXES) {
  ReservationSchema.index(index.keys, index.options);
}

export function reservationModelFactory(): ReservationModel {
  return (
    (models.InventoryReservation as ReservationModel | undefined) ??
    model<Reservation>('InventoryReservation', ReservationSchema)
  );
}
