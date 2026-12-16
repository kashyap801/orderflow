import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { isDuplicateKeyError } from '@orderflow/common';
import type {
  CanonicalPaymentIntentDto,
  VerifyPaymentAttemptFenceDto,
} from './internal-payment-attempts.dto';
import { ORDER_MODEL, type Order, type OrderModel } from './order.schema';
import {
  PAYMENT_ATTEMPT_CURRENCY,
  PAYMENT_ATTEMPT_MODEL,
  type PaymentAttempt,
  type PaymentAttemptModel,
  type PaymentAttemptStatus,
} from './payment-attempt.schema';
import { isWriteConflict } from './payment-attempts.service';

export type AuthorizeDecision = 'GRANTED' | 'REJECTED' | 'FENCED';
export interface AuthorizeResult {
  decision: AuthorizeDecision;
  reason?: string;
}

export type ReconcileDecision =
  'GRANTED' | 'FENCED' | 'REJECTED' | 'PENDING' | 'SUCCEEDED' | 'CONFLICT';
export interface ReconcileResult {
  decision: ReconcileDecision;
  reason?: string;
}

export interface FenceVerificationResult {
  verified: boolean;
  retryable: boolean;
  attemptId: string;
  paymentIntentId?: string;
  fenceId?: string;
  reason?: string;
}

/** Payable orders are pre-fulfilment orders that have not been paid yet. */
const PAYABLE_ORDER_STATUSES = ['PENDING', 'CONFIRMED'] as const;

/** A paid or refunded order must never be granted. */
const SUCCEEDED_PAYMENT_STATUSES = ['SUCCESS', 'REFUNDED', 'PARTIALLY_REFUNDED'] as const;

/** A fence is only durable in one of these states. */
const FENCE_BEARING_STATUSES: readonly PaymentAttemptStatus[] = ['FENCING', 'ABANDONED', 'EXPIRED'];

/** Bounded CAS retries; correctness still comes from the conditional write. */
const MAX_AUTHORIZE_CAS_ATTEMPTS = 3;

@Injectable()
export class PaymentAttemptAuthorizationService {
  constructor(
    @Inject(PAYMENT_ATTEMPT_MODEL) private readonly attempts: PaymentAttemptModel,
    @Inject(ORDER_MODEL) private readonly orders: OrderModel,
  ) {}

  /**
   * Authorizes a persisted PENDING attempt for exactly one Payment intent.
   * Immutable bindings are verified against the attempt before any write, then
   * a single conditional update performs `PENDING -> AUTHORIZED` and binds the
   * intent. A replay with the same intent is idempotent; a different intent is
   * a definitive conflict.
   */
  async authorize(
    pathAttemptId: string,
    input: CanonicalPaymentIntentDto,
  ): Promise<AuthorizeResult> {
    this.assertPathAttemptId(pathAttemptId, input.attemptId);

    const attempt = await this.requireAttempt(pathAttemptId);
    this.assertBindings(attempt, input);

    const order = await this.orders.findById(attempt.orderId).exec();
    if (attempt.status !== 'PENDING') {
      return this.decideForExistingAttempt(attempt, input, order);
    }

    return this.authorizePending(attempt, input, order);
  }

  /**
   * Read-only authoritative view for Payment recovery. A PENDING attempt is
   * never turned into a grant here, and no terminal attempt is revived.
   */
  async reconcile(
    pathAttemptId: string,
    input: CanonicalPaymentIntentDto,
  ): Promise<ReconcileResult> {
    this.assertPathAttemptId(pathAttemptId, input.attemptId);

    const attempt = await this.requireAttempt(pathAttemptId);
    this.assertBindings(attempt, input);

    const order = await this.orders.findById(attempt.orderId).exec();

    switch (attempt.status) {
      case 'PAID':
        return { decision: 'SUCCEEDED' };
      case 'FENCING':
        return { decision: 'FENCED', reason: 'PAYMENT_ATTEMPT_FENCING' };
      case 'ABANDONED':
        return { decision: 'FENCED', reason: 'PAYMENT_ATTEMPT_ABANDONED' };
      case 'EXPIRED':
        return { decision: 'FENCED', reason: 'PAYMENT_ATTEMPT_EXPIRED' };
      case 'AUTHORIZED': {
        if (attempt.paymentIntentId !== input.paymentIntentId) {
          throw this.bindingConflict('A different payment intent is bound to this attempt');
        }
        const eligibility = this.orderEligibility(order, attempt);
        return eligibility.eligible
          ? { decision: 'GRANTED' }
          : { decision: 'FENCED', reason: eligibility.reason };
      }
      case 'PENDING': {
        if (attempt.paymentIntentId !== undefined) {
          return { decision: 'FENCED', reason: 'PAYMENT_ATTEMPT_STATE_INVALID' };
        }

        const eligibility = this.orderEligibility(order, attempt);
        if (!eligibility.eligible) {
          return { decision: 'FENCED', reason: eligibility.reason };
        }
        if (this.isPastDeadline(attempt)) {
          return { decision: 'FENCED', reason: 'WINDOW_EXPIRED' };
        }
        if (await this.hasPaidAttempt(attempt.orderId)) {
          return { decision: 'FENCED', reason: 'PAYMENT_ALREADY_SUCCEEDED' };
        }
        return { decision: 'PENDING' };
      }
      default:
        return { decision: 'FENCED', reason: 'PAYMENT_ATTEMPT_STATE_INVALID' };
    }
  }

