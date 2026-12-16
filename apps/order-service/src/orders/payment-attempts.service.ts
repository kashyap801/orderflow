import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createId, isDuplicateKeyError } from '@orderflow/common';
import { ORDER_MODEL, type Order, type OrderModel } from './order.schema';
import { type OrderActor } from './order-actor';
import type { PaymentAttemptLifecycleService } from './payment-attempt-lifecycle.service';
import {
  ACTIVE_PAYMENT_ATTEMPT_STATUSES,
  PAYMENT_ATTEMPT_CURRENCY,
  PAYMENT_ATTEMPT_MODEL,
  type PaymentAttempt,
  type PaymentAttemptModel,
} from './payment-attempt.schema';
import { PaymentAttemptTokenSigner } from './payment-attempt-token';

/** Payable orders are pre-fulfilment orders that have not been paid yet. */
const PAYABLE_ORDER_STATUSES = ['PENDING', 'CONFIRMED'] as const;

/** A paid or refunded order must never receive a new attempt. */
const SUCCEEDED_PAYMENT_STATUSES = ['SUCCESS', 'REFUNDED', 'PARTIALLY_REFUNDED'] as const;

/** Small bounded loop; correctness comes from indexes, not from locking. */
const MAX_ISSUE_RETRIES = 5;

/** New documents omit Mongoose-managed timestamps. */
type PaymentAttemptInsert = Omit<PaymentAttempt, 'createdAt' | 'updatedAt'>;

export interface PaymentAttemptIssuance {
  attemptId: string;
  attemptNumber: number;
  authorizationId: string;
  attemptAuthorization: string;
  orderId: string;
  userId: string;
  amountCents: number;
  currency: string;
  idempotencyKey: string;
  deadlineAt: Date;
  status: string;
  created: boolean;
}

@Injectable()
export class PaymentAttemptsService {
  constructor(
    @Inject(PAYMENT_ATTEMPT_MODEL) private readonly attempts: PaymentAttemptModel,
    @Inject(ORDER_MODEL) private readonly orders: OrderModel,
    private readonly tokens: PaymentAttemptTokenSigner,
    private readonly config: ConfigService,
    @Optional() private readonly lifecycle?: PaymentAttemptLifecycleService,
  ) {}

  /**
   * Issues or reuses the order's active payment attempt. Repeated calls are
   * idempotent from the client's perspective: an active attempt is returned
   * with a freshly signed token and never consumes another attempt number.
   */
  async issue(orderId: string, actor: OrderActor): Promise<PaymentAttemptIssuance> {
    const order = await this.loadOrder(orderId);
    this.assertOwner(order, actor);
    this.assertPayable(order);

    // A PAID attempt outranks the order's own paymentStatus. Check it before
    // any allocation so a stale order document can never mint a new attempt.
    if (await this.hasPaidAttempt(orderId)) {
      throw this.paymentAlreadySucceeded();
    }

    const maxAttempts = this.integerSetting('PAYMENT_MAX_ATTEMPTS', 3, 1, 10);
    const windowMinutes = this.integerSetting('PAYMENT_WINDOW_MINUTES', 15, 1, 15);

    for (let attempt = 0; attempt < MAX_ISSUE_RETRIES; attempt += 1) {
      const active = await this.attempts.findOne({ activeAttemptKey: orderId }).exec();
      if (active !== null) {
        // An open attempt past its deadline is settled before reuse. This makes
        // expiry durable (and clears the active key) instead of handing out a
        // fresh token for a window that has already closed.
        if (
          this.lifecycle !== undefined &&
          (active.status === 'PENDING' || active.status === 'AUTHORIZED') &&
          active.deadlineAt.getTime() <= Date.now()
        ) {
          const outcome = await this.lifecycle.settleAttempt(active.attemptId);
          if (outcome.state === 'PAID') throw this.paymentAlreadySucceeded();
          if (outcome.state === 'DEFERRED') {
            throw new ServiceUnavailableException({
              code: 'PAYMENT_ATTEMPT_RECOVERY_REQUIRED',
              message: 'The expired payment attempt could not be resolved; retry the request',
            });
          }
          if (outcome.state === 'TERMINAL') continue;
        }

        this.assertActiveIntegrity(active, order);
        return this.respond(active, false);
      }

      // An active-status row for this order that is not guarded by this order's
      // key is corrupt (missing, null, or foreign key). Do not skip it and
      // allocate a second attempt around it. A concurrent winner that already
      // holds `activeAttemptKey = orderId` is excluded here and handled by the
      // duplicate-key path below.
      const unresolved = await this.attempts
        .exists({
          orderId,
          status: { $in: ACTIVE_PAYMENT_ATTEMPT_STATUSES },
          activeAttemptKey: { $ne: orderId },
        })
        .exec();
      if (unresolved !== null) {
        throw new ServiceUnavailableException({
          code: 'PAYMENT_ATTEMPT_STATE_INVALID',
          message: 'An unresolved payment attempt is missing its active key',
        });
      }

      const latest = await this.attempts.findOne({ orderId }).sort({ attemptNumber: -1 }).exec();
      const nextNumber = (latest?.attemptNumber ?? 0) + 1;

      if (nextNumber > maxAttempts) {
        throw new ConflictException({
          code: 'PAYMENT_ATTEMPTS_EXHAUSTED',
          message: `Order has reached the maximum of ${maxAttempts} payment attempts`,
        });
      }

      try {
        const created = await this.attempts.create(
          this.buildAttempt(order, nextNumber, windowMinutes),
        );
        // Sign only after the row is durable. If signing fails, the row stays
        // active and the next request reuses it instead of allocating again.
        return this.respond(created, true);
      } catch (error) {
        if (isDuplicateKeyError(error)) {
          const winner = await this.attempts.findOne({ activeAttemptKey: orderId }).exec();
          if (winner !== null) {
            this.assertActiveIntegrity(winner, order);
            return this.respond(winner, false);
          }
          // The number was taken by an attempt that is already terminal or not
          // yet visible. Recompute the next number inside the bounded loop.
          continue;
        }
        if (isWriteConflict(error)) {
          continue;
        }
        throw error;
      }
    }

    throw new ServiceUnavailableException({
      code: 'PAYMENT_ATTEMPT_ALLOCATION_FAILED',
      message: 'Could not allocate a payment attempt; retry the request',
    });
  }

