import { Inject, Injectable, Optional } from '@nestjs/common';
import { AppLogger, createId, isDuplicateKeyError } from '@orderflow/common';
import type { UpdateQuery } from 'mongoose';
import { ORDER_MODEL, type OrderModel, type PaymentStatus } from './order.schema';
import { OrderReservationSyncService } from './order-reservation-sync.service';
import {
  ACTIVE_PAYMENT_ATTEMPT_STATUSES,
  PAYMENT_ATTEMPT_MODEL,
  terminalPaymentAttemptUpdate,
  type PaymentAttempt,
  type PaymentAttemptFenceReason,
  type PaymentAttemptModel,
  type PaymentAttemptStatus,
  type TerminalPaymentAttemptStatus,
} from './payment-attempt.schema';
import {
  PAYMENT_INTERNAL_CLIENT,
  type PaymentIntentSnapshot,
  type PaymentInternalClient,
} from './payment-internal-client';
import { isWriteConflict } from './payment-attempts.service';

/** A verified payment capture, including a capture that was later refunded. */
const CAPTURED_PAYMENT_STATUSES = ['SUCCESS', 'REFUNDED', 'PARTIALLY_REFUNDED'] as const;

/** Bounded CAS retries; correctness still comes from the conditional writes. */
const MAX_FENCE_RETRIES = 3;

/** A verified capture exists but could not be durably recorded on the attempt. */
const CAPTURE_NOT_RECORDED = 'PAYMENT_CAPTURE_NOT_RECORDED';

/** Outcome of durably recording a verified capture on the Order document. */
type OrderSyncOutcome =
  | { state: 'SYNCHRONIZED' }
  | { state: 'ALREADY_SYNCHRONIZED' }
  | {
      state: 'DEFERRED';
      reason:
        | 'ORDER_MISSING'
        | 'ORDER_BINDING_MISMATCH'
        | 'ORDER_STATUS_UNSUPPORTED'
        | 'ORDER_SYNC_NOT_APPLIED'
        | `RESERVATION_${string}`;
    };

const ACTIVE_STATUSES: readonly PaymentAttemptStatus[] = ACTIVE_PAYMENT_ATTEMPT_STATUSES;

export type CancellationFenceOutcome =
  | { state: 'NO_ACTIVE_ATTEMPT' }
  | { state: 'FENCED' }
  | { state: 'PAID' }
  | { state: 'DEFERRED'; reason: string };

export type AttemptSettlementOutcome =
  | { state: 'TERMINAL'; status: TerminalPaymentAttemptStatus }
  | { state: 'PAID' }
  | { state: 'DEFERRED'; reason: string }
  | { state: 'UNCHANGED' };

export interface RecoveryBatchOptions {
  limit: number;
  leaseMs: number;
  backoffMaxMs: number;
  owner: string;
}

export interface RecoveryBatchResult {
  examined: number;
  claimed: number;
  paid: number;
  terminal: number;
  deferred: number;
}

/**
 * Owns every lifecycle transition that is not a plain authorization:
 *
 * - cancellation fencing (durable, conditional, idempotent),
 * - durable expiry of past-deadline attempts,
 * - resolution of an attempt whose Payment intent was never bound,
 * - leased recovery of fenced/expired attempts.
 *
 * Every write is a conditional update. A stale read can never move a terminal
 * attempt, clear another attempt's fence, or overwrite a PAID attempt.
 */
@Injectable()
export class PaymentAttemptLifecycleService {
  private readonly logger: AppLogger | undefined;

  constructor(
    @Inject(PAYMENT_ATTEMPT_MODEL) private readonly attempts: PaymentAttemptModel,
    @Inject(ORDER_MODEL) private readonly orders: OrderModel,
    @Inject(PAYMENT_INTERNAL_CLIENT) private readonly payments: PaymentInternalClient,
    @Optional() private readonly reservations?: OrderReservationSyncService,
    @Optional() logger?: AppLogger,
  ) {
    this.logger = logger?.withContext('PaymentAttemptLifecycle');
  }

