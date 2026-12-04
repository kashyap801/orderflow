import { validateEnvironment } from '@orderflow/common';

describe('assistant environment validation', () => {
  const valid = { NODE_ENV: 'test' };

  it('applies local Ollama defaults', () => {
    const environment = validateEnvironment(valid);

    expect(environment.ASSISTANT_PROVIDER).toBe('ollama');
    expect(environment.OLLAMA_BASE_URL).toBe('http://localhost:11434');
    expect(environment.OLLAMA_MODEL).toBe('qwen2.5:1.5b');
    expect(environment.OLLAMA_TIMEOUT_MS).toBe(3000);
    expect(environment.ASSISTANT_CATALOG_TIMEOUT_MS).toBe(3000);
  });

  it('accepts the deterministic fallback provider and numeric timeout strings', () => {
    const environment = validateEnvironment({
      ...valid,
      ASSISTANT_PROVIDER: 'fallback',
      OLLAMA_TIMEOUT_MS: '1500',
      ASSISTANT_CATALOG_TIMEOUT_MS: '2000',
    });

    expect(environment.ASSISTANT_PROVIDER).toBe('fallback');
    expect(environment.OLLAMA_TIMEOUT_MS).toBe(1500);
    expect(environment.ASSISTANT_CATALOG_TIMEOUT_MS).toBe(2000);
  });

  it('rejects invalid providers and out-of-range timeouts', () => {
    expect(() => validateEnvironment({ ...valid, ASSISTANT_PROVIDER: 'paid-api' })).toThrow(
      'Invalid environment configuration',
    );
    expect(() => validateEnvironment({ ...valid, OLLAMA_TIMEOUT_MS: '50' })).toThrow(
      'Invalid environment configuration',
    );
    expect(() => validateEnvironment({ ...valid, ASSISTANT_CATALOG_TIMEOUT_MS: '50' })).toThrow(
      'Invalid environment configuration',
    );
  });

  it('requires a strong JWT_SECRET only in production', () => {
    expect(() => validateEnvironment({ NODE_ENV: 'production' })).toThrow('JWT_SECRET');
    expect(() => validateEnvironment({ NODE_ENV: 'production', JWT_SECRET: 'short' })).toThrow(
      'JWT_SECRET',
    );
    expect(() =>
      validateEnvironment({
        NODE_ENV: 'production',
        JWT_SECRET: 'orderflow-dev-secret-change-me',
      }),
    ).toThrow('JWT_SECRET');
    expect(() => validateEnvironment({ NODE_ENV: 'test', JWT_SECRET: 'short' })).not.toThrow();

    const strong = 'prod-secret-abcd1234abcd1234abcd1234abcd1234abcd';
    expect(validateEnvironment({ NODE_ENV: 'production', JWT_SECRET: strong }).JWT_SECRET).toBe(
      strong,
    );
  });

  it('rejects unsafe Ollama URLs when Ollama is configured', () => {
    const unsafe = [
      'javascript:alert(1)',
      'http://user:pass@localhost:11434',
      'http://localhost:11434/api',
      'http://localhost:11434?x=1',
      'not-a-url',
    ];

    for (const OLLAMA_BASE_URL of unsafe) {
      expect(() => validateEnvironment({ ...valid, OLLAMA_BASE_URL })).toThrow('OLLAMA_BASE_URL');
    }

    expect(
      validateEnvironment({ ...valid, OLLAMA_BASE_URL: 'http://host.docker.internal:11434/' })
        .OLLAMA_BASE_URL,
    ).toBe('http://host.docker.internal:11434/');
    expect(() =>
      validateEnvironment({
        ...valid,
        ASSISTANT_PROVIDER: 'fallback',
        OLLAMA_BASE_URL: 'not-a-url',
      }),
    ).not.toThrow();
  });
});
