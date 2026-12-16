import { HealthService } from '@orderflow/common';

describe('HealthService index readiness', () => {
  const config = { get: (k: string, d?: unknown) => d } as any;
  const logger = {
    withContext: () => ({ error: jest.fn(), warn: jest.fn(), log: jest.fn() }),
  } as any;
  const redis = { isReady: jest.fn().mockResolvedValue(true) } as any;
  const kafka = { isReady: jest.fn().mockResolvedValue(true) } as any;

  it('returns error when index verification is pending/fails', async () => {
    const db = { isReady: jest.fn().mockResolvedValue(true) } as any;
    const indexVerifier = {
      getSnapshot: jest.fn().mockResolvedValue({ status: 'pending', checks: [] }),
    };
    const svc = new (HealthService as any)(redis, kafka, config, logger, db, indexVerifier);
    const res = await svc.getReadiness();
    expect(res.status).toBe('error');
    expect(res.checks.mongodbIndexes?.status).toBe('down');
  });

  it('returns ok when mongo and index verification are healthy', async () => {
    const db = { isReady: jest.fn().mockResolvedValue(true) } as any;
    const indexVerifier = {
      getSnapshot: jest.fn().mockResolvedValue({ status: 'ok', checks: [] }),
    };
    const svc = new (HealthService as any)(redis, kafka, config, logger, db, indexVerifier);
    const res = await svc.getReadiness();
    expect(res.status).toBe('ok');
    expect(res.checks.mongodbIndexes?.status).toBe('up');
  });
});
