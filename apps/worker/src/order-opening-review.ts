import type { BrokerOrderLookup, Holding, ReadonlyBroker } from '@hth/broker';
import type { InstrumentId } from '@hth/contracts';

type ManualPosition = { instrument: InstrumentId; quantity: string };
type OpeningBroker = Pick<ReadonlyBroker, 'listAccounts' | 'getHoldings'> & Pick<BrokerOrderLookup, 'getOrders'>;
const maxCollectionMs = 30_000;

/** In-memory candidate. The only source of initial positions is the broker's holdings read. */
export function buildManualOpening(holdings: readonly Holding[]) {
  const positions = new Map<string, ManualPosition>();
  for (const {
    instrument: { market, symbol },
    quantity,
    currency,
  } of holdings) {
    const key = `${market}:${symbol}`;
    if (
      (market !== 'KR' && market !== 'US') ||
      currency !== (market === 'KR' ? 'KRW' : 'USD') ||
      !(market === 'KR' ? /^[A-Z0-9]{6}$/ : /^[A-Z0-9.-]{1,40}$/).test(symbol) ||
      quantity.length > 30 ||
      !/^\d+(?:\.\d+)?$/.test(quantity) ||
      positions.has(key)
    )
      return null;
    const [whole, fraction] = quantity.split('.');
    const integral = whole!.replace(/^0+(?=\d)/, '');
    const fractional = fraction?.replace(/0+$/, '');
    if (market === 'KR' && fractional) return null;
    positions.set(key, {
      instrument: { market, symbol },
      quantity: fractional ? `${integral}.${fractional}` : integral,
    });
  }
  return {
    manual: [...positions.keys()]
      .sort()
      .map((key) => positions.get(key)!)
      .filter(({ quantity }) => quantity !== '0'),
    managed: [] as const,
  };
}

export async function reviewOrderOpening(broker: OpeningBroker, signal: AbortSignal, now = Date.now) {
  type Status =
    | 'manual-holdings-observed'
    | 'holdings-changed'
    | 'holdings-unverified'
    | 'open-orders-present'
    | 'open-orders-unverified'
    | 'collection-stale';
  const report = (status: Status) => ({
    status,
    cashReconciled: false as const,
    openingRecorded: false as const,
    executionEnabled: false as const,
    canResume: false as const,
  });
  let last = now();
  const start = last;
  let validClock = Number.isFinite(start);
  async function read<T>(operation: () => Promise<T>) {
    signal.throwIfAborted();
    const result = await operation();
    signal.throwIfAborted();
    const at = now();
    validClock &&= Number.isFinite(at) && at >= last && at - start <= maxCollectionMs;
    last = at;
    return result;
  }
  const accounts = await read(() => broker.listAccounts());
  const account = accounts[0];
  if (accounts.length !== 1 || account?.type !== 'BROKERAGE') throw new Error('ACCOUNT_SELECTION_REQUIRED');
  const before = buildManualOpening(await read(() => broker.getHoldings(account)));
  const open = await read(() => broker.getOrders(account, { group: 'OPEN' }));
  const after = buildManualOpening(await read(() => broker.getHoldings(account)));
  if (!validClock) return report('collection-stale');
  if (open.requestedGroup !== 'OPEN' || open.hasNext || open.nextCursor !== null)
    return report('open-orders-unverified');
  if (open.orders.length) return report('open-orders-present');
  if (!before || !after) return report('holdings-unverified');
  if (JSON.stringify(before) !== JSON.stringify(after)) return report('holdings-changed');
  return report('manual-holdings-observed');
}
