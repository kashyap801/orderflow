import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { FoundationModule, OutboxModule } from '@orderflow/common';
import { PRODUCT_MODEL, productModelFactory } from './products/product.schema';
import { ProductsController } from './products/products.controller';
import { ProductsService } from './products/products.service';
import { InternalReservationsController } from './reservations/internal-reservations.controller';
import { ReservationEventPublisher } from './reservations/reservation-event-publisher';
import { ReservationExpiryService } from './reservations/reservation-expiry.service';
import {
  RESERVATION_COLLECTION,
  RESERVATION_MODEL,
  reservationModelFactory,
} from './reservations/reservation.schema';
import { ReservationsService } from './reservations/reservations.service';
import { ServiceTokenGuard } from './reservations/service-token.guard';

const INVENTORY_REQUIRED_INDEXES = [
  { collection: 'products', name: 'sku_1', keys: { sku: 1 }, unique: true },
  {
    collection: RESERVATION_COLLECTION,
    name: 'reservationId_1',
    keys: { reservationId: 1 },
    unique: true,
  },
  { collection: RESERVATION_COLLECTION, name: 'orderId_1', keys: { orderId: 1 }, unique: true },
  {
    collection: RESERVATION_COLLECTION,
    name: 'status_1_expiresAt_1',
    keys: { status: 1, expiresAt: 1 },
  },
  {
    collection: RESERVATION_COLLECTION,
    name: 'status_1_expiryLeaseUntil_1',
    keys: { status: 1, expiryLeaseUntil: 1 },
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
      mongodbUriKey: 'MONGODB_URI_INVENTORY',
      requiredIndexes: INVENTORY_REQUIRED_INDEXES,
    }),
    OutboxModule.forRoot(),
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.get<string>('JWT_SECRET', 'orderflow-dev-secret-change-me'),
      }),
    }),
  ],
  controllers: [ProductsController, InternalReservationsController],
  providers: [
    ProductsService,
    ReservationsService,
    ReservationEventPublisher,
    ReservationExpiryService,
    ServiceTokenGuard,
    { provide: PRODUCT_MODEL, useFactory: productModelFactory },
    { provide: RESERVATION_MODEL, useFactory: reservationModelFactory },
  ],
})
export class AppModule {}
