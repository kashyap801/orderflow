import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { useCart } from '../cart/CartContext';
import {
  CheckoutError,
  clearPendingCheckout,
  loadPendingCheckout,
  resumeCheckout,
  runCheckout,
  type CheckoutUiState,
  type PendingCheckout,
} from '../checkout/checkout-flow';
import { money } from '../format';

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

export function CheckoutPage() {
  const { user } = useAuth();
  const { lines, clear, totalCents } = useCart();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [step, setStep] = useState('');
  const [pending, setPending] = useState<PendingCheckout | null>(null);
  const [outcome, setOutcome] = useState<CheckoutUiState | null>(null);

  useEffect(() => {
    if (user === undefined) return;
    setPending(loadPendingCheckout(user.id));
  }, [user]);

  if (user === undefined) return <p className="text-red-600">Please log in to check out.</p>;

  const hasCart = lines.length > 0;
  const canResume = pending !== null;
  if (!hasCart && !canResume) return <p className="text-slate-500">Your cart is empty.</p>;

  async function checkout() {
    if (user === undefined || busy) return;
    if (!hasCart) {
      setError('Your cart is empty. Add products before starting checkout.');
      return;
    }
    setBusy(true);
    setError('');
    setOutcome(null);
    try {
      const result = await runCheckout({
        request: api,
        userId: user.id,
        lines: lines.map((line) => ({ productId: line.product._id, quantity: line.quantity })),
        onStep: setStep,
      });

      setPending(null);
      setOutcome(result.outcome);
      clear();
      navigate(`/orders/${result.orderId}`, {
        state: { justCreated: true, checkoutOutcome: result.outcome },
      });
    } catch (cause) {
      if (cause instanceof CheckoutError && cause.pending !== undefined) {
        setPending(cause.pending);
      } else {
        setPending(loadPendingCheckout(user.id));
      }
      setError(cause instanceof Error ? cause.message : 'Checkout failed');
    } finally {
      setBusy(false);
      setStep('');
    }
  }

  async function retryExisting() {
    if (user === undefined || pending === null || busy) return;
    setBusy(true);
    setError('');
    setOutcome(null);
    try {
      const result = await resumeCheckout({ request: api, pending, onStep: setStep });
      setPending(null);
      setOutcome(result.outcome);
      clear();
      navigate(`/orders/${result.orderId}`, {
        state: { justCreated: true, checkoutOutcome: result.outcome },
      });
    } catch (cause) {
      if (cause instanceof CheckoutError) {
        if (cause.pending !== undefined) setPending(cause.pending);
        if (cause.code === 'PAYMENT_FAILED') {
          clearPendingCheckout(user.id);
          setPending(null);
          setOutcome('PAYMENT_FAILED');
        }
      } else {
        setPending(loadPendingCheckout(user.id));
      }
      setError(cause instanceof Error ? cause.message : 'Payment retry failed');
    } finally {
      setBusy(false);
      setStep('');
    }
  }

  function discardPending() {
    if (user === undefined) return;
    clearPendingCheckout(user.id);
    setPending(null);
    setError('');
    setStep('');
  }

  return (
    <div className="max-w-2xl">
      <h1 className="mb-6 text-2xl font-bold">Checkout</h1>
      <div className="rounded-lg border border-slate-200 bg-white p-6">
        {hasCart ? (
          <ul className="mb-4 space-y-1 text-sm">
            {lines.map((line) => (
              <li key={line.product._id} className="flex justify-between">
                <span>
                  {line.quantity} x {line.product.name}
                </span>
                <span>{money(line.product.priceCents * line.quantity)}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mb-4 text-sm text-slate-500">
            Cart is empty, but you have a pending checkout that can be resumed.
          </p>
        )}

        {hasCart && (
          <p className="mb-6 border-t border-slate-200 pt-4 text-lg font-bold">
            Total: {money(totalCents)}
          </p>
        )}

        {pending !== null && (
          <div className="mb-4 rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
            <p className="font-medium">Pending checkout detected</p>
            <p className="mt-1">
              Order: <span className="font-mono">{pending.orderId}</span>
            </p>
            <p>Last step: {pending.phase.replaceAll('_', ' ').toLowerCase()}</p>
            {pending.paymentId ? (
              <p>
                Payment record: <span className="font-mono">{pending.paymentId}</span>
              </p>
            ) : null}
            <p className="mt-2 text-xs text-amber-800">
              Retry inspects existing order/payment state first and reuses the same order/attempt
              when possible. It does not create a new order or submit a different payment request.
            </p>
            <div className="mt-2 flex gap-3 text-xs">
              <Link to={`/orders/${pending.orderId}`} className="text-blue-700 underline">
                View order
              </Link>
              <button
                type="button"
                onClick={discardPending}
                className="text-slate-700 underline"
                disabled={busy}
              >
                Dismiss saved checkout
              </button>
            </div>
          </div>
        )}

        {step !== '' && <p className="mb-3 text-sm text-blue-600">{step}</p>}
        {error !== '' && <p className="mb-3 text-sm text-red-600">{error}</p>}
        {outcome !== null && (
          <p className="mb-3 text-sm text-slate-700">Status: {statusLabel(outcome)}</p>
        )}

        <div className="space-y-3">
          <button
            type="button"
            disabled={busy || !hasCart || pending !== null}
            onClick={checkout}
            className="w-full rounded bg-blue-600 py-2 text-white hover:bg-blue-700 disabled:opacity-50"
          >
            {busy && pending === null ? 'Please wait…' : 'Place order'}
          </button>

          {pending !== null && (
            <button
              type="button"
              disabled={busy}
              onClick={retryExisting}
              className="w-full rounded border border-blue-600 py-2 text-blue-700 hover:bg-blue-50 disabled:opacity-50"
            >
              {busy ? 'Please wait…' : 'Retry existing checkout'}
            </button>
          )}
        </div>

        <p className="mt-3 text-xs text-slate-500">
          The server verifies payment and reconciles order state. If payment succeeds but order
          confirmation is still pending, the order page will show processing status.
        </p>
      </div>
    </div>
  );
}