  /**
   * Durably fences the order's active attempt before a cancellation completes.
   *
   * A PENDING attempt is fenced without a Payment round-trip: it cannot have
   * captured, and the fence itself makes any in-flight authorization lose its
   * conditional grant. An AUTHORIZED attempt must be reconciled with Payment
   * first, because Payment may already have captured; only a verified failure
   * permits the cancellation to proceed.
   */
  async fenceForCancellation(orderId: string): Promise<CancellationFenceOutcome> {
    for (let attempt = 0; attempt < MAX_FENCE_RETRIES; attempt += 1) {
      const resolution = await this.findActiveForCancellation(orderId);
      if (resolution.state === 'NONE') return { state: 'NO_ACTIVE_ATTEMPT' };
      if (resolution.state === 'AMBIGUOUS') {
        return { state: 'DEFERRED', reason: resolution.reason };
      }
      if (resolution.state === 'RETRY') continue;

      const active = resolution.attempt;
      switch (active.status) {
        case 'PENDING':
          if (await this.fencePending(active, 'ORDER_CANCELLED')) return { state: 'FENCED' };
          continue;
        case 'AUTHORIZED':
          return this.fenceAuthorizedForCancellation(active);
        case 'FENCING':
          // A fence is durable and never removed. If the attempt carries a
          // Payment intent, it may already have been authorized (or captured)
          // before the fence was created, so reconcile before cancelling.
          if (active.paymentIntentId !== undefined) {
            return this.fenceAuthorizedForCancellation(active);
          }
          return { state: 'FENCED' };
        case 'PAID':
          return { state: 'PAID' };
        default:
          // A terminal attempt must not hold the active key. Clearing it is a
          // repair write, not a cancellation decision.
          await this.clearStaleActiveKey(active);
          return { state: 'NO_ACTIVE_ATTEMPT' };
      }
    }

    return { state: 'DEFERRED', reason: 'PAYMENT_ATTEMPT_FENCING_RETRY' };
  }

  /**
   * Resolves the attempt that a cancellation must fence. The keyed lookup is the
   * fast path, but an active attempt that lost `activeAttemptKey` must never be
   * mistaken for "no active payment": the fallback finds it by order/status and
   * repairs the key. Multiple or foreign-keyed active attempts are ambiguous and
   * fail closed.
   */
  private async findActiveForCancellation(
    orderId: string,
  ): Promise<
    | { state: 'FOUND'; attempt: PaymentAttempt }
    | { state: 'NONE' }
    | { state: 'AMBIGUOUS'; reason: string }
    | { state: 'RETRY' }
  > {
    const keyed = await this.attempts.findOne({ activeAttemptKey: orderId }).exec();
    if (keyed !== null) return { state: 'FOUND', attempt: keyed };

    const active = await this.attempts
      .find({ orderId, status: { $in: ACTIVE_STATUSES } })
      .limit(2)
      .exec();

    if (active.length === 0) return { state: 'NONE' };
    if (active.length > 1) {
      return { state: 'AMBIGUOUS', reason: 'PAYMENT_ATTEMPT_STATE_INVALID' };
    }

    const attempt = active[0];
    if (attempt === undefined) return { state: 'NONE' };
    if (attempt.activeAttemptKey !== undefined && attempt.activeAttemptKey !== orderId) {
      return { state: 'AMBIGUOUS', reason: 'PAYMENT_ATTEMPT_STATE_INVALID' };
    }
    if (attempt.activeAttemptKey === orderId) return { state: 'FOUND', attempt };

    try {
      const repaired = await this.attempts
        .findOneAndUpdate(
          {
            _id: attempt._id,
            status: { $in: ACTIVE_STATUSES },
            activeAttemptKey: { $exists: false },
          },
          { $set: { activeAttemptKey: orderId } },
          { new: true, runValidators: true },
        )
        .exec();
      if (repaired !== null) return { state: 'FOUND', attempt: repaired };
    } catch (error) {
      // A concurrent writer may have taken the key or changed the status. Retry
      // the bounded resolution; any persistent conflict fails closed below.
      if (!isDuplicateKeyError(error) && !isWriteConflict(error)) throw error;
    }

    return { state: 'RETRY' };
  }

  /**
   * Settles one attempt by id. Only past-deadline open attempts and FENCING
   * attempts are eligible; terminal attempts are returned unchanged.
   */
  async settleAttempt(attemptId: string): Promise<AttemptSettlementOutcome> {
    const attempt = await this.attempts.findById(attemptId).exec();
    if (attempt === null) return { state: 'UNCHANGED' };

    if (attempt.status === 'PAID') return { state: 'PAID' };
    if (attempt.status === 'ABANDONED' || attempt.status === 'EXPIRED') {
      return { state: 'TERMINAL', status: attempt.status };
    }

    if (
      (attempt.status === 'PENDING' || attempt.status === 'AUTHORIZED') &&
      attempt.deadlineAt.getTime() > Date.now()
    ) {
      return { state: 'UNCHANGED' };
    }

    return this.settle(attempt);
  }

