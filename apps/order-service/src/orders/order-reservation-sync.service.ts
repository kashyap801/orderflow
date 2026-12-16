import { Inject, Injectable, Optional } from '@nestjs/common';
import { AppLogger } from '@orderflow/common';
import type { FilterQuery, UpdateQuery } from 'mongoose';
import {
  INVENTORY_RESERVATION_CLIENT,
  type InventoryReservationClient,
  type ReservationItemBinding,
  type ReservationOutcome,
  type ReservationRecord,
} from './inventory-reservation-client';
import { ORDER_MODEL, type Order, type OrderModel, type ReservationStatus } from './order.schema';

/** Minimal order projection needed to confirm or release its reservation. */
export interface ReservationReference {
  _id: string;
  reservationId?: string;
  reservationStatus?: ReservationStatus;
}

export type ConfirmReservationOutcome =
  | { state: 'CONFIRMED' }
  | { state: 'NO_RESERVATION' }
  | { state: 'FAILED'; code: string }
  | { state: 'DEFERRED'; reason: string };

export type ReleaseReservationOutcome =
  | { state: 'RELEASED' }
  | { state: 'ALREADY_RELEASED' }
  | { state: 'CONFIRMED' }
  | { state: 'NO_RESERVATION' }
  | { state: 'DEFERRED'; reason: string };

export interface ReservationRecoveryOptions {
  limit: number;
  leaseMs: number;
  backoffMaxMs: number;
  owner: string;
}

export interface ReservationRecoveryResult {
  examined: number;
  claimed: number;
  resolved: number;
  deferred: number;
}

interface ReservationLeaseFence {
  owner: string;
  operation: 'CONFIRM' | 'RELEASE';
}

const DEFAULT_BACKOFF_MAX_MS = 300_000;

/**
 * Owns the Order-side mirror of the Inventory reservation binding.
 *
 * All Inventory calls are idempotent on the Inventory side. This service only
 * records the durable outcome on the order: a confirmed/released reservation is
 * terminal, while an Inventory outage is kept as `reservationSync` so the
 * existing recovery worker can retry it later. It never treats a caller-supplied
 * quantity or price as authoritative.
 */
@Injectable()
export class OrderReservationSyncService {
  private readonly logger: AppLogger | undefined;

  constructor(
    @Inject(ORDER_MODEL) private readonly orders: OrderModel,
    @Inject(INVENTORY_RESERVATION_CLIENT)
    private readonly reservations: InventoryReservationClient,
    @Optional() logger?: AppLogger,
  ) {
    this.logger = logger?.withContext('OrderReservations');
  }

  reserve(
    orderId: string,
    userId: string,
    items: readonly ReservationItemBinding[],
  ): Promise<ReservationOutcome> {
    return this.reservations.reserve({ orderId, userId, items });
  }

  /**
   * Confirms the order's reservation. A confirmed or missing binding is
   * terminal; an Inventory outage is recorded and left for recovery.
   */
  async confirm(
    order: ReservationReference,
    fence?: ReservationLeaseFence,
  ): Promise<ConfirmReservationOutcome> {
    if (order.reservationStatus === 'CONFIRMED') {
      await this.clearSync(order._id, fence);
      return { state: 'CONFIRMED' };
    }
    if (order.reservationId === undefined) {
      await this.clearSync(order._id, fence);
      return { state: 'NO_RESERVATION' };
    }

    const outcome = await this.call('confirm', () =>
      this.reservations.confirm(order.reservationId as string),
    );
    return this.applyConfirm(order, outcome, fence);
  }

  /**
   * Releases the order's reservation unless it is already confirmed. A
   * confirmed reservation is never released by a normal cancellation.
   */
  async release(
    order: ReservationReference,
    reason?: string,
    fence?: ReservationLeaseFence,
  ): Promise<ReleaseReservationOutcome> {
    if (order.reservationStatus === 'CONFIRMED') {
      await this.clearSync(order._id, fence);
      return { state: 'CONFIRMED' };
    }
    if (order.reservationStatus === 'RELEASED') {
      await this.clearSync(order._id, fence);
      return { state: 'ALREADY_RELEASED' };
    }
    if (order.reservationId === undefined) {
      await this.clearSync(order._id, fence);
      return { state: 'NO_RESERVATION' };
    }

    const outcome = await this.call('release', () =>
      this.reservations.release(order.reservationId as string, reason),
    );
    return this.applyRelease(order, outcome, fence);
  }

  /**
   * Best-effort release for a reservation whose order document could not be
   * persisted. There is no order row to carry recovery state, so the durable
   * reservation (which expires on its hold deadline) is the recovery record; a
   * failed release is logged with both bindings for operational follow-up.
   */
  async releaseDetached(orderId: string, reservationId: string): Promise<void> {
    const outcome = await this.call('release', () =>
      this.reservations.release(reservationId, 'ORDER_PERSIST_FAILED'),
    );
    if (outcome.state === 'OK' || outcome.state === 'NOT_FOUND') return;
    if (outcome.state === 'REJECTED' && outcome.code === 'RESERVATION_TERMINAL') return;

    this.logger?.error(
      `Could not release reservation ${reservationId} for unpersisted order ${orderId}: ${
        outcome.state === 'REJECTED' ? outcome.code : outcome.reason
      }`,
    );
  }

