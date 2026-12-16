import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppLogger, createId, DatabaseService, isDuplicateKeyError } from '@orderflow/common';
import type { ClientSession } from 'mongoose';
import { PRODUCT_MODEL, type ProductModel } from '../products/product.schema';
import { ProductsService } from '../products/products.service';
import { ReservationEventPublisher } from './reservation-event-publisher';
import {
  RESERVATION_MODEL,
  type Reservation,
  type ReservationItem,
  type ReservationModel,
} from './reservation.schema';

const DEFAULT_TTL_MINUTES = 15;
const MAX_TRANSITION_RETRIES = 3;
const MAX_ID_LENGTH = 120;
const MAX_REASON_LENGTH = 200;

/** Sentinel returned by a transaction that lost a race; re-run with a new snapshot. */
const RETRY = Symbol('RESERVATION_RETRY');
type Retry = typeof RETRY;

type ReservationInsert = Omit<Reservation, 'createdAt' | 'updatedAt'>;

export interface ReserveReservationInput {
  orderId: string;
  userId: string;
  items: ReadonlyArray<{ productId: string; quantity: number }>;
  expiresAt?: Date | string;
}

export interface ExpiryBatchOptions {
  limit: number;
  leaseMs: number;
  owner: string;
  backoffMaxMs?: number;
}

export interface ExpiryBatchResult {
  examined: number;
  expired: number;
  deferred: number;
}

/**
 * Durable, order-bound stock reservations.
 *
 * Every mutation runs in one MongoDB transaction that also writes its outbox
 * fact. Product counters remain the availability source of truth, while the
 * reservation document is the source of truth for which order owns a hold.
 * Quantities are always read from the persisted document, never from callers,
 * so a repeated confirm/release can never deduct or return stock twice.
 */
@Injectable()
export class ReservationsService {
  private readonly logger: AppLogger | undefined;

  constructor(
    @Inject(RESERVATION_MODEL) private readonly model: ReservationModel,
    @Inject(PRODUCT_MODEL) private readonly products: ProductModel,
    private readonly database: DatabaseService,
    private readonly events: ReservationEventPublisher,
    @Optional() private readonly cache?: ProductsService,
    @Optional() private readonly config?: ConfigService,
    @Optional() logger?: AppLogger,
  ) {
    this.logger = logger?.withContext('Reservations');
  }

  /** Holds every product line atomically. Repeating the same request is a no-op. */
  async reserve(input: ReserveReservationInput): Promise<Reservation> {
    const orderId = requireId(input.orderId, 'orderId');
    const userId = requireId(input.userId, 'userId');
    const items = normalizeItems(input.items);
    const expiresAt = this.resolveExpiresAt(input.expiresAt);

    const reservation = await this.createOrReturn(orderId, userId, items, expiresAt);
    await this.invalidate(reservation.items);
    return reservation;
  }

  /** Turns an ACTIVE hold into a sale. Repeating the same confirm is a no-op. */
  async confirm(reservationId: string): Promise<Reservation> {
    const id = requireId(reservationId, 'reservationId');

    const reservation = await this.transitionWithRetry(async (session) => {
      const now = new Date();
      const updated = await this.model
        .findOneAndUpdate(
          // A hold that has passed its deadline is no longer confirmable, even
          // if the expiry worker has not reclaimed it yet.
          { reservationId: id, status: 'ACTIVE', expiresAt: { $gt: now } },
          {
            $set: { status: 'CONFIRMED', confirmedAt: now },
            $unset: { expiryLeaseUntil: '', expiryOwner: '' },
          },
          { new: true, runValidators: true, session },
        )
        .exec();

      if (updated === null) return this.confirmFallback(id, now, session);

      for (const item of updated.items) await this.consumeReserved(item, session);
      await this.events.appendConfirmed(updated, session);
      return updated;
    });

    await this.invalidate(reservation.items);
    return reservation;
  }

  /** Returns an ACTIVE hold to available stock. Repeating a release is a no-op. */
  async release(reservationId: string, reason?: string): Promise<Reservation> {
    const id = requireId(reservationId, 'reservationId');
    const releaseReason = normalizeReason(reason) ?? 'RELEASED';

    const reservation = await this.transitionWithRetry(async (session) => {
      const now = new Date();
      const updated = await this.model
        .findOneAndUpdate(
          { reservationId: id, status: 'ACTIVE' },
          {
            $set: { status: 'RELEASED', releasedAt: now, releaseReason },
            $unset: { expiryLeaseUntil: '', expiryOwner: '' },
          },
          { new: true, runValidators: true, session },
        )
        .exec();

      if (updated === null) return this.releaseFallback(id, session);

      for (const item of updated.items) await this.returnStock(item, session);
      await this.events.appendReleased(updated, session);
      return updated;
    });

    await this.invalidate(reservation.items);
    return reservation;
  }

