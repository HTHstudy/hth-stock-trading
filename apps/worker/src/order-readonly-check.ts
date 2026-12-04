import type { BrokerOrderLookup, BrokerSellableQuantityLookup, ReadonlyBroker } from '@hth/broker';
import type { InstrumentId } from '@hth/contracts';
import { collectOrderMarketEvidence, orderQuoteIsFresh } from './order-attempt-preflight.js';

type ReadonlyOrderBroker = Pick<
  ReadonlyBroker,
  'listAccounts' | 'getBuyingPower' | 'getMarketCalendar' | 'getQuotes' | 'getInstruments'
> &
  Pick<BrokerOrderLookup, 'getOrders'> &
  BrokerSellableQuantityLookup;
const maxAgeMs = 30_000;

function availability(value: string) {
  if (!/^\d+(?:\.\d+)?$/.test(value) || value.length > 30) return 'unverified';
  return /[1-9]/.test(value) ? 'positive' : 'zero';
}

/** Reports broker-side observations, with no order or local ledger access. */
export async function inspectReadonlyOrderInputs(
  broker: ReadonlyOrderBroker,
  targets: readonly InstrumentId[],
  signal: AbortSignal,
  now = Date.now,
) {
  type AccountBlocker =
    'ACCOUNT_READ_FAILED' | 'ACCOUNT_DATA_STALE' | 'OPEN_ORDERS_PRESENT' | 'ACCOUNT_DATA_UNVERIFIED';
  async function read<T>(operation: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    const result = await operation();
    signal.throwIfAborted();
    return result;
  }
  const accounts = await read(() => broker.listAccounts());
  const account = accounts[0];
  if (accounts.length !== 1 || !account || account.type !== 'BROKERAGE') throw new Error('ACCOUNT_SELECTION_REQUIRED');

  const rows = [];
  for (const target of targets) {
    const currency = target.market === 'KR' ? 'KRW' : 'USD';
    const accountStart = now();
    const accountBlockers: AccountBlocker[] = [];
    let buyingPower: ReturnType<typeof availability> = 'unverified';
    let sellableQuantity: ReturnType<typeof availability> = 'unverified';
    let openOrders: 'unknown' | 'none-observed' | 'present' = 'unknown';
    try {
      const funds = await read(() => broker.getBuyingPower(account, currency));
      if (funds.currency === currency) buyingPower = availability(funds.amount);
      const sellable = await read(() => broker.getSellableQuantity(account, target));
      if (sellable.instrument.market === target.market && sellable.instrument.symbol === target.symbol)
        sellableQuantity = availability(sellable.quantity);
      const orders = await read(() => broker.getOrders(account, { group: 'OPEN' }));
      if (orders.requestedGroup === 'OPEN' && !orders.hasNext && orders.nextCursor === null)
        openOrders = orders.orders.length > 0 ? 'present' : 'none-observed';
    } catch {
      signal.throwIfAborted();
      accountBlockers.push('ACCOUNT_READ_FAILED');
    }
    const accountFinished = now();

    const market = await collectOrderMarketEvidence(
      {
        getMarketCalendar: (...args) => read(() => broker.getMarketCalendar(...args)),
        getQuotes: (...args) => read(() => broker.getQuotes(...args)),
        getInstruments: (...args) => read(() => broker.getInstruments(...args)),
      },
      target,
      maxAgeMs,
      now,
    );
    signal.throwIfAborted();
    const at = now();
    const marketBlockers = market.blockersAt(at);
    const quoteStatus = !market.quote
      ? 'missing'
      : orderQuoteIsFresh(market.quote, at, maxAgeMs)
        ? 'fresh'
        : 'stale-or-invalid';
    if (openOrders === 'present') accountBlockers.push('OPEN_ORDERS_PRESENT');
    if (buyingPower === 'unverified' || sellableQuantity === 'unverified' || openOrders === 'unknown')
      accountBlockers.push('ACCOUNT_DATA_UNVERIFIED');
    if (accountFinished < accountStart || at < accountFinished || at - accountStart > maxAgeMs)
      accountBlockers.push('ACCOUNT_DATA_STALE');

    const quoteBlockers =
      quoteStatus === 'missing'
        ? ['QUOTE_MISSING']
        : quoteStatus === 'stale-or-invalid'
          ? ['QUOTE_STALE_OR_INVALID']
          : [];
    rows.push({
      instrument: target,
      currency,
      quoteStatus,
      buyingPower,
      sellableQuantity,
      openOrders,
      blockers: [...marketBlockers, ...quoteBlockers, ...accountBlockers],
    });
  }
  return { rows, executionEnabled: false as const, canResume: false as const };
}
