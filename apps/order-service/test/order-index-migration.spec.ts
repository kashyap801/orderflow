import { ORDER_INDEXES, type OrderIndexDefinition } from '../src/orders/order.schema';
import {
  RESERVATION_SYNC_INDEX_NAME,
  runOrderIndexMigration,
  type MigrationCollection,
} from '../src/migrations/create-order-indexes';

interface FakeIndex {
  name?: string;
  key?: Record<string, number>;
  unique?: boolean;
}

const RESERVATION_INDEX = ORDER_INDEXES.find(
  (index) => index.options.name === RESERVATION_SYNC_INDEX_NAME,
) as OrderIndexDefinition;

const UNRELATED_INDEXES: FakeIndex[] = [
  { name: 'userId_1_createdAt_-1', key: { userId: 1, createdAt: -1 } },
  { name: 'status_1_createdAt_-1', key: { status: 1, createdAt: -1 } },
];

function reservationIndex(): FakeIndex {
  return {
    name: RESERVATION_INDEX.options.name,
    key: RESERVATION_INDEX.keys,
    unique: RESERVATION_INDEX.options.unique,
  };
}

function fakeCollection(responses: FakeIndex[][]) {
  const created: Array<{ keys: Record<string, number>; options: Record<string, unknown> }> = [];
  let call = 0;
  const indexes = jest.fn(async () => {
    const value = responses[Math.min(call, responses.length - 1)] ?? [];
    call += 1;
    return value;
  });
  const createIndex = jest.fn(
    async (keys: Record<string, number>, options: Record<string, unknown>) => {
      created.push({ keys, options });
      return String(options.name);
    },
  );

  const collection = { createIndex, indexes } as unknown as MigrationCollection & {
    createIndex: jest.Mock;
    indexes: jest.Mock;
  };

  return { collection, created };
}

describe('order reservation index migration', () => {
  it('creates and verifies the reservation sync index when it is absent', async () => {
    const { collection, created } = fakeCollection([
      UNRELATED_INDEXES,
      [...UNRELATED_INDEXES, reservationIndex()],
    ]);

    const result = await runOrderIndexMigration(collection);

    expect(result).toEqual({
      dryRun: false,
      planned: [RESERVATION_SYNC_INDEX_NAME],
      created: [RESERVATION_SYNC_INDEX_NAME],
      verified: [RESERVATION_SYNC_INDEX_NAME],
    });
    expect(created).toEqual([{ keys: RESERVATION_INDEX.keys, options: RESERVATION_INDEX.options }]);
  });

  it('plans only the reservation sync index and leaves unrelated indexes untouched', async () => {
    const { collection, created } = fakeCollection([
      UNRELATED_INDEXES,
      [...UNRELATED_INDEXES, reservationIndex()],
    ]);

    await runOrderIndexMigration(collection);

    expect(created).toHaveLength(1);
    expect(String(created[0]?.options.name)).toBe(RESERVATION_SYNC_INDEX_NAME);
    expect(created[0]?.keys).toEqual({
      'reservationSync.operation': 1,
      'reservationSync.leaseUntil': 1,
    });
  });

  it('is idempotent when the expected index already exists', async () => {
    const { collection, created } = fakeCollection([
      [...UNRELATED_INDEXES, reservationIndex()],
      [...UNRELATED_INDEXES, reservationIndex()],
    ]);

    const result = await runOrderIndexMigration(collection);

    expect(result.created).toEqual([]);
    expect(result.verified).toEqual([RESERVATION_SYNC_INDEX_NAME]);
    expect(collection.createIndex).not.toHaveBeenCalled();
    expect(created).toHaveLength(0);
  });

  it('performs preflight only in dry-run mode', async () => {
    const { collection, created } = fakeCollection([UNRELATED_INDEXES]);

    const result = await runOrderIndexMigration(collection, { dryRun: true });

    expect(result).toEqual({
      dryRun: true,
      planned: [RESERVATION_SYNC_INDEX_NAME],
      created: [],
      verified: [],
    });
    expect(collection.indexes).toHaveBeenCalledTimes(1);
    expect(collection.createIndex).not.toHaveBeenCalled();
    expect(created).toHaveLength(0);
  });

  it('rejects an existing index with the expected name but the wrong key', async () => {
    const { collection } = fakeCollection([
      [...UNRELATED_INDEXES, { ...reservationIndex(), key: { 'reservationSync.operation': 1 } }],
    ]);

    await expect(runOrderIndexMigration(collection)).rejects.toThrow(
      new RegExp(`${RESERVATION_SYNC_INDEX_NAME} has key`),
    );
    expect(collection.createIndex).not.toHaveBeenCalled();
  });

  it('refuses to create a duplicate index when the same key exists under another name', async () => {
    const { collection, created } = fakeCollection([
      [
        ...UNRELATED_INDEXES,
        { name: 'custom_reservation_sync_index', key: RESERVATION_INDEX.keys },
      ],
    ]);

    await expect(runOrderIndexMigration(collection)).rejects.toThrow(
      /Refusing to create a duplicate index/,
    );
    expect(collection.createIndex).not.toHaveBeenCalled();
    expect(created).toHaveLength(0);
  });

  it('fails verification when the index is missing after creation', async () => {
    const { collection } = fakeCollection([UNRELATED_INDEXES, UNRELATED_INDEXES]);

    await expect(runOrderIndexMigration(collection)).rejects.toThrow(
      new RegExp(`Index verification failed: ${RESERVATION_SYNC_INDEX_NAME} was not created`),
    );
  });
});
