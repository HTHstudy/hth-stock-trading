import { Decimal } from 'decimal.js';
import { movingAverageCross, prepareStrategyData } from '@hth/trading';
import type { StrategyDataInput } from '@hth/trading';
import { contentHash } from '@hth/database';

export function mockStrategySignal(frame: StrategyDataInput, ownedQuantity: string) {
  const prepared = prepareStrategyData(frame);
  const candles = prepared.candles.slice(-21);
  const last = candles.at(-1);
  if (
    !prepared.ready ||
    !last ||
    last.interval !== '1m' ||
    candles.length !== 21 ||
    candles.some((c, i) => Date.parse(c.timestamp) !== Date.parse(last.timestamp) - (20 - i) * 60_000)
  )
    return { action: 'BLOCKED' as const };
  const signal = movingAverageCross.evaluate(
    {
      instrument: frame.instrument,
      evaluatedAt: frame.asOf,
      closedCandles: candles,
      ownedQuantity,
    },
    { fastPeriod: 5, slowPeriod: 20 },
  );
  return { ...signal, bar: last.timestamp };
}

export function mockSignalId(accountId: string, strategyId: string, bar: string) {
  const hash = contentHash({ accountId, strategyId, bar: Date.parse(bar) });
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    '5' + hash.slice(13, 16),
    '8' + hash.slice(17, 20),
    hash.slice(20, 32),
  ].join('-');
}

const Money = Decimal.clone({ precision: 100 });

export function sizeMockBuy(price: string, cash: string, limit: string, feeBuffer: string) {
  const budget = Money.min(cash, limit);
  const quantity = budget.minus(feeBuffer).divToInt(price);
  if (quantity.lt(1)) return null;
  return { quantity: quantity.toFixed(), cashBudget: quantity.times(price).plus(feeBuffer).toFixed() };
}