  private async loadOrder(orderId: string): Promise<Order> {
    const order = await this.orders.findById(orderId).exec();
    if (order === null) throw new NotFoundException(`Order not found: ${orderId}`);
    return order;
  }

  private assertOwner(order: Order, actor: OrderActor): void {
    // Issuance is deliberately owner-only; ADMIN does not bypass this check.
    if (order.userId !== actor.userId) {
      throw new ForbiddenException('You can only issue payment attempts for your own orders');
    }
  }

  private assertPayable(order: Order): void {
    if ((SUCCEEDED_PAYMENT_STATUSES as readonly string[]).includes(order.paymentStatus)) {
      throw this.paymentAlreadySucceeded();
    }

    if (
      !(PAYABLE_ORDER_STATUSES as readonly string[]).includes(order.status) ||
      order.paymentStatus !== 'PENDING'
    ) {
      throw new ConflictException({
        code: 'ORDER_NOT_PAYABLE',
        message: 'Order is not payable',
      });
    }

    if (!Number.isSafeInteger(order.totalAmount) || order.totalAmount < 0) {
      throw new ConflictException({
        code: 'ORDER_TOTAL_INVALID',
        message: 'Order total is not a safe non-negative integer amount in minor units',
      });
    }
  }

  private async hasPaidAttempt(orderId: string): Promise<boolean> {
    const paid = await this.attempts.exists({ orderId, status: 'PAID' }).exec();
    return paid !== null;
  }

  private buildAttempt(
    order: Order,
    attemptNumber: number,
    windowMinutes: number,
  ): PaymentAttemptInsert {
    const attemptId = createId();
    const issuedAt = new Date();
    const deadlineAt = new Date(issuedAt.getTime() + windowMinutes * 60_000);

    return {
      _id: attemptId,
      attemptId,
      orderId: order.orderId,
      userId: order.userId,
      attemptNumber,
      idempotencyKey: `payment-attempt:${order.orderId}:${attemptNumber}`,
      // `order.totalAmount` is already stored in minor units (cents); it is
      // derived from Inventory `priceCents` and contains no fractional amount.
      amountCents: order.totalAmount,
      currency: PAYMENT_ATTEMPT_CURRENCY,
      authorizationId: createId(),
      status: 'PENDING',
      deadlineAt,
      issuedAt,
      activeAttemptKey: order.orderId,
    };
  }

  private assertActiveIntegrity(attempt: PaymentAttempt, order: Order): void {
    if (attempt.orderId !== order.orderId || attempt.userId !== order.userId) {
      throw new ServiceUnavailableException({
        code: 'PAYMENT_ATTEMPT_STATE_INVALID',
        message: 'Active payment attempt does not belong to the order or its owner',
      });
    }

    switch (attempt.status) {
      case 'PENDING':
      case 'AUTHORIZED':
        return;
      case 'FENCING':
        throw new ConflictException({
          code: 'PAYMENT_ATTEMPT_FENCING',
          message: 'Payment attempt is being fenced; no new token can be issued',
        });
      case 'PAID':
        throw this.paymentAlreadySucceeded();
      default:
        throw new ServiceUnavailableException({
          code: 'PAYMENT_ATTEMPT_STATE_INVALID',
          message: `Active payment attempt has unsupported status ${attempt.status}`,
        });
    }
  }

  private respond(attempt: PaymentAttempt, created: boolean): PaymentAttemptIssuance {
    return {
      attemptId: attempt.attemptId,
      attemptNumber: attempt.attemptNumber,
      authorizationId: attempt.authorizationId,
      attemptAuthorization: this.tokens.sign(attempt),
      orderId: attempt.orderId,
      userId: attempt.userId,
      amountCents: attempt.amountCents,
      currency: attempt.currency,
      idempotencyKey: attempt.idempotencyKey,
      deadlineAt: attempt.deadlineAt,
      status: attempt.status,
      created,
    };
  }

  private paymentAlreadySucceeded(): ConflictException {
    return new ConflictException({
      code: 'PAYMENT_ALREADY_SUCCEEDED',
      message: 'Order already has a successful payment',
    });
  }

  private integerSetting(key: string, defaultValue: number, min: number, max: number): number {
    const raw = this.config.get<unknown>(key, defaultValue);
    const value = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new ServiceUnavailableException({
        code: 'PAYMENT_ATTEMPT_CONFIGURATION_INVALID',
        message: `${key} must be an integer between ${min} and ${max}`,
      });
    }
    return value;
  }
}

/** MongoDB write conflict (for example, a concurrent insert) is retryable. */
export function isWriteConflict(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as {
    code?: unknown;
    codeName?: unknown;
    labels?: unknown;
  };
  if (candidate.code === 112 || candidate.codeName === 'WriteConflict') return true;
  return (
    Array.isArray(candidate.labels) &&
    candidate.labels.some((label) => label === 'TransientTransactionError')
  );
}
