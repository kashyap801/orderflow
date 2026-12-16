import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createId, DatabaseService } from '@orderflow/common';
import type { FilterQuery, UpdateQuery } from 'mongoose';
import { OrderEventPublisher } from '../events/order-event-publisher';
import { CreateOrderDto, ListOrdersQueryDto, UpdateOrderStatusDto } from './dto';
import { INVENTORY_CLIENT, type InventoryClient } from './inventory-client';
import type { ReservationItemBinding, ReservationOutcome } from './inventory-reservation-client';
import type { OrderActor } from './order-actor';
import type { PaymentAttemptLifecycleService } from './payment-attempt-lifecycle.service';
import { OrderReservationSyncService, toReservationStatus } from './order-reservation-sync.service';
import { PAYMENT_CLIENT, type PaymentClient, type PaymentSnapshot } from './payment-client';
import {
  ORDER_MODEL,
  PAYMENT_STATUSES,
  type Order,
  type OrderHistoryEntry,
  type OrderItem,
  type OrderModel,
  type OrderStatus,
  type PaymentAuditEntry,
  type PaymentStatus,
} from './order.schema';

export interface OrderListResult {
  items: Order[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

const ALLOWED_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  PENDING: ['CONFIRMED', 'CANCELLED', 'FAILED'],
  CONFIRMED: ['PROCESSING', 'CANCELLED', 'FAILED'],
  PROCESSING: ['SHIPPED', 'CANCELLED', 'FAILED'],
  SHIPPED: ['DELIVERED', 'FAILED'],
  DELIVERED: [],
  CANCELLED: [],
  FAILED: [],
};

const CANCELLABLE: readonly OrderStatus[] = ['PENDING', 'CONFIRMED', 'PROCESSING'];

/** A verified capture (including refunds) forbids cancellation. */
const SETTLED_PAYMENT_STATUSES = ['SUCCESS', 'REFUNDED', 'PARTIALLY_REFUNDED'] as const;

// Orders do not persist a currency column today; the payment domain captures
// USD. Keep the expected currency explicit here so a mismatch fails closed.
const ORDER_CURRENCY = 'USD';

const PAYMENT_TRANSITIONS: Record<PaymentStatus, readonly PaymentStatus[]> = {
  PENDING: ['SUCCESS', 'FAILED'],
  FAILED: ['SUCCESS'],
  SUCCESS: ['PARTIALLY_REFUNDED', 'REFUNDED'],
  PARTIALLY_REFUNDED: ['REFUNDED'],
  REFUNDED: [],
};

@Injectable()
export class OrdersService {
  constructor(
    @Inject(ORDER_MODEL) private readonly model: OrderModel,
    @Inject(INVENTORY_CLIENT) private readonly inventory: InventoryClient,
    @Inject(PAYMENT_CLIENT) private readonly payments: PaymentClient,
    private readonly reservations: OrderReservationSyncService,
    @Optional() private readonly database?: DatabaseService,
    @Optional() private readonly events?: OrderEventPublisher,
    @Optional() private readonly lifecycle?: PaymentAttemptLifecycleService,
  ) {}

  async create(input: CreateOrderDto, actor: OrderActor): Promise<Order> {
    if (actor.role !== 'ADMIN' && input.userId !== actor.userId) {
      throw new ForbiddenException('You can only create orders for your own account');
    }

    const items: OrderItem[] = await Promise.all(
      input.items.map(async (item) => {
        const product = await this.inventory.getProduct(item.productId);
        if (!product.active) {
          throw new BadRequestException(`Product is inactive: ${item.productId}`);
        }
        if (product.availableQuantity < item.quantity) {
          throw new BadRequestException(
            `Insufficient available stock for product: ${item.productId}`,
          );
        }
        return {
          productId: product._id,
          sku: product.sku,
          name: product.name,
          quantity: item.quantity,
          unitPriceCents: product.priceCents,
          lineTotalCents: product.priceCents * item.quantity,
        };
      }),
    );

    const totalAmount = items.reduce((sum, item) => sum + item.lineTotalCents, 0);
    const orderId = createId();
    const createdAt = new Date();

    // Reserve stock before persisting the order. Inventory is the authority on
    // quantities and availability; the request's quantities were only used to
    // ask for a hold, never trusted as an authoritative price or stock snapshot.
    const reservationOutcome = await this.reservations.reserve(
      orderId,
      input.userId,
      mergeReservationItems(items),
    );
    if (reservationOutcome.state !== 'OK') {
      throw this.reservationFailure(reservationOutcome);
    }
    const reservation = reservationOutcome.reservation;

    const document = {
      _id: orderId,
      orderId,
      userId: input.userId,
      items,
      totalAmount,
      status: 'PENDING' as const,
      paymentStatus: 'PENDING' as const,
      history: [{ status: 'PENDING' as const, at: createdAt, note: 'Order created' }],
      reservationId: reservation.reservationId,
      reservationStatus: toReservationStatus(reservation),
    };

    try {
      return await this.persist(document);
    } catch (error) {
      // The hold exists but the order does not. Release it, and if Inventory is
      // unreachable the durable reservation's hold deadline reclaims the stock.
      await this.reservations.releaseDetached(orderId, reservation.reservationId);
      throw error;
    }
  }