  /**
   * Leased recovery batch. Candidate selection is only a hint: the conditional
   * claim is what guarantees at most one worker processes an attempt at a time.
   */
  async recoverBatch(options: RecoveryBatchOptions): Promise<RecoveryBatchResult> {
    const result: RecoveryBatchResult = {
      examined: 0,
      claimed: 0,
      paid: 0,
      terminal: 0,
      deferred: 0,
    };

    const now = new Date();
    const candidates = await this.attempts
      .find({
        $and: [
          {
            $or: [
              { status: 'FENCING' },
              { status: { $in: ['PENDING', 'AUTHORIZED'] }, deadlineAt: { $lte: now } },
            ],
          },
          {
            $or: [
              { recoveryLeaseUntil: { $exists: false } },
              { recoveryLeaseUntil: { $lte: now } },
            ],
          },
        ],
      })
      .sort({ deadlineAt: 1, updatedAt: 1 })
      .limit(options.limit)
      .exec();

    result.examined = candidates.length;

    for (const candidate of candidates) {
      const claimed = await this.claim(candidate._id, options, now);
      if (claimed === null) continue;
      result.claimed += 1;

      try {
        const outcome = await this.settle(claimed);
        if (outcome.state === 'PAID') {
          result.paid += 1;
        } else if (outcome.state === 'TERMINAL') {
          result.terminal += 1;
        } else {
          // UNCHANGED (clock skew or a concurrent repair) and DEFERRED both
          // stay recoverable; release the lease with a bounded backoff.
          await this.defer(claimed, options);
          result.deferred += 1;
        }
      } catch (error) {
        // A transport or unexpected error must never lose the attempt. Keep it
        // recoverable and let the next lease expiry retry.
        this.logger?.warn(
          `Recovery failed for attempt ${claimed.attemptId}: ${
            error instanceof Error ? error.message : 'unknown error'
          }`,
        );
        await this.defer(claimed, options);
        result.deferred += 1;
      }
    }

    return result;
  }

  private async settle(attempt: PaymentAttempt): Promise<AttemptSettlementOutcome> {
    switch (attempt.status) {
      case 'PENDING':
      case 'AUTHORIZED':
        return this.settleOpenAttempt(attempt);
      case 'FENCING':
        return this.resolveFencedAttempt(attempt);
      case 'PAID':
        return { state: 'PAID' };
      case 'ABANDONED':
      case 'EXPIRED':
        return { state: 'TERMINAL', status: attempt.status };
      default:
        return { state: 'DEFERRED', reason: 'PAYMENT_ATTEMPT_STATE_INVALID' };
    }
  }

  /**
   * Settles a PENDING/AUTHORIZED attempt that is fenced or past its deadline.
   * Payment is always consulted first: a captured payment is authoritative and
   * an unknown answer is not a licence to expire.
   */
  private async settleOpenAttempt(attempt: PaymentAttempt): Promise<AttemptSettlementOutcome> {
    const lookup = await this.payments.findAttempt(attempt.attemptId);

    if (lookup.state === 'UNAVAILABLE') {
      return { state: 'DEFERRED', reason: lookup.reason };
    }

    if (lookup.state === 'NOT_FOUND') {
      // No Payment intent exists, so no capture can occur. Expire durably.
      return this.transitionTerminal(attempt, 'EXPIRED', 'WINDOW_EXPIRED');
    }

    const bindingError = this.bindingError(attempt, lookup.payment);
    if (bindingError !== null) {
      return { state: 'DEFERRED', reason: bindingError };
    }

    if (isCaptured(lookup.payment.status)) {
      const recorded = await this.markPaid(attempt, lookup.payment);
      return recorded ? { state: 'PAID' } : { state: 'DEFERRED', reason: CAPTURE_NOT_RECORDED };
    }

    if (lookup.payment.status === 'FAILED') {
      return this.transitionTerminal(attempt, 'EXPIRED', 'WINDOW_EXPIRED');
    }

    // The intent is still PENDING. Fence the attempt so Payment can verify the
    // exact fence, then abandon the intent. If abandonment is unavailable the
    // attempt stays FENCING and recoverable.
    const fenced = await this.ensureFencedBinding(
      attempt,
      lookup.payment.paymentId,
      'WINDOW_EXPIRED',
    );
    if (fenced === null) return this.currentOutcome(attempt._id);
    return this.resolveFencedAttempt(fenced);
  }

