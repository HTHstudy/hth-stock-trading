import { expect, it, vi } from 'vitest';
import { createTossOrderMockSession } from '@hth/broker/testing';
import { buildManualOpening, reviewOrderOpening } from './order-opening-review.js';

const domestic = {
  symbol: '005930',
  name: 'private-fixture-name',
  marketCountry: 'KR',
  currency: 'KRW',
  quantity: '23',
  averagePurchasePrice: '54321',
  lastPrice: '56789',
} as const;
const overseas = { ...domestic, symbol: 'AAPL', marketCountry: 'US', currency: 'USD', quantity: '1.125' } as const;
const json = (result: unknown) => new Response(JSON.stringify({ result }));

function fixture(snapshots: ReadonlyArray<readonly (typeof domestic | typeof overseas)[]>, orders: unknown[] = []) {
  let next = 0;
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    const parsed = new URL(url);
    expect(parsed.origin).toBe('https://toss-writer.invalid');
    if (parsed.pathname === '/oauth2/token') {
      return new Response(
        JSON.stringify({ access_token: 'private-fixture-token', token_type: 'Bearer', expires_in: 3600 }),
      );
    }
    expect(init.method).toBe('GET');
    switch (parsed.pathname) {
      case '/api/v1/accounts':
        return json([{ accountSeq: 864200, accountType: 'BROKERAGE' }]);
      case '/api/v1/holdings':
        return json({ items: snapshots[next++] });
      case '/api/v1/orders':
        expect(parsed.searchParams.get('status')).toBe('OPEN');
        return json({ orders, hasNext: false, nextCursor: null });
      default:
        throw new Error('UNEXPECTED_FIXTURE_REQUEST');
    }
  });
  return {
    fetcher,
    broker: createTossOrderMockSession({ clientId: 'fake', clientSecret: 'fake', fetch: fetcher }).readonly,
  };
}

it('places existing domestic and fractional US holdings entirely in the manual bucket', () => {
  const candidate = buildManualOpening(
    [overseas, domestic].map(({ marketCountry, symbol, ...row }) => ({
      ...row,
      instrument: { market: marketCountry, symbol },
    })),
  );
  expect(candidate).toEqual({
    manual: [
      { instrument: { market: 'KR', symbol: '005930' }, quantity: '23' },
      { instrument: { market: 'US', symbol: 'AAPL' }, quantity: '1.125' },
    ],
    managed: [],
  });
});

it('checks the whole holdings list twice and reports no private values or authority', async () => {
  const f = fixture([
    [domestic, overseas],
    [overseas, domestic],
  ]);
  const report = await reviewOrderOpening(f.broker, new AbortController().signal);
  expect(report).toEqual({
    status: 'manual-holdings-observed',
    cashReconciled: false,
    openingRecorded: false,
    executionEnabled: false,
    canResume: false,
  });
  expect(f.fetcher.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    '/oauth2/token',
    '/api/v1/accounts',
    '/api/v1/holdings',
    '/api/v1/orders',
    '/api/v1/holdings',
  ]);
});

it('rejects an opening with duplicate holdings', async () => {
  const f = fixture([[domestic, domestic], [domestic]]);
  expect((await reviewOrderOpening(f.broker, new AbortController().signal)).status).toBe('holdings-unverified');
});

it('reports a holding that appears between the two snapshots', async () => {
  const f = fixture([[domestic], [domestic, overseas]]);
  expect((await reviewOrderOpening(f.broker, new AbortController().signal)).status).toBe('holdings-changed');
});

it('blocks an opening with an observed open order', async () => {
  const f = fixture(
    [[domestic], [domestic]],
    [
      {
        orderId: 'private-fixture-order',
        symbol: domestic.symbol,
        side: 'SELL',
        orderType: 'LIMIT',
        timeInForce: 'DAY',
        status: 'PENDING',
        price: '70000',
        quantity: '1',
        currency: 'KRW',
        orderedAt: '2026-12-07T00:30:00Z',
        execution: {
          filledQuantity: '0',
          averageFilledPrice: null,
          filledAmount: null,
          commission: null,
          tax: null,
          filledAt: null,
          settlementDate: null,
        },
      },
    ],
  );
  expect((await reviewOrderOpening(f.broker, new AbortController().signal)).status).toBe('open-orders-present');
});

it.each([31_001, -1])('rejects stale or reversed collection timing (%i ms)', async (last) => {
  const f = fixture([[domestic], [domestic]]);
  const now = vi
    .fn(() => last)
    .mockReturnValueOnce(0)
    .mockReturnValueOnce(0);
  expect((await reviewOrderOpening(f.broker, new AbortController().signal, now)).status).toBe('collection-stale');
});
