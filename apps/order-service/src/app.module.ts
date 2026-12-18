import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { FoundationModule, OutboxModule } from '@orderflow/common';
import { AuthController } from './auth/auth.controller';
import { AuthService } from './auth/auth.service';
import { USER_MODEL, userModelFactory } from './auth/user.schema';
import { OrderEventPublisher } from './events/order-event-publisher';
import { HttpInventoryClient, INVENTORY_CLIENT } from './orders/inventory-client';
import {
  HttpInventoryReservationClient,
  INVENTORY_RESERVATION_CLIENT,
} from './orders/inventory-reservation-client';
import { InternalPaymentAttemptsController } from './orders/internal-payment-attempts.controller';
import { OrderActorGuard } from './orders/order-actor';
import { OrderReservationSyncService } from './orders/order-reservation-sync.service';
import { HttpPaymentClient, PAYMENT_CLIENT } from './orders/payment-client';
import { PaymentAttemptAuthorizationService } from './orders/payment-attempt-authorization.service';
import { PaymentAttemptLifecycleService } from './orders/payment-attempt-lifecycle.service';
import { PaymentAttemptRecoveryService } from './orders/payment-attempt-recovery.service';
import {
  HttpPaymentInternalClient,
  PAYMENT_INTERNAL_CLIENT,
} from './orders/payment-internal-client';
import {
  PAYMENT_ATTEMPT_COLLECTION,
  PAYMENT_ATTEMPT_MODEL,
  paymentAttemptModelFactory,
} from './orders/payment-attempt.schema';
import { PaymentAttemptsController } from './orders/payment-attempts.controller';
import { PaymentAttemptsService } from './orders/payment-attempts.service';
import { PaymentAttemptTokenSigner } from './orders/payment-attempt-token';
import { ORDER_COLLECTION, ORDER_MODEL, orderModelFactory } from './orders/order.schema';
import { OrdersController } from './orders/orders.controller';
import { OrdersService } from './orders/orders.service';

const ORDER_REQUIRED_INDEXES = [
  { collection: 'users', name: 'email_1', keys: { email: 1 }, unique: true },
  { collection: ORDER_COLLECTION, name: 'orderId_1', keys: { orderId: 1 }, unique: true },
  {
    collection: ORDER_COLLECTION,
    name: 'userId_1_createdAt_-1',
    keys: { userId: 1, createdAt: -1 },
  },
  {
    collection: ORDER_COLLECTION,
    name: 'status_1_createdAt_-1',
    keys: { status: 1, createdAt: -1 },
  },
  {
    collection: ORDER_COLLECTION,
    name: 'reservationSync.operation_1_reservationSync.leaseUntil_1',
    keys: { 'reservationSync.operation': 1, 'reservationSync.leaseUntil': 1 },
  },
  {
    collection: PAYMENT_ATTEMPT_COLLECTION,
    name: 'attemptId_1',
    keys: { attemptId: 1 },
    unique: true,
  },
  {
    collection: PAYMENT_ATTEMPT_COLLECTION,
    name: 'orderId_1_attemptNumber_1',
    keys: { orderId: 1, attemptNumber: 1 },
    unique: true,
  },
  {
    collection: PAYMENT_ATTEMPT_COLLECTION,
    name: 'idempotencyKey_1',
    keys: { idempotencyKey: 1 },
    unique: true,
  },
  {
    collection: PAYMENT_ATTEMPT_COLLECTION,
    name: 'authorizationId_1',
    keys: { authorizationId: 1 },
    unique: true,
  },
  {
    collection: PAYMENT_ATTEMPT_COLLECTION,
    name: 'paymentIntentId_1',
    keys: { paymentIntentId: 1 },
    unique: true,
    sparse: true,
  },
  {
    collection: PAYMENT_ATTEMPT_COLLECTION,
    name: 'fenceId_1',
    keys: { fenceId: 1 },
    unique: true,
    sparse: true,
  },
  {
    collection: PAYMENT_ATTEMPT_COLLECTION,
    name: 'activeAttemptKey_1',
    keys: { activeAttemptKey: 1 },
    unique: true,
    sparse: true,
  },
  {
    collection: PAYMENT_ATTEMPT_COLLECTION,
    name: 'orderId_1_status_1',
    keys: { orderId: 1, status: 1 },
  },
  {
    collection: PAYMENT_ATTEMPT_COLLECTION,
    name: 'status_1_deadlineAt_1',
    keys: { status: 1, deadlineAt: 1 },
  },
  {
    collection: PAYMENT_ATTEMPT_COLLECTION,
    name: 'status_1_updatedAt_1',
    keys: { status: 1, updatedAt: 1 },
  },
  {
    collection: 'outbox',
    name: 'status_1_availableAt_1_createdAt_1',
    keys: { status: 1, availableAt: 1, createdAt: 1 },
  },
  { collection: 'outbox', name: 'status_1_lockedUntil_1', keys: { status: 1, lockedUntil: 1 } },
  {
    collection: 'outbox',
    name: 'aggregateId_1_createdAt_1',
    keys: { aggregateId: 1, createdAt: 1 },
  },
] as const;

@Module({
  imports: [
    FoundationModule.forRoot({
      mongodbUriKey: 'MONGODB_URI_ORDER',
      requiredIndexes: ORDER_REQUIRED_INDEXES,
    }),
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.get<string>('JWT_SECRET', 'orderflow-dev-secret-change-me'),
        signOptions: { expiresIn: config.get<string>('JWT_EXPIRES_IN', '1h') },
      }),
    }),
    OutboxModule.forRoot(),
  ],
  controllers: [
    AuthController,
    OrdersController,
    PaymentAttemptsController,
    InternalPaymentAttemptsController,
  ],
  providers: [
    AuthService,
    OrdersService,
    OrderActorGuard,
    OrderEventPublisher,
    PaymentAttemptsService,
    PaymentAttemptTokenSigner,
    PaymentAttemptAuthorizationService,
    PaymentAttemptLifecycleService,
    PaymentAttemptRecoveryService,
    OrderReservationSyncService,
    { provide: PAYMENT_CLIENT, useClass: HttpPaymentClient },
    { provide: PAYMENT_INTERNAL_CLIENT, useClass: HttpPaymentInternalClient },
    { provide: INVENTORY_CLIENT, useClass: HttpInventoryClient },
    { provide: INVENTORY_RESERVATION_CLIENT, useClass: HttpInventoryReservationClient },
    { provide: USER_MODEL, useFactory: userModelFactory },
    { provide: ORDER_MODEL, useFactory: orderModelFactory },
    { provide: PAYMENT_ATTEMPT_MODEL, useFactory: paymentAttemptModelFactory },
  ],
})
export class AppModule {}