  /**
   * Completes a fence: resolve the Payment intent, abandon it when it is still
   * PENDING, and only then move the attempt to a terminal state.
   */
  private async resolveFencedAttempt(attempt: PaymentAttempt): Promise<AttemptSettlementOutcome> {
    if (attempt.fenceId === undefined) {
      const fenced = await this.ensureFenceId(attempt);
      if (fenced === null) return this.currentOutcome(attempt._id);
      attempt = fenced;
    }

    const lookup = await this.payments.findAttempt(attempt.attemptId);
    if (lookup.state === 'UNAVAILABLE') {
      return { state: 'DEFERRED', reason: lookup.reason };
    }

    if (lookup.state === 'NOT_FOUND') {
      return this.transitionTerminal(attempt, terminalStatusFor(attempt), attempt.fenceReason);
    }

    const bindingError = this.bindingError(attempt, lookup.payment);
    if (bindingError !== null) {
      return { state: 'DEFERRED', reason: bindingError };
    }

    if (isCaptured(lookup.payment.status)) {
      const recorded = await this.markPaid(attempt, lookup.payment);
      return recorded ? { state: 'PAID' } : { state: 'DEFERRED', reason: CAPTURE_NOT_RECORDED };
    }

    if (lookup.payment.status === 'FAILED') {
      return this.transitionTerminal(attempt, terminalStatusFor(attempt), attempt.fenceReason);
    }

    // Still PENDING: bind the intent and the fence id atomically so the Payment
    // Service can verify exactly this attempt/intent/fence, then abandon it.
    const fenced = await this.ensureFencedBinding(
      attempt,
      lookup.payment.paymentId,
      attempt.fenceReason,
    );
    if (fenced === null) return this.currentOutcome(attempt._id);

    const abandon = await this.payments.abandon(
      fenced.attemptId,
      fenced.fenceId as string,
      abandonReasonFor(fenced.fenceReason),
    );

    if (abandon.state === 'UNAVAILABLE') {
      return { state: 'DEFERRED', reason: abandon.reason };
    }
    if (abandon.state === 'NOT_FOUND') {
      return this.transitionTerminal(fenced, terminalStatusFor(fenced), fenced.fenceReason);
    }
    if (isCaptured(abandon.payment.status)) {
      const recorded = await this.markPaid(fenced, abandon.payment);
      return recorded ? { state: 'PAID' } : { state: 'DEFERRED', reason: CAPTURE_NOT_RECORDED };
    }
    if (abandon.payment.status === 'FAILED') {
      return this.transitionTerminal(fenced, terminalStatusFor(fenced), fenced.fenceReason);
    }

    return { state: 'DEFERRED', reason: 'PAYMENT_INTENT_STILL_PENDING' };
  }

  private async fenceAuthorizedForCancellation(
    attempt: PaymentAttempt,
  ): Promise<CancellationFenceOutcome> {
    const lookup = await this.payments.findAttempt(attempt.attemptId);

    if (lookup.state === 'UNAVAILABLE') {
      return { state: 'DEFERRED', reason: lookup.reason };
    }

    if (lookup.state === 'NOT_FOUND') {
      // No intent exists; nothing can capture. The attempt is durably terminal.
      const terminalized = await this.terminalize(attempt, 'ABANDONED', 'PAYMENT_ABANDONED');
      return terminalized ? { state: 'FENCED' } : this.currentCancellationOutcome(attempt.orderId);
    }

    const bindingError = this.bindingError(attempt, lookup.payment);
    if (bindingError !== null) return { state: 'DEFERRED', reason: bindingError };

    if (isCaptured(lookup.payment.status)) {
      const recorded = await this.markPaid(attempt, lookup.payment);
      return recorded ? { state: 'PAID' } : { state: 'DEFERRED', reason: CAPTURE_NOT_RECORDED };
    }

    if (lookup.payment.status === 'FAILED') {
      const terminalized = await this.terminalize(attempt, 'ABANDONED', 'PAYMENT_ABANDONED');
      return terminalized ? { state: 'FENCED' } : this.currentCancellationOutcome(attempt.orderId);
    }

    const fenced = await this.ensureFencedBinding(
      attempt,
      lookup.payment.paymentId,
      'ORDER_CANCELLED',
    );
    if (fenced === null) return this.currentCancellationOutcome(attempt.orderId);

    const abandon = await this.payments.abandon(
      fenced.attemptId,
      fenced.fenceId as string,
      'Order cancelled',
    );

    if (abandon.state === 'UNAVAILABLE') {
      return { state: 'DEFERRED', reason: abandon.reason };
    }
    if (abandon.state === 'NOT_FOUND') {
      const terminalized = await this.terminalize(fenced, 'ABANDONED', 'PAYMENT_ABANDONED');
      return terminalized ? { state: 'FENCED' } : this.currentCancellationOutcome(attempt.orderId);
    }
    if (isCaptured(abandon.payment.status)) {
      const recorded = await this.markPaid(fenced, abandon.payment);
      return recorded ? { state: 'PAID' } : { state: 'DEFERRED', reason: CAPTURE_NOT_RECORDED };
    }
    if (abandon.payment.status === 'FAILED') {
      const terminalized = await this.terminalize(fenced, 'ABANDONED', fenced.fenceReason);
      return terminalized ? { state: 'FENCED' } : this.currentCancellationOutcome(attempt.orderId);
    }

    return { state: 'DEFERRED', reason: 'PAYMENT_INTENT_STILL_PENDING' };
  }

