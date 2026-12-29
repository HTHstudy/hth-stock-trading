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
  const report = (status: 'unverified' | 'matched', quantity: string | null = null) => ({
    status,
    quantity,
    executionEnabled: false as const,
    canResume: false as const,
  });
  const snapshot = await store.read(accountId);
  const { state, context } = snapshot;
  const attempt = state.attempts[0];
  const opening = snapshot.journal.findLast(({ data }) => data.kind === 'open')?.data;
  const evidence = opening?.kind === 'open' && opening.buyingPower;
  const fills = attempt?.fills;
  const observation = fills?.observations.at(-1)?.observation;
  const reservation = state.buyingPowerReservation;
  if (
    session.mode !== 'mock' ||
    session.executionEnabled !== false ||
    context.source !== 'mock-buying-power-v1' ||
    !state.paused ||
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
      recent.length !== 1 ||
      contentHash(toOrderObservation(recent[0]!, { scope: context.scopeHash, observedAt: observation.observedAt })) !==
        contentHash(observation)
    )
      return report('unverified');
    sellable = await broker.getSellableQuantity(account, observation.instrument);
    after = buildManualOpening(await broker.getHoldings(account));
  } catch {
    return report('unverified');
  }
  if (!before || !after || contentHash(before) !== contentHash(after)) return report('unverified');
  const position = after.manual.find(
    ({ instrument }) =>
      instrument.market === observation.instrument.market && instrument.symbol === observation.instrument.symbol,
  );
  if (!position || new Decimal(sellable.quantity).lt(quantity) || new Decimal(sellable.quantity).gt(position.quantity))
    return report('unverified');
  // Reverse just the confirmed buy and compare the complete manual baseline, including other symbols.
  position.quantity = new Decimal(position.quantity).minus(quantity).toFixed();
  const manual = after.manual.filter((item) => item.quantity !== '0');
  if (contentHash({ ...after, manual }) !== evidence.holdingsHash) return report('unverified');
  const current = await store.read(accountId);
  const end = Date.now();
  if (
    end < started ||
    end - started > 30_000 ||
    current.version !== snapshot.version ||
    current.stateHash !== snapshot.stateHash
  )
    return report('unverified');
  return report('matched', quantity);
}
