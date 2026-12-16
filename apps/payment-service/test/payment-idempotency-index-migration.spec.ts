import {
  IDEMPOTENCY_INDEX_NAME,
  formatDuplicateIdempotencyKeys,
  runPaymentIdempotencyIndexMigration,
  type DuplicateIdempotencyKey,
  type IdempotencyIndexShape,
  type PaymentIdempotencyMigrationCollection,
} from '../src/migrations/create-payment-idempotency-index';

type CollectionStub = PaymentIdempotencyMigrationCollection;

const EXPECTED_INDEX: IdempotencyIndexShape = {
  name: IDEMPOTENCY_INDEX_NAME,
  key: { idempotencyKey: 1 },
  unique: true,
  sparse: false,
};

function expectedIndex(overrides: Partial<IdempotencyIndexShape> = {}): IdempotencyIndexShape {
  return { ...EXPECTED_INDEX, ...overrides };
}

interface FakeOptions {
  indexResponses?: IdempotencyIndexShape[][];
  duplicates?: DuplicateIdempotencyKey[];
  missing?: number;
  nulls?: number;
}

function fakeCollection(options: FakeOptions = {}) {
  const responses = options.indexResponses ?? [[], [EXPECTED_INDEX]];
  let indexCall = 0;
  const indexes = jest.fn(async () => {
    const value = responses[Math.min(indexCall, responses.length - 1)];
    indexCall += 1;
    return value ?? [];
  });

  const aggregate = jest.fn((_pipeline: Record<string, unknown>[]) => ({
    toArray: async () => options.duplicates ?? [],
  }));

  const countDocuments = jest.fn(async (filter: Record<string, unknown>) => {
    const spec = filter.idempotencyKey as { $exists?: boolean; $type?: string } | undefined;
    if (spec?.$exists === false) return options.missing ?? 0;
    if (spec?.$type === 'null') return options.nulls ?? 0;
    return 0;
  });

  const createIndex = jest.fn(
    async (_keys: Record<string, 1>, indexOptions: { name: string }) => indexOptions.name,
  );

  const writes = {
    updateOne: jest.fn(),
    updateMany: jest.fn(),
    deleteOne: jest.fn(),
    deleteMany: jest.fn(),
    insertOne: jest.fn(),
    insertMany: jest.fn(),
    replaceOne: jest.fn(),
    bulkWrite: jest.fn(),
  };

  const collection = {
    aggregate,
    countDocuments,
    createIndex,
    indexes,
    ...writes,
  } as unknown as CollectionStub;

  return { collection, aggregate, countDocuments, createIndex, indexes, writes };
}

function expectNoDocumentWrites(writes: Record<string, jest.Mock>): void {
  for (const spy of Object.values(writes)) expect(spy).not.toHaveBeenCalled();
}