  /**
   * Expires past-deadline holds and reclaims abandoned expiry leases.
   *
   * Candidate selection is only a hint; the `ACTIVE -> EXPIRING` (or lease
   * reclaim) CAS is what guarantees at most one worker owns a reservation.
   * State and stock move together in one transaction, fenced by `expiryOwner`.
   */
  async expireBatch(options: ExpiryBatchOptions): Promise<ExpiryBatchResult> {
    const result: ExpiryBatchResult = { examined: 0, expired: 0, deferred: 0 };
    const now = new Date();

    const candidates = await this.model
      .find({
        $or: [
          { status: 'ACTIVE', expiresAt: { $lte: now } },
          { status: 'EXPIRING', expiryLeaseUntil: { $lte: now } },
        ],
      })
      .sort({ expiresAt: 1, updatedAt: 1 })
      .limit(options.limit)
      .exec();

    result.examined = candidates.length;

    for (const candidate of candidates) {
      const claimed = await this.model
        .findOneAndUpdate(
          {
            _id: candidate._id,
            $or: [
              { status: 'ACTIVE', expiresAt: { $lte: now } },
              { status: 'EXPIRING', expiryLeaseUntil: { $lte: now } },
            ],
          },
          {
            $set: {
              status: 'EXPIRING',
              expiryOwner: options.owner,
              expiryLeaseUntil: new Date(now.getTime() + options.leaseMs),
            },
            $inc: { expiryAttempts: 1 },
          },
          { new: true, runValidators: true },
        )
        .exec();

      if (claimed === null) continue;

      try {
        const expired = await this.database.withTransaction(async (session) => {
          const expiredDocument = await this.model
            .findOneAndUpdate(
              { _id: claimed._id, status: 'EXPIRING', expiryOwner: options.owner },
              {
                $set: { status: 'EXPIRED', expiredAt: new Date(), releaseReason: 'EXPIRY' },
                $unset: { expiryLeaseUntil: '', expiryOwner: '' },
              },
              { new: true, runValidators: true, session },
            )
            .exec();

          if (expiredDocument === null) return null;

          for (const item of expiredDocument.items) await this.returnStock(item, session);
          await this.events.appendExpired(expiredDocument, session);
          return expiredDocument;
        });

        if (expired !== null) {
          result.expired += 1;
          await this.invalidate(expired.items);
        }
      } catch (error) {
        result.deferred += 1;
        this.logger?.warn(
          `Reservation expiry failed for ${claimed.reservationId}: ${
            error instanceof Error ? error.message : 'unknown error'
          }`,
        );
        await this.backoffClaim(claimed, options);
      }
    }

    return result;
  }

