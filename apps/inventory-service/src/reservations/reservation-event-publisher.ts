import { Injectable, Optional } from '@nestjs/common';
import { CorrelationContext, createId, OutboxService } from '@orderflow/common';
import {
  INVENTORY_RELEASED_TOPIC,
  INVENTORY_RESERVATION_CONFIRMED_TOPIC,
  INVENTORY_RESERVATION_EXPIRED_TOPIC,
  INVENTORY_RESERVATION_REQUESTED_TOPIC,
  type EventEnvelope,
  type InventoryReleasedPayload,
  type InventoryReservationConfirmedPayload,
  type InventoryReservationExpiredPayload,
  type InventoryReservationRequestedPayload,
  type OrderCancelReason,
} from '@orderflow/contracts';
import type { ClientSession } from 'mongoose';
import type { Reservation } from './reservation.schema';

const ORDER_CANCEL_REASONS: readonly OrderCancelReason[] = [
  'CUSTOMER',
  'ADMIN',
  'PAYMENT_TERMINAL',
  'PAYMENT_DEADLINE',
  'RESERVATION_FAILED',
];

/**
 * Appends durable Inventory facts to the transactional outbox.
 *
 * Events are written with the reservation state transition (same MongoDB
 * session), so a rolled-back reservation never emits a fact. The relay keeps
 * them pending while Kafka is disabled; enabling Kafka later needs no change
 * here.
 */
@Injectable()
export class ReservationEventPublisher {
  constructor(@Optional() private readonly outbox?: OutboxService) {}

  /** Reservation accepted and stock held. */
  async appendReserved(reservation: Reservation, session?: ClientSession): Promise<void> {
    const payload: InventoryReservationRequestedPayload = {
      orderId: reservation.orderId,
      userId: reservation.userId,
      reservationId: reservation.reservationId,
      items: reservation.items.map((item) => ({
        productId: item.productId,
        quantity: item.quantity,
      })),
      expiresAt: reservation.expiresAt.toISOString(),
    };
    await this.append(
      INVENTORY_RESERVATION_REQUESTED_TOPIC,
      'inventory.reservation.requested',
      reservation,
      this.envelope('inventory.reservation.requested', payload),
      session,
    );
  }

  async appendConfirmed(reservation: Reservation, session?: ClientSession): Promise<void> {
    const payload: InventoryReservationConfirmedPayload = {
      orderId: reservation.orderId,
      reservationId: reservation.reservationId,
      confirmedAt: (reservation.confirmedAt ?? new Date()).toISOString(),
    };
    await this.append(
      INVENTORY_RESERVATION_CONFIRMED_TOPIC,
      'inventory.reservation.confirmed',
      reservation,
      this.envelope('inventory.reservation.confirmed', payload),
      session,
    );
  }

  async appendReleased(reservation: Reservation, session?: ClientSession): Promise<void> {
    const payload: InventoryReleasedPayload = {
      orderId: reservation.orderId,
      reservationId: reservation.reservationId,
      reason: asOrderCancelReason(reservation.releaseReason),
      releasedAt: (reservation.releasedAt ?? new Date()).toISOString(),
    };
    await this.append(
      INVENTORY_RELEASED_TOPIC,
      'inventory.released',
      reservation,
      this.envelope('inventory.released', payload),
      session,
    );
  }

  async appendExpired(reservation: Reservation, session?: ClientSession): Promise<void> {
    const payload: InventoryReservationExpiredPayload = {
      orderId: reservation.orderId,
      reservationId: reservation.reservationId,
      expiredAt: (reservation.expiredAt ?? new Date()).toISOString(),
    };
    await this.append(
      INVENTORY_RESERVATION_EXPIRED_TOPIC,
      'inventory.reservation.expired',
      reservation,
      this.envelope('inventory.reservation.expired', payload),
      session,
    );
  }

  private async append(
    topic: string,
    eventType: string,
    reservation: Reservation,
    envelope: EventEnvelope<unknown>,
    session?: ClientSession,
  ): Promise<void> {
    if (this.outbox === undefined) return;
    await this.outbox.append(
      {
        topic,
        aggregateId: reservation.orderId,
        partitionKey: reservation.orderId,
        envelope,
      },
      session,
    );
  }

  private envelope<TPayload>(eventType: string, payload: TPayload): EventEnvelope<TPayload> {
    return {
      eventId: createId(),
      eventType,
      version: 1,
      correlationId: CorrelationContext.getId() ?? createId(),
      occurredAt: new Date().toISOString(),
      producer: 'inventory-service',
      payload,
    };
  }
}

function asOrderCancelReason(reason: string | undefined): OrderCancelReason {
  return ORDER_CANCEL_REASONS.find((candidate) => candidate === reason) ?? 'CUSTOMER';
}
