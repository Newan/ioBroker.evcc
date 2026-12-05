import assert from 'node:assert/strict';
import { evccModeNames, externalModeFromResponse, toBatteryModeRequest } from './batteryMode';

describe('batteryMode', () => {
    it('accepts the evcc modes and off', () => {
        for (const v of ['off', 'normal', 'holddischarge', 'charge', 'holdcharge', 'discharge']) {
            assert.strictEqual(toBatteryModeRequest(v), v);
        }
        for (const v of ['', 'unknown', 'HOLD', 1, null]) {
            assert.strictEqual(toBatteryModeRequest(v), null, String(v));
        }
    });
    it('maps the old name hold (evcc < 0.320) to holddischarge', () => {
        assert.strictEqual(toBatteryModeRequest('hold'), 'holddischarge');
    });
    it('tries the name of the running evcc version first', () => {
        assert.deepStrictEqual(evccModeNames('holddischarge'), ['holddischarge', 'hold']);
        assert.deepStrictEqual(evccModeNames('holddischarge', true), ['hold', 'holddischarge']);
        assert.deepStrictEqual(evccModeNames('charge', true), ['charge']);
    });
    it('reads the numeric enum value evcc answers with', () => {
        assert.strictEqual(externalModeFromResponse(1), 'normal');
        assert.strictEqual(externalModeFromResponse(2), 'holddischarge');
        assert.strictEqual(externalModeFromResponse(5), 'discharge');
        assert.strictEqual(externalModeFromResponse(0), '');
        assert.strictEqual(externalModeFromResponse(9), '');
    });
    it('reads the external mode from plain and wrapped responses', () => {
        assert.strictEqual(externalModeFromResponse('hold'), 'holddischarge');
        assert.strictEqual(externalModeFromResponse({ result: 'charge' }), 'charge');
        assert.strictEqual(externalModeFromResponse('unknown'), '');
        assert.strictEqual(externalModeFromResponse(null), '');
    });
});
