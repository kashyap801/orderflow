import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, assistantChat } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { useCart } from '../cart/CartContext';
import { money } from '../format';
import type { Paginated, Product } from '../types';

export function CataloguePage() {
  const [search, setSearch] = useState('');
  const [question, setQuestion] = useState('');
  const { add } = useCart();
  const { user } = useAuth();

  const assistant = useMutation({ mutationFn: (message: string) => assistantChat(message) });

  const products = useQuery({
    queryKey: ['products', search],
    queryFn: () =>
      api<Paginated<Product>>(
        `/inventory/products?active=true&limit=100${search === '' ? '' : `&search=${encodeURIComponent(search)}`}`,
      ),
  });

  return (
    <div>
      <div className="mb-6 flex items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold">Products</h1>
          <p className="text-sm text-slate-500">Prices and stock come from the gateway.</p>
        </div>
        <input
          type="search"
          placeholder="Search products"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          className="w-64 rounded border border-slate-300 px-3 py-2 text-sm"
        />
      </div>

      <section className="mb-6 rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="font-semibold">AI shopping assistant</h2>
            <p className="text-sm text-slate-500">
              Recommendations use the current catalogue. Prices and stock come from the gateway.
            </p>
          </div>
          {assistant.data !== undefined && (
            <span className="whitespace-nowrap rounded-full bg-slate-100 px-2 py-1 text-xs text-slate-600">
              {assistant.data.degraded
                ? 'Fallback matches'
                : assistant.data.provider === 'ollama'
                  ? 'Local AI'
                  : 'Catalogue matches'}
            </span>
          )}
        </div>

        {user === undefined ? (
          <p className="mt-3 text-sm text-slate-500">
            <Link to="/login" className="text-blue-600 hover:text-blue-700">
              Sign in
            </Link>{' '}
            to ask the assistant.
          </p>
        ) : (
          <form
            className="mt-3 flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              const message = question.trim();
              if (message.length < 2) return;
              assistant.mutate(message);
            }}
          >
            <input
              type="text"
              aria-label="Ask the shopping assistant"
              placeholder="Ask for a product recommendation"
              value={question}
              onChange={(event) => setQuestion(event.target.value)}
              disabled={assistant.isPending}
              className="min-w-0 flex-1 rounded border border-slate-300 px-3 py-2 text-sm"
            />
            <button
              type="submit"
              disabled={assistant.isPending || question.trim().length < 2}
              className="rounded bg-blue-600 px-4 py-2 text-sm text-white hover:bg-blue-700 disabled:opacity-40"
            >
              {assistant.isPending ? 'Thinking…' : 'Ask'}
            </button>
          </form>
        )}

        {assistant.isError && (
          <p className="mt-3 text-sm text-red-600">{assistant.error.message}</p>
        )}
        {assistant.data !== undefined && (
          <div className="mt-3 space-y-3">
            <p className="text-sm text-slate-700">{assistant.data.answer}</p>
            {assistant.data.products.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {assistant.data.products.map((product) => (
                  <button
                    key={product._id}
                    type="button"
                    disabled={product.availableQuantity < 1}
                    onClick={() => add(product)}
                    className="rounded border border-slate-200 bg-slate-50 px-3 py-2 text-left text-sm hover:border-blue-300 disabled:opacity-40"
                  >
                    <span className="font-medium">{product.name}</span>
                    <span className="ml-2 text-slate-500">{money(product.priceCents)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      {products.isPending && <p className="text-slate-500">Loading products…</p>}
      {products.isError && <p className="text-red-600">{products.error.message}</p>}
      {products.data?.items.length === 0 && <p className="text-slate-500">No products found.</p>}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {products.data?.items.map((product) => (
          <div
            key={product._id}
            className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm"
          >
            <Link to={`/products/${product._id}`} className="font-semibold hover:text-blue-600">
              {product.name}
            </Link>
            <p className="text-xs uppercase tracking-wide text-slate-400">{product.sku}</p>
            <p className="mt-2 text-lg font-bold">{money(product.priceCents)}</p>
            <p className="text-sm text-slate-500">{product.availableQuantity} in stock</p>
            <button
              type="button"
              disabled={product.availableQuantity < 1}
              onClick={() => add(product)}
              className="mt-4 w-full rounded bg-blue-600 py-2 text-sm text-white hover:bg-blue-700 disabled:opacity-40"
            >
              Add to cart
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
