export const ORDER_CREATED_TOPIC = 'order.created.v1';
export const ORDER_CONFIRMED_TOPIC = 'order.confirmed.v1';
export const ORDER_CANCELLED_TOPIC = 'order.cancelled.v1';
export const ORDER_FAILED_TOPIC = 'order.failed.v1';

export const INVENTORY_RESERVATION_REQUESTED_TOPIC = 'inventory.reservation.requested.v1';
export const INVENTORY_RESERVATION_CONFIRMED_TOPIC = 'inventory.reservation.confirmed.v1';
export const INVENTORY_RESERVATION_FAILED_TOPIC = 'inventory.reservation.failed.v1';
export const INVENTORY_RESERVATION_EXPIRED_TOPIC = 'inventory.reservation.expired.v1';
export const INVENTORY_RESERVATION_CONFIRM_REQUESTED_TOPIC =
  'inventory.reservation.confirm.requested.v1';
export const INVENTORY_RELEASE_REQUESTED_TOPIC = 'inventory.release.requested.v1';
export const INVENTORY_RELEASED_TOPIC = 'inventory.released.v1';

export const PAYMENT_ATTEMPT_REQUESTED_TOPIC = 'payment.attempt.requested.v1';
export const PAYMENT_SUCCEEDED_TOPIC = 'payment.succeeded.v1';
export const PAYMENT_FAILED_TOPIC = 'payment.failed.v1';
export const PAYMENT_REFUND_REQUESTED_TOPIC = 'payment.refund.requested.v1';
export const PAYMENT_REFUNDED_TOPIC = 'payment.refunded.v1';
export const PAYMENT_REFUND_FAILED_TOPIC = 'payment.refund.failed.v1';

export interface EventEnvelope<TPayload> {
  eventId: string;
  eventType: string;
  version: 1;
  correlationId: string;
  causationId?: string;
  occurredAt: string;
  producer: string;
  payload: TPayload;
}

export interface OrderCreatedPayload {
  orderId: string;
  userId: string;
  totalAmountCents: number;
  itemCount: number;
  status: string;
}

export type OrderCreatedEvent = EventEnvelope<OrderCreatedPayload>;

export interface OrderConfirmedPayload {
  orderId: string;
  userId: string;
  paymentId: string;
  totalAmountCents: number;
  currency: string;
  confirmedAt: string;
}

export type OrderCancelReason =
  'CUSTOMER' | 'ADMIN' | 'PAYMENT_TERMINAL' | 'PAYMENT_DEADLINE' | 'RESERVATION_FAILED';

export interface OrderCancelledPayload {
  orderId: string;
  userId: string;
  reason: OrderCancelReason;
  paymentId?: string;
  refundId?: string;
  cancelledAt: string;
}

export type OrderFailureReason =
  'MAX_ATTEMPTS' | 'PAYMENT_DEADLINE' | 'NON_RETRYABLE_PAYMENT' | 'RESERVATION_FAILED';

export interface OrderFailedPayload {
  orderId: string;
  userId: string;
  reason: OrderFailureReason;
  attemptCount: number;
  failedAt: string;
}

export interface ReservationItemPayload {
  productId: string;
  sku?: string;
  quantity: number;
}

export interface InventoryReservationRequestedPayload {
  orderId: string;
  userId: string;
  reservationId: string;
  items: ReservationItemPayload[];
  expiresAt: string;
}

export interface InventoryReservationConfirmedPayload {
  orderId: string;
  reservationId: string;
  confirmedAt: string;
}

export interface InventoryReservationFailedPayload {
  orderId: string;
  reservationId: string;
  reason: 'INSUFFICIENT_STOCK' | 'PRODUCT_INACTIVE' | 'PRODUCT_MISSING' | 'INVALID_REQUEST';
  failedItems?: Array<{ productId: string; requested: number; available: number }>;
  failedAt: string;
}

export interface InventoryReservationExpiredPayload {
  orderId: string;
  reservationId: string;
  expiredAt: string;
}

export interface InventoryReservationConfirmRequestedPayload {
  orderId: string;
  reservationId: string;
  paymentId: string;
  requestedAt: string;
}

export interface InventoryReleaseRequestedPayload {
  orderId: string;
  reservationId: string;
  reason: OrderCancelReason;
  requestedAt: string;
}

export interface InventoryReleasedPayload {
  orderId: string;
  reservationId: string;
  reason: OrderCancelReason;
  releasedAt: string;
}

export interface PaymentAttemptRequestedPayload {
  orderId: string;
  userId: string;
  attemptId: string;
  attemptNumber: number;
  idempotencyKey: string;
  amountCents: number;
  currency: string;
  deadlineAt: string;
  /**
   * Demo-only override for the simulated payment provider. A real provider
   * outcome must come from the provider response, never from this field.
   */
  simulate?: 'SUCCESS' | 'FAILURE';
}

export interface PaymentSucceededPayload {
  orderId: string;
  userId: string;
  paymentId: string;
  attemptNumber: number;
  amountCents: number;
  currency: string;
  succeededAt: string;
}

export interface PaymentFailedPayload {
  orderId: string;
  userId: string;
  paymentId: string;
  attemptNumber: number;
  amountCents: number;
  currency: string;
  /** A provider timeout is reported as FAILED with failureCode TIMEOUT. */
  failureCode: 'DECLINED' | 'INSUFFICIENT_FUNDS' | 'TIMEOUT' | 'PROVIDER_ERROR' | 'UNKNOWN';
  failureReason?: string;
  retryable: boolean;
  failedAt: string;
}

export interface PaymentRefundRequestedPayload {
  orderId: string;
  paymentId: string;
  refundId: string;
  amountCents: number;
  reason: string;
  requestedAt: string;
}

export interface PaymentRefundedPayload {
  orderId: string;
  paymentId: string;
  refundId: string;
  amountCents: number;
  status: 'REFUNDED' | 'PARTIALLY_REFUNDED';
  refundedAt: string;
}

export interface PaymentRefundFailedPayload {
  orderId: string;
  paymentId: string;
  refundId: string;
  reason: string;
  failedAt: string;
}
