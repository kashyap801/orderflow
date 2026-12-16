import {
  PAYMENT_ATTEMPT_INDEXES,
  type PaymentAttemptIndexDefinition,
} from '../src/orders/payment-attempt.schema';
import {
  runPaymentAttemptIndexMigration,
  type DuplicateGroup,
  type MigrationCollection,
} from '../src/migrations/create-payment-attempt-indexes';

interface FakeIndex {
  name?: string;
  key?: Record<string, number>;
  unique?: boolean;
  sparse?: boolean;
}

interface FakeOptions {
  duplicates?: Record<string, DuplicateGroup[]>;
  invalidFields?: string[];
  indexes?: FakeIndex[];
}

function defaultIndexes(): FakeIndex[] {
  return PAYMENT_ATTEMPT_INDEXES.map((index) => ({
    name: index.options.name,
    key: index.keys,
    unique: index.options.unique,
    sparse: index.options.sparse,
  }));
}

function fakeCollection(options: FakeOptions = {}) {
  const created: Array<{
    keys: Record<string, number>;
    options: PaymentAttemptIndexDefinition['options'];
  }> = [];

  const aggregate = jest.fn((pipeline: Record<string, unknown>[]) => {
    const match = (pipeline[0]?.$match ?? {}) as Record<string, unknown>;
    const fields = Object.keys(match).filter(
      (field) => (match[field] as { $exists?: boolean } | undefined)?.$exists === true,
    );
    return {
      toArray: async () => options.duplicates?.[fields.join(',')] ?? [],
    };
  });
  const countDocuments = jest.fn(async (filter: Record<string, unknown>) => {
    const or = filter.$or as Array<Record<string, unknown>> | undefined;
    const field = or === undefined ? undefined : Object.keys(or[0] ?? {})[0];
    return field !== undefined && options.invalidFields?.includes(field) === true ? 1 : 0;
  });
  const createIndex = jest.fn(
    async (keys: Record<string, number>, indexOptions: Record<string, unknown>) => {
      created.push({
        keys,
        options: indexOptions as PaymentAttemptIndexDefinition['options'],
      });
      return String(indexOptions.name);
    },
  );
  const indexes = jest.fn(async () => options.indexes ?? defaultIndexes());

  const collection = {
    aggregate,
    countDocuments,
    createIndex,
    indexes,
  } as unknown as MigrationCollection & {
    aggregate: jest.Mock;
    countDocuments: jest.Mock;
    createIndex: jest.Mock;
    indexes: jest.Mock;
  };

  return { collection, created };
}

describe('payment attempt index migration', () => {
  it('creates and verifies every index when the collection is clean', async () => {
    const { collection, created } = fakeCollection();

    const result = await runPaymentAttemptIndexMigration(collection);

    expect(result.dryRun).toBe(false);
    expect(result.created).toEqual(PAYMENT_ATTEMPT_INDEXES.map((index) => index.options.name));
    expect(result.verified).toEqual(result.created);
    expect(created).toHaveLength(PAYMENT_ATTEMPT_INDEXES.length);
    expect(created[0]).toEqual(PAYMENT_ATTEMPT_INDEXES[0]);
  });

  it('runs every preflight query before writing anything', async () => {
    const { collection } = fakeCollection();

    await runPaymentAttemptIndexMigration(collection);

    // 3 required single + 2 compound members + 3 optional null checks
    // + 3 required duplicate scans + 1 compound scan + 3 optional scans.
    expect(collection.countDocuments).toHaveBeenCalledTimes(8);
    expect(collection.aggregate).toHaveBeenCalledTimes(7);
  });

  it('stops without creating indexes when a duplicate unique value exists', async () => {
    const { collection, created } = fakeCollection({
      duplicates: {
        attemptId: [{ keys: { attemptId: 'attempt-1' }, count: 2 }],
      },
    });

    await expect(runPaymentAttemptIndexMigration(collection)).rejects.toThrow(
      /duplicate attemptId values: attemptId=attempt-1 \(2 attempts\)/,
    );
    expect(created).toHaveLength(0);
    expect(collection.createIndex).not.toHaveBeenCalled();
    expect(collection.indexes).not.toHaveBeenCalled();
  });

  it('stops on a duplicate (orderId, attemptNumber) pair', async () => {
    const { collection } = fakeCollection({
      duplicates: {
        'orderId,attemptNumber': [{ keys: { orderId: 'order-1', attemptNumber: 1 }, count: 2 }],
      },
    });

    await expect(runPaymentAttemptIndexMigration(collection)).rejects.toThrow(
      /duplicate \(orderId, attemptNumber\) pairs/,
    );
  });

  it('stops on a duplicate activeAttemptKey', async () => {
    const { collection } = fakeCollection({
      duplicates: {
        activeAttemptKey: [{ keys: { activeAttemptKey: 'order-1' }, count: 2 }],
      },
    });

    await expect(runPaymentAttemptIndexMigration(collection)).rejects.toThrow(
      /duplicate activeAttemptKey values/,
    );
  });

  it('stops when a sparse field is explicitly null or empty', async () => {
    const { collection } = fakeCollection({ invalidFields: ['paymentIntentId'] });

    await expect(runPaymentAttemptIndexMigration(collection)).rejects.toThrow(
      /paymentIntentId must be omitted rather than null or empty/,
    );
  });

  it('stops when a required field is missing or null', async () => {
    const { collection } = fakeCollection({ invalidFields: ['idempotencyKey'] });

    await expect(runPaymentAttemptIndexMigration(collection)).rejects.toThrow(
      /idempotencyKey is missing, null or empty/,
    );
  });

  it('rejects an existing index with the expected name but wrong key or options', async () => {
    const indexes = defaultIndexes().map((index) =>
      index.name === 'attemptId_1' ? { ...index, key: { attemptId: -1 } } : index,
    );
    const { collection, created } = fakeCollection({ indexes });

    await expect(runPaymentAttemptIndexMigration(collection)).rejects.toThrow(
      /attemptId_1 has key/,
    );
    expect(created).toHaveLength(PAYMENT_ATTEMPT_INDEXES.length);
  });

  it('rejects a missing index during verification', async () => {
    const { collection } = fakeCollection({ indexes: [] });

    await expect(runPaymentAttemptIndexMigration(collection)).rejects.toThrow(
      /Index verification failed: attemptId_1 was not created/,
    );
  });

  it('performs preflight only in dry-run mode', async () => {
    const { collection, created } = fakeCollection();

    const result = await runPaymentAttemptIndexMigration(collection, { dryRun: true });

    expect(result).toEqual({
      dryRun: true,
      planned: PAYMENT_ATTEMPT_INDEXES.map((index) => index.options.name),
      created: [],
      verified: [],
    });
    expect(created).toHaveLength(0);
    expect(collection.createIndex).not.toHaveBeenCalled();
    expect(collection.aggregate).toHaveBeenCalled();
  });

  it('succeeds when the migration is re-run against already-correct indexes', async () => {
    const { collection } = fakeCollection();

    await expect(runPaymentAttemptIndexMigration(collection)).resolves.toMatchObject({
      dryRun: false,
    });
    await expect(runPaymentAttemptIndexMigration(collection)).resolves.toMatchObject({
      dryRun: false,
    });
  });
});
