import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createId, isDuplicateKeyError } from '@orderflow/common';
import type { FilterQuery, UpdateQuery } from 'mongoose';
import {
  AttemptAuthorizationVerifier,
  type AttemptAuthorizationClaims,
} from './attempt-authorization';
import { ListPaymentsQueryDto, ProcessPaymentDto, RefundPaymentDto } from './dto';
import type { PaymentActor } from './payment-actor';
import {
  PAYMENT_ORDER_AUTHORIZER,
  type CanonicalPaymentIntent,
  type PaymentOrderAuthorizer,
} from './payment-order-authorizer';
import {
  PAYMENT_MODEL,
  type Payment,
  type PaymentHistoryEntry,
  type PaymentIntentOutcome,
  type PaymentModel,
  type PaymentStatus,
} from './payment.schema';

export interface PaymentListResult {
  items: Payment[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface PaymentAbandonResult {
  payment: Payment;
  transitioned: boolean;
}

const REFUNDABLE: readonly PaymentStatus[] = ['SUCCESS', 'PARTIALLY_REFUNDED'];
const TERMINAL_STATUSES: readonly PaymentStatus[] = [
  'SUCCESS',
  'FAILED',
  'REFUNDED',
  'PARTIALLY_REFUNDED',
];
const DEFAULT_SIMULATED_FAILURE = 'Simulated payment failure';
const MAX_REASON_LENGTH = 500;

function isAdmin(actor: PaymentActor): boolean {
  return actor.role === 'ADMIN';
}

function isExplicitlyNull(value: unknown): boolean {
  return value === null;
}

function isTerminal(status: PaymentStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

function truncate(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : value.slice(0, maxLength);
}

function requestedOutcomeOf(input: ProcessPaymentDto): PaymentIntentOutcome {
  return input.simulate === 'FAILURE' ? 'FAILED' : 'SUCCESS';
}

function requestedFailureReasonOf(input: ProcessPaymentDto): string {
  return input.failureReason ?? DEFAULT_SIMULATED_FAILURE;
}

/**
 * Legacy comparison is intentionally kept separate from the new-mode intent
 * comparison. Legacy requests have no attempt/currency identity, and changing
 * these rules would change existing idempotency behaviour.
 */
function sameLegacyIntent(payment: Payment, input: ProcessPaymentDto): boolean {
  return (
    payment.userId === input.userId &&
    payment.orderId === input.orderId &&
    payment.amountCents === input.amountCents
  );
}

@Injectable()
export class PaymentsService {
  constructor(
    @Inject(PAYMENT_MODEL) private readonly model: PaymentModel,
    @Inject(PAYMENT_ORDER_AUTHORIZER)
    private readonly authorizer: PaymentOrderAuthorizer,
    private readonly attemptTokens: AttemptAuthorizationVerifier,
  ) {}

  async process(input: ProcessPaymentDto, actor: PaymentActor): Promise<Payment> {
    const attemptId = input.attemptId;
    const attemptAuthorization = input.attemptAuthorization;

    if (isExplicitlyNull(attemptId) || isExplicitlyNull(attemptAuthorization)) {
      throw new BadRequestException('attemptId and attemptAuthorization must not be null');
    }

    if (attemptId === undefined && attemptAuthorization === undefined) {
      return this.processLegacy(input, actor);
    }
    if (attemptId === undefined || attemptAuthorization === undefined) {
      throw new BadRequestException('attemptId and attemptAuthorization must be supplied together');
    }

    return this.processAttempt(input, attemptId, attemptAuthorization, actor);
  }

  // ---------------------------------------------------------------------------
  // Legacy processing (no Order payment attempt, no inventory reservation)
  // ---------------------------------------------------------------------------

  private async processLegacy(input: ProcessPaymentDto, actor: PaymentActor): Promise<Payment> {
    // A USER may only create payments for themselves. ADMIN keeps an override
    // for administrative/back-office processing.
    if (!isAdmin(actor) && input.userId !== actor.userId) {
      throw new ForbiddenException('You can only process payments for your own account');
    }

    const existing = await this.model.findOne({ idempotencyKey: input.idempotencyKey }).exec();
    if (existing !== null) return this.replayLegacy(existing, input);

    const paymentId = createId();
    const now = new Date();
    const failed = input.simulate === 'FAILURE';
    const status: PaymentStatus = failed ? 'FAILED' : 'SUCCESS';
    const history: PaymentHistoryEntry[] = [
      { status: 'PENDING', at: now, note: 'Payment request accepted' },
      {
        status,
        at: new Date(now.getTime() + 1),
        note: failed ? 'Simulated payment failure' : 'Simulated capture succeeded',
      },
    ];

    try {
      return await this.model.create({
        _id: paymentId,
        paymentId,
        orderId: input.orderId,
        userId: input.userId,
        amountCents: input.amountCents,
        currency: 'USD',
        status,
        idempotencyKey: input.idempotencyKey,
        ...(failed ? { failureReason: input.failureReason ?? 'Simulated payment failure' } : {}),
        refunds: [],
        history,
      });
    } catch (error) {
      // A concurrent request with the same idempotency key won the unique-index race.
      if (isDuplicateKeyError(error)) {
        const winner = await this.model.findOne({ idempotencyKey: input.idempotencyKey }).exec();
        if (winner !== null) return this.replayLegacy(winner, input);
      }
      throw error;
    }
  }

  /**
   * Replays are only safe when the caller is asking for exactly the payment
   * that already exists. A different user/order/amount against the same key is
   * a conflict, and the generic message intentionally discloses nothing about
   * the existing payment.
   */
  private replayLegacy(existing: Payment, input: ProcessPaymentDto): Payment {
    if (!sameLegacyIntent(existing, input)) {
      throw new ConflictException(
        'Idempotency key was already used for a different payment request',
      );
    }
    return existing;
  }

  // ---------------------------------------------------------------------------
  // New-mode processing: durable intent -> Order authorization -> resolution
  // ---------------------------------------------------------------------------

  private async processAttempt(
    input: ProcessPaymentDto,
    attemptId: string,
    attemptAuthorization: string,
    actor: PaymentActor,
  ): Promise<Payment> {
    // New-mode attempts are owner-only. ADMIN cannot submit an attempt.
    if (actor.role !== 'USER' || actor.userId !== input.userId) {
      throw new ForbiddenException('Payment attempts can only be submitted by their owner');
    }

    const authorization = this.attemptTokens.verify(attemptAuthorization);
    const claims = authorization.claims;
    this.assertClaimsMatch(input, attemptId, claims);

    const existing = await this.findByEitherKey(claims.idempotencyKey, attemptId);

    if (existing === null && authorization.status === 'EXPIRED') {
      throw new GoneException('Attempt authorization expired and no durable payment intent exists');
    }

    if (existing !== null) {
      this.assertSameAttemptIntent(existing, input, attemptId, claims);
      if (isTerminal(existing.status)) return existing;
      return this.resumePendingIntent(existing, authorization.status, claims);
    }

    let intent: Payment;
    try {
      intent = await this.createPendingIntent(input, attemptId, claims);
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
      const winner = await this.findByEitherKey(claims.idempotencyKey, attemptId);
      if (winner === null) throw error;
      this.assertSameAttemptIntent(winner, input, attemptId, claims);
      if (isTerminal(winner.status)) return winner;
      return this.resumePendingIntent(winner, authorization.status, claims);
    }

    return this.authorizeAndResolve(intent, claims);
  }

  private async createPendingIntent(
    input: ProcessPaymentDto,
    attemptId: string,
    claims: AttemptAuthorizationClaims,
  ): Promise<Payment> {
    const paymentId = createId();
    const requestedOutcome = requestedOutcomeOf(input);

    return this.model.create({
      _id: paymentId,
      paymentId,
      orderId: input.orderId,
      userId: input.userId,
      amountCents: input.amountCents,
      currency: claims.currency,
      status: 'PENDING',
      idempotencyKey: claims.idempotencyKey,
      attemptId,
      authorizationId: claims.authorizationId,
      requestedOutcome,
      ...(requestedOutcome === 'FAILED'
        ? { requestedFailureReason: requestedFailureReasonOf(input) }
        : {}),
      refunds: [],
      history: [
        {
          status: 'PENDING',
          at: new Date(),
          note: 'Durable payment intent created before Order authorization',
        },
      ],
    });
  }

  private async resumePendingIntent(
    payment: Payment,
    tokenStatus: 'VALID' | 'EXPIRED',
    claims: AttemptAuthorizationClaims,
  ): Promise<Payment> {
    // A valid token allowed a retried authorization. An expired token is not an
    // outcome; the Order Service remains the authority, so reconcile instead of
    // failing the intent locally.
    return tokenStatus === 'VALID'
      ? this.authorizeAndResolve(payment, claims)
      : this.reconcileAndResolve(payment, claims);
  }

  private async authorizeAndResolve(
    payment: Payment,
    claims: AttemptAuthorizationClaims,
  ): Promise<Payment> {
    const outcome = await this.authorizer.authorize(this.toCanonicalIntent(payment, claims));

    if (outcome.outcome === 'GRANTED') {
      const authorized = await this.markAuthorized(payment, claims.authorizationId);
      return authorized.status === 'PENDING' ? this.applyRequestedOutcome(authorized) : authorized;
    }

    if (outcome.outcome === 'REJECTED') {
      return this.failIntent(payment, outcome.reason ?? 'AUTHORIZATION_REJECTED');
    }

    // Transient: keep the durable intent PENDING so a retry can reconcile.
    throw new ServiceUnavailableException(
      'Order authorization outcome is unavailable; retry the payment request',
    );
  }

  private async reconcileAndResolve(
    payment: Payment,
    claims: AttemptAuthorizationClaims,
  ): Promise<Payment> {
    const decision = await this.authorizer.reconcile(this.toCanonicalIntent(payment, claims));

    switch (decision.outcome) {
      case 'GRANTED': {
        const authorized = await this.markAuthorized(payment, claims.authorizationId);
        return authorized.status === 'PENDING'
          ? this.applyRequestedOutcome(authorized)
          : authorized;
      }
      case 'FENCED':
        return this.failIntent(payment, decision.reason ?? 'FENCED_BY_ORDER');
      case 'REJECTED':
        return this.failIntent(payment, decision.reason ?? 'REJECTED_BY_ORDER');
      case 'PENDING':
      case 'UNKNOWN':
        throw new ServiceUnavailableException(
          'Order authorization outcome is uncertain; retry the payment request',
        );
      case 'SUCCEEDED':
      case 'CONFLICT':
        throw new ConflictException(
          'Order payment attempt state conflicts with the pending payment intent',
        );
    }
  }

  private async markAuthorized(payment: Payment, authorizationId: string): Promise<Payment> {
    const updated = await this.model
      .findOneAndUpdate(
        { _id: payment._id, status: 'PENDING' },
        { $set: { authorizedAt: new Date(), authorizationId } },
        { new: true, runValidators: true },
      )
      .exec();
    return updated ?? this.requirePayment(payment._id);
  }

  private async applyRequestedOutcome(payment: Payment): Promise<Payment> {
    const requested = payment.requestedOutcome ?? 'SUCCESS';
    const status: PaymentStatus = requested === 'SUCCESS' ? 'SUCCESS' : 'FAILED';
    const now = new Date();
    const failureReason =
      status === 'FAILED'
        ? truncate(payment.requestedFailureReason ?? DEFAULT_SIMULATED_FAILURE, MAX_REASON_LENGTH)
        : undefined;

    const updated = await this.model
      .findOneAndUpdate(
        { _id: payment._id, status: 'PENDING' },
        {
          $set: {
            status,
            resolvedAt: now,
            ...(failureReason === undefined ? {} : { failureReason }),
          },
          $push: {
            history: {
              status,
              at: now,
              note:
                status === 'FAILED' ? 'Simulated payment failure' : 'Simulated capture succeeded',
            },
          },
        },
        { new: true, runValidators: true },
      )
      .exec();

    // The processor-versus-abandon race is decided by the conditional
    // PENDING predicate. If another writer won, its terminal state is final.
    return updated ?? this.requireTerminal(payment._id);
  }

  private async failIntent(payment: Payment, reason: string): Promise<Payment> {
    const now = new Date();
    const updated = await this.model
      .findOneAndUpdate(
        { _id: payment._id, status: 'PENDING' },
        {
          $set: {
            status: 'FAILED',
            resolvedAt: now,
            failureReason: truncate(reason, MAX_REASON_LENGTH),
          },
          $push: {
            history: { status: 'FAILED', at: now, note: truncate(reason, MAX_REASON_LENGTH) },
          },
        },
        { new: true, runValidators: true },
      )
      .exec();
    return updated ?? this.requireTerminal(payment._id);
  }

  // ---------------------------------------------------------------------------
  // Internal recovery operations
  // ---------------------------------------------------------------------------

  async findAttempt(attemptId: string): Promise<Payment> {
    const payment = await this.model.findOne({ attemptId }).exec();
    if (payment === null) throw new NotFoundException(`Payment attempt not found: ${attemptId}`);
    return payment;
  }

  /**
   * Abandonment is only permitted after the Order Service confirms a durable
   * fence for this exact attempt and payment intent. A service token, a reason
   * or a worker decision alone is never proof. If the fence cannot be verified
   * the intent stays PENDING.
   */
  async abandon(
    attemptId: string,
    fenceId: string,
    reason?: string,
  ): Promise<PaymentAbandonResult> {
    const payment = await this.model.findOne({ attemptId }).exec();
    if (payment === null) throw new NotFoundException(`Payment attempt not found: ${attemptId}`);

    if (isTerminal(payment.status)) {
      // A processor may already have captured. SUCCESS stays authoritative and
      // must never be rewritten to FAILED.
      return { payment, transitioned: false };
    }

    const fence = await this.authorizer.verifyFence({
      attemptId,
      paymentIntentId: payment.paymentId,
      fenceId,
    });

    if (!fence.verified) {
      if (fence.retryable) {
        throw new ServiceUnavailableException(
          'Order fence could not be verified; retry the abandonment later',
        );
      }
      throw new ConflictException('Order fence is missing, stale, or mismatched');
    }

    const now = new Date();
    const note =
      reason === undefined
        ? 'Abandoned after a verified Order fence'
        : truncate(`Abandoned after a verified Order fence: ${reason}`, MAX_REASON_LENGTH);

    const updated = await this.model
      .findOneAndUpdate(
        { _id: payment._id, status: 'PENDING', attemptId },
        {
          $set: { status: 'FAILED', resolvedAt: now, failureReason: 'ABANDONED' },
          $push: { history: { status: 'FAILED', at: now, note } },
        },
        { new: true, runValidators: true },
      )
      .exec();

    if (updated !== null) return { payment: updated, transitioned: true };

    // Lost the race to the processor. Report the winning terminal state.
    const current = await this.requireTerminal(payment._id);
    return { payment: current, transitioned: false };
  }

  // ---------------------------------------------------------------------------
  // Identity helpers
  // ---------------------------------------------------------------------------

  private async findByEitherKey(
    idempotencyKey: string,
    attemptId: string,
  ): Promise<Payment | null> {
    const byKey = await this.model.findOne({ idempotencyKey }).exec();
    const byAttempt = await this.model.findOne({ attemptId }).exec();
    if (byKey !== null && byAttempt !== null && byKey._id !== byAttempt._id) {
      throw new ConflictException('Payment intent identity is inconsistent');
    }
    return byKey ?? byAttempt;
  }

  private assertClaimsMatch(
    input: ProcessPaymentDto,
    attemptId: string,
    claims: AttemptAuthorizationClaims,
  ): void {
    if (
      claims.attemptId !== attemptId ||
      claims.orderId !== input.orderId ||
      claims.userId !== input.userId ||
      claims.amountCents !== input.amountCents ||
      claims.idempotencyKey !== input.idempotencyKey
    ) {
      throw new ConflictException('Attempt authorization does not match the payment request');
    }
  }

  private assertSameAttemptIntent(
    payment: Payment,
    input: ProcessPaymentDto,
    attemptId: string,
    claims: AttemptAuthorizationClaims,
  ): void {
    const requestedOutcome = requestedOutcomeOf(input);
    const failureReasonChanged =
      requestedOutcome === 'FAILED' &&
      (payment.requestedFailureReason ?? DEFAULT_SIMULATED_FAILURE) !==
        requestedFailureReasonOf(input);

    if (
      payment.orderId !== input.orderId ||
      payment.userId !== input.userId ||
      payment.amountCents !== input.amountCents ||
      payment.currency !== claims.currency ||
      payment.attemptId !== attemptId ||
      payment.idempotencyKey !== claims.idempotencyKey ||
      payment.requestedOutcome !== requestedOutcome ||
      failureReasonChanged
    ) {
      throw new ConflictException(
        'Idempotency key was already used for a different payment request',
      );
    }
  }

  private toCanonicalIntent(
    payment: Payment,
    claims: AttemptAuthorizationClaims,
  ): CanonicalPaymentIntent {
    return {
      paymentIntentId: payment.paymentId,
      attemptId: claims.attemptId,
      authorizationId: claims.authorizationId,
      orderId: payment.orderId,
      userId: payment.userId,
      amountCents: payment.amountCents,
      currency: payment.currency,
      idempotencyKey: payment.idempotencyKey,
    };
  }

  private async requirePayment(id: string): Promise<Payment> {
    const payment = await this.model.findById(id).exec();
    if (payment === null) throw new NotFoundException(`Payment not found: ${id}`);
    return payment;
  }

  private async requireTerminal(id: string): Promise<Payment> {
    const payment = await this.requirePayment(id);
    if (payment.status === 'PENDING') {
      throw new ConflictException('Payment intent changed concurrently; retry the request');
    }
    return payment;
  }

  // ---------------------------------------------------------------------------
  // Reads and refunds (unchanged behaviour)
  // ---------------------------------------------------------------------------

  private assertCanRead(payment: Payment, actor: PaymentActor): void {
    if (!isAdmin(actor) && payment.userId !== actor.userId) {
      throw new ForbiddenException('You are not allowed to access this payment');
    }
  }

  async findById(id: string, actor: PaymentActor): Promise<Payment> {
    const payment = await this.model.findById(id).exec();
    if (payment === null) throw new NotFoundException(`Payment not found: ${id}`);
    this.assertCanRead(payment, actor);
    return payment;
  }

  async findByOrderId(orderId: string, actor: PaymentActor): Promise<Payment[]> {
    const filter: FilterQuery<Payment> = { orderId };
    if (!isAdmin(actor)) filter.userId = actor.userId;
    return this.model.find(filter).sort({ createdAt: -1 }).exec();
  }

  async findByCustomer(userId: string, actor: PaymentActor): Promise<Payment[]> {
    if (!isAdmin(actor) && userId !== actor.userId) {
      throw new ForbiddenException('You are not allowed to access another customer payments');
    }
    return this.model.find({ userId }).sort({ createdAt: -1 }).exec();
  }

  async history(id: string, actor: PaymentActor): Promise<PaymentHistoryEntry[]> {
    return (await this.findById(id, actor)).history;
  }

  async list(query: ListPaymentsQueryDto, actor: PaymentActor): Promise<PaymentListResult> {
    const filter: FilterQuery<Payment> = {};
    if (query.status !== undefined) filter.status = query.status;
    if (query.orderId !== undefined) filter.orderId = query.orderId;
    if (isAdmin(actor)) {
      if (query.userId !== undefined) filter.userId = query.userId;
    } else {
      // USER lists are always scoped to the authenticated identity, regardless
      // of any userId supplied in the query string.
      filter.userId = actor.userId;
    }

    const skip = (query.page - 1) * query.limit;
    const [items, total] = await Promise.all([
      this.model.find(filter).sort({ createdAt: -1 }).skip(skip).limit(query.limit).exec(),
      this.model.countDocuments(filter).exec(),
    ]);

    return {
      items,
      total,
      page: query.page,
      limit: query.limit,
      totalPages: Math.ceil(total / query.limit),
    };
  }

  async refund(id: string, input: RefundPaymentDto, actor: PaymentActor): Promise<Payment> {
    // Refunds are an administrative action in Stage 1; there is no customer
    // refund flow and no order-service verification of the refund yet.
    if (!isAdmin(actor)) {
      throw new ForbiddenException('Only administrators can issue refunds');
    }

    const payment = await this.findById(id, actor);
    if (!REFUNDABLE.includes(payment.status)) {
      throw new BadRequestException(`Payment cannot be refunded from status ${payment.status}`);
    }

    const alreadyRefunded = payment.refunds.reduce((sum, refund) => sum + refund.amountCents, 0);
    if (alreadyRefunded + input.amountCents > payment.amountCents) {
      throw new BadRequestException('Refund amount exceeds the remaining refundable amount');
    }

    const nextStatus: PaymentStatus =
      alreadyRefunded + input.amountCents === payment.amountCents
        ? 'REFUNDED'
        : 'PARTIALLY_REFUNDED';
    const refundId = createId();
    const update: UpdateQuery<Payment> = {
      $set: { status: nextStatus },
      $push: {
        refunds: {
          refundId,
          amountCents: input.amountCents,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
          createdAt: new Date(),
        },
        history: {
          status: nextStatus,
          at: new Date(),
          note: `Refunded ${input.amountCents} minor units`,
        },
      },
    };

    const updated = await this.model
      .findOneAndUpdate({ _id: id, status: payment.status }, update, {
        new: true,
        runValidators: true,
      })
      .exec();
    if (updated === null) {
      throw new BadRequestException('Payment changed concurrently; retry the refund');
    }
    return updated;
  }
}