  private async persist(document: Partial<Order>): Promise<Order> {
    const database = this.database;
    const events = this.events;
    if (database === undefined || events === undefined) {
      return this.model.create(document);
    }

    return database.withTransaction(async (session) => {
      const [created] = await this.model.create([document], { session });
      if (created === undefined || created instanceof Error) {
        throw created ?? new Error('Order insert returned no document');
      }
      await events.appendCreated(created, session);
      return created;
    });
  }

  async findById(id: string, actor: OrderActor): Promise<Order> {
    const order = await this.model.findById(id).exec();
    if (order === null) throw new NotFoundException(`Order not found: ${id}`);
    this.assertCanAccess(order, actor);
    return order;
  }

  async findByCustomer(userId: string, actor: OrderActor): Promise<Order[]> {
    if (actor.role !== 'ADMIN' && userId !== actor.userId) {
      throw new ForbiddenException('You can only view your own orders');
    }
    return this.model.find({ userId }).sort({ createdAt: -1 }).exec();
  }

  async list(query: ListOrdersQueryDto, actor: OrderActor): Promise<OrderListResult> {
    const filter: FilterQuery<Order> = {};
    if (query.status !== undefined) filter.status = query.status;
    if (query.paymentStatus !== undefined) filter.paymentStatus = query.paymentStatus;
    if (actor.role === 'ADMIN') {
      if (query.userId !== undefined) filter.userId = query.userId;
    } else {
      filter.userId = actor.userId;
    }
    if (query.from !== undefined || query.to !== undefined) {
      filter.createdAt = {};
      if (query.from !== undefined) filter.createdAt.$gte = new Date(query.from);
      if (query.to !== undefined) filter.createdAt.$lte = new Date(query.to);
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

  async history(id: string, actor: OrderActor): Promise<OrderHistoryEntry[]> {
    return (await this.findById(id, actor)).history;
  }

  async updateStatus(id: string, input: UpdateOrderStatusDto, actor: OrderActor): Promise<Order> {
    const order = await this.findById(id, actor);
    this.assertTransition(order.status, input.status);
    // A paid/settled order may not progress into fulfilment until its Inventory
    // reservation is confirmed. This covers manual CONFIRMED, and also
    // PROCESSING/SHIPPED in case an unpaid order was confirmed before payment
    // settled while reservation confirmation was deferred/failed.
    if (
      input.status === 'CONFIRMED' ||
      input.status === 'PROCESSING' ||
      input.status === 'SHIPPED'
    ) {
      await this.requireConfirmedReservation(order);
    }
    if (input.status === 'CANCELLED') {
      await this.fenceBeforeCancellation(order);
    }
    const updated = await this.applyTransition(order._id, order.status, input.status, input.note);
    if (input.status === 'CANCELLED' || input.status === 'FAILED') {
      await this.releaseReservation(updated, input.status);
      return this.reload(updated);
    }
    return updated;
  }

  async cancel(
    id: string,
    actor: OrderActor,
    note = 'Order cancelled by customer',
  ): Promise<Order> {
    const order = await this.findById(id, actor);
    if (!CANCELLABLE.includes(order.status)) {
      throw new ConflictException(`Order cannot be cancelled from status ${order.status}`);
    }
    await this.fenceBeforeCancellation(order);
    const cancelled = await this.applyTransition(order._id, order.status, 'CANCELLED', note);
    await this.releaseReservation(cancelled, 'CANCELLED');
    return this.reload(cancelled);
  }

  async updatePaymentStatus(
    id: string,
    paymentId: string,
    actor: OrderActor,
    authorization: string,
  ): Promise<Order> {
    // 1. Ownership of the order is checked first, before any payment lookup.
    const order = await this.findById(id, actor);

    // 2. Fetch the payment with the caller's own bearer token so the payment
    //    service's ownership guard applies end-to-end.
    const payment = await this.payments.getPayment(paymentId, authorization);
    this.assertPaymentMatchesOrder(order, payment, actor);

    // 3. The order status is derived exclusively from the verified payment.
    const next = this.parsePaymentStatus(payment.status);
    if (next === order.paymentStatus) {
      // A retry of an already-recorded SUCCESS must still finish (or retry) the
      // reservation confirmation; it must never be skipped as a no-op.
      return next === 'SUCCESS' ? this.confirmReservation(order) : order;
    }
    this.assertPaymentTransition(order, payment, next);

    const audit: PaymentAuditEntry = {
      paymentId: payment.paymentId,
      status: next,
      source: 'PAYMENT_SERVICE',
      at: new Date(),
    };
    const update: UpdateQuery<Order> = {
      $set: { paymentStatus: next },
      $push: { paymentAudit: audit },
    };

    // 4. Conditional write: only the request that observed the current status
    //    can apply the transition.
    const updated = await this.model
      .findOneAndUpdate({ _id: id, paymentStatus: order.paymentStatus }, update, {
        new: true,
        runValidators: true,
      })
      .exec();
    if (updated === null) {
      const current = await this.model.findById(id).exec();
      if (current === null) throw new NotFoundException(`Order not found: ${id}`);
      // A concurrent identical synchronization already applied this outcome.
      if (current.paymentStatus === next) {
        return next === 'SUCCESS' ? this.confirmReservation(current) : current;
      }
      throw new ConflictException('Order payment status changed concurrently; retry the operation');
    }

    if (next === 'SUCCESS') return this.confirmReservation(updated);
    if (next === 'FAILED') {
      // A verified failure releases the hold so stock is not stranded. The
      // payment status transition itself has already been durably recorded.
      await this.releaseReservation(updated, 'PAYMENT_FAILED');
      return this.reload(updated);
    }
    return updated;
  }

  private assertPaymentMatchesOrder(
    order: Order,
    payment: PaymentSnapshot,
    actor: OrderActor,
  ): void {
    if (payment.orderId !== order.orderId) {
      throw new ConflictException('Payment does not belong to this order');
    }
    if (payment.userId !== order.userId) {
      throw new ForbiddenException('Payment does not belong to the order owner');
    }
    if (actor.role !== 'ADMIN' && payment.userId !== actor.userId) {
      throw new ForbiddenException('You do not have access to this payment');
    }
    if (payment.amountCents !== order.totalAmount) {
      throw new ConflictException('Payment amount does not match the order total');
    }
    if (payment.currency !== ORDER_CURRENCY) {
      throw new ConflictException(`Unsupported payment currency: ${payment.currency}`);
    }
  }

  private parsePaymentStatus(status: string): PaymentStatus {
    if (!(PAYMENT_STATUSES as readonly string[]).includes(status)) {
      throw new BadGatewayException(`Payment service returned unsupported status: ${status}`);
    }
    return status as PaymentStatus;
  }

  private assertPaymentTransition(
    order: Order,
    payment: PaymentSnapshot,
    next: PaymentStatus,
  ): void {
    if (order.paymentStatus === 'FAILED' && next === 'SUCCESS') {
      // A failed attempt may only be superseded by a different payment record.
      const reused = (order.paymentAudit ?? []).some(
        (entry) => entry.paymentId === payment.paymentId,
      );
      if (reused) {
        throw new ConflictException('A failed payment must be superseded by a new payment record');
      }
    }
    if (!PAYMENT_TRANSITIONS[order.paymentStatus].includes(next)) {
      throw new ConflictException(
        `Invalid order payment status transition: ${order.paymentStatus} -> ${next}`,
      );
    }
  }

  private assertCanAccess(order: Order, actor: OrderActor): void {
    if (actor.role !== 'ADMIN' && order.userId !== actor.userId) {
      throw new ForbiddenException('You do not have access to this order');
    }
  }

  private assertTransition(from: OrderStatus, to: OrderStatus): void {
    if (from === to) {
      throw new ConflictException(`Order is already in status ${from}`);
    }
    if (!ALLOWED_TRANSITIONS[from].includes(to)) {
      throw new ConflictException(`Invalid order status transition: ${from} -> ${to}`);
    }
  }

  /**
   * Cancellation must durably fence any active payment attempt before the order
   * transition is applied. A verified capture wins: the order is never cancelled.
   */
  private async fenceBeforeCancellation(order: Order): Promise<void> {
    if ((SETTLED_PAYMENT_STATUSES as readonly string[]).includes(order.paymentStatus)) {
      throw this.paymentAlreadySucceeded();
    }
    if (this.lifecycle === undefined) return;
    const outcome = await this.lifecycle.fenceForCancellation(order.orderId);
    if (outcome.state === 'PAID') {
      throw this.paymentAlreadySucceeded();
    }
    if (outcome.state === 'DEFERRED') {
      throw new ServiceUnavailableException({
        code: 'PAYMENT_RECONCILIATION_REQUIRED',
        message: 'Payment state could not be reconciled; retry the cancellation',
      });
    }
  }

  private paymentAlreadySucceeded(): ConflictException {
    return new ConflictException({
      code: 'PAYMENT_ALREADY_SUCCEEDED',
      message: 'Order already has a successful payment and cannot be cancelled',
    });
  }

  private async applyTransition(
    id: string,
    expectedStatus: OrderStatus,
    nextStatus: OrderStatus,
    note?: string,
  ): Promise<Order> {
    const entry: OrderHistoryEntry = {
      status: nextStatus,
      at: new Date(),
      ...(note === undefined ? {} : { note }),
    };
    const update: UpdateQuery<Order> = {
      $set: { status: nextStatus },
      $push: { history: entry },
    };
    // Cancellation is conditional on the payment still being unsettled. A
    // concurrent verified capture must win, even if the caller read the order
    // before the capture was recorded.
    const filter: FilterQuery<Order> = { _id: id, status: expectedStatus };
    if (nextStatus === 'CANCELLED') {
      filter.paymentStatus = { $nin: [...SETTLED_PAYMENT_STATUSES] };
    }
    const updated = await this.model
      .findOneAndUpdate(filter, update, { new: true, runValidators: true })
      .exec();
    if (updated === null) {
      if (nextStatus === 'CANCELLED') {
        const current = await this.model.findById(id).lean().exec();
        if (
          current !== null &&
          (SETTLED_PAYMENT_STATUSES as readonly string[]).includes(current.paymentStatus)
        ) {
          throw this.paymentAlreadySucceeded();
        }
      }
      throw new ConflictException('Order status changed concurrently; retry the operation');
    }
    return updated;
  }

  /**
   * Confirms the reservation after a verified payment success. A failure to
   * confirm never rolls the payment back: the order keeps SUCCESS and carries a
   * durable reservationSync entry so recovery can retry the idempotent call.
   */
  private async confirmReservation(order: Order): Promise<Order> {
    await this.reservations.confirm(order);
    return this.reload(order);
  }

  /**
   * A paid order may not become fulfilment-ready until its reservation is
   * confirmed. An unpaid order keeps the existing manual workflow.
   */
  private async requireConfirmedReservation(order: Order): Promise<void> {
    if (!(SETTLED_PAYMENT_STATUSES as readonly string[]).includes(order.paymentStatus)) return;
    if (order.reservationStatus === 'CONFIRMED') return;
    // Legacy orders created before reservations existed have no binding.
    if (order.reservationId === undefined) return;

    const outcome = await this.reservations.confirm(order);
    if (outcome.state !== 'CONFIRMED') {
      throw new ConflictException({
        code: 'RESERVATION_NOT_CONFIRMED',
        message: 'Order reservation is not confirmed; retry after inventory recovery',
      });
    }
  }

  private async releaseReservation(
    order: Order,
    reason: 'CANCELLED' | 'FAILED' | 'PAYMENT_FAILED',
  ): Promise<void> {
    await this.reservations.release(
      order,
      reason === 'PAYMENT_FAILED' ? 'PAYMENT_FAILED' : `ORDER_${reason}`,
    );
  }

  private async reload(order: Order): Promise<Order> {
    return (await this.model.findById(order._id).exec()) ?? order;
  }

  private reservationFailure(outcome: Exclude<ReservationOutcome, { state: 'OK' }>): Error {
    if (outcome.state === 'REJECTED') {
      if (outcome.code === 'INSUFFICIENT_STOCK') {
        return new ConflictException({ code: 'INSUFFICIENT_STOCK', message: outcome.message });
      }
      if (outcome.code === 'PRODUCT_NOT_FOUND') {
        return new NotFoundException(outcome.message);
      }
      if (outcome.status === 400) {
        return new BadRequestException({ code: outcome.code, message: outcome.message });
      }
      return new ConflictException({ code: outcome.code, message: outcome.message });
    }
    if (outcome.state === 'NOT_FOUND') {
      return new NotFoundException('Inventory reservation could not be created');
    }
    return new ServiceUnavailableException({
      code: 'INVENTORY_RESERVATION_UNAVAILABLE',
      message: 'Inventory reservation service is unavailable; the order was not created',
    });
  }
}

function mergeReservationItems(items: readonly OrderItem[]): ReservationItemBinding[] {
  const merged = new Map<string, number>();
  for (const item of items) {
    merged.set(item.productId, (merged.get(item.productId) ?? 0) + item.quantity);
  }
  return [...merged.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([productId, quantity]) => ({ productId, quantity }));
}