  /**
   * Read-only fence verification. A positive answer requires the exact durable
   * fence, payment intent and attempt identity. A PAID attempt is always a
   * negative verification, even if stale fence fields are present.
   */
  async verifyFence(
    pathAttemptId: string,
    input: VerifyPaymentAttemptFenceDto,
  ): Promise<FenceVerificationResult> {
    const attempt = await this.requireAttempt(pathAttemptId);

    const echoed = {
      attemptId: attempt.attemptId,
      paymentIntentId: attempt.paymentIntentId,
      fenceId: attempt.fenceId,
    };

    if (attempt.attemptId !== pathAttemptId) {
      return { verified: false, retryable: false, reason: 'ATTEMPT_ID_MISMATCH', ...echoed };
    }

    if (attempt.status === 'PAID') {
      return {
        verified: false,
        retryable: false,
        reason: 'PAYMENT_ALREADY_SUCCEEDED',
        ...echoed,
      };
    }

    const matches =
      attempt.fenceId === input.fenceId &&
      attempt.paymentIntentId === input.paymentIntentId &&
      FENCE_BEARING_STATUSES.includes(attempt.status);

    if (!matches) {
      return { verified: false, retryable: false, reason: 'FENCE_NOT_FOUND', ...echoed };
    }

    return {
      verified: true,
      retryable: false,
      attemptId: attempt.attemptId,
      paymentIntentId: attempt.paymentIntentId,
      fenceId: attempt.fenceId,
    };
  }

  private async authorizePending(
    attempt: PaymentAttempt,
    input: CanonicalPaymentIntentDto,
    order: Order | null,
  ): Promise<AuthorizeResult> {
    if (attempt.paymentIntentId !== undefined) {
      return { decision: 'FENCED', reason: 'PAYMENT_ATTEMPT_STATE_INVALID' };
    }

    const eligibility = this.orderEligibility(order, attempt);
    if (!eligibility.eligible) {
      return { decision: 'FENCED', reason: eligibility.reason };
    }
    if (this.isPastDeadline(attempt)) {
      return { decision: 'FENCED', reason: 'WINDOW_EXPIRED' };
    }
    if (await this.hasPaidAttempt(attempt.orderId)) {
      return { decision: 'FENCED', reason: 'PAYMENT_ALREADY_SUCCEEDED' };
    }

    for (let casAttempt = 0; casAttempt < MAX_AUTHORIZE_CAS_ATTEMPTS; casAttempt += 1) {
      const now = new Date();
      try {
        const updated = await this.attempts
          .findOneAndUpdate(
            {
              _id: attempt._id,
              attemptId: input.attemptId,
              orderId: attempt.orderId,
              status: 'PENDING',
              paymentIntentId: { $exists: false },
              deadlineAt: { $gt: now },
            },
            {
              $set: {
                status: 'AUTHORIZED',
                paymentIntentId: input.paymentIntentId,
                authorizedAt: now,
              },
            },
            { new: true, runValidators: true },
          )
          .exec();

        if (updated !== null) return { decision: 'GRANTED' };
      } catch (error) {
        if (isDuplicateKeyError(error)) {
          throw this.bindingConflict('The payment intent is already bound to another attempt');
        }
        if (isWriteConflict(error)) continue;
        throw error;
      }

      // The conditional write lost a race. Re-read and report the durable
      // winner rather than guessing, so one attempt never gets two intents.
      const current = await this.requireAttempt(input.attemptId);
      this.assertBindings(current, input);
      if (current.status !== 'PENDING') {
        return this.decideForExistingAttempt(current, input, order);
      }
      if (this.isPastDeadline(current)) {
        return { decision: 'FENCED', reason: 'WINDOW_EXPIRED' };
      }
    }

    throw new ServiceUnavailableException({
      code: 'PAYMENT_ATTEMPT_AUTHORIZATION_RETRY',
      message: 'Could not authorize the payment attempt; retry the request',
    });
  }

