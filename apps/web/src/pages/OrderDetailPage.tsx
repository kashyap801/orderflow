import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { api } from '../api/client';
import {
  deriveCheckoutUiState,
  pollOrderUntilSettled,
  type CheckoutUiState,
} from '../checkout/checkout-flow';
import { money } from '../format';
import type { Order } from '../types';

function statusLabel(state: CheckoutUiState): string {
  switch (state) {
    case 'PAYMENT_PENDING':
      return 'Payment pending';
    case 'PAYMENT_PROCESSING':
      return 'Payment processing';
    case 'PAYMENT_SUCCESS_ORDER_PROCESSING':
      return 'Payment successful — order processing';
    case 'ORDER_CONFIRMED':
      return 'Order confirmed';
    case 'PAYMENT_FAILED':
      return 'Payment failed';
    case 'ORDER_CANCELLED':
      return 'Order cancelled';
    case 'OUTCOME_UNAVAILABLE':
      return 'Outcome temporarily unavailable';
  }
}

function statusClass(state: CheckoutUiState): string {
  switch (state) {
    case 'ORDER_CONFIRMED':
      return 'border-green-300 bg-green-50 text-green-800';
    case 'PAYMENT_SUCCESS_ORDER_PROCESSING':
    case 'PAYMENT_PROCESSING':
    case 'PAYMENT_PENDING':
      return 'border-amber-300 bg-amber-50 text-amber-900';
    case 'PAYMENT_FAILED':
    case 'ORDER_CANCELLED':
      return 'border-red-300 bg-red-50 text-red-800';
    case 'OUTCOME_UNAVAILABLE':
      return 'border-slate-300 bg-slate-50 text-slate-800';
  }
}

