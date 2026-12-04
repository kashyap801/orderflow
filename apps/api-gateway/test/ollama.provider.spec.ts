import { ConfigService } from '@nestjs/config';
import {
  buildPrompt,
  OLLAMA_MAX_PROMPT_CANDIDATES,
  OLLAMA_PRODUCT_FIELD_MAX_CHARS,
  OLLAMA_PROMPT_MAX_CHARS,
  OllamaAssistantProvider,
  parseRanking,
} from '../src/assistant/providers/ollama.provider';
import type { CatalogProduct } from '../src/assistant/types';

function config(values: Record<string, string | number>): ConfigService {
  return {
    get: (key: string, fallback: unknown) => values[key] ?? fallback,
  } as ConfigService;
}

function product(id: string): CatalogProduct {
  return {
    _id: id,
    name: 'Wireless Mouse',
    sku: 'MOUSE-1',
    description: 'Quiet wireless mouse',
    priceCents: 2499,
    availableQuantity: 5,
    reservedQuantity: 0,
    active: true,
  };
}

describe('OllamaAssistantProvider', () => {
  const fetchMock = jest.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  it('builds a prompt that only offers real catalogue ids as choices', () => {
    const prompt = buildPrompt({ message: '  quiet\n mouse ', candidates: [product('p-1')] });

    expect(prompt).toContain('id=p-1');
    expect(prompt).toContain('Only use ids from the candidate list');
    expect(prompt).toContain('Shopper message: quiet mouse');
    expect(prompt).not.toContain('quiet\n mouse');
  });

  it('bounds candidate count, field lengths and total prompt size', () => {
    const candidates = Array.from({ length: OLLAMA_MAX_PROMPT_CANDIDATES + 10 }, (_, index) => ({
      ...product(`p-${index}`),
      description: 'x'.repeat(1000),
    }));

    const prompt = buildPrompt({ message: 'mouse', candidates });

    expect(prompt).toContain(`id=p-${OLLAMA_MAX_PROMPT_CANDIDATES - 1}`);
    expect(prompt).not.toContain(`id=p-${OLLAMA_MAX_PROMPT_CANDIDATES}`);
    expect(prompt).not.toContain('x'.repeat(OLLAMA_PRODUCT_FIELD_MAX_CHARS + 1));
    expect(prompt.length).toBeLessThanOrEqual(OLLAMA_PROMPT_MAX_CHARS);
  });

  it('parses fenced JSON and discards invalid ids', () => {
    expect(parseRanking('```json\n{"productIds":["p-1","",42]}\n```')).toEqual({
      productIds: ['p-1'],
    });
  });

  it('accepts an explicit empty ranking but rejects an all-invalid ranking', () => {
    expect(parseRanking('{"productIds":[]}')).toEqual({ productIds: [] });
    expect(() => parseRanking('{"productIds":["",42,"  "]}')).toThrow(
      'Ollama returned no valid product ids',
    );
  });

  it('posts a constrained generate request and returns the ranking', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ response: '{"productIds":["p-1"]}' }),
    } as unknown as Response);

    const provider = new OllamaAssistantProvider(
      config({
        OLLAMA_BASE_URL: 'http://ollama/',
        OLLAMA_MODEL: 'test-model',
        OLLAMA_TIMEOUT_MS: 1000,
      }),
    );

    const ranking = await provider.rank({
      message: 'wireless mouse',
      candidates: [product('p-1')],
    });

    expect(ranking).toEqual({ productIds: ['p-1'] });

    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://ollama/api/generate');
    expect(options.method).toBe('POST');

    const body = JSON.parse(String(options.body)) as {
      model: string;
      stream: boolean;
      format: string;
      prompt: string;
    };
    expect(body.model).toBe('test-model');
    expect(body.stream).toBe(false);
    expect(body.format).toBe('json');
    expect(body.prompt).toContain('id=p-1');
  });

  it('throws when Ollama returns a non-success status', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500 } as Response);

    const provider = new OllamaAssistantProvider(config({}));

    await expect(provider.rank({ message: 'mouse', candidates: [product('p-1')] })).rejects.toThrow(
      'Ollama returned status 500',
    );
  });

  it('reports a timeout distinctly so the gateway can fall back', async () => {
    fetchMock.mockImplementation((_url: string, options: RequestInit) => {
      const signal = options.signal;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });

    const provider = new OllamaAssistantProvider(config({ OLLAMA_TIMEOUT_MS: 5 }));

    await expect(provider.rank({ message: 'mouse', candidates: [product('p-1')] })).rejects.toThrow(
      'Ollama request timed out after 5ms',
    );
  });

  it('reports invalid JSON from the generate response', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => {
        throw new Error('bad json');
      },
    } as unknown as Response);

    const provider = new OllamaAssistantProvider(config({}));

    await expect(provider.rank({ message: 'mouse', candidates: [product('p-1')] })).rejects.toThrow(
      'Ollama returned invalid JSON',
    );

    expect(() => parseRanking('{not json}')).toThrow('Ollama returned invalid JSON');
  });

  it('rejects rankings with no valid product ids', () => {
    expect(() => parseRanking('{"productIds":["",42,"  "]}')).toThrow(
      'Ollama returned no valid product ids',
    );
  });

  it('trims, deduplicates and caps returned product ids', () => {
    expect(parseRanking('{"productIds":[" p-1 ","p-1","p-2","p-3","p-4"]}')).toEqual({
      productIds: ['p-1', 'p-2', 'p-3'],
    });
  });
});
