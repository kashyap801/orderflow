import {
  type EventEnvelope,
  type InventoryReleasedPayload,
  type InventoryReleaseRequestedPayload,
  type InventoryReservationConfirmRequestedPayload,
  type InventoryReservationConfirmedPayload,
  type InventoryReservationExpiredPayload,
  type InventoryReservationFailedPayload,
  type InventoryReservationRequestedPayload,
  INVENTORY_RELEASED_TOPIC,
  INVENTORY_RELEASE_REQUESTED_TOPIC,
  INVENTORY_RESERVATION_CONFIRMED_TOPIC,
  INVENTORY_RESERVATION_CONFIRM_REQUESTED_TOPIC,
  INVENTORY_RESERVATION_EXPIRED_TOPIC,
  INVENTORY_RESERVATION_FAILED_TOPIC,
  INVENTORY_RESERVATION_REQUESTED_TOPIC,
  type OrderCancelReason,
  type OrderCancelledPayload,
  ORDER_CANCELLED_TOPIC,
  ORDER_CONFIRMED_TOPIC,
  ORDER_CREATED_TOPIC,
  ORDER_FAILED_TOPIC,
  type OrderConfirmedPayload,
  type OrderCreatedPayload,
  type OrderFailedPayload,
  type OrderFailureReason,
  PAYMENT_ATTEMPT_REQUESTED_TOPIC,
  PAYMENT_FAILED_TOPIC,
  PAYMENT_REFUNDED_TOPIC,
  PAYMENT_REFUND_FAILED_TOPIC,
  PAYMENT_REFUND_REQUESTED_TOPIC,
  PAYMENT_SUCCEEDED_TOPIC,
  type PaymentAttemptRequestedPayload,
  type PaymentFailedPayload,
  type PaymentRefundedPayload,
  type PaymentRefundFailedPayload,
  type PaymentRefundRequestedPayload,
  type PaymentSucceededPayload,
} from '@orderflow/contracts';