  /**
   * Records a verified capture. The conditional attempt write is the only path
   * to PAID, so a stale worker can never overwrite a terminal PAID attempt.
   */
  private async markPaid(
    attempt: PaymentAttempt,
    payment: PaymentIntentSnapshot,
  ): Promise<boolean> {
    const bindingError = this.bindingError(attempt, payment);
    if (bindingError !== null) return false;

    // Record the authoritative capture on the order before the attempt becomes
    // terminal: attempt writes are recoverable, while a PAID attempt would drop
    // out of recovery if the order sync then failed. If the order cannot be
    // durably updated, keep the attempt recoverable and retry later.
    const sync = await this.syncOrderFromVerifiedPayment(attempt, payment);
    if (sync.state === 'DEFERRED') {
      this.logger?.warn(
        `Deferred PAID for attempt ${attempt.attemptId} (payment ${payment.paymentId}): ${sync.reason}`,
      );
      return false;
    }

    const now = new Date();
    let transitioned = false;

    if (attempt.status !== 'PAID') {
      const update = terminalUpdate('PAID', now, {
        paymentIntentId: payment.paymentId,
        ...(attempt.fenceId === undefined ? {} : { fenceId: attempt.fenceId }),
        ...(attempt.fencedAt === undefined ? {} : { fencedAt: attempt.fencedAt }),
        ...(attempt.fenceReason === undefined ? {} : { fenceReason: attempt.fenceReason }),
      });

      try {
        const updated = await this.attempts
          .findOneAndUpdate({ _id: attempt._id, status: { $in: ACTIVE_STATUSES } }, update, {
            new: true,
            runValidators: true,
          })
          .exec();
        if (updated !== null) transitioned = true;
      } catch (error) {
        if (isDuplicateKeyError(error)) {
          // Another attempt is already bound to this Payment intent. Do not
          // steal it; leave this attempt for manual reconciliation.
          this.logger?.warn(
            `Payment intent ${payment.paymentId} is already bound to another attempt`,
          );
          return false;
        }
        if (!isWriteConflict(error)) throw error;
      }

      if (!transitioned) {
        const current = await this.attempts.findById(attempt._id).lean().exec();
        if (current?.status !== 'PAID') return false;
      }
    }

    return true;
  }

  /**
   * Conditional terminal transition. ABANDONED/EXPIRED always clear the active
   * key in the same update, so a new attempt can be issued immediately after.
   */
  private async terminalize(
    attempt: PaymentAttempt,
    status: 'ABANDONED' | 'EXPIRED',
    reason?: PaymentAttemptFenceReason,
  ): Promise<boolean> {
    const now = new Date();

    if (attempt.fenceId !== undefined) {
      // Fence identity is immutable once set; never rewrite fenceId/fencedAt.
      const updated = await this.attempts
        .findOneAndUpdate(
          { _id: attempt._id, status: { $in: ACTIVE_STATUSES } },
          terminalUpdate(status, now, {}),
          { new: true, runValidators: true },
        )
        .exec();
      return updated !== null;
    }

    // No fence id is known from the read. Create one only while it is still
    // absent so a concurrent fence is never replaced.
    const withFence = await this.attempts
      .findOneAndUpdate(
        { _id: attempt._id, status: { $in: ACTIVE_STATUSES }, fenceId: { $exists: false } },
        terminalUpdate(status, now, {
          fenceId: createId(),
          fencedAt: attempt.fencedAt ?? now,
          ...(attempt.fenceReason === undefined && reason !== undefined
            ? { fenceReason: reason }
            : {}),
        }),
        { new: true, runValidators: true },
      )
      .exec();
    if (withFence !== null) return true;

    // A fence was created concurrently. Finish the terminal transition without
    // touching its fence fields.
    const withoutFence = await this.attempts
      .findOneAndUpdate(
        { _id: attempt._id, status: { $in: ACTIVE_STATUSES } },
        terminalUpdate(status, now, {}),
        { new: true, runValidators: true },
      )
      .exec();
    return withoutFence !== null;
  }

  private async transitionTerminal(
    attempt: PaymentAttempt,
    status: 'ABANDONED' | 'EXPIRED',
    reason?: PaymentAttemptFenceReason,
  ): Promise<AttemptSettlementOutcome> {
    const updated = await this.terminalize(attempt, status, reason);
    if (updated) return { state: 'TERMINAL', status };
    return this.currentOutcome(attempt._id);
  }

  private async fencePending(
    attempt: PaymentAttempt,
    reason: PaymentAttemptFenceReason,
  ): Promise<boolean> {
    const now = new Date();
    const updated = await this.attempts
      .findOneAndUpdate(
        { _id: attempt._id, status: 'PENDING', activeAttemptKey: attempt.orderId },
        {
          $set: {
            status: 'FENCING',
            fenceId: createId(),
            fencedAt: now,
            fenceReason: reason,
          },
        },
        { new: true, runValidators: true },
      )
      .exec();
    return updated !== null;
  }