  private async createOrReturn(
    orderId: string,
    userId: string,
    items: ReservationItem[],
    expiresAt: Date,
  ): Promise<Reservation> {
    const reservationId = createId();
    const now = new Date();
    const insert: ReservationInsert = {
      _id: reservationId,
      reservationId,
      orderId,
      userId,
      items,
      status: 'ACTIVE',
      expiresAt,
    };

    try {
      return await this.database.withTransaction(async (session) => {
        const existing = await this.model.findOne({ orderId }).session(session).exec();
        if (existing !== null) return resolveExistingReservation(existing, userId, items, now);

        const created = await this.model.create([insert], { session });
        const reservation = created[0];
        if (reservation === undefined) throw new Error('Reservation insert returned no document');

        for (const item of items) await this.takeStock(item, session);
        await this.events.appendReserved(reservation, session);
        return reservation;
      });
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        // A concurrent request won the unique `orderId` insert. Resolve the
        // committed document as the idempotent path instead of failing.
        const existing = await this.model.findOne({ orderId }).exec();
        if (existing !== null) {
          return resolveExistingReservation(existing, userId, items, new Date());
        }
      }
      throw error;
    }
  }

  private async confirmFallback(
    id: string,
    now: Date,
    session: ClientSession,
  ): Promise<Reservation | Retry> {
    const current = await this.model.findOne({ reservationId: id }).session(session).exec();
    if (current === null) throw notFound('RESERVATION_NOT_FOUND', `Reservation not found: ${id}`);

    switch (current.status) {
      case 'CONFIRMED':
        return current;
      case 'ACTIVE':
        // The atomic update only matched unexpired holds, so an ACTIVE document
        // here has passed its deadline. Report it explicitly instead of looping
        // into a misleading concurrent-change error.
        if (current.expiresAt.getTime() <= now.getTime()) {
          throw conflict(
            'RESERVATION_EXPIRED',
            `Reservation ${id} passed its hold deadline and cannot be confirmed`,
          );
        }
        return RETRY;
      case 'EXPIRING':
        throw conflict('RESERVATION_IN_PROGRESS', 'Reservation is being expired; retry later');
      case 'RELEASED':
      case 'EXPIRED':
        throw conflict(
          'RESERVATION_TERMINAL',
          `A ${current.status.toLowerCase()} reservation cannot be confirmed`,
        );
    }
  }

  private async releaseFallback(id: string, session: ClientSession): Promise<Reservation | Retry> {
    const current = await this.model.findOne({ reservationId: id }).session(session).exec();
    if (current === null) throw notFound('RESERVATION_NOT_FOUND', `Reservation not found: ${id}`);

    switch (current.status) {
      case 'RELEASED':
      case 'EXPIRED':
        return current;
      case 'ACTIVE':
        return RETRY;
      case 'EXPIRING':
        throw conflict('RESERVATION_IN_PROGRESS', 'Reservation is being expired; retry later');
      case 'CONFIRMED':
        throw conflict('RESERVATION_CONFIRMED', 'A confirmed reservation cannot be released');
    }
  }

  private async transitionWithRetry(
    work: (session: ClientSession) => Promise<Reservation | Retry>,
  ): Promise<Reservation> {
    for (let attempt = 0; attempt < MAX_TRANSITION_RETRIES; attempt += 1) {
      const result = await this.database.withTransaction(work);
      if (result !== RETRY) return result;
    }

    throw conflict(
      'RESERVATION_CONCURRENTLY_CHANGED',
      'Reservation changed concurrently; retry the request',
    );
  }

  private async takeStock(item: ReservationItem, session: ClientSession): Promise<void> {
    const updated = await this.products
      .updateOne(
        { _id: item.productId, active: true, availableQuantity: { $gte: item.quantity } },
        { $inc: { availableQuantity: -item.quantity, reservedQuantity: item.quantity } },
        { session },
      )
      .exec();
    if (updated.matchedCount === 1) return;

    const product = await this.products
      .findOne({ _id: item.productId })
      .session(session)
      .lean()
      .exec();
    if (product === null) {
      throw notFound('PRODUCT_NOT_FOUND', `Product not found: ${item.productId}`);
    }
    if (!product.active) {
      throw conflict('PRODUCT_INACTIVE', `Product is inactive: ${item.productId}`);
    }
    throw conflict('INSUFFICIENT_STOCK', `Insufficient available stock for: ${item.productId}`);
  }

  private async consumeReserved(item: ReservationItem, session: ClientSession): Promise<void> {
    const updated = await this.products
      .updateOne(
        { _id: item.productId, reservedQuantity: { $gte: item.quantity } },
        { $inc: { reservedQuantity: -item.quantity } },
        { session },
      )
      .exec();
    if (updated.matchedCount !== 1) {
      throw new Error(`Reserved stock invariant violated for product ${item.productId}`);
    }
  }

  private async returnStock(item: ReservationItem, session: ClientSession): Promise<void> {
    const updated = await this.products
      .updateOne(
        { _id: item.productId, reservedQuantity: { $gte: item.quantity } },
        { $inc: { availableQuantity: item.quantity, reservedQuantity: -item.quantity } },
        { session },
      )
      .exec();
    if (updated.matchedCount !== 1) {
      throw new Error(`Reserved stock invariant violated for product ${item.productId}`);
    }
  }

  private async backoffClaim(claimed: Reservation, options: ExpiryBatchOptions): Promise<void> {
    const attempts = claimed.expiryAttempts ?? 1;
    const baseMs = options.leaseMs;
    const maxMs = options.backoffMaxMs ?? 300_000;
    const delay = Math.min(maxMs, Math.max(baseMs, baseMs * 2 ** Math.min(attempts - 1, 10)));

    await this.model
      .updateOne(
        { _id: claimed._id, status: 'EXPIRING', expiryOwner: options.owner },
        { $set: { expiryLeaseUntil: new Date(Date.now() + delay) } },
      )
      .exec();
  }

  private resolveExpiresAt(value?: Date | string): Date {
    const now = Date.now();
    if (value === undefined) {
      return new Date(now + this.ttlMinutes * 60_000);
    }

    const parsed = value instanceof Date ? new Date(value.getTime()) : new Date(value);
    if (Number.isNaN(parsed.getTime())) {
      throw badRequest('INVALID_EXPIRES_AT', 'expiresAt must be a valid ISO date');
    }
    if (parsed.getTime() <= now) {
      throw badRequest('INVALID_EXPIRES_AT', 'expiresAt must be in the future');
    }
    return parsed;
  }

  private get ttlMinutes(): number {
    const raw = this.config?.get<number | string>('RESERVATION_TTL_MINUTES', DEFAULT_TTL_MINUTES);
    const value = Number(raw);
    return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_TTL_MINUTES;
  }

  private async invalidate(items: readonly ReservationItem[]): Promise<void> {
    if (this.cache === undefined) return;
    const productIds = [...new Set(items.map((item) => item.productId))];
    await this.cache.invalidateStockCache(productIds);
  }
}

