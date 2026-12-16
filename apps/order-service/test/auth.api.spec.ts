import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { AllExceptionsFilter, ApiResponseInterceptor, AppLogger } from '@orderflow/common';
import * as bcrypt from 'bcryptjs';
import request from 'supertest';
import { AuthController } from '../src/auth/auth.controller';
import { AuthService } from '../src/auth/auth.service';
import { USER_MODEL, type User } from '../src/auth/user.schema';

describe('Auth API', () => {
  let app: INestApplication;
  let existing: User | null;

  const jwt = new JwtService({ secret: 'test-secret' });
  const config = {
    get: jest.fn((_key: string, fallback?: unknown) => fallback),
  } as unknown as ConfigService;
  const model = {
    findOne: jest.fn(() => ({ exec: async () => existing })),
    create: jest.fn(async (input: Partial<User>) => ({
      _id: 'user-1',
      createdAt: new Date(),
      updatedAt: new Date(),
      ...input,
    })),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        AuthService,
        { provide: USER_MODEL, useValue: model },
        { provide: JwtService, useValue: jwt },
        { provide: ConfigService, useValue: config },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    app.useGlobalFilters(
      new AllExceptionsFilter({ logger: new AppLogger('Test'), isProduction: false }),
    );
    app.useGlobalInterceptors(new ApiResponseInterceptor());
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    existing = null;
    model.create.mockClear();
    model.findOne.mockClear();
  });

  it('rejects a client-supplied role during public registration', async () => {
    await request(app.getHttpServer())
      .post('/auth/register')
      .send({ email: 'attacker@example.com', password: 'password123', role: 'ADMIN' })
      .expect(400);

    expect(model.create).not.toHaveBeenCalled();
  });

  it('creates a USER when no role is supplied', async () => {
    const response = await request(app.getHttpServer())
      .post('/auth/register')
      .send({ email: 'New@Example.com', password: 'password123' })
      .expect(201);

    expect(response.body.data).toEqual({
      id: 'user-1',
      email: 'new@example.com',
      role: 'USER',
    });
    expect(model.create).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'new@example.com', role: 'USER' }),
    );
  });

  it('still logs in an existing ADMIN account', async () => {
    existing = {
      _id: 'admin-1',
      email: 'admin@example.com',
      passwordHash: await bcrypt.hash('password123', 10),
      role: 'ADMIN',
      createdAt: new Date(),
      updatedAt: new Date(),
    } as User;

    const response = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: 'admin@example.com', password: 'password123' })
      .expect(200);

    expect(response.body.data.user).toEqual({
      id: 'admin-1',
      email: 'admin@example.com',
      role: 'ADMIN',
    });
    expect(typeof response.body.data.accessToken).toBe('string');
  });
});