  /** Leased recovery of orders whose reservation operation is still pending. */
  async recoverBatch(options: ReservationRecoveryOptions): Promise<ReservationRecoveryResult> {
    const result: ReservationRecoveryResult = {
      examined: 0,
      claimed: 0,
      resolved: 0,
      deferred: 0,
    };
    const now = new Date();

    const candidates = await this.orders
      .find({
        'reservationSync.operation': { $exists: true },
        $or: [
          { 'reservationSync.leaseUntil': { $exists: false } },
          { 'reservationSync.leaseUntil': { $lte: now } },
        ],
      })
      .sort({ updatedAt: 1 })
      .limit(options.limit)
      .exec();

    result.examined = candidates.length;

    for (const candidate of candidates) {
      const claimed = await this.claim(candidate, options, now);
      if (claimed === null) continue;
      result.claimed += 1;

      try {
        const operation = claimed.reservationSync?.operation;
        const fence = this.fenceFor(claimed, options.owner);
        const outcome =
          operation === 'CONFIRM'
            ? await this.confirm(claimed, fence ?? undefined)
            : await this.release(claimed, claimed.reservationSync?.reason, fence ?? undefined);

        if (outcome.state === 'DEFERRED') {
          result.deferred += 1;
          await this.defer(claimed, options);
        } else {
          result.resolved += 1;
        }
      } catch (error) {
        result.deferred += 1;
        this.logger?.warn(
          `Reservation recovery failed for order ${claimed._id}: ${
            error instanceof Error ? error.message : 'unknown error'
          }`,
        );
        await this.defer(claimed, options);
      }
    }

    return result;
  }

  private async applyConfirm(
    order: ReservationReference,
    outcome: ReservationOutcome,
    fence?: ReservationLeaseFence,
  ): Promise<ConfirmReservationOutcome> {
    switch (outcome.state) {
      case 'OK':
        if (outcome.reservation.status !== 'CONFIRMED') {
          await this.recordSync(
            order._id,
            'CONFIRM',
            'INVENTORY_INVALID_RESPONSE',
            undefined,
            fence,
          );
          return { state: 'DEFERRED', reason: 'INVENTORY_INVALID_RESPONSE' };
        }
        await this.settle(order, 'CONFIRMED', fence);
        return { state: 'CONFIRMED' };
      case 'REJECTED':
        if (retryable(outcome.code)) {
          await this.recordSync(order._id, 'CONFIRM', outcome.code, outcome.message, fence);
          return { state: 'DEFERRED', reason: outcome.code };
        }
        if (outcome.code === 'RESERVATION_CONFIRMED') {
          await this.settle(order, 'CONFIRMED', fence);
          return { state: 'CONFIRMED' };
        }
        // The hold expired or was released while the payment succeeded. Stock
        // can no longer be confirmed, so keep the paid order recoverable but
        // never mark it fulfilment-ready.
        await this.settle(order, 'FAILED', fence);
        return { state: 'FAILED', code: outcome.code };
      case 'NOT_FOUND':
        await this.settle(order, 'FAILED', fence);
        return { state: 'FAILED', code: 'RESERVATION_NOT_FOUND' };
      case 'UNAVAILABLE':
        await this.recordSync(order._id, 'CONFIRM', 'INVENTORY_UNAVAILABLE', outcome.reason, fence);
        return { state: 'DEFERRED', reason: 'INVENTORY_UNAVAILABLE' };
    }
  }

  private async applyRelease(
    order: ReservationReference,
    outcome: ReservationOutcome,
    fence?: ReservationLeaseFence,
  ): Promise<ReleaseReservationOutcome> {
    switch (outcome.state) {
      case 'OK':
        await this.settle(order, 'RELEASED', fence);
        return { state: 'RELEASED' };
      case 'NOT_FOUND':
        // Nothing holds stock on the Inventory side, so the binding is settled.
        await this.settle(order, 'RELEASED', fence);
        return { state: 'RELEASED' };
      case 'REJECTED':
        if (retryable(outcome.code)) {
          await this.recordSync(order._id, 'RELEASE', outcome.code, outcome.message, fence);
          return { state: 'DEFERRED', reason: outcome.code };
        }
        if (outcome.code === 'RESERVATION_CONFIRMED') {
          // A confirmed hold already captured the stock; releasing it would
          // return stock that was sold.
          await this.settle(order, 'CONFIRMED', fence);
          return { state: 'CONFIRMED' };
        }
        // The hold already expired or was released: stock is not held.
        await this.settle(order, 'RELEASED', fence);
        return { state: 'RELEASED' };
      case 'UNAVAILABLE':
        await this.recordSync(order._id, 'RELEASE', 'INVENTORY_UNAVAILABLE', outcome.reason, fence);
        return { state: 'DEFERRED', reason: 'INVENTORY_UNAVAILABLE' };
    }
  }

