import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { BrokerError } from '@hth/broker';
import { createTossReadonlyBroker } from '@hth/broker/toss';
import { paperModeSchema } from '@hth/contracts';
import { createDatabase } from '@hth/database';
import { inspectReadonlyOrderInputs } from './order-readonly-check.js';
import { parseReadonlyConnectionConfig, parseReadonlySymbols } from './readonly-config.js';

const service = 'order-readonly-check';
async function main() {
  if (!paperModeSchema.safeParse(process.env.TRADING_MODE).success) throw new Error('TRADING_MODE_INVALID');
  const { values, tokens } = parseArgs({
    options: { check: { type: 'boolean' }, symbols: { type: 'string' } },
    strict: true,
    allowPositionals: false,
    tokens: true,
  });
  if (!tokens.length) {
    console.info(JSON.stringify({ service, state: 'preview', executionEnabled: false }));
    return;
  }
  if (tokens.length !== 2 || !values.check || !values.symbols) throw new Error('INVALID_OPTIONS');
  const targets = parseReadonlySymbols(values.symbols);
  if (targets.length > 2 || new Set(targets.map(({ market }) => market)).size !== targets.length)
    throw new Error('INVALID_OPTIONS');

  const config = parseReadonlyConnectionConfig(process.env);
  const database = createDatabase(config.DATABASE_URL);
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  const timeout = setTimeout(stop, 45_000);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const key = createHash('sha256').update(config.TOSS_CLIENT_ID).digest().readInt32BE(0);
    const summary = await database.withBrokerLease(key, async (leaseSignal) => {
      const lifetime = new AbortController();
      const signal = AbortSignal.any([lifetime.signal, leaseSignal, shutdown.signal]);
      try {
        signal.throwIfAborted();
        const broker = createTossReadonlyBroker({
          clientId: config.TOSS_CLIENT_ID,
          clientSecret: config.TOSS_CLIENT_SECRET,
          signal,
        });
        return await inspectReadonlyOrderInputs(broker, targets, signal);
      } finally {
        lifetime.abort();
      }
    });
    shutdown.signal.throwIfAborted();
    console.info(JSON.stringify({ service, state: 'observed', checkedAt: new Date().toISOString(), ...summary }));
  } finally {
    shutdown.abort();
    clearTimeout(timeout);
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    await database.close();
  }
}

main().catch((error: unknown) => {
  const known = [
    'TRADING_MODE_INVALID',
    'INVALID_OPTIONS',
    'READONLY_SYMBOLS_INVALID',
    'READONLY_CONFIGURATION_INVALID',
    'ACCOUNT_SELECTION_REQUIRED',
    'BROKER_LEASE_BUSY',
    'BROKER_LEASE_LOST',
  ];
  const code =
    error instanceof BrokerError
      ? error.code
      : error instanceof Error && known.includes(error.message)
        ? error.message
        : 'ORDER_READONLY_CHECK_FAILED';
  console.error(JSON.stringify({ service, code, executionEnabled: false }));
  process.exitCode = 1;
});
