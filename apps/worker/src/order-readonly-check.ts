import { Decimal } from 'decimal.js';
import { z } from 'zod';
import { durableOrderRequestSchema } from '@hth/contracts';
import type { BrokerOrderLookup, BrokerSellableQuantityLookup, ReadonlyBroker } from '@hth/broker';
import type { InstrumentId } from '@hth/contracts';
import { collectOrderMarketEvidence, orderQuoteIsFresh } from './order-attempt-preflight.js';

type ReadonlyOrderBroker = Pick<
  ReadonlyBroker,
  'listAccounts' | 'getBuyingPower' | 'getHoldings' | 'getMarketCalendar' | 'getQuotes' | 'getInstruments'
> &
  Pick<BrokerOrderLookup, 'getOrders'> &
  BrokerSellableQuantityLookup;
const maxAgeMs = 30_000;

const Money = Decimal.clone({ precision: 100 });
type Scenario = { side: 'BUY' | 'SELL'; quantity: string; limitPrice: string; maxOrderAmount: string };
const scenarioSchema = z.strictObject({
  side: z.enum(['BUY', 'SELL']),
  quantity: z.string(),
  limitPrice: z.string(),
  maxOrderAmount: z
    .string()
    .regex(/^(?:0|[1-9]\d*)(?:\.\d+)?$/)
    .max(30)
    .refine((value) => /[1-9]/.test(value)),
});

export function parseReadonlyOrderScenario(target: InstrumentId, input: unknown): Scenario {
  const parsed = scenarioSchema.safeParse(input);
  if (
    !parsed.success ||
    !durableOrderRequestSchema.safeParse({
      instrument: target,
      profile: 'limit-day-integer-v1',
      clientOrderId: '00000000-0000-4000-8000-000000000001',
      side: parsed.data.side,
      quantity: parsed.data.quantity,
      limitPrice: parsed.data.limitPrice,
    }).success
  )
    throw new Error('ORDER_READONLY_SCENARIO_INVALID');
  return parsed.data;
}

function availability(value: string) {
  if (!/^\d+(?:\.\d+)?$/.test(value) || value.length > 30) return 'unverified';
  return /[1-9]/.test(value) ? 'positive' : 'zero';
}

/** Reports broker-side observations without granting authority over any holding. */
export async function inspectReadonlyOrderInputs(
  broker: ReadonlyOrderBroker,
  targets: readonly InstrumentId[],
  signal: AbortSignal,
  now = Date.now,
  scenarioInput?: unknown,
) {
  const target = targets[0];
  if (scenarioInput !== undefined && (targets.length !== 1 || !target))
    throw new Error('ORDER_READONLY_SCENARIO_INVALID');
  const scenario = scenarioInput === undefined ? null : parseReadonlyOrderScenario(target!, scenarioInput);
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
    let fundsAmount: string | null = null;
    let sellableAmount: string | null = null;
    let heldAmount: string | null = null;
    let openOrders: 'unknown' | 'none-observed' | 'present' = 'unknown';
    try {
      const funds = await read(() => broker.getBuyingPower(account, currency));
      if (funds.currency === currency) {
        buyingPower = availability(funds.amount);
        if (buyingPower !== 'unverified') fundsAmount = funds.amount;
      }
      const sellable = await read(() => broker.getSellableQuantity(account, target));
      if (sellable.instrument.market === target.market && sellable.instrument.symbol === target.symbol) {
        sellableQuantity = availability(sellable.quantity);
        if (sellableQuantity !== 'unverified') sellableAmount = sellable.quantity;
      }
      const orders = await read(() => broker.getOrders(account, { group: 'OPEN' }));
      if (orders.requestedGroup === 'OPEN' && !orders.hasNext && orders.nextCursor === null)
        openOrders = orders.orders.length > 0 ? 'present' : 'none-observed';
      if (scenario?.side === 'SELL') {
        const holdings = await read(() => broker.getHoldings(account));
        const matches = holdings.filter(
          ({ instrument }) => instrument.market === target.market && instrument.symbol === target.symbol,
        );
        const holding = matches[0];
        if (matches.length === 0) heldAmount = '0';
        else if (
          matches.length === 1 &&
          holding?.currency === currency &&
          availability(holding.quantity) !== 'unverified'
        )
          heldAmount = holding.quantity;
      }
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
    const sizingBlockers: string[] = [];
    let comparison: 'sufficient' | 'insufficient' | 'unverified' = 'unverified';
    let holdingComparison: 'sufficient' | 'insufficient' | 'inconsistent' | 'unverified' = 'unverified';
    if (scenario) {
      if (new Money(scenario.quantity).mul(scenario.limitPrice).gt(scenario.maxOrderAmount))
        sizingBlockers.push('ORDER_LIMIT_EXCEEDED');
      const required = scenario.side === 'BUY' ? scenario.maxOrderAmount : scenario.quantity;
      const available = scenario.side === 'BUY' ? fundsAmount : sellableAmount;
      if (available !== null && !accountBlockers.includes('ACCOUNT_DATA_STALE')) {
        comparison = new Money(available).gte(required) ? 'sufficient' : 'insufficient';
      }
      if (comparison === 'unverified') sizingBlockers.push('ORDER_RESOURCE_UNVERIFIED');
      else if (comparison === 'insufficient')
        sizingBlockers.push(scenario.side === 'BUY' ? 'BUYING_POWER_INSUFFICIENT' : 'SELLABLE_QUANTITY_INSUFFICIENT');
      if (scenario.side === 'SELL') {
        if (heldAmount !== null && sellableAmount !== null && !accountBlockers.includes('ACCOUNT_DATA_STALE')) {
          const held = new Money(heldAmount);
          if (held.lt(sellableAmount)) holdingComparison = 'inconsistent';
          else holdingComparison = held.gte(scenario.quantity) ? 'sufficient' : 'insufficient';
        }
        if (holdingComparison === 'unverified') sizingBlockers.push('BROKER_HOLDINGS_UNVERIFIED');
        else if (holdingComparison === 'inconsistent') sizingBlockers.push('BROKER_HOLDINGS_INCONSISTENT');
        else if (holdingComparison === 'insufficient') sizingBlockers.push('BROKER_HOLDINGS_INSUFFICIENT');
        sizingBlockers.push('STRATEGY_OWNERSHIP_UNVERIFIED');
      }
    }
    rows.push({
      instrument: target,
      currency,
      quoteStatus,
      buyingPower,
      sellableQuantity,
      openOrders,
      ...(scenario
        ? {
            scenario: {
              ...scenario,
              resourceComparison: comparison,
              ...(scenario.side === 'SELL' ? { holdingComparison, strategyOwnership: 'unverified' as const } : {}),
            },
          }
        : {}),
      blockers: [...marketBlockers, ...quoteBlockers, ...accountBlockers, ...sizingBlockers],
    });
  }
  return { rows, executionEnabled: false as const, canResume: false as const };
}
