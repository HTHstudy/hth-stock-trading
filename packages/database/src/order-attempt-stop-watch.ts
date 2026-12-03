import pg from 'pg';
import { contentHash } from './content-hash.js';

export function orderAttemptStopChannel(accountId: string) {
  return `hth_order_stop_${contentHash(accountId).slice(0, 40)}`;
}

export async function withOrderAttemptStopWatch<T>(
  connectionString: string,
  accountId: string,
  operation: (watch: {
    signal: AbortSignal;
    checkConnection: (expected: { version: number; stateHash: string }) => Promise<void>;
  }) => Promise<T>,
) {
  const client = new pg.Client({
    connectionString,
    application_name: 'hth-order-stop-watch',
    connectionTimeoutMillis: 1000,
    query_timeout: 1000,
  });
  const controller = new AbortController();
  const channel = orderAttemptStopChannel(accountId);
  const abort = () => controller.abort();
  client.on('error', abort);
  client.on('end', abort);
  client.on('notification', (notification) => {
    if (notification.channel === channel) abort();
  });

  const unavailable = () => new Error('ORDER_ATTEMPT_STOP_WATCH_UNAVAILABLE');
  const checkConnection = async (expected: { version: number; stateHash: string }) => {
    if (controller.signal.aborted) throw unavailable();
    try {
      const result = await client.query<{ version: number; head_hash: string }>(
        'SELECT version, head_hash FROM order_attempt_accounts WHERE account_id = $1',
        [accountId],
      );
      const row = result.rows[0];
      if (row?.version !== expected.version || row.head_hash !== expected.stateHash) abort();
    } catch {
      abort();
    }
    if (controller.signal.aborted) throw unavailable();
  };

  try {
    try {
      await client.connect();
      const actual = await client.query<{ db: string; role: string }>(
        'SELECT current_database() AS db, current_user AS role',
      );
      if (actual.rows[0]?.db !== 'hth_readonly_test' || actual.rows[0]?.role !== 'hth_test') throw unavailable();
      // Channel is generated from a fixed prefix and hex characters.
      await client.query(`LISTEN ${channel}`);
      if (controller.signal.aborted) throw unavailable();
    } catch {
      throw unavailable();
    }
    return await operation({ signal: controller.signal, checkConnection });
  } finally {
    abort();
    await client.end().catch(() => {
      throw unavailable();
    });
  }
}
