import { validateEnvironment } from '@orderflow/common';

describe('validateEnvironment', () => {
  const valid = {
    NODE_ENV: 'test',
    MONGODB_URI_ORDER: 'mongodb://localhost:27017/orderflow_test',
  };

  it('applies safe defaults', () => {
    const environment = validateEnvironment(valid);

    expect(environment.NODE_ENV).toBe('test');
    expect(environment.PORT).toBe(3001);
    expect(environment.MONGODB_MAX_RETRIES).toBe(5);
    expect(environment.REDIS_ENABLED).toBe('false');
    expect(environment.KAFKA_ENABLED).toBe('false');
  });

  it('converts numeric strings to integers', () => {
    const environment = validateEnvironment({ ...valid, PORT: '3010', MONGODB_MAX_RETRIES: '2' });

    expect(environment.PORT).toBe(3010);
    expect(environment.MONGODB_MAX_RETRIES).toBe(2);
  });

  it('allows a service to configure only its own MongoDB URI', () => {
    const environment = validateEnvironment({
      NODE_ENV: 'test',
      MONGODB_URI_INVENTORY: 'mongodb://localhost:27017/orderflow_inventory',
    });

    expect(environment.MONGODB_URI_INVENTORY).toContain('orderflow_inventory');
    expect(environment.MONGODB_URI_ORDER).toBeUndefined();
  });

  it('reports invalid values clearly', () => {
    expect(() => validateEnvironment({ ...valid, PORT: 'not-a-port' })).toThrow(
      /Invalid environment configuration/,
    );
  });

  it('keeps a development fallback JWT secret', () => {
    const environment = validateEnvironment({
      NODE_ENV: 'development',
      MONGODB_URI_ORDER: 'mongodb://localhost:27017/orderflow_order',
    });

    expect(environment.JWT_SECRET).toBe('orderflow-dev-secret-change-me');
  });

  it('rejects the known default JWT secret in production', () => {
    expect(() =>
      validateEnvironment({
        NODE_ENV: 'production',
        MONGODB_URI_ORDER: 'mongodb://localhost:27017/orderflow_order',
        JWT_SECRET: 'orderflow-dev-secret-change-me',
      }),
    ).toThrow(/Invalid environment configuration/);
  });

  it('rejects a weak production JWT secret', () => {
    expect(() =>
      validateEnvironment({
        NODE_ENV: 'production',
        MONGODB_URI_ORDER: 'mongodb://localhost:27017/orderflow_order',
        JWT_SECRET: 'short-secret',
      }),
    ).toThrow(/Invalid environment configuration/);
  });

  it('accepts a strong production JWT secret', () => {
    const environment = validateEnvironment({
      NODE_ENV: 'production',
      MONGODB_URI_ORDER: 'mongodb://localhost:27017/orderflow_order',
      JWT_SECRET: 'a-strong-production-secret-with-more-than-32-characters',
    });

    expect(environment.JWT_SECRET).toBe('a-strong-production-secret-with-more-than-32-characters');
  });

  it('applies reservation expiry defaults and parses explicit values', () => {
    const defaults = validateEnvironment({
      ...valid,
      RESERVATION_EXPIRY_ENABLED: 'false',
      RESERVATION_EXPIRY_INTERVAL_MS: '60000',
      RESERVATION_EXPIRY_LEASE_MS: '120000',
      RESERVATION_EXPIRY_BATCH_SIZE: '25',
      RESERVATION_EXPIRY_BACKOFF_MAX_MS: '300000',
    });
    expect(defaults.RESERVATION_EXPIRY_ENABLED).toBe('false');
    expect(defaults.RESERVATION_EXPIRY_INTERVAL_MS).toBe(60000);
    expect(defaults.RESERVATION_EXPIRY_LEASE_MS).toBe(120000);
    expect(defaults.RESERVATION_EXPIRY_BATCH_SIZE).toBe(25);
    expect(defaults.RESERVATION_EXPIRY_BACKOFF_MAX_MS).toBe(300000);

    const configured = validateEnvironment({
      ...valid,
      RESERVATION_EXPIRY_ENABLED: '1',
      RESERVATION_EXPIRY_INTERVAL_MS: '5000',
      RESERVATION_EXPIRY_LEASE_MS: '15000',
      RESERVATION_EXPIRY_BATCH_SIZE: '10',
      RESERVATION_EXPIRY_BACKOFF_MAX_MS: '60000',
    });
    expect(configured.RESERVATION_EXPIRY_ENABLED).toBe('true');
    expect(configured.RESERVATION_EXPIRY_INTERVAL_MS).toBe(5000);
    expect(configured.RESERVATION_EXPIRY_LEASE_MS).toBe(15000);
    expect(configured.RESERVATION_EXPIRY_BATCH_SIZE).toBe(10);
    expect(configured.RESERVATION_EXPIRY_BACKOFF_MAX_MS).toBe(60000);
  });

  it('rejects invalid reservation expiry values', () => {
    expect(() => validateEnvironment({ ...valid, RESERVATION_EXPIRY_ENABLED: 'maybe' })).toThrow(
      /Invalid environment configuration/,
    );
    expect(() =>
      validateEnvironment({
        ...valid,
        RESERVATION_EXPIRY_INTERVAL_MS: '1000',
        RESERVATION_EXPIRY_LEASE_MS: '1000',
      }),
    ).toThrow(/Invalid environment configuration/);
  });

  it('applies payment recovery defaults and parses explicit values', () => {
    const defaults = validateEnvironment({
      ...valid,
      PAYMENT_RECOVERY_ENABLED: 'false',
      PAYMENT_RESERVATION_SYNC_RECOVERY_ENABLED: 'inherit',
      PAYMENT_RECOVERY_INTERVAL_MS: '60000',
      PAYMENT_RECOVERY_LEASE_MS: '120000',
      PAYMENT_RECOVERY_BATCH_SIZE: '25',
      PAYMENT_RECOVERY_BACKOFF_MAX_MS: '300000',
      PAYMENT_RECOVERY_TIMEOUT_MS: '5000',
      PAYMENT_STATUS_TIMEOUT_MS: '5000',
      READINESS_INDEX_CACHE_TTL_MS: '30000',
    });
    expect(defaults.PAYMENT_RECOVERY_ENABLED).toBe('false');
    expect(defaults.PAYMENT_RESERVATION_SYNC_RECOVERY_ENABLED).toBe('inherit');
    expect(defaults.PAYMENT_RECOVERY_INTERVAL_MS).toBe(60000);
    expect(defaults.PAYMENT_RECOVERY_LEASE_MS).toBe(120000);
    expect(defaults.PAYMENT_RECOVERY_BATCH_SIZE).toBe(25);
    expect(defaults.PAYMENT_RECOVERY_BACKOFF_MAX_MS).toBe(300000);
    expect(defaults.PAYMENT_RECOVERY_TIMEOUT_MS).toBe(5000);
    expect(defaults.PAYMENT_STATUS_TIMEOUT_MS).toBe(5000);
    expect(defaults.READINESS_INDEX_CACHE_TTL_MS).toBe(30000);

    const configured = validateEnvironment({
      ...valid,
      PAYMENT_RECOVERY_ENABLED: 'yes',
      PAYMENT_RESERVATION_SYNC_RECOVERY_ENABLED: 'false',
      PAYMENT_RECOVERY_INTERVAL_MS: '5000',
      PAYMENT_RECOVERY_LEASE_MS: '15000',
      PAYMENT_RECOVERY_BATCH_SIZE: '10',
      PAYMENT_RECOVERY_BACKOFF_MAX_MS: '60000',
      PAYMENT_RECOVERY_TIMEOUT_MS: '4000',
      PAYMENT_STATUS_TIMEOUT_MS: '4500',
      READINESS_INDEX_CACHE_TTL_MS: '15000',
    });
    expect(configured.PAYMENT_RECOVERY_ENABLED).toBe('true');
    expect(configured.PAYMENT_RESERVATION_SYNC_RECOVERY_ENABLED).toBe('false');
    expect(configured.PAYMENT_RECOVERY_INTERVAL_MS).toBe(5000);
    expect(configured.PAYMENT_RECOVERY_LEASE_MS).toBe(15000);
    expect(configured.PAYMENT_RECOVERY_BATCH_SIZE).toBe(10);
    expect(configured.PAYMENT_RECOVERY_BACKOFF_MAX_MS).toBe(60000);
    expect(configured.PAYMENT_RECOVERY_TIMEOUT_MS).toBe(4000);
    expect(configured.PAYMENT_STATUS_TIMEOUT_MS).toBe(4500);
    expect(configured.READINESS_INDEX_CACHE_TTL_MS).toBe(15000);
  });

  it('rejects invalid payment recovery values', () => {
    expect(() => validateEnvironment({ ...valid, PAYMENT_RECOVERY_ENABLED: 'maybe' })).toThrow(
      /Invalid environment configuration/,
    );
    expect(() =>
      validateEnvironment({
        ...valid,
        PAYMENT_RECOVERY_INTERVAL_MS: '1000',
        PAYMENT_RECOVERY_LEASE_MS: '1000',
      }),
    ).toThrow(/Invalid environment configuration/);
    expect(() =>
      validateEnvironment({
        ...valid,
        PAYMENT_RECOVERY_LEASE_MS: '120000',
        PAYMENT_RECOVERY_BACKOFF_MAX_MS: '1000',
      }),
    ).toThrow(/Invalid environment configuration/);
    expect(() => validateEnvironment({ ...valid, PAYMENT_STATUS_TIMEOUT_MS: '0' })).toThrow(
      /Invalid environment configuration/,
    );
    expect(() => validateEnvironment({ ...valid, READINESS_INDEX_CACHE_TTL_MS: '0' })).toThrow(
      /Invalid environment configuration/,
    );
    expect(() =>
      validateEnvironment({ ...valid, PAYMENT_RESERVATION_SYNC_RECOVERY_ENABLED: 'maybe' }),
    ).toThrow(/Invalid environment configuration/);
  });
});
