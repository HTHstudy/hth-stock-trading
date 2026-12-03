import type { BrokerInstrument } from '@hth/broker';

export function brokerInstrumentRestriction(
  instrument: BrokerInstrument,
): 'INSTRUMENT_RESTRICTED' | 'INSTRUMENT_UNVERIFIED' | null {
  if (instrument.status !== 'ACTIVE') return 'INSTRUMENT_RESTRICTED';
  if (instrument.id.market !== 'KR') return null;

  if (instrument.krxTradingSuspended === true || (instrument.nxtSupported && instrument.nxtTradingSuspended === true))
    return 'INSTRUMENT_RESTRICTED';
  if (
    instrument.krxTradingSuspended !== false ||
    typeof instrument.nxtSupported !== 'boolean' ||
    (instrument.nxtSupported && instrument.nxtTradingSuspended !== false)
  )
    return 'INSTRUMENT_UNVERIFIED';
  return null;
}