  /**
   * Atomically moves an open attempt to FENCING and binds the Payment intent and
   * fence id. Fence creation is a create-only write: an existing fenceId and
   * fencedAt are never replaced, even when two cancellation/recovery paths race.
   * The filter also refuses a different intent, so a fence can never be used to
   * abandon a Payment intent that belongs to another attempt.
   */
  private async ensureFencedBinding(
    attempt: PaymentAttempt,
    paymentIntentId: string,
    reason?: PaymentAttemptFenceReason,
  ): Promise<PaymentAttempt | null> {
    if (attempt.paymentIntentId !== undefined && attempt.paymentIntentId !== paymentIntentId) {
      return null;
    }

    const compatibleIntent = {
      $or: [{ paymentIntentId: { $exists: false } }, { paymentIntentId }],
    };
    const reasonToSet = attempt.fenceReason !== undefined ? attempt.fenceReason : reason;

    // Create the fence exactly once. A concurrent creator wins this filter, so
    // this branch can never overwrite an existing fenceId or fencedAt.
    if (attempt.fenceId === undefined) {
      const created = await this.attempts
        .findOneAndUpdate(
          {
            _id: attempt._id,
            status: { $in: ACTIVE_STATUSES },
            fenceId: { $exists: false },
            ...compatibleIntent,
          },
          {
            $set: {
              status: 'FENCING',
              paymentIntentId,
              fenceId: createId(),
              fencedAt: new Date(),
              ...(reasonToSet === undefined ? {} : { fenceReason: reasonToSet }),
            },
          },
          { new: true, runValidators: true },
        )
        .exec();
      if (created !== null) return created;
    }

    // A fence already exists (or a concurrent writer just created one). Re-read
    // and preserve its identity; only refresh the intent/status/reason.
    const current = await this.attempts.findById(attempt._id).exec();
    if (current === null) return null;
    if (!(ACTIVE_STATUSES as readonly string[]).includes(current.status)) return null;
    if (current.paymentIntentId !== undefined && current.paymentIntentId !== paymentIntentId) {
      return null;
    }
    if (current.fenceId === undefined) return null;

    return this.attempts
      .findOneAndUpdate(
        {
          _id: attempt._id,
          status: { $in: ACTIVE_STATUSES },
          fenceId: current.fenceId,
          ...compatibleIntent,
        },
        {
          $set: {
            status: 'FENCING',
            paymentIntentId,
            ...(current.fenceReason === undefined && reason !== undefined
              ? { fenceReason: reason }
              : {}),
          },
        },
        { new: true, runValidators: true },
      )
      .exec();
  }

  private async ensureFenceId(attempt: PaymentAttempt): Promise<PaymentAttempt | null> {
    if (attempt.fenceId !== undefined) return attempt;
    const now = new Date();
    const created = await this.attempts
      .findOneAndUpdate(
        { _id: attempt._id, status: { $in: ACTIVE_STATUSES }, fenceId: { $exists: false } },
        {
          $set: {
            fenceId: createId(),
            fencedAt: attempt.fencedAt ?? now,
            ...(attempt.fenceReason === undefined ? {} : { fenceReason: attempt.fenceReason }),
          },
        },
        { new: true, runValidators: true },
      )
      .exec();
    if (created !== null) return created;

    // Another worker created the fence first. Return the durable fence instead
    // of replacing it.
    const current = await this.attempts.findById(attempt._id).exec();
    if (current === null || current.fenceId === undefined) return null;
    if (!(ACTIVE_STATUSES as readonly string[]).includes(current.status)) return null;
    return current;
  }

  private async claim(
    attemptId: string,
    options: RecoveryBatchOptions,
    now: Date,
  ): Promise<PaymentAttempt | null> {
    const leaseUntil = new Date(now.getTime() + options.leaseMs);
    return this.attempts
      .findOneAndUpdate(
        {
          _id: attemptId,
          status: { $in: ACTIVE_STATUSES },
          $or: [{ recoveryLeaseUntil: { $exists: false } }, { recoveryLeaseUntil: { $lte: now } }],
        },
        {
          $set: {
            recoveryOwner: options.owner,
            recoveryLeaseUntil: leaseUntil,
            lastReconciledAt: now,
          },
          $inc: { recoveryAttempts: 1 },
        },
        { new: true, runValidators: true },
      )
      .exec();
  }

  private async defer(attempt: PaymentAttempt, options?: RecoveryBatchOptions): Promise<void> {
    if (options === undefined) return;
    const attempts = attempt.recoveryAttempts ?? 1;
    const exponential = options.leaseMs * 2 ** Math.min(Math.max(attempts - 1, 0), 10);
    const delay = Math.min(Math.max(options.leaseMs, exponential), options.backoffMaxMs);
    await this.attempts
      .updateOne(
        { _id: attempt._id, recoveryOwner: options.owner },
        {
          $set: {
            recoveryLeaseUntil: new Date(Date.now() + delay),
            lastReconciledAt: new Date(),
          },
        },
      )
      .exec();
  }

  private async clearStaleActiveKey(attempt: PaymentAttempt): Promise<void> {
    await this.attempts
      .updateOne({ _id: attempt._id, status: attempt.status }, { $unset: { activeAttemptKey: '' } })
      .exec();
  }