  private decideForExistingAttempt(
    attempt: PaymentAttempt,
    input: CanonicalPaymentIntentDto,
    order: Order | null,
  ): AuthorizeResult {
    switch (attempt.status) {
      case 'AUTHORIZED': {
        if (attempt.paymentIntentId !== input.paymentIntentId) {
          throw this.bindingConflict('A different payment intent is bound to this attempt');
        }
        const eligibility = this.orderEligibility(order, attempt);
        return eligibility.eligible
          ? { decision: 'GRANTED' }
          : { decision: 'FENCED', reason: eligibility.reason };
      }
      case 'FENCING':
        return { decision: 'FENCED', reason: 'PAYMENT_ATTEMPT_FENCING' };
      case 'ABANDONED':
        return { decision: 'FENCED', reason: 'PAYMENT_ATTEMPT_ABANDONED' };
      case 'EXPIRED':
        return { decision: 'FENCED', reason: 'PAYMENT_ATTEMPT_EXPIRED' };
      case 'PAID':
        return { decision: 'FENCED', reason: 'PAYMENT_ALREADY_SUCCEEDED' };
      default:
        return { decision: 'FENCED', reason: 'PAYMENT_ATTEMPT_STATE_INVALID' };
    }
  }

  private async requireAttempt(attemptId: string): Promise<PaymentAttempt> {
    const attempt = await this.attempts.findById(attemptId).exec();
    if (attempt === null) {
      throw new NotFoundException(`Payment attempt not found: ${attemptId}`);
    }
    return attempt;
  }

  private assertPathAttemptId(pathAttemptId: string, bodyAttemptId: string): void {
    if (pathAttemptId !== bodyAttemptId) {
      throw new BadRequestException({
        code: 'ATTEMPT_ID_MISMATCH',
        message: 'Path attemptId does not match the request body',
      });
    }
  }

  private assertBindings(attempt: PaymentAttempt, input: CanonicalPaymentIntentDto): void {
    if (
      attempt.attemptId !== input.attemptId ||
      attempt.orderId !== input.orderId ||
      attempt.userId !== input.userId ||
      attempt.amountCents !== input.amountCents ||
      attempt.currency !== input.currency ||
      attempt.idempotencyKey !== input.idempotencyKey ||
      attempt.authorizationId !== input.authorizationId
    ) {
      throw this.bindingConflict('Payment attempt bindings do not match the persisted attempt');
    }
  }

  /**
   * The order must still be payable and must still describe the same owner and
   * amount. A mismatch is a fence-like refusal, never a grant.
   */
  private orderEligibility(
    order: Order | null,
    attempt: PaymentAttempt,
  ): { eligible: boolean; reason?: string } {
    if (order === null) return { eligible: false, reason: 'ORDER_NOT_FOUND' };

    if (order.orderId !== attempt.orderId || order.userId !== attempt.userId) {
      return { eligible: false, reason: 'PAYMENT_ATTEMPT_STATE_INVALID' };
    }

    if ((SUCCEEDED_PAYMENT_STATUSES as readonly string[]).includes(order.paymentStatus)) {
      return { eligible: false, reason: 'PAYMENT_ALREADY_SUCCEEDED' };
    }

    if (
      !(PAYABLE_ORDER_STATUSES as readonly string[]).includes(order.status) ||
      order.paymentStatus !== 'PENDING'
    ) {
      return {
        eligible: false,
        reason: order.status === 'CANCELLED' ? 'ORDER_CANCELLED' : 'ORDER_NOT_PAYABLE',
      };
    }

    if (!Number.isSafeInteger(order.totalAmount) || order.totalAmount < 0) {
      return { eligible: false, reason: 'ORDER_TOTAL_INVALID' };
    }

    if (order.totalAmount !== attempt.amountCents) {
      return { eligible: false, reason: 'PAYMENT_ATTEMPT_AMOUNT_MISMATCH' };
    }

    if (attempt.currency !== PAYMENT_ATTEMPT_CURRENCY) {
      return { eligible: false, reason: 'PAYMENT_ATTEMPT_CURRENCY_MISMATCH' };
    }

    return { eligible: true };
  }

  private async hasPaidAttempt(orderId: string): Promise<boolean> {
    const paid = await this.attempts.exists({ orderId, status: 'PAID' }).exec();
    return paid !== null;
  }

  private isPastDeadline(attempt: PaymentAttempt): boolean {
    return attempt.deadlineAt.getTime() <= Date.now();
  }

  private bindingConflict(message: string): UnprocessableEntityException {
    return new UnprocessableEntityException({
      code: 'PAYMENT_ATTEMPT_BINDING_MISMATCH',
      message,
    });
  }
}