export function OrderDetailPage() {
  const { id = '' } = useParams();
  const location = useLocation();
  const queryClient = useQueryClient();
  const justCreated = (location.state as { justCreated?: boolean } | null)?.justCreated === true;
  const initialOutcome = (location.state as { checkoutOutcome?: CheckoutUiState } | null)
    ?.checkoutOutcome;
  const [pollMessage, setPollMessage] = useState('');
  const [actionMessage, setActionMessage] = useState('');
  const stopped = useRef(false);

  const order = useQuery({
    queryKey: ['order', id],
    queryFn: () => api<Order>(`/orders/${id}`),
  });

  useEffect(() => {
    stopped.current = false;
    return () => {
      stopped.current = true;
    };
  }, [id]);

  useEffect(() => {
    const value = order.data;
    if (!value) return;
    const state = deriveCheckoutUiState(value);
    if (
      state !== 'PAYMENT_SUCCESS_ORDER_PROCESSING' &&
      !(justCreated && state === 'PAYMENT_PROCESSING')
    )
      return;

    let cancelled = false;
    setPollMessage('Checking authoritative order status…');
    void (async () => {
      const result = await pollOrderUntilSettled({
        request: api,
        orderId: value.orderId,
        maxAttempts: 6,
        intervalMs: 2000,
        shouldStop: () => cancelled || stopped.current,
        onPoll: (next) => {
          queryClient.setQueryData(['order', id], next);
        },
      });
      if (cancelled || stopped.current) return;
      if (result.order) queryClient.setQueryData(['order', id], result.order);
      if (result.timedOut) {
        setPollMessage(
          'Payment succeeded but order confirmation is still processing. Refresh this page in a moment; do not pay again.',
        );
      } else {
        setPollMessage('');
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [order.data, justCreated, queryClient, id]);

  const cancelOrder = useMutation({
    mutationFn: async (orderId: string) =>
      api<Order>(`/orders/${orderId}/cancel`, { method: 'POST', body: '{}' }),
    onSuccess: (updated) => {
      queryClient.setQueryData(['order', id], updated);
      setActionMessage('Order cancelled.');
    },
    onError: (err) => {
      const message = err instanceof Error ? err.message : 'Cancellation failed.';
      setActionMessage(message);
    },
  });

  if (order.isPending) return <p className="text-slate-500">Loading...</p>;
  if (order.isError) return <p className="text-red-600">{order.error.message}</p>;

  const value = order.data;
  const uiState = deriveCheckoutUiState(value);
  const canCancel =
    (value.status === 'PENDING' || value.status === 'CONFIRMED' || value.status === 'PROCESSING') &&
    value.paymentStatus !== 'SUCCESS' &&
    value.paymentStatus !== 'REFUNDED' &&
    value.paymentStatus !== 'PARTIALLY_REFUNDED';

  return (
    <div className="max-w-3xl">
      {justCreated && (
        <p className="mb-4 rounded border border-green-300 bg-green-50 p-3 text-green-700">
          Checkout submitted. Payment and order state below are authoritative from the server.
        </p>
      )}
      {initialOutcome && (
        <p className="mb-2 text-sm text-slate-600">
          Checkout result: {statusLabel(initialOutcome)}
        </p>
      )}
      <Link to="/orders" className="text-sm text-blue-600">
        ← My orders
      </Link>
      <h1 className="mt-4 text-2xl font-bold">Order {value.orderId}</h1>

      <div className={`mt-3 rounded border p-3 text-sm ${statusClass(uiState)}`}>
        <p className="font-medium">{statusLabel(uiState)}</p>
        <p className="mt-1 text-xs">
          Order status: {value.status} | Payment: {value.paymentStatus}
        </p>
        {uiState === 'PAYMENT_SUCCESS_ORDER_PROCESSING' && (
          <p className="mt-1 text-xs">
            Payment succeeded. The server is reconciling/confirming the order. Do not pay again.
          </p>
        )}
        {uiState === 'OUTCOME_UNAVAILABLE' && (
          <p className="mt-1 text-xs">
            Status could not be confirmed right now. Refresh later; do not start a duplicate
            payment.
          </p>
        )}
      </div>

      {pollMessage && <p className="mt-3 text-sm text-slate-600">{pollMessage}</p>}
      {actionMessage && <p className="mt-3 text-sm text-slate-700">{actionMessage}</p>}

      <div className="mt-4 flex gap-3">
        <button
          type="button"
          onClick={() => void order.refetch()}
          className="rounded border border-slate-300 px-3 py-2 text-sm hover:bg-slate-50"
        >
          Refresh status
        </button>
        {canCancel && (
          <button
            type="button"
            disabled={cancelOrder.isPending}
            onClick={() => cancelOrder.mutate(value.orderId)}
            className="rounded border border-red-300 px-3 py-2 text-sm text-red-700 hover:bg-red-50 disabled:opacity-50"
          >
            {cancelOrder.isPending ? 'Cancelling…' : 'Cancel order'}
          </button>
        )}
      </div>

      <section className="mt-6 rounded-lg border border-slate-200 bg-white p-4">
        <h2 className="mb-3 font-semibold">Items</h2>
        <ul className="space-y-2 text-sm">
          {value.items.map((item) => (
            <li key={item.productId} className="flex justify-between">
              <span>
                {item.quantity} x {item.name}
              </span>
              <span>{money(item.lineTotalCents)}</span>
            </li>
          ))}
        </ul>
        <p className="mt-3 border-t border-slate-200 pt-3 font-bold">
          Total: {money(value.totalAmount)}
        </p>
      </section>

      <section className="mt-6 rounded-lg border border-slate-200 bg-white p-4">
        <h2 className="mb-3 font-semibold">Status history</h2>
        <ol className="space-y-2 text-sm">
          {value.history.map((entry, index) => (
            <li key={`${entry.at}-${index}`} className="text-slate-600">
              <span className="font-medium">{entry.status}</span> — {entry.at}
              {entry.note === undefined ? '' : ` — ${entry.note}`}
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}
