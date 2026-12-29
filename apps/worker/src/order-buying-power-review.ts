import type { BrokerOrder } from '@hth/broker';
import { Decimal } from 'decimal.js';
import { contentHash } from '@hth/database';
import type { createOrderAttemptTestStore } from '@hth/database/testing';
import type { createTossOrderMockSession } from '@hth/broker/testing';
import { buildManualOpening } from './order-opening-review.js';
import { toOrderObservation } from './order-observation.js';

type Store = ReturnType<typeof createOrderAttemptTestStore>;
type Session = ReturnType<typeof createTossOrderMockSession>;
const account = { reference: '42', type: 'BROKERAGE' } as const;

/** Read-only review for a single fully booked mock buy. No sell intent or reservation is created. */
export async function reviewMockBuyForSale(store: Store, session: Session, accountId: string) {
  return inspectSale(store, session, await store.read(accountId));
}

type Snapshot = Awaited<ReturnType<Store['read']>>;
export async function openMockSale(
  store: Store,
  session: Session,
  accountId: string,
  intentId: string,
  ownerId: string,
) {
  const snapshot = await store.read(accountId);
  const observedAt = new Date().toISOString();
  const review = await inspectSale(store, session, snapshot);
  if (review.status !== 'matched') throw new Error('ORDER_ATTEMPT_REVIEW_REQUIRED');
  return store.record(accountId, {
    operationId: crypto.randomUUID(),
    expectedVersion: snapshot.version,
    expectedStateHash: snapshot.stateHash,
    data: {
      kind: 'open',
      ownerId,
      sale: { buyAttemptId: snapshot.state.attempts.at(-1)!.attemptId, intentId, observedAt },
    },
  });
}

export async function reviewMockRoundTrip(store: Store, session: Session, accountId: string) {
  return inspectSale(store, session, await store.read(accountId), undefined, true);
}

export function matchesBookedOrders(snapshot: Snapshot, orders: readonly BrokerOrder[], count: number) {
  if (orders.length !== count) return false;
  return snapshot.state.attempts.slice(0, count).every((attempt) => {
    const recorded = attempt.fills?.observations.at(-1)?.observation;
    if (recorded?.state !== 'filled' || attempt.fills?.appliedCount !== attempt.fills?.observations.length)
      return false;
    const order = orders.find((item) => item.reference === recorded.orderReference);
    return (
      !!order &&
      contentHash(toOrderObservation(order, { scope: snapshot.context.scopeHash, observedAt: recorded.observedAt })) ===
        contentHash(recorded)
    );
  });
}

export async function inspectSale(
  store: Store,
  session: Session,
  snapshot: Snapshot,
  activeIntentId?: string,
  completed = false,
) {
  const report = (status: 'unverified' | 'matched', quantity: string | null = null) => ({
    status,
    quantity,
    executionEnabled: false as const,
    canResume: false as const,
  });
  const { state, context } = snapshot;
  const roundStart = state.previousRound ? 2 : 0;
  const attempt = state.attempts[roundStart];
  const sale = state.attempts[roundStart + 1];
  const sold = sale?.fills?.observations.at(-1)?.observation;
  const opening = (
    state.previousRound
      ? snapshot.journal.find(({ data }) => data.kind === 'open' && data.buyingPower)
      : snapshot.journal.findLast(({ data }) => data.kind === 'open' && data.buyingPower)
  )?.data;
  const evidence = opening?.kind === 'open' && opening.buyingPower;
  const fills = attempt?.fills;
  const observation = fills?.observations.at(-1)?.observation;
  const reservation = state.buyingPowerReservation;
  if (
    session.mode !== 'mock' ||
    session.executionEnabled !== false ||
    context.source !== 'mock-buying-power-v1' ||
    (completed
      ? !state.paused ||
        state.attempts.length !== roundStart + 2 ||
        !sale ||
        state.sale?.intentId !== sale.intentId ||
        sale.result?.outcome !== 'acknowledged' ||
        !sale.fills ||
        sale.fills.appliedCount !== sale.fills.observations.length ||
        sold?.state !== 'filled' ||
        sale.fills.appliedTotals.quantity !== attempt?.fills?.appliedTotals.quantity
      : activeIntentId
        ? state.paused ||
          state.sale?.intentId !== activeIntentId ||
          state.attempts.slice(roundStart + 1).some((item) => item.intentId !== activeIntentId || item.result !== null)
        : !state.paused || state.sale !== undefined || state.attempts.length !== roundStart + 1) ||
    !evidence ||
    !reservation ||
    attempt?.result?.outcome !== 'acknowledged' ||
    !fills ||
    fills.appliedCount !== fills.observations.length ||
    observation?.state !== 'filled' ||
    fills.appliedTotals.quantity !== observation.definition.quantity
  )
    return report('unverified');

  const { quantity, amount, commission, tax } = fills.appliedTotals;
  if (new Decimal(amount).plus(commission).plus(tax).gt(reservation.cashRemaining)) return report('unverified');
  const broker = session.readonly;
  const started = Date.now();
  const from = new Date(Date.parse(evidence.observedAt) + 9 * 3600000).toISOString().slice(0, 10);
  let before, after, sellable;
  try {
    before = buildManualOpening(await broker.getHoldings(account));
    const open = await broker.getOrders(account, { group: 'OPEN' });
    const closed = await broker.getOrders(account, { group: 'CLOSED', from, limit: 100 });
    const recent = closed.orders.filter((order) => Date.parse(order.orderedAt) >= Date.parse(evidence.observedAt));
    if (
      open.orders.length ||
      closed.hasNext ||
      !matchesBookedOrders(snapshot, recent, roundStart + (completed ? 2 : 1))
    )
      return report('unverified');
    if (!completed) sellable = await broker.getSellableQuantity(account, observation.instrument);
    after = buildManualOpening(await broker.getHoldings(account));
  } catch {
    return report('unverified');
  }
  if (!before || !after || contentHash(before) !== contentHash(after)) return report('unverified');
  if (!completed) {
    const position = after.manual.find(
      ({ instrument }) =>
        instrument.market === observation.instrument.market && instrument.symbol === observation.instrument.symbol,
    );
    if (
      !sellable ||
      !position ||
      new Decimal(sellable.quantity).lt(quantity) ||
      new Decimal(sellable.quantity).gt(position.quantity)
    )
      return report('unverified');
    // Reverse just the confirmed buy and compare the complete manual baseline, including other symbols.
    position.quantity = new Decimal(position.quantity).minus(quantity).toFixed();
  }
  const manual = after.manual.filter((item) => item.quantity !== '0');
  if (contentHash({ ...after, manual }) !== evidence.holdingsHash) return report('unverified');
  const current = await store.read(context.accountId);
  const end = Date.now();
  if (
    end < started ||
    end - started > 30_000 ||
    current.version !== snapshot.version ||
    current.stateHash !== snapshot.stateHash
  )
    return report('unverified');
  return report('matched', completed ? '0' : quantity);
}