describe('event contracts', () => {
  it('exports the approved topic names and preserves order.created.v1', () => {
    const topics: Record<string, string> = {
      ORDER_CREATED_TOPIC,
      ORDER_CONFIRMED_TOPIC,
      ORDER_CANCELLED_TOPIC,
      ORDER_FAILED_TOPIC,
      INVENTORY_RESERVATION_REQUESTED_TOPIC,
      INVENTORY_RESERVATION_CONFIRMED_TOPIC,
      INVENTORY_RESERVATION_FAILED_TOPIC,
      INVENTORY_RESERVATION_EXPIRED_TOPIC,
      INVENTORY_RESERVATION_CONFIRM_REQUESTED_TOPIC,
      INVENTORY_RELEASE_REQUESTED_TOPIC,
      INVENTORY_RELEASED_TOPIC,
      PAYMENT_ATTEMPT_REQUESTED_TOPIC,
      PAYMENT_SUCCEEDED_TOPIC,
      PAYMENT_FAILED_TOPIC,
      PAYMENT_REFUND_REQUESTED_TOPIC,
      PAYMENT_REFUNDED_TOPIC,
      PAYMENT_REFUND_FAILED_TOPIC,
    };

    expect(topics).toEqual({
      ORDER_CREATED_TOPIC: 'order.created.v1',
      ORDER_CONFIRMED_TOPIC: 'order.confirmed.v1',
      ORDER_CANCELLED_TOPIC: 'order.cancelled.v1',
      ORDER_FAILED_TOPIC: 'order.failed.v1',
      INVENTORY_RESERVATION_REQUESTED_TOPIC: 'inventory.reservation.requested.v1',
      INVENTORY_RESERVATION_CONFIRMED_TOPIC: 'inventory.reservation.confirmed.v1',
      INVENTORY_RESERVATION_FAILED_TOPIC: 'inventory.reservation.failed.v1',
      INVENTORY_RESERVATION_EXPIRED_TOPIC: 'inventory.reservation.expired.v1',
      INVENTORY_RESERVATION_CONFIRM_REQUESTED_TOPIC: 'inventory.reservation.confirm.requested.v1',
      INVENTORY_RELEASE_REQUESTED_TOPIC: 'inventory.release.requested.v1',
      INVENTORY_RELEASED_TOPIC: 'inventory.released.v1',
      PAYMENT_ATTEMPT_REQUESTED_TOPIC: 'payment.attempt.requested.v1',
      PAYMENT_SUCCEEDED_TOPIC: 'payment.succeeded.v1',
      PAYMENT_FAILED_TOPIC: 'payment.failed.v1',
      PAYMENT_REFUND_REQUESTED_TOPIC: 'payment.refund.requested.v1',
      PAYMENT_REFUNDED_TOPIC: 'payment.refunded.v1',
      PAYMENT_REFUND_FAILED_TOPIC: 'payment.refund.failed.v1',
    });
  });

  it('keeps the existing envelope compatible without causationId', () => {
    const payload: OrderCreatedPayload = {
      orderId: 'order-1',
      userId: 'user-1',
      totalAmountCents: 1999,
      itemCount: 1,
      status: 'PENDING',
    };
    const envelope: EventEnvelope<OrderCreatedPayload> = {
      eventId: 'event-1',
      eventType: 'ORDER_CREATED',
      version: 1,
      correlationId: 'correlation-1',
      occurredAt: '2026-12-06T10:00:00.000Z',
      producer: 'order-service',
      payload,
    };

    expect(envelope.version).toBe(1);
    expect(envelope.causationId).toBeUndefined();
    expect(envelope.payload).toEqual(payload);
  });

  it('supports an optional causationId on the envelope', () => {
    const envelope: EventEnvelope<Record<string, never>> = {
      eventId: 'event-2',
      eventType: 'inventory.reservation.requested',
      version: 1,
      correlationId: 'correlation-1',
      causationId: 'event-1',
      occurredAt: '2026-12-06T10:00:01.000Z',
      producer: 'order-service',
      payload: {},
    };

    expect(envelope.causationId).toBe('event-1');
  });

  it('compiles the order payload and reason unions', () => {
    const cancelReason: OrderCancelReason = 'PAYMENT_DEADLINE';
    const failureReason: OrderFailureReason = 'MAX_ATTEMPTS';

    const confirmed: OrderConfirmedPayload = {
      orderId: 'order-1',
      userId: 'user-1',
      paymentId: 'payment-1',
      totalAmountCents: 1999,
      currency: 'USD',
      confirmedAt: '2026-12-06T10:05:00.000Z',
    };
    const cancelled: OrderCancelledPayload = {
      orderId: 'order-1',
      userId: 'user-1',
      reason: cancelReason,
      paymentId: 'payment-1',
      refundId: 'refund-1',
      cancelledAt: '2026-12-06T10:06:00.000Z',
    };
    const failed: OrderFailedPayload = {
      orderId: 'order-1',
      userId: 'user-1',
      reason: failureReason,
      attemptCount: 3,
      failedAt: '2026-12-06T10:15:00.000Z',
    };

    expect([confirmed.currency, cancelled.reason, failed.attemptCount]).toEqual([
      'USD',
      'PAYMENT_DEADLINE',
      3,
    ]);
  });

  it('compiles the inventory reservation payloads', () => {
    const requested: InventoryReservationRequestedPayload = {
      orderId: 'order-1',
      userId: 'user-1',
      reservationId: 'reservation-1',
      items: [{ productId: 'product-1', sku: 'SKU-1', quantity: 2 }],
      expiresAt: '2026-12-06T10:15:00.000Z',
    };
    const confirmed: InventoryReservationConfirmedPayload = {
      orderId: 'order-1',
      reservationId: 'reservation-1',
      confirmedAt: '2026-12-06T10:05:00.000Z',
    };
    const failed: InventoryReservationFailedPayload = {
      orderId: 'order-1',
      reservationId: 'reservation-1',
      reason: 'INSUFFICIENT_STOCK',
      failedItems: [{ productId: 'product-1', requested: 2, available: 1 }],
      failedAt: '2026-12-06T10:01:00.000Z',
    };
    const expired: InventoryReservationExpiredPayload = {
      orderId: 'order-1',
      reservationId: 'reservation-1',
      expiredAt: '2026-12-06T10:15:00.000Z',
    };
    const confirmRequested: InventoryReservationConfirmRequestedPayload = {
      orderId: 'order-1',
      reservationId: 'reservation-1',
      paymentId: 'payment-1',
      requestedAt: '2026-12-06T10:05:00.000Z',
    };
    const releaseRequested: InventoryReleaseRequestedPayload = {
      orderId: 'order-1',
      reservationId: 'reservation-1',
      reason: 'PAYMENT_TERMINAL',
      requestedAt: '2026-12-06T10:15:00.000Z',
    };
    const released: InventoryReleasedPayload = {
      orderId: 'order-1',
      reservationId: 'reservation-1',
      reason: 'PAYMENT_TERMINAL',
      releasedAt: '2026-12-06T10:15:01.000Z',
    };

    expect([
      requested.items[0]?.quantity,
      confirmed.reservationId,
      failed.reason,
      expired.expiredAt,
      confirmRequested.paymentId,
      releaseRequested.reason,
      released.reason,
    ]).toEqual([
      2,
      'reservation-1',
      'INSUFFICIENT_STOCK',
      '2026-12-06T10:15:00.000Z',
      'payment-1',
      'PAYMENT_TERMINAL',
      'PAYMENT_TERMINAL',
    ]);
  });

  it('compiles the payment attempt and refund payloads', () => {
    const attempt: PaymentAttemptRequestedPayload = {
      orderId: 'order-1',
      userId: 'user-1',
      attemptId: 'attempt-1',
      attemptNumber: 1,
      idempotencyKey: 'checkout-order-1-attempt-1',
      amountCents: 1999,
      currency: 'USD',
      deadlineAt: '2026-12-06T10:15:00.000Z',
      simulate: 'SUCCESS',
    };
    const succeeded: PaymentSucceededPayload = {
      orderId: 'order-1',
      userId: 'user-1',
      paymentId: 'payment-1',
      attemptNumber: 1,
      amountCents: 1999,
      currency: 'USD',
      succeededAt: '2026-12-06T10:04:00.000Z',
    };
    const failed: PaymentFailedPayload = {
      orderId: 'order-1',
      userId: 'user-1',
      paymentId: 'payment-2',
      attemptNumber: 2,
      amountCents: 1999,
      currency: 'USD',
      failureCode: 'TIMEOUT',
      failureReason: 'Simulated provider timeout',
      retryable: true,
      failedAt: '2026-12-06T10:10:00.000Z',
    };
    const refundRequested: PaymentRefundRequestedPayload = {
      orderId: 'order-1',
      paymentId: 'payment-1',
      refundId: 'refund-1',
      amountCents: 1999,
      reason: 'ORDER_CANCELLED',
      requestedAt: '2026-12-06T10:20:00.000Z',
    };
    const refunded: PaymentRefundedPayload = {
      orderId: 'order-1',
      paymentId: 'payment-1',
      refundId: 'refund-1',
      amountCents: 1999,
      status: 'REFUNDED',
      refundedAt: '2026-12-06T10:20:01.000Z',
    };
    const refundFailed: PaymentRefundFailedPayload = {
      orderId: 'order-1',
      paymentId: 'payment-1',
      refundId: 'refund-1',
      reason: 'Provider rejected refund',
      failedAt: '2026-12-06T10:20:02.000Z',
    };

    expect([
      attempt.attemptNumber,
      attempt.simulate,
      succeeded.currency,
      failed.failureCode,
      refundRequested.refundId,
      refunded.status,
      refundFailed.reason,
    ]).toEqual([
      1,
      'SUCCESS',
      'USD',
      'TIMEOUT',
      'refund-1',
      'REFUNDED',
      'Provider rejected refund',
    ]);
  });
});