describe('payment idempotency index migration', () => {
  it('creates and verifies the unique non-sparse index when preflight passes', async () => {
    const { collection, aggregate, countDocuments, createIndex, indexes, writes } =
      fakeCollection();

    const result = await runPaymentIdempotencyIndexMigration(collection);

    expect(result).toEqual({
      dryRun: false,
      name: IDEMPOTENCY_INDEX_NAME,
      unique: true,
      sparse: false,
      created: true,
      verified: true,
    });
    expect(createIndex).toHaveBeenCalledWith(
      { idempotencyKey: 1 },
      { name: IDEMPOTENCY_INDEX_NAME, unique: true, sparse: false },
    );
    expect(indexes).toHaveBeenCalledTimes(2);
    expect(aggregate.mock.calls[0]?.[0]).toEqual(
      expect.arrayContaining([{ $match: { idempotencyKey: { $exists: true, $ne: null } } }]),
    );
    expect(countDocuments).toHaveBeenCalledWith({ idempotencyKey: { $exists: false } });
    expect(countDocuments).toHaveBeenCalledWith({ idempotencyKey: { $type: 'null' } });
    expectNoDocumentWrites(writes);
  });

  it('treats a missing payments namespace as an empty index list', async () => {
    const { collection, createIndex, indexes, writes } = fakeCollection({
      indexResponses: [[EXPECTED_INDEX]],
    });
    indexes.mockRejectedValueOnce({ code: 26 });

    const result = await runPaymentIdempotencyIndexMigration(collection);

    expect(result.created).toBe(true);
    expect(createIndex).toHaveBeenCalledTimes(1);
    expectNoDocumentWrites(writes);
  });

  it('is a safe no-op when the expected index already exists', async () => {
    const { collection, createIndex, indexes, writes } = fakeCollection({
      indexResponses: [[EXPECTED_INDEX]],
    });

    const result = await runPaymentIdempotencyIndexMigration(collection);

    expect(result).toEqual({
      dryRun: false,
      name: IDEMPOTENCY_INDEX_NAME,
      unique: true,
      sparse: false,
      created: false,
      verified: true,
    });
    expect(createIndex).not.toHaveBeenCalled();
    expect(indexes).toHaveBeenCalledTimes(1);
    expectNoDocumentWrites(writes);
  });

  it('accepts an already-correct index when listIndexes omits sparse for a non-sparse index', async () => {
    const { collection, createIndex, indexes, writes } = fakeCollection({
      indexResponses: [
        [{ name: IDEMPOTENCY_INDEX_NAME, key: { idempotencyKey: 1 }, unique: true }],
      ],
    });

    const result = await runPaymentIdempotencyIndexMigration(collection);

    expect(result).toEqual({
      dryRun: false,
      name: IDEMPOTENCY_INDEX_NAME,
      unique: true,
      sparse: false,
      created: false,
      verified: true,
    });
    expect(createIndex).not.toHaveBeenCalled();
    expect(indexes).toHaveBeenCalledTimes(1);
    expectNoDocumentWrites(writes);
  });

  it('is idempotent when run twice against an already-correct index', async () => {
    const { collection, createIndex, writes } = fakeCollection({
      indexResponses: [[], [EXPECTED_INDEX], [EXPECTED_INDEX]],
    });

    const first = await runPaymentIdempotencyIndexMigration(collection);
    const second = await runPaymentIdempotencyIndexMigration(collection);

    expect(first.created).toBe(true);
    expect(second).toEqual({
      dryRun: false,
      name: IDEMPOTENCY_INDEX_NAME,
      unique: true,
      sparse: false,
      created: false,
      verified: true,
    });
    expect(createIndex).toHaveBeenCalledTimes(1);
    expectNoDocumentWrites(writes);
  });

  it.each<[string, Partial<IdempotencyIndexShape>]>([
    ['a different key pattern', { key: { idempotencyKey: -1 } }],
    ['a non-unique definition', { unique: false }],
    ['a sparse definition', { sparse: true }],
  ])('aborts when the existing index has %s', async (_label, overrides) => {
    const { collection, createIndex, writes } = fakeCollection({
      indexResponses: [[expectedIndex(overrides)]],
    });

    await expect(runPaymentIdempotencyIndexMigration(collection)).rejects.toThrow(
      /Index verification failed/,
    );
    expect(createIndex).not.toHaveBeenCalled();
    expectNoDocumentWrites(writes);
  });

  it('refuses to create a duplicate index when the same key exists under another name', async () => {
    const { collection, createIndex, writes } = fakeCollection({
      indexResponses: [
        [
          {
            name: 'custom_idempotency_key_index',
            key: { idempotencyKey: 1 },
            unique: true,
          },
        ],
      ],
    });

    await expect(runPaymentIdempotencyIndexMigration(collection)).rejects.toThrow(
      /Refusing to create a duplicate index/,
    );
    expect(createIndex).not.toHaveBeenCalled();
    expectNoDocumentWrites(writes);
  });

  it('stops with a diagnostic and writes nothing when duplicate keys exist', async () => {
    const duplicates = [{ idempotencyKey: 'checkout-order-1', count: 2 }];
    const { collection, createIndex, writes } = fakeCollection({ duplicates });

    await expect(runPaymentIdempotencyIndexMigration(collection)).rejects.toThrow(
      /duplicate idempotencyKey values found: checkout-order-1 \(2 payments\)/,
    );
    expect(createIndex).not.toHaveBeenCalled();
    expect(formatDuplicateIdempotencyKeys(duplicates)).toBe('checkout-order-1 (2 payments)');
    expectNoDocumentWrites(writes);
  });

  it('stops when the expected index already exists but one payment document has a missing idempotencyKey', async () => {
    const { collection, createIndex, indexes, writes } = fakeCollection({
      indexResponses: [[EXPECTED_INDEX]],
      missing: 1,
    });

    await expect(runPaymentIdempotencyIndexMigration(collection)).rejects.toThrow(
      /1 payment document has a missing idempotencyKey/,
    );
    expect(createIndex).not.toHaveBeenCalled();
    expect(indexes).toHaveBeenCalledTimes(1);
    expectNoDocumentWrites(writes);
  });

  it('stops when the expected index already exists but one payment document has a null idempotencyKey', async () => {
    const { collection, createIndex, indexes, writes } = fakeCollection({
      indexResponses: [[EXPECTED_INDEX]],
      nulls: 1,
    });

    await expect(runPaymentIdempotencyIndexMigration(collection)).rejects.toThrow(
      /1 payment document has a null idempotencyKey/,
    );
    expect(createIndex).not.toHaveBeenCalled();
    expect(indexes).toHaveBeenCalledTimes(1);
    expectNoDocumentWrites(writes);
  });

  it('stops when one payment document has a missing idempotencyKey', async () => {
    const { collection, createIndex, writes } = fakeCollection({ missing: 1 });

    await expect(runPaymentIdempotencyIndexMigration(collection)).rejects.toThrow(
      /1 payment document has a missing idempotencyKey/,
    );
    expect(createIndex).not.toHaveBeenCalled();
    expectNoDocumentWrites(writes);
  });

  it('stops when one payment document has a null idempotencyKey', async () => {
    const { collection, createIndex, writes } = fakeCollection({ nulls: 1 });

    await expect(runPaymentIdempotencyIndexMigration(collection)).rejects.toThrow(
      /1 payment document has a null idempotencyKey/,
    );
    expect(createIndex).not.toHaveBeenCalled();
    expectNoDocumentWrites(writes);
  });

  it('stops when multiple payment documents have missing idempotencyKeys', async () => {
    const { collection, createIndex, writes } = fakeCollection({ missing: 3 });

    await expect(runPaymentIdempotencyIndexMigration(collection)).rejects.toThrow(
      /3 payment documents have a missing idempotencyKey/,
    );
    expect(createIndex).not.toHaveBeenCalled();
    expectNoDocumentWrites(writes);
  });

  it('stops when multiple payment documents have null idempotencyKeys', async () => {
    const { collection, createIndex, writes } = fakeCollection({ nulls: 2 });

    await expect(runPaymentIdempotencyIndexMigration(collection)).rejects.toThrow(
      /2 payment documents have a null idempotencyKey/,
    );
    expect(createIndex).not.toHaveBeenCalled();
    expectNoDocumentWrites(writes);
  });

  it('performs preflight only in dry-run mode', async () => {
    const { collection, aggregate, createIndex, indexes, writes } = fakeCollection();

    const result = await runPaymentIdempotencyIndexMigration(collection, { dryRun: true });

    expect(result).toEqual({
      dryRun: true,
      name: IDEMPOTENCY_INDEX_NAME,
      unique: true,
      sparse: false,
      created: false,
      verified: false,
    });
    expect(indexes).toHaveBeenCalledTimes(1);
    expect(aggregate).toHaveBeenCalled();
    expect(createIndex).not.toHaveBeenCalled();
    expectNoDocumentWrites(writes);
  });

  it('reports an already-correct existing index during dry-run without creating it', async () => {
    const { collection, aggregate, countDocuments, createIndex, indexes, writes } = fakeCollection({
      indexResponses: [[EXPECTED_INDEX]],
    });

    const result = await runPaymentIdempotencyIndexMigration(collection, { dryRun: true });

    expect(result).toEqual({
      dryRun: true,
      name: IDEMPOTENCY_INDEX_NAME,
      unique: true,
      sparse: false,
      created: false,
      verified: true,
    });
    expect(indexes).toHaveBeenCalledTimes(1);
    expect(aggregate).toHaveBeenCalled();
    expect(countDocuments).toHaveBeenCalledWith({ idempotencyKey: { $exists: false } });
    expect(countDocuments).toHaveBeenCalledWith({ idempotencyKey: { $type: 'null' } });
    expect(createIndex).not.toHaveBeenCalled();
    expectNoDocumentWrites(writes);
  });

  it('reports a verification failure when the index is missing after creation', async () => {
    const { collection, createIndex, writes } = fakeCollection({
      indexResponses: [[], []],
    });

    await expect(runPaymentIdempotencyIndexMigration(collection)).rejects.toThrow(
      /Index verification failed: idempotencyKey_1 was not created/,
    );
    expect(createIndex).toHaveBeenCalledTimes(1);
    expectNoDocumentWrites(writes);
  });

  it('reports a verification failure when the created index has the wrong options', async () => {
    const { collection, createIndex, writes } = fakeCollection({
      indexResponses: [[], [expectedIndex({ unique: false })]],
    });

    await expect(runPaymentIdempotencyIndexMigration(collection)).rejects.toThrow(
      /Index verification failed: idempotencyKey_1 must have unique=true/,
    );
    expect(createIndex).toHaveBeenCalledTimes(1);
    expectNoDocumentWrites(writes);
  });
});