  private paymentSyncNote(
    status: PaymentIntentSnapshot['status'],
    reservationConfirmed: boolean,
  ): string {
    if (status !== 'SUCCESS') {
      return `Payment verified ${status} during recovery; manual reconciliation required`;
    }
    return reservationConfirmed
      ? 'Payment verified SUCCESS during recovery; reservation confirmed'
      : 'Payment verified SUCCESS during recovery; reservation confirmation pending; manual reconciliation required';
  }

  private async currentOutcome(attemptId: string): Promise<AttemptSettlementOutcome> {
    const current = await this.attempts.findById(attemptId).lean().exec();
    if (current === null) return { state: 'UNCHANGED' };
    if (current.status === 'PAID') return { state: 'PAID' };
    if (current.status === 'ABANDONED' || current.status === 'EXPIRED') {
      return { state: 'TERMINAL', status: current.status };
    }
    return { state: 'DEFERRED', reason: 'PAYMENT_ATTEMPT_CONCURRENTLY_CHANGED' };
  }

  private async currentCancellationOutcome(orderId: string): Promise<CancellationFenceOutcome> {
    const active = await this.attempts.findOne({ activeAttemptKey: orderId }).lean().exec();
    if (active === null) return { state: 'NO_ACTIVE_ATTEMPT' };
    if (active.status === 'PAID') return { state: 'PAID' };
    if (active.status === 'FENCING') return { state: 'FENCED' };
    if (active.status === 'ABANDONED' || active.status === 'EXPIRED') {
      return { state: 'NO_ACTIVE_ATTEMPT' };
    }
    return { state: 'DEFERRED', reason: 'PAYMENT_ATTEMPT_CONCURRENTLY_CHANGED' };
  }

  /**
   * Full binding check. An intent is trusted only when every immutable identity
   * field matches the Order attempt; a mismatch is never repaired here.
   */
  private bindingError(attempt: PaymentAttempt, payment: PaymentIntentSnapshot): string | null {
    if (payment.attemptId !== attempt.attemptId) return 'PAYMENT_ATTEMPT_ID_MISMATCH';
    if (payment.orderId !== attempt.orderId) return 'PAYMENT_ORDER_MISMATCH';
    if (payment.userId !== attempt.userId) return 'PAYMENT_USER_MISMATCH';
    if (payment.amountCents !== attempt.amountCents) return 'PAYMENT_AMOUNT_MISMATCH';
    if (payment.currency !== attempt.currency) return 'PAYMENT_CURRENCY_MISMATCH';
    if (payment.idempotencyKey !== attempt.idempotencyKey) return 'PAYMENT_IDEMPOTENCY_MISMATCH';
    if (
      payment.authorizationId !== undefined &&
      payment.authorizationId !== attempt.authorizationId
    ) {
      return 'PAYMENT_AUTHORIZATION_MISMATCH';
    }
    if (attempt.paymentIntentId !== undefined && payment.paymentId !== attempt.paymentIntentId) {
      return 'PAYMENT_INTENT_MISMATCH';
    }
    return null;
  }

