import { expect, it, vi } from 'vitest';
import { createTossOrderMockSession } from '@hth/broker/testing';
import { inspectReadonlyOrderInputs } from './order-readonly-check.js';

const target = { market: 'KR', symbol: '005930' } as const;
const timestamp = '2026-12-04T04:30:00.000Z';
const time = () => Date.parse(timestamp);
const regularMarket = { startTime: '2026-12-04T00:00:00Z', endTime: '2026-12-04T06:30:00Z' };
const json = (result: unknown) => new Response(JSON.stringify({ result }), { status: 200 });

function fixture(failFunds = false, count = 1, sellableQuantity = '0', heldQuantities: string[] = []) {
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    const parsed = new URL(url);
    expect(parsed.origin).toBe('https://toss-writer.invalid');
    if (parsed.pathname === '/oauth2/token')
      return new Response(
        JSON.stringify({ access_token: 'private-fixture-token', token_type: 'Bearer', expires_in: 3600 }),
      );
    expect(init.method).toBe('GET');
    switch (parsed.pathname) {
      case '/api/v1/accounts':
        return json(Array.from({ length: count }, (_, i) => ({ accountSeq: 864200 + i, accountType: 'BROKERAGE' })));
      case '/api/v1/buying-power':
        return failFunds ? new Response('{}', { status: 403 }) : json({ currency: 'KRW', cashBuyingPower: '8123456' });
      case '/api/v1/sellable-quantity':
        return json({ sellableQuantity });
      case '/api/v1/holdings':
        return json({
          items: heldQuantities.map((quantity) => ({
            symbol: target.symbol,
            name: 'private-fixture-name',
            marketCountry: 'KR',
            currency: 'KRW',
            quantity,
            averagePurchasePrice: '71500',
            lastPrice: '98123',
          })),
        });
      case '/api/v1/orders':
        expect(parsed.searchParams.get('status')).toBe('OPEN');
        return json({ orders: [], nextCursor: null, hasNext: false });
      case '/api/v1/market-calendar/KR':
        return json({
          today: { date: '2026-12-04', integrated: { preMarket: null, regularMarket, afterMarket: null } },
          previousBusinessDay: { date: '2026-12-03', integrated: null },
          nextBusinessDay: { date: '2026-12-07', integrated: null },
        });
      case '/api/v1/prices':
        return json([{ symbol: target.symbol, currency: 'KRW', lastPrice: '98123', timestamp }]);
      case '/api/v1/stocks':
        return json([
          {
            symbol: target.symbol,
            name: 'fixture',
            market: 'KOSPI',
            status: 'ACTIVE',
            currency: 'KRW',
            koreanMarketDetail: { krxTradingSuspended: false, nxtSupported: false, nxtTradingSuspended: null },
          },
        ]);
      default:
        throw new Error('UNEXPECTED_FIXTURE_REQUEST');
    }
  });
  return {
    fetcher,
    broker: createTossOrderMockSession({ clientId: 'fake', clientSecret: 'fake', fetch: fetcher }).readonly,
  };
}

it('uses read-only market and account routes, reporting categories without private values', async () => {
  const f = fixture();
  const result = await inspectReadonlyOrderInputs(f.broker, [target], new AbortController().signal, time);
  expect(result).toEqual({
    rows: [
      {
        instrument: target,
        currency: 'KRW',
        quoteStatus: 'fresh',
        buyingPower: 'positive',
        sellableQuantity: 'zero',
        openOrders: 'none-observed',
        blockers: [],
      },
    ],
    executionEnabled: false,
    canResume: false,
  });
  expect(JSON.stringify(result)).not.toMatch(/864200|8123456|98123|private-fixture-token/);
});

it('reports unavailable account evidence separately from market evidence', async () => {
  const f = fixture(true);
  const result = await inspectReadonlyOrderInputs(f.broker, [target], new AbortController().signal, time);
  expect(result.rows[0]).toMatchObject({
    quoteStatus: 'fresh',
    buyingPower: 'unverified',
    sellableQuantity: 'unverified',
    openOrders: 'unknown',
    blockers: ['ACCOUNT_READ_FAILED', 'ACCOUNT_DATA_UNVERIFIED'],
  });
});

