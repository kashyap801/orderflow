import {
  ATTEMPT_ID_INDEX_NAME,
  formatDuplicateAttemptIds,
  runAttemptIndexMigration,
} from '../src/migrations/create-attempt-id-index';

type CollectionStub = Parameters<typeof runAttemptIndexMigration>[0];

function collectionWith(
  duplicates: Array<{ attemptId: string; count: number }>,
  indexes: unknown[],
) {
  return {
    aggregate: jest.fn((_pipeline: Record<string, unknown>[]) => ({
      toArray: async () => duplicates,
    })),
    createIndex: jest.fn(async () => ATTEMPT_ID_INDEX_NAME),
    indexes: jest.fn(async () => indexes),
  };
}

describe('attemptId index migration', () => {
  it('creates and verifies the sparse unique index when no duplicates exist', async () => {
    const collection = collectionWith(
      [],
      [{ name: ATTEMPT_ID_INDEX_NAME, unique: true, sparse: true }],
    );

    await expect(
      runAttemptIndexMigration(collection as unknown as CollectionStub),
    ).resolves.toEqual({ name: ATTEMPT_ID_INDEX_NAME, unique: true, sparse: true });
    expect(collection.createIndex).toHaveBeenCalledWith(
      { attemptId: 1 },
      { name: ATTEMPT_ID_INDEX_NAME, unique: true, sparse: true },
    );
    expect(collection.aggregate.mock.calls[0]?.[0]).toEqual(
      expect.arrayContaining([{ $match: { attemptId: { $exists: true, $ne: null } } }]),
    );
  });

  it('stops with a diagnostic and writes nothing when duplicates exist', async () => {
    const collection = collectionWith([{ attemptId: 'attempt-1', count: 2 }], []);

    await expect(runAttemptIndexMigration(collection as unknown as CollectionStub)).rejects.toThrow(
      /duplicate non-null attemptId values found: attempt-1 \(2 payments\)/,
    );
    expect(collection.createIndex).not.toHaveBeenCalled();
    expect(collection.indexes).not.toHaveBeenCalled();
    expect(formatDuplicateAttemptIds([{ attemptId: 'attempt-1', count: 2 }])).toBe(
      'attempt-1 (2 payments)',
    );
  });

  it('fails when the resulting index is not both unique and sparse', async () => {
    const collection = collectionWith(
      [],
      [{ name: ATTEMPT_ID_INDEX_NAME, unique: false, sparse: true }],
    );

    await expect(runAttemptIndexMigration(collection as unknown as CollectionStub)).rejects.toThrow(
      /Index verification failed/,
    );
  });
});