  /**
   * Durably records a verified capture on the order payment status/audit. It
   * never changes the order lifecycle status and never reverses a successful
   * payment. For a SUCCESS capture it also attempts the idempotent Inventory
   * reservation confirmation: the reservation may remain pending (and be
   * retried) while the payment stays recorded as successful.
   *
   * Returns an explicit outcome instead of silently skipping. A deferred
   * outcome means the caller must keep the attempt recoverable; a synchronized
   * or already-synchronized outcome is the durable prerequisite for `PAID`.
   */
  private async syncOrderFromVerifiedPayment(
    attempt: PaymentAttempt,
    payment: PaymentIntentSnapshot,
  ): Promise<OrderSyncOutcome> {
    const order = await this.orders.findById(attempt.orderId).exec();
    if (order === null) return { state: 'DEFERRED', reason: 'ORDER_MISSING' };
    if (order.orderId !== attempt.orderId || order.userId !== attempt.userId) {
      return { state: 'DEFERRED', reason: 'ORDER_BINDING_MISMATCH' };
    }
    if (order.totalAmount !== attempt.amountCents) {
      return { state: 'DEFERRED', reason: 'ORDER_BINDING_MISMATCH' };
    }

    const capturedStatus = toOrderPaymentStatus(payment.status);
    if (capturedStatus === null) {
      return { state: 'DEFERRED', reason: 'ORDER_STATUS_UNSUPPORTED' };
    }

    // Confirm the reservation only for verified SUCCESS. The call is idempotent
    // and safe to retry; if Inventory is unavailable the durable sync marker is
    // left on the order and the attempt stays recoverable. The verified payment
    // is still recorded below, so a successful capture is never lost.
    let reservationConfirmed = order.reservationStatus === 'CONFIRMED';
    let reservationDeferredReason: `RESERVATION_${string}` | undefined;
    if (payment.status === 'SUCCESS' && this.reservations !== undefined) {
      const confirmation = await this.reservations.confirm(order);
      if (confirmation.state === 'DEFERRED') {
        reservationDeferredReason = `RESERVATION_${confirmation.reason}`;
      } else {
        reservationConfirmed =
          confirmation.state === 'CONFIRMED' || confirmation.state === 'NO_RESERVATION';
      }
    }

    const note = this.paymentSyncNote(payment.status, reservationConfirmed);

    const audit = {
      paymentId: payment.paymentId,
      status: capturedStatus,
      source: 'PAYMENT_SERVICE' as const,
      at: new Date(),
      note,
    };

    // A SUCCESS capture advances an unsettled order and appends the audit entry
    // in the same conditional write. The audit guard keeps retries idempotent.
    if (payment.status === 'SUCCESS') {
      const advanced = await this.orders
        .findOneAndUpdate(
          {
            _id: order._id,
            'paymentAudit.paymentId': { $ne: payment.paymentId },
            paymentStatus: { $in: ['PENDING', 'FAILED'] },
          },
          {
            $set: { paymentStatus: 'SUCCESS' as PaymentStatus },
            $push: { paymentAudit: audit },
          },
          { new: true, runValidators: true },
        )
        .exec();
      if (advanced !== null) {
        return reservationDeferredReason === undefined
          ? { state: 'SYNCHRONIZED' }
          : { state: 'DEFERRED', reason: reservationDeferredReason };
      }
    }

    // Append the audit entry whenever it is still absent. This also covers an
    // already-settled (SUCCESS/REFUNDED) order whose audit row was never written.
    const appended = await this.orders
      .updateOne(
        { _id: order._id, 'paymentAudit.paymentId': { $ne: payment.paymentId } },
        { $push: { paymentAudit: audit } },
      )
      .exec();
    if (appended.modifiedCount > 0) {
      return reservationDeferredReason === undefined
        ? { state: 'SYNCHRONIZED' }
        : { state: 'DEFERRED', reason: reservationDeferredReason };
    }

    // No audit row was written: it either already exists (idempotent retry) or
    // the order changed concurrently. Re-read to verify the durable equivalent.
    const current = await this.orders.findById(order._id).lean().exec();
    if (current === null) return { state: 'DEFERRED', reason: 'ORDER_MISSING' };

    const hasAudit = (current.paymentAudit ?? []).some(
      (entry) => entry.paymentId === payment.paymentId,
    );
    if (!hasAudit) return { state: 'DEFERRED', reason: 'ORDER_SYNC_NOT_APPLIED' };

    // The audit row exists but the status still needs advancing. Repair it
    // without appending another audit row.
    if (
      payment.status === 'SUCCESS' &&
      (current.paymentStatus === 'PENDING' || current.paymentStatus === 'FAILED')
    ) {
      const repaired = await this.orders
        .findOneAndUpdate(
          { _id: order._id, paymentStatus: { $in: ['PENDING', 'FAILED'] } },
          { $set: { paymentStatus: 'SUCCESS' as PaymentStatus } },
          { new: true, runValidators: true },
        )
        .exec();
      if (repaired === null) return { state: 'DEFERRED', reason: 'ORDER_SYNC_NOT_APPLIED' };
    }

    return reservationDeferredReason === undefined
      ? { state: 'ALREADY_SYNCHRONIZED' }
      : { state: 'DEFERRED', reason: reservationDeferredReason };
  }
}

function isCaptured(status: string): boolean {
  return (CAPTURED_PAYMENT_STATUSES as readonly string[]).includes(status);
}

function terminalStatusFor(attempt: PaymentAttempt): 'ABANDONED' | 'EXPIRED' {
  return attempt.fenceReason === 'WINDOW_EXPIRED' ? 'EXPIRED' : 'ABANDONED';
}

function abandonReasonFor(reason: PaymentAttemptFenceReason | undefined): string {
  switch (reason) {
    case 'WINDOW_EXPIRED':
      return 'Payment attempt window expired';
    case 'ORDER_CANCELLED':
      return 'Order cancelled';
    case 'ORDER_NOT_PAYABLE':
      return 'Order is no longer payable';
    default:
      return 'Payment attempt fenced';
  }
}

function toOrderPaymentStatus(status: PaymentIntentSnapshot['status']): PaymentStatus | null {
  return status === 'SUCCESS' || status === 'REFUNDED' || status === 'PARTIALLY_REFUNDED'
    ? status
    : null;
}

function terminalUpdate(
  status: TerminalPaymentAttemptStatus,
  at: Date,
  extra: Record<string, unknown>,
): UpdateQuery<PaymentAttempt> {
  const base = terminalPaymentAttemptUpdate(status, at);
  return {
    $set: { ...base.$set, ...extra },
    $unset: {
      activeAttemptKey: '',
      recoveryLeaseUntil: '',
      recoveryOwner: '',
    },
  };
}
