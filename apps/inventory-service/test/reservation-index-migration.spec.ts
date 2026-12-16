import {
  RESERVATION_INDEXES,
  type ReservationIndexDefinition,
} from '../src/reservations/reservation.schema';
import {
  runReservationIndexMigration,
  type DuplicateGroup,
  type MigrationCollection,
} from '../src/migrations/create-reservation-indexes';

interface FakeIndex {
  name?: string;
  key?: Record<string, 1>;
  unique?: boolean;
}

interface FakeOptions {
  duplicates?: Record<string, DuplicateGroup[]>;
  missing?: Record<string, number>;
  indexes?: FakeIndex[];
}

function defaultIndexes(): FakeIndex[] {
  return RESERVATION_INDEXES.map((index) => ({
    name: index.options.name,
    key: index.keys,
    unique: index.options.unique,
  }));
}

function fakeCollection(options: FakeOptions = {}) {
  const created: Array<{
    keys: Record<string, 1>;
    options: ReservationIndexDefinition['options'];
  }> = [];

  const aggregate = jest.fn((pipeline: Record<string, unknown>[]) => {
    const group = pipeline.find((stage) => '$group' in stage) as
      { $group: { _id: Record<string, string> } } | undefined;
    const fields = Object.values(group?.$group._id ?? {}).map((value) => value.replace('$', ''));

    return {
      toArray: async () => options.duplicates?.[fields.join(',')] ?? [],
    };
  });

  const countDocuments = jest.fn(async (filter: Record<string, unknown>) => {
    const clauses = (filter.$or as Array<Record<string, unknown>> | undefined) ?? [];
    const field = clauses
      .map((clause) => Object.keys(clause)[0])
      .find((name): name is string => name !== undefined);
    return field !== undefined ? (options.missing?.[field] ?? 0) : 0;
  });

  const createIndex = jest.fn(
    async (keys: Record<string, 1>, indexOptions: { name: string; unique?: boolean }) => {
      created.push({ keys, options: indexOptions });
      return indexOptions.name;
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

describe('reservation index migration', () => {
  it('creates and verifies every index when the collection is clean', async () => {
    const { collection, created } = fakeCollection();

    const result = await runReservationIndexMigration(collection);

    expect(result.dryRun).toBe(false);
    expect(result.created).toEqual(RESERVATION_INDEXES.map((index) => index.options.name));
    expect(result.verified).toEqual(result.created);
    expect(created).toHaveLength(RESERVATION_INDEXES.length);
    expect(created[0]).toEqual(RESERVATION_INDEXES[0]);
  });

  it('scans every unique field before writing anything', async () => {
    const { collection } = fakeCollection();

    await runReservationIndexMigration(collection);

    // reservationId and orderId are the unique fields.
    expect(collection.aggregate).toHaveBeenCalledTimes(2);
  });

  it('stops without creating indexes when a duplicate orderId exists', async () => {
    const { collection, created } = fakeCollection({
      duplicates: {
        orderId: [{ keys: { orderId: 'order-1' }, count: 2 }],
      },
    });

    await expect(runReservationIndexMigration(collection)).rejects.toThrow(
      /duplicate orderId values: orderId=order-1 \(2 records\)/,
    );
    expect(created).toHaveLength(0);
    expect(collection.createIndex).not.toHaveBeenCalled();
    expect(collection.indexes).not.toHaveBeenCalled();
  });

  it('stops without creating indexes when a duplicate reservationId exists', async () => {
    const { collection, created } = fakeCollection({
      duplicates: {
        reservationId: [{ keys: { reservationId: 'res-1' }, count: 2 }],
      },
    });

    await expect(runReservationIndexMigration(collection)).rejects.toThrow(
      /duplicate reservationId values/,
    );
    expect(collection.createIndex).not.toHaveBeenCalled();
    expect(created).toHaveLength(0);
  });

  it('stops without creating indexes when orderId is missing or null', async () => {
    const { collection, created } = fakeCollection({ missing: { orderId: 2 } });

    await expect(runReservationIndexMigration(collection)).rejects.toThrow(
      /missing or null orderId: 2 record/,
    );
    expect(collection.createIndex).not.toHaveBeenCalled();
    expect(created).toHaveLength(0);
  });

  it('stops without creating indexes when reservationId is missing or null', async () => {
    const { collection } = fakeCollection({ missing: { reservationId: 3 } });

    await expect(runReservationIndexMigration(collection)).rejects.toThrow(
      /missing or null reservationId: 3 record/,
    );
    expect(collection.createIndex).not.toHaveBeenCalled();
  });

  it('reports missing fields during a dry run without writing indexes', async () => {
    const { collection } = fakeCollection({ missing: { orderId: 1 } });

    await expect(runReservationIndexMigration(collection, { dryRun: true })).rejects.toThrow(
      /missing or null orderId: 1 record/,
    );
    expect(collection.createIndex).not.toHaveBeenCalled();
  });

  it('rejects an existing index with the expected name but the wrong key', async () => {
    const indexes = defaultIndexes().map((index) =>
      index.name === 'reservationId_1' ? { ...index, key: { reservationId: -1 } } : index,
    );
    const { collection } = fakeCollection({
      indexes: indexes as unknown as FakeIndex[],
    });

    await expect(runReservationIndexMigration(collection)).rejects.toThrow(
      /reservationId_1 has key/,
    );
  });

  it('rejects an existing unique index that is missing uniqueness', async () => {
    const indexes = defaultIndexes().map((index) =>
      index.name === 'orderId_1' ? { ...index, unique: false } : index,
    );
    const { collection } = fakeCollection({ indexes });

    await expect(runReservationIndexMigration(collection)).rejects.toThrow(
      /orderId_1 must have unique=true/,
    );
  });

  it('rejects a missing index during verification', async () => {
    const { collection } = fakeCollection({ indexes: [] });

    await expect(runReservationIndexMigration(collection)).rejects.toThrow(
      /Index verification failed: reservationId_1 was not created/,
    );
  });

  it('performs preflight only in dry-run mode', async () => {
    const { collection, created } = fakeCollection();

    const result = await runReservationIndexMigration(collection, { dryRun: true });

    expect(result).toEqual({
      dryRun: true,
      planned: RESERVATION_INDEXES.map((index) => index.options.name),
      created: [],
      verified: [],
    });
    expect(created).toHaveLength(0);
    expect(collection.createIndex).not.toHaveBeenCalled();
    expect(collection.aggregate).toHaveBeenCalled();
  });
});
