import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { FoundationModule } from '@orderflow/common';
import { AttemptAuthorizationVerifier } from './payments/attempt-authorization';
import { InternalPaymentsController } from './payments/internal-payments.controller';
import { PaymentActorGuard } from './payments/payment-actor';
import {
  HttpPaymentOrderAuthorizer,
  PAYMENT_ORDER_AUTHORIZER,
} from './payments/payment-order-authorizer';
import { PAYMENT_MODEL, paymentModelFactory } from './payments/payment.schema';
import { PaymentsController } from './payments/payments.controller';
import { PaymentsService } from './payments/payments.service';
import { ServiceTokenGuard } from './payments/service-token.guard';

const PAYMENT_REQUIRED_INDEXES = [
  { collection: 'payments', name: 'paymentId_1', keys: { paymentId: 1 }, unique: true },
  { collection: 'payments', name: 'idempotencyKey_1', keys: { idempotencyKey: 1 }, unique: true },
  {
    collection: 'payments',
    name: 'attemptId_1',
    keys: { attemptId: 1 },
    unique: true,
    sparse: true,
  },
  { collection: 'payments', name: 'createdAt_-1', keys: { createdAt: -1 } },
  { collection: 'payments', name: 'orderId_1', keys: { orderId: 1 } },
  { collection: 'payments', name: 'userId_1', keys: { userId: 1 } },
] as const;

@Module({
  imports: [
    FoundationModule.forRoot({
      mongodbUriKey: 'MONGODB_URI_PAYMENT',
      requiredIndexes: PAYMENT_REQUIRED_INDEXES,
    }),
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.get<string>('JWT_SECRET', 'orderflow-dev-secret-change-me'),
      }),
    }),
  ],
  controllers: [PaymentsController, InternalPaymentsController],
  providers: [
    PaymentsService,
    PaymentActorGuard,
    AttemptAuthorizationVerifier,
    ServiceTokenGuard,
    { provide: PAYMENT_MODEL, useFactory: paymentModelFactory },
    { provide: PAYMENT_ORDER_AUTHORIZER, useClass: HttpPaymentOrderAuthorizer },
  ],
})
export class AppModule {}
