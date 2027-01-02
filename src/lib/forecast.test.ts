import assert from 'node:assert/strict';
import { isObsoleteForecast, unifyForecast } from './forecast';

describe('lib/forecast => unifyForecast', () => {
    const series = [
        [1798758000, 0],
        [1798758900, 120],
    ];
    const grid = [[1798758000, 1798758900, 0.3]];

    it('leaves the forecast of older evcc versions unchanged', () => {
        const forecast = { grid, solar: { scale: 1, today: { energy: 5, complete: true }, timeseries: series } };
        assert.equal(unifyForecast(forecast), forecast);
    });

    it('converts the structure of evcc 0.322', () => {
        const days = [
            { ts: 1, energy: 10, complete: true },
            { ts: 2, energy: 20, complete: true },
            { ts: 3, energy: 30, complete: true },
            { ts: 4, energy: 40, complete: false },
        ];
        assert.deepEqual(unifyForecast({ grid, solar: series, solarDetails: { scale: 1.1, days } }), {
            grid,
            solar: {
                scale: 1.1,
                today: { energy: 10, complete: true },
                tomorrow: { energy: 20, complete: true },
                dayAfterTomorrow: { energy: 30, complete: true },
                days,
                timeseries: series,
            },
        });
    });

    it('reports days the forecast does not reach as incomplete', () => {
        const solarDetails = { scale: 1, days: [{ ts: 1, energy: 10, complete: true }] };
        const { solar } = unifyForecast({ solar: series, solarDetails });
        assert.deepEqual(solar.tomorrow, { energy: 0, complete: false });
        assert.deepEqual(solar.dayAfterTomorrow, { energy: 0, complete: false });
    });

    it('does not invent days while only the time series is known', () => {
        assert.deepEqual(unifyForecast({ solar: series }), { solar: { timeseries: series } });
    });

    it('leaves out an empty solar forecast', () => {
        assert.deepEqual(unifyForecast({ grid, solar: null, solarDetails: null }), { grid });
        assert.deepEqual(unifyForecast({ grid }), { grid });
    });
});

describe('lib/forecast => isObsoleteForecast', () => {
    it('finds only the objects created from the new structure', () => {
        for (const id of ['status.Forecast.Solar.0', 'status.Forecast.SolarDetails', 'status.Forecast.SolarDetails.days']) {
            assert.equal(isObsoleteForecast(id), true, id);
        }
        for (const id of ['status.Forecast.Solar', 'status.Forecast.Solar.today', 'status.Forecast.Grid.0', 'status.solar']) {
            assert.equal(isObsoleteForecast(id), false, id);
        }
    });
});
