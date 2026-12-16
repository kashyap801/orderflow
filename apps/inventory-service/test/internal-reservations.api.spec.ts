import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import {
  AllExceptionsFilter,
  ApiResponseInterceptor,
  AppLogger,
  DatabaseService,
} from '@orderflow/common';
import { createReplicaSetTestDatabase, type TestDatabase } from '@orderflow/testing';
import request from 'supertest';
import {
  productModelFactory,
  PRODUCT_MODEL,
  type ProductModel,
} from '../src/products/product.schema';
import { ProductsService } from '../src/products/products.service';
import { InternalReservationsController } from '../src/reservations/internal-reservations.controller';
import { ReservationEventPublisher } from '../src/reservations/reservation-event-publisher';
import { reservationModelFactory, RESERVATION_MODEL } from '../src/reservations/reservation.schema';
import { ReservationsService } from '../src/reservations/reservations.service';
import {
  INVENTORY_RESERVATIONS_SCOPE,
  ORDER_SERVICE_SUBJECT,
  ServiceTokenGuard,
} from '../src/reservations/service-token.guard';

const JWT_SECRET = 'inventory-internal-test-secret';

function fakeConfig(values: Record<string, string>): ConfigService {
  return {
    get(key: string, fallback?: unknown) {
      return values[key] ?? fallback;
    },
  } as unknown as ConfigService;
}

describe('Internal reservation API and service guard', () => {
  let database: TestDatabase;
  let app: INestApplication;
  let jwt: JwtService;
  let products: ProductModel;
  let productId: string;

  beforeAll(async () => {
    database = await createReplicaSetTestDatabase('orderflow_inventory_internal_api_test');
    const databaseService = new DatabaseService(
      fakeConfig({ MONGODB_URI_INVENTORY: database.uri }),
      new AppLogger('Test'),
      'MONGODB_URI_INVENTORY',
    );

    const moduleRef = await Test.createTestingModule({
      imports: [JwtModule.register({ secret: JWT_SECRET })],
      controllers: [InternalReservationsController],
      providers: [
        ReservationsService,
        ReservationEventPublisher,
        ProductsService,
        ServiceTokenGuard,
        { provide: DatabaseService, useValue: databaseService },
        {
          provide: ConfigService,
          useValue: fakeConfig({ RESERVATION_TTL_MINUTES: '15' }),
        },
        { provide: AppLogger, useValue: new AppLogger('Test') },
        { provide: PRODUCT_MODEL, useFactory: productModelFactory },
        { provide: RESERVATION_MODEL, useFactory: reservationModelFactory },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    app.useGlobalFilters(
      new AllExceptionsFilter({ logger: new AppLogger('Test'), isProduction: false }),
    );
    app.useGlobalInterceptors(new ApiResponseInterceptor());
    await app.init();

    jwt = moduleRef.get(JwtService);
    products = moduleRef.get<ProductModel>(PRODUCT_MODEL);
    await products.init();
  });

  afterAll(async () => {
    await app?.close();
    await database?.close();
  });

  beforeEach(async () => {
    await database.clear();
    await products.init();
    productId = 'product-1';
    await products.create({
      _id: productId,
      name: 'Internal Product',
      sku: 'INTERNAL-1',
      priceCents: 1000,
      availableQuantity: 5,
      reservedQuantity: 0,
      active: true,
    });
  });

  function sign(payload: Record<string, unknown>, subject = ORDER_SERVICE_SUBJECT): string {
    return jwt.sign(payload, { subject, expiresIn: '1m' });
  }

  function validToken(): string {
    return sign({ role: 'SERVICE', scope: INVENTORY_RESERVATIONS_SCOPE });
  }

  function body(quantity = 2) {
    return {
      orderId: 'order-internal',
      userId: 'user-1',
      items: [{ productId, quantity }],
    };
  }

  it('rejects a missing or non-service token', async () => {
    await request(app.getHttpServer())
      .post('/api/v1/internal/inventory/reservations')
      .send(body())
      .expect(401);

    await request(app.getHttpServer())
      .post('/api/v1/internal/inventory/reservations')
      .set('authorization', `Bearer ${sign({ role: 'USER', scope: INVENTORY_RESERVATIONS_SCOPE })}`)
      .send(body())
      .expect(401);

    await request(app.getHttpServer())
      .post('/api/v1/internal/inventory/reservations')
      .set(
        'authorization',
        `Bearer ${sign({ role: 'ADMIN', scope: INVENTORY_RESERVATIONS_SCOPE })}`,
      )
      .send(body())
      .expect(401);

    await request(app.getHttpServer())
      .post('/api/v1/internal/inventory/reservations')
      .set(
        'authorization',
        `Bearer ${sign({ role: 'SERVICE', scope: INVENTORY_RESERVATIONS_SCOPE }, 'payment-service')}`,
      )
      .send(body())
      .expect(401);

    await request(app.getHttpServer())
      .post('/api/v1/internal/inventory/reservations')
      .set('authorization', `Bearer ${sign({ role: 'SERVICE', scope: 'payments:internal' })}`)
      .send(body())
      .expect(401);
  });

  it('accepts the intended Order Service token and serves confirm/release idempotently', async () => {
    const token = validToken();

    const reserved = await request(app.getHttpServer())
      .post('/api/v1/internal/inventory/reservations')
      .set('authorization', `Bearer ${token}`)
      .send(body(2))
      .expect(200);

    expect(reserved.body.data).toMatchObject({
      orderId: 'order-internal',
      userId: 'user-1',
      status: 'ACTIVE',
    });
    const reservationId = reserved.body.data.reservationId as string;

    const duplicate = await request(app.getHttpServer())
      .post('/api/v1/internal/inventory/reservations')
      .set('authorization', `Bearer ${token}`)
      .send(body(2))
      .expect(200);
    expect(duplicate.body.data.reservationId).toBe(reservationId);

    const confirmed = await request(app.getHttpServer())
      .post(`/api/v1/internal/inventory/reservations/${reservationId}/confirm`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);
    expect(confirmed.body.data.status).toBe('CONFIRMED');

    const confirmedAgain = await request(app.getHttpServer())
      .post(`/api/v1/internal/inventory/reservations/${reservationId}/confirm`)
      .set('authorization', `Bearer ${token}`)
      .send({})
      .expect(200);
    expect(confirmedAgain.body.data.status).toBe('CONFIRMED');

    const stored = await products.findById(productId).lean().exec();
    expect(stored).toMatchObject({ availableQuantity: 3, reservedQuantity: 0 });
  });

  it('rejects internal reservation routes without the order-service subject/scope', async () => {
    const reserved = await request(app.getHttpServer())
      .post('/api/v1/internal/inventory/reservations')
      .set('authorization', `Bearer ${validToken()}`)
      .send(body(1))
      .expect(200);

    const reservationId = reserved.body.data.reservationId as string;

    await request(app.getHttpServer())
      .post(`/api/v1/internal/inventory/reservations/${reservationId}/release`)
      .set('authorization', `Bearer ${sign({ role: 'SERVICE', scope: 'other' })}`)
      .send({})
      .expect(401);

    await request(app.getHttpServer())
      .post(`/api/v1/internal/inventory/reservations/${reservationId}/release`)
      .set('authorization', `Bearer ${validToken()}`)
      .send({ reason: 'CUSTOMER' })
      .expect(200);
  });
});
