import assert from 'node:assert/strict';
import { currencySymbol, getFieldMeta, stateType, statusCommon, statusFieldKey } from './units';

describe('units => getFieldMeta', () => {
    it('returns unit and role for known numeric fields', () => {
        assert.deepStrictEqual(getFieldMeta('chargePower', 'number'), { role: 'value.power', unit: 'W' });
        assert.deepStrictEqual(getFieldMeta('chargedEnergy', 'number'), { role: 'value.energy', unit: 'Wh' });
        assert.deepStrictEqual(getFieldMeta('chargeTotalImport', 'number'), { role: 'value.energy', unit: 'kWh' });
        assert.deepStrictEqual(getFieldMeta('vehicleSoc', 'number'), { role: 'value.battery', unit: '%' });
    });
    it('knows the grid peak values of evcc 0.322', () => {
        for (const field of ['gridPeak', 'gridPeakBaseline', 'gridPeakTarget', 'gridExportLimit']) {
            assert.deepStrictEqual(getFieldMeta(field, 'number'), { role: 'value.power', unit: 'W' });
        }
        assert.deepStrictEqual(getFieldMeta('gridPeakDays', 'object'), { role: 'json' });
    });
    it('replaces the currency placeholder', () => {
        assert.deepStrictEqual(getFieldMeta('tariffGrid', 'number', '€'), { role: 'value', unit: '€/kWh' });
        assert.deepStrictEqual(getFieldMeta('sessionPrice', 'number', 'CHF'), { role: 'value', unit: 'CHF' });
    });
    it('uses timer for remaining durations and interval for delays', () => {
        assert.deepStrictEqual(getFieldMeta('pvRemaining', 'number'), { role: 'value.timer', unit: 's' });
        assert.deepStrictEqual(getFieldMeta('enableDelay', 'number'), { role: 'value.interval', unit: 's' });
    });
    it('uses indicator, json, text and plain value by value type', () => {
        assert.deepStrictEqual(getFieldMeta('charging', 'boolean'), { role: 'indicator' });
        assert.deepStrictEqual(getFieldMeta('chargePower', 'object'), { role: 'json' });
        assert.deepStrictEqual(getFieldMeta('vehicleName', 'string'), { role: 'text' });
        assert.deepStrictEqual(getFieldMeta('unknownField', 'number'), { role: 'value' });
    });
});

describe('units => stateType', () => {
    it('stores objects as string', () => {
        assert.strictEqual(stateType('object'), 'string');
        assert.strictEqual(stateType('number'), 'number');
        assert.strictEqual(stateType('boolean'), 'boolean');
    });
});

describe('units => currencySymbol', () => {
    it('maps known codes and falls back', () => {
        assert.strictEqual(currencySymbol('EUR'), '€');
        assert.strictEqual(currencySymbol('CHF'), 'CHF');
        assert.strictEqual(currencySymbol(undefined), '€');
    });
});

describe('units => statusCommon', () => {
    it('maps existing JSON objects to json/string and keeps known roles', () => {
        assert.deepStrictEqual(statusCommon('fatal', 'object'), { role: 'json', type: 'string' });
        assert.deepStrictEqual(statusCommon('circuitsConfig', 'json'), { role: 'json', type: 'string' });
        assert.deepStrictEqual(statusCommon('availableVersion', 'string'), { role: 'text', type: 'string' });
        assert.deepStrictEqual(statusCommon('pvRemaining', 'number'), { role: 'value.timer', type: 'number', unit: 's' });
    });
});

describe('units => period statistics (evcc >= 0.320)', () => {
    it('uses Wh and the currency for the values of last24h / last7d', () => {
        assert.deepStrictEqual(statusCommon(statusFieldKey('loadpoint.1.status.last24h.energy'), 'number', '€'), {
            role: 'value.energy',
            unit: 'Wh',
            type: 'number',
        });
        // the site value pvEnergy is kWh, inside a period statistic it is Wh
        assert.strictEqual(statusCommon(statusFieldKey('loadpoint.2.status.last7d.pvEnergy'), 'number').unit, 'Wh');
        assert.strictEqual(statusCommon(statusFieldKey('status.pvEnergy'), 'number').unit, 'kWh');
        assert.strictEqual(statusCommon(statusFieldKey('loadpoint.1.status.last24h.price'), 'number', 'CHF').unit, 'CHF');
        assert.strictEqual(
            statusCommon(statusFieldKey('loadpoint.1.status.last7d.pricePerKWh'), 'number', '€').unit,
            '€/kWh',
        );
    });
    it('keeps the plain field name outside period statistics', () => {
        assert.strictEqual(statusFieldKey('status.Grid.power'), 'power');
        assert.strictEqual(statusFieldKey('loadpoint.1.status.chargePower'), 'chargePower');
    });
});
