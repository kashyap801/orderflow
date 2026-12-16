import { IndexReadinessVerifier } from '@orderflow/common';

describe('IndexReadinessVerifier', () => {
  const spec = {
    collection: 'orders',
    name: 'orderId_1',
    keys: { orderId: 1 as const },
    unique: true,
  };

  function connection(
    indexes: unknown[] = [{ name: 'orderId_1', key: { orderId: 1 }, unique: true }],
  ) {
    return {
      readyState: 1,
      db: {
        collection: () => ({
          indexes: jest.fn().mockResolvedValue(indexes),
        }),
      },
    } as any;
  }

  it('reports ok when required index exists with matching shape', async () => {
    const verifier = new IndexReadinessVerifier(() => connection(), [spec], 30000);
    const snapshot = await verifier.getSnapshot(1000);
    expect(snapshot.status).toBe('ok');
    expect(snapshot.checks).toEqual([{ collection: 'orders', name: 'orderId_1', ok: true }]);
  });

  it('reports error when required index is missing', async () => {
    const verifier = new IndexReadinessVerifier(() => connection([]), [spec], 30000);
    const snapshot = await verifier.getSnapshot(1000);
    expect(snapshot.status).toBe('error');
    expect(snapshot.checks[0]).toMatchObject({ ok: false, reason: 'missing' });
  });

  it('reports error when index key/unique/sparse mismatches', async () => {
    const wrong = connection([{ name: 'orderId_1', key: { orderId: -1 }, unique: false }]);
    const verifier = new IndexReadinessVerifier(() => wrong, [spec], 30000);
    const snapshot = await verifier.getSnapshot(1000);
    expect(snapshot.status).toBe('error');
    expect(snapshot.checks[0]?.reason).toBe('key_mismatch');
  });

  it('caches successful verification within TTL', async () => {
    const indexes = jest
      .fn()
      .mockResolvedValue([{ name: 'orderId_1', key: { orderId: 1 }, unique: true }]);
    const conn = { readyState: 1, db: { collection: () => ({ indexes }) } } as any;
    const verifier = new IndexReadinessVerifier(() => conn, [spec], 30000);
    await verifier.getSnapshot(1000);
    await verifier.getSnapshot(2000);
    expect(indexes).toHaveBeenCalledTimes(1);
  });

  it('refreshes after TTL expiry (never reports stale ok without recheck)', async () => {
    const indexes = jest
      .fn()
      .mockResolvedValueOnce([{ name: 'orderId_1', key: { orderId: 1 }, unique: true }])
      .mockResolvedValueOnce([]);
    const conn = { readyState: 1, db: { collection: () => ({ indexes }) } } as any;
    const verifier = new IndexReadinessVerifier(() => conn, [spec], 1000);
    expect((await verifier.getSnapshot(1000)).status).toBe('ok');
    const staleRefresh = await verifier.getSnapshot(2500);
    expect(staleRefresh.status).toBe('error');
    expect(indexes).toHaveBeenCalledTimes(2);
  });

  it('reports error when mongo is not ready for verification', async () => {
    const verifier = new IndexReadinessVerifier(() => ({ readyState: 0 }) as any, [spec], 30000);
    const snapshot = await verifier.getSnapshot(1000);
    expect(snapshot.status).toBe('error');
    expect(snapshot.error).toMatch(/not ready/i);
  });
});