  private async call(
    operation: 'confirm' | 'release',
    request: () => Promise<ReservationOutcome>,
  ): Promise<ReservationOutcome> {
    try {
      return await request();
    } catch (error) {
      this.logger?.warn(
        `Inventory ${operation} request failed: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
      return {
        state: 'UNAVAILABLE',
        reason: error instanceof Error ? error.message : 'unknown error',
      };
    }
  }

  private async settle(
    order: ReservationReference,
    status: ReservationStatus,
    fence?: ReservationLeaseFence,
  ): Promise<void> {
    const filter: FilterQuery<Order> = { _id: order._id };
    if (order.reservationId !== undefined) filter.reservationId = order.reservationId;
    if (fence !== undefined) {
      filter['reservationSync.operation'] = fence.operation;
      filter['reservationSync.owner'] = fence.owner;
      filter['reservationSync.leaseUntil'] = { $gt: new Date() };
    }
    const update: UpdateQuery<Order> = {
      $set: { reservationStatus: status },
      $unset: { reservationSync: '' },
    };
    await this.orders.updateOne(filter, update).exec();
  }

  private async recordSync(
    orderId: string,
    operation: 'CONFIRM' | 'RELEASE',
    reason: string,
    lastError?: string,
    fence?: ReservationLeaseFence,
  ): Promise<void> {
    const filter: FilterQuery<Order> = { _id: orderId };
    if (fence !== undefined) {
      filter['reservationSync.operation'] = fence.operation;
      filter['reservationSync.owner'] = fence.owner;
      filter['reservationSync.leaseUntil'] = { $gt: new Date() };
    }
    const update: UpdateQuery<Order> = {
      $set: {
        'reservationSync.operation': operation,
        'reservationSync.reason': reason,
        'reservationSync.lastAttemptAt': new Date(),
        ...(lastError === undefined
          ? {}
          : { 'reservationSync.lastError': lastError.slice(0, 500) }),
      },
      $inc: { 'reservationSync.attempts': 1 },
    };
    await this.orders.updateOne(filter, update).exec();
  }

  private async clearSync(orderId: string, fence?: ReservationLeaseFence): Promise<void> {
    const filter: FilterQuery<Order> = {
      _id: orderId,
      'reservationSync.operation': { $exists: true },
    };
    if (fence !== undefined) {
      filter['reservationSync.operation'] = fence.operation;
      filter['reservationSync.owner'] = fence.owner;
      filter['reservationSync.leaseUntil'] = { $gt: new Date() };
    }
    await this.orders
      .updateOne(filter, {
        $unset: { reservationSync: '' },
      })
      .exec();
  }

  private async claim(
    candidate: Order,
    options: ReservationRecoveryOptions,
    now: Date,
  ): Promise<Order | null> {
    const operation = candidate.reservationSync?.operation;
    if (operation === undefined) return null;

    return this.orders
      .findOneAndUpdate(
        {
          _id: candidate._id,
          'reservationSync.operation': operation,
          $or: [
            { 'reservationSync.leaseUntil': { $exists: false } },
            { 'reservationSync.leaseUntil': { $lte: now } },
          ],
        },
        {
          $set: {
            'reservationSync.leaseUntil': new Date(now.getTime() + options.leaseMs),
            'reservationSync.owner': options.owner,
          },
        },
        { new: true, runValidators: true },
      )
      .exec();
  }

  private async defer(order: Order, options: ReservationRecoveryOptions): Promise<void> {
    const operation = order.reservationSync?.operation;
    if (operation === undefined) return;
    const attempts = order.reservationSync?.attempts ?? 1;
    const exponential = options.leaseMs * 2 ** Math.min(Math.max(attempts - 1, 0), 10);
    const delay = Math.min(
      Math.max(options.leaseMs, exponential),
      options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS,
    );
    await this.orders
      .updateOne(
        {
          _id: order._id,
          'reservationSync.operation': operation,
          'reservationSync.owner': options.owner,
          'reservationSync.leaseUntil': { $gt: new Date() },
        },
        { $set: { 'reservationSync.leaseUntil': new Date(Date.now() + delay) } },
      )
      .exec();
  }

  private fenceFor(order: Order, owner: string): ReservationLeaseFence | null {
    const operation = order.reservationSync?.operation;
    const currentOwner = order.reservationSync?.owner;
    if (operation === undefined || currentOwner !== owner) return null;
    // Lease validity is enforced atomically in MongoDB filters (leaseUntil > now).
    // Do not drop the fence locally here: a stale worker must never fall back to an
    // unfenced write just because its clock/local view thinks the lease expired.
    return { owner, operation };
  }
}

function retryable(code: string): boolean {
  return code === 'RESERVATION_IN_PROGRESS' || code === 'RESERVATION_CONCURRENTLY_CHANGED';
}

/** Exposed for the client to map a reservation mirror status. */
export function toReservationStatus(reservation: ReservationRecord): ReservationStatus {
  return reservation.status === 'CONFIRMED' ? 'CONFIRMED' : 'ACTIVE';
}