it('never guesses which account to use', async () => {
  const f = fixture(false, 2);
  await expect(inspectReadonlyOrderInputs(f.broker, [target], new AbortController().signal, time)).rejects.toThrow(
    'ACCOUNT_SELECTION_REQUIRED',
  );
  expect(f.fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/oauth2/token', '/api/v1/accounts']);
});

it('puts a stale quote in the blocker list even when the other reads pass', async () => {
  const f = fixture();
  const result = await inspectReadonlyOrderInputs(
    f.broker,
    [target],
    new AbortController().signal,
    () => time() + 30_001,
  );
  expect(result.rows[0]).toMatchObject({ quoteStatus: 'stale-or-invalid', blockers: ['QUOTE_STALE_OR_INVALID'] });
});

const sample = { side: 'BUY', quantity: '1', limitPrice: '70000', maxOrderAmount: '70100' } as const;

it('compares the full cash budget rather than reporting positive buying power as sufficient', async () => {
  const f = fixture();
  const result = await inspectReadonlyOrderInputs(f.broker, [target], new AbortController().signal, time, {
    ...sample,
    limitPrice: '8123456',
    maxOrderAmount: '8123457',
  });
  expect(result.rows[0]).toMatchObject({
    buyingPower: 'positive',
    scenario: { resourceComparison: 'insufficient' },
    blockers: ['BUYING_POWER_INSUFFICIENT'],
  });
  expect(f.fetcher.mock.calls.map(([url]) => new URL(url).pathname)).not.toContain('/api/v1/holdings');
});

it('rejects the sell by quantity and separately reports that the order exceeds the cap', async () => {
  const f = fixture();
  const result = await inspectReadonlyOrderInputs(f.broker, [target], new AbortController().signal, time, {
    ...sample,
    side: 'SELL',
    maxOrderAmount: '69999',
  });
  expect(result.rows[0]).toMatchObject({
    scenario: {
      resourceComparison: 'insufficient',
      holdingComparison: 'insufficient',
      strategyOwnership: 'unverified',
    },
    blockers: [
      'ORDER_LIMIT_EXCEEDED',
      'SELLABLE_QUANTITY_INSUFFICIENT',
      'BROKER_HOLDINGS_INSUFFICIENT',
      'STRATEGY_OWNERSHIP_UNVERIFIED',
    ],
  });
});

it.each([
  { holdings: ['93'], status: 'sufficient', blockers: [] },
  { holdings: [], status: 'inconsistent', blockers: ['BROKER_HOLDINGS_INCONSISTENT'] },
  { holdings: ['93', '93'], status: 'unverified', blockers: ['BROKER_HOLDINGS_UNVERIFIED'] },
])('keeps strategy ownership unverified for $status broker holdings', async ({ holdings, status, blockers }) => {
  const f = fixture(false, 1, '81', holdings);
  const result = await inspectReadonlyOrderInputs(f.broker, [target], new AbortController().signal, time, {
    ...sample,
    side: 'SELL',
  });
  expect(result.rows[0]).toMatchObject({
    scenario: { resourceComparison: 'sufficient', holdingComparison: status, strategyOwnership: 'unverified' },
    blockers: [...blockers, 'STRATEGY_OWNERSHIP_UNVERIFIED'],
  });
  expect(result).toMatchObject({ executionEnabled: false, canResume: false });
  expect(JSON.stringify(result)).not.toMatch(/private-fixture-name|71500|"93"|"81"/);
});

it('rejects an invalid hypothetical quantity before querying the account', async () => {
  const f = fixture();
  await expect(
    inspectReadonlyOrderInputs(f.broker, [target], new AbortController().signal, time, {
      ...sample,
      quantity: '0.5',
    }),
  ).rejects.toThrow('ORDER_READONLY_SCENARIO_INVALID');
  expect(f.fetcher).not.toHaveBeenCalled();
});