function resolveExistingReservation(
  existing: Reservation,
  userId: string,
  items: ReservationItem[],
  now: Date,
): Reservation {
  if (existing.userId !== userId || !itemsEqual(existing.items, items)) {
    throw conflict(
      'RESERVATION_CONFLICT',
      `Order ${existing.orderId} already has a different reservation`,
    );
  }

  switch (existing.status) {
    case 'ACTIVE':
      // Do not hand back a stale hold as reusable. Durable expiry stays with
      // the expiry worker; this lookup mutates nothing.
      if (existing.expiresAt.getTime() <= now.getTime()) {
        throw conflict(
          'RESERVATION_EXPIRED',
          `Order ${existing.orderId} has an expired hold; a new reservation is required`,
        );
      }
      return existing;
    case 'CONFIRMED':
      return existing;
    case 'EXPIRING':
      throw conflict('RESERVATION_IN_PROGRESS', 'Reservation is being expired; retry later');
    case 'RELEASED':
    case 'EXPIRED':
      throw conflict('RESERVATION_TERMINAL', `Reservation is already ${existing.status}`);
  }
}

function normalizeItems(
  items: ReadonlyArray<{ productId: string; quantity: number }>,
): ReservationItem[] {
  if (!Array.isArray(items) || items.length === 0) {
    throw badRequest('INVALID_RESERVATION_ITEMS', 'At least one reservation item is required');
  }

  const merged = new Map<string, number>();
  for (const item of items) {
    if (item === null || typeof item !== 'object') {
      throw badRequest('INVALID_RESERVATION_ITEMS', 'Every reservation item must be an object');
    }

    const productId = typeof item.productId === 'string' ? item.productId.trim() : '';
    if (productId.length === 0 || productId.length > MAX_ID_LENGTH) {
      throw badRequest('INVALID_RESERVATION_ITEMS', 'productId is required');
    }
    if (!Number.isSafeInteger(item.quantity) || item.quantity < 1) {
      throw badRequest('INVALID_RESERVATION_ITEMS', `quantity must be a positive integer`);
    }

    const total = (merged.get(productId) ?? 0) + item.quantity;
    if (!Number.isSafeInteger(total)) {
      throw badRequest('INVALID_RESERVATION_ITEMS', 'quantity is too large');
    }
    merged.set(productId, total);
  }

  return [...merged.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([productId, quantity]) => ({ productId, quantity }));
}

function itemsEqual(left: readonly ReservationItem[], right: readonly ReservationItem[]): boolean {
  if (left.length !== right.length) return false;

  const sort = (items: readonly ReservationItem[]) =>
    [...items].sort((a, b) => a.productId.localeCompare(b.productId));
  const sortedLeft = sort(left);
  const sortedRight = sort(right);

  return sortedLeft.every((item, index) => {
    const other = sortedRight[index];
    return (
      other !== undefined && item.productId === other.productId && item.quantity === other.quantity
    );
  });
}

function requireId(value: string, field: string): string {
  if (typeof value !== 'string') {
    throw badRequest('INVALID_RESERVATION_INPUT', `${field} is required`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ID_LENGTH) {
    throw badRequest('INVALID_RESERVATION_INPUT', `${field} is required`);
  }
  return trimmed;
}

function normalizeReason(reason: string | undefined): string | undefined {
  if (typeof reason !== 'string') return undefined;
  const trimmed = reason.trim();
  return trimmed.length === 0 ? undefined : trimmed.slice(0, MAX_REASON_LENGTH);
}

function badRequest(code: string, message: string): BadRequestException {
  return new BadRequestException({ code, message });
}

function conflict(code: string, message: string): ConflictException {
  return new ConflictException({ code, message });
}

function notFound(code: string, message: string): NotFoundException {
  return new NotFoundException({ code, message });
}
