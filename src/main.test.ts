import assert from 'node:assert/strict';
import proxyquire from 'proxyquire';

interface Written {
    val: unknown;
    ack: boolean;
}

/** Adapter base class with an in-memory database, only what main.ts uses */
class FakeAdapter {
    namespace = 'evcc.0';
    config: Record<string, unknown> = { dissolveObjects: true };
    log = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
    states = new Map<string, Written>();
    objects = new Map<string, any>();
    sent: unknown[][] = [];
    intervals = new Map<number, () => void>();
    private nextTimer = 1;

    on(): void {}
    sendTo(...args: unknown[]): void {
        this.sent.push(args);
    }
    setStateAsync(id: string, state: any, ack?: boolean): Promise<void> {
        const written: Written = state !== null && typeof state === 'object' ? state : { val: state, ack: ack ?? false };
        this.states.set(id.replace('evcc.0.', ''), written);
        return Promise.resolve();
    }
    getStateAsync(id: string): Promise<Written | null> {
        return Promise.resolve(this.states.get(id) ?? null);
    }
    getObjectAsync(id: string): Promise<unknown> {
        return Promise.resolve(this.objects.get(id) ?? null);
    }
    extendObjectAsync(id: string, obj: any): Promise<void> {
        const old = this.objects.get(id);
        this.objects.set(id, { ...old, ...obj, common: { ...old?.common, ...obj.common } });
        return Promise.resolve();
    }
    getAdapterObjectsAsync(): Promise<Record<string, unknown>> {
        return Promise.resolve(Object.fromEntries([...this.objects].map(([id, obj]) => [`evcc.0.${id}`, obj])));
    }
    delObjectAsync(id: string): Promise<void> {
        this.objects.delete(id);
        return Promise.resolve();
    }
    setObjectNotExistsAsync(id: string, obj: any): Promise<void> {
        return this.objects.has(id) ? Promise.resolve() : this.extendObjectAsync(id, obj);
    }
    setInterval(cb: () => void): number {
        this.intervals.set(this.nextTimer, cb);
        return this.nextTimer++;
    }
    clearInterval(handle: number | undefined): void {
        this.intervals.delete(handle as number);
    }
}

const createAdapter = proxyquire.noCallThru().load('./main', {
    '@iobroker/adapter-core': { Adapter: FakeAdapter },
    axios: { default: {}, __esModule: true },
}) as () => any;

/** Lets all pending promise callbacks run */
const settle = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

describe('main: confirmation of commands', () => {
    let adapter: any;
    let calls: string[];
    let batteryAnswer: string | null;

    /** Simulates a user or script writing a control state */
    const command = async (id: string, val: unknown): Promise<void> => {
        adapter.states.set(id, { val, ack: false });
        adapter.onStateChange(`evcc.0.${id}`, { val, ack: false });
        await settle();
    };
    const refresh = async (): Promise<void> => {
        [...adapter.intervals.values()].forEach((cb: any) => cb());
        await settle();
    };
    const loadpoint = (data: Record<string, unknown> = {}): Promise<void> =>
        adapter.setLoadPointdata({ title: 'Garage', mode: 'pv', limitSoc: 80, ...data }, 0, {});

    beforeEach(() => {
        adapter = createAdapter();
        calls = [];
        batteryAnswer = 'charge';
        // every request to evcc is only recorded
        adapter.evcc = new Proxy(
            {},
            {
                get: (_target, name: string) => () => {
                    calls.push(name);
                    return Promise.resolve(name === 'setExternalBatteryMode' ? batteryAnswer : true);
                },
            },
        );
    });

    it('confirms a value evcc already has', async () => {
        await loadpoint();
        await command('loadpoint.1.control.limitSoc', 80);
        await loadpoint();
        assert.deepEqual(adapter.states.get('loadpoint.1.control.limitSoc'), { val: 80, ack: true });
    });

    it('replaces a rejected value by the one of evcc', async () => {
        await loadpoint();
        await command('loadpoint.1.control.limitSoc', 70);
        await loadpoint();
        assert.deepEqual(adapter.states.get('loadpoint.1.control.limitSoc'), { val: 80, ack: true });
    });

    it('confirms values evcc does not report as null, but only after a command', async () => {
        await loadpoint();
        assert.equal(adapter.states.has('loadpoint.1.control.alwaysCharge'), false);
        await command('loadpoint.1.control.alwaysCharge', 'on');
        await command('loadpoint.1.control.batteryBoost', true);
        await loadpoint();
        assert.deepEqual(adapter.states.get('loadpoint.1.control.alwaysCharge'), { val: null, ack: true });
        assert.deepEqual(adapter.states.get('loadpoint.1.control.batteryBoost'), { val: null, ack: true });
        assert.equal(adapter.states.has('loadpoint.1.control.priority'), false);
    });

    it('confirms the global smartCostLimit if the loadpoints have different limits', async () => {
        const loadpoints = [{ smartCostLimit: 0.1 }, { smartCostLimit: 0.2 }];
        await adapter.setStatusEvcc({ loadpoints });
        assert.equal(adapter.states.has('control.smartCostLimit'), false);
        await command('control.smartCostLimit', 0.3);
        await adapter.setStatusEvcc({ loadpoints });
        assert.deepEqual(adapter.states.get('control.smartCostLimit'), { val: null, ack: true });
    });

    it('stores a plan value the active plan does not use without a request', async () => {
        adapter.states.set('loadpoint.1.control.plan.active', { val: true, ack: true });
        await command('loadpoint.1.control.plan.soc', 60);
        assert.deepEqual(adapter.states.get('loadpoint.1.control.plan.soc'), { val: 60, ack: true });
        assert.deepEqual(calls, []);
        await command('loadpoint.1.control.plan.energy', 10);
        assert.deepEqual(calls, ['setLoadpointEnergyPlan']);
    });

    it('keeps a prepared plan value while no plan is active', async () => {
        await command('loadpoint.1.control.plan.soc', 60);
        await loadpoint();
        assert.equal(adapter.states.get('loadpoint.1.control.plan.soc').val, 60);
        await command('vehicle.db:1.plan.planSoc', 70);
        await adapter.setVehicleData('db:1', { title: 'Car' });
        assert.equal(adapter.states.get('vehicle.db:1.plan.planSoc').val, 70);
        assert.equal(adapter.states.get('loadpoint.1.control.plan.soc').ack, true);
        assert.equal(adapter.states.get('vehicle.db:1.plan.planSoc').ack, true);
    });

    it('sets an invalid battery mode back to the active one', async () => {
        await command('control.batteryMode', 'charge');
        assert.deepEqual(adapter.states.get('control.batteryMode'), { val: 'charge', ack: true });
        await command('control.batteryMode', 'bogus');
        assert.deepEqual(adapter.states.get('control.batteryMode'), { val: 'charge', ack: true });
        assert.equal(adapter.intervals.size, 1);
    });

    it('confirms the battery mode once evcc is reachable again', async () => {
        batteryAnswer = null;
        await command('control.batteryMode', 'charge');
        await refresh();
        assert.deepEqual(adapter.states.get('control.batteryMode'), { val: 'charge', ack: false });
        batteryAnswer = 'charge';
        await refresh();
        assert.deepEqual(adapter.states.get('control.batteryMode'), { val: 'charge', ack: true });
        assert.equal(adapter.intervals.size, 1);
    });

    it('gives up a battery mode that evcc rejects after it was unreachable', async () => {
        batteryAnswer = null;
        await command('control.batteryMode', 'charge');
        batteryAnswer = '';
        await refresh();
        assert.deepEqual(adapter.states.get('control.batteryMode'), { val: 'off', ack: true });
        assert.equal(adapter.intervals.size, 0);
    });

    it('confirms off even if evcc is not reachable', async () => {
        await command('control.batteryMode', 'charge');
        batteryAnswer = null;
        await command('control.batteryMode', 'off');
        assert.deepEqual(adapter.states.get('control.batteryMode'), { val: 'off', ack: true });
        assert.equal(adapter.intervals.size, 0);
    });

    it('does not repeat a battery mode that was switched off while the request was running', async () => {
        const first = command('control.batteryMode', 'charge');
        const second = command('control.batteryMode', 'off');
        await Promise.all([first, second]);
        assert.deepEqual(adapter.states.get('control.batteryMode'), { val: 'off', ack: true });
        assert.equal(adapter.intervals.size, 0);
    });

    it('confirms a battery mode written while the adapter was stopped', async () => {
        adapter.states.set('control.batteryMode', { val: 'bogus', ack: false });
        await adapter.resumeBatteryMode();
        assert.deepEqual(adapter.states.get('control.batteryMode'), { val: 'off', ack: true });
    });

    it('answers unknown messages', async () => {
        await adapter.onMessage({ command: 'foo', from: 'system.adapter.admin.0', callback: { id: 1 } });
        assert.deepEqual(adapter.sent[0].slice(0, 3), ['system.adapter.admin.0', 'foo', { error: 'unknown command' }]);
        await adapter.onMessage({ command: 'foo', from: 'system.adapter.admin.0' });
        assert.equal(adapter.sent.length, 1);
    });
});

describe('main: empty values', () => {
    it('empties loadpoint values without changing the object type', async () => {
        const adapter = createAdapter();
        const id = 'loadpoint.1.status.smartCostLimit';
        await adapter.setLoadPointdata({ mode: 'pv', smartCostLimit: 0.2, effectivePlanTime: null }, 0, {});
        assert.equal(adapter.states.get(id).val, 0.2);
        for (let i = 0; i < 2; i++) {
            await adapter.setLoadPointdata({ mode: 'pv', smartCostLimit: null, effectivePlanTime: null }, 0, {});
            assert.deepEqual(adapter.states.get(id), { val: null, ack: true });
        }
        assert.equal(adapter.objects.get(id).common.type, 'number');
        assert.equal(adapter.objects.has('loadpoint.1.status.effectivePlanTime'), false);
    });

    it('empties values of dissolved objects', async () => {
        const adapter = createAdapter();
        await adapter.setStatusEvcc({ grid: { power: 100, energy: null } });
        await adapter.setStatusEvcc({ grid: { power: null, energy: null } });
        assert.deepEqual(adapter.states.get('status.Grid.Power'), { val: null, ack: true });
        assert.equal(adapter.objects.get('status.Grid.Power').common.type, 'number');
        assert.equal(adapter.objects.has('status.Grid.Energy'), false);
    });
});

describe('main: changed types and units', () => {
    it('adapts the object if evcc changes the type of a value', async () => {
        // batteryGridDischarge: boolean up to evcc 0.322, off/solar/on is planned (evcc-io/evcc#37770)
        const id = 'status.batteryGridDischarge';
        const created = createAdapter();
        await created.setStatusEvcc({ batteryGridDischarge: true });
        // both while the adapter is running and after a restart
        const restarted = createAdapter();
        restarted.objects = structuredClone(created.objects);
        await restarted.alignStatusObjects();
        for (const adapter of [created, restarted]) {
            assert.equal(adapter.objects.get(id).common.type, 'boolean');
            await adapter.setStatusEvcc({ batteryGridDischarge: 'solar' });
            const { type, role } = adapter.objects.get(id).common;
            assert.deepEqual({ type, role }, { type: 'string', role: 'text' });
            assert.deepEqual(adapter.states.get(id), { val: 'solar', ack: true });
        }
    });

    it('adds the unit to objects created by earlier adapter versions', async () => {
        const adapter = createAdapter();
        adapter.objects.set('status.gridPeak', { type: 'state', common: { type: 'number', role: 'value' } });
        await adapter.alignStatusObjects();
        await adapter.setStatusEvcc({ gridPeak: 7772 });
        const { role, unit } = adapter.objects.get('status.gridPeak').common;
        assert.deepEqual({ role, unit }, { role: 'value.power', unit: 'W' });
    });
});

describe('main: solar forecast of evcc 0.322', () => {
    const today = { energy: 5000, complete: true };
    const series = [
        [1798758000, 0],
        [1798758900, 120],
    ];
    const forecast = { solar: series, solarDetails: { scale: 1.1, days: [{ ts: 1798758000, energy: 7000, complete: true }] } };

    it('keeps the data points of older evcc versions up to date', async () => {
        const adapter = createAdapter();
        adapter.config.weatherForecast = true;
        await adapter.setStatusEvcc({ forecast: { solar: { scale: 1, today, tomorrow: today, timeseries: series } } });
        await adapter.setStatusEvcc({ forecast });
        const value = (id: string): any => adapter.states.get(`status.Forecast.Solar.${id}`).val;
        assert.deepEqual(JSON.parse(value('today')), { energy: 7000, complete: true });
        assert.deepEqual(JSON.parse(value('tomorrow')), { energy: 0, complete: false });
        assert.deepEqual(JSON.parse(value('timeseries')), series);
        assert.equal(value('scale'), 1.1);
        assert.equal(adapter.objects.has('status.Forecast.Solar.0'), false);
        assert.equal(adapter.objects.has('status.Forecast.SolarDetails'), false);
    });

    it('removes the objects created by earlier adapter versions at start', async () => {
        const adapter = createAdapter();
        const state = { type: 'state', common: { type: 'string', role: 'json' } };
        adapter.objects.set('status.Forecast.Solar.0', state);
        adapter.objects.set('status.Forecast.SolarDetails', { type: 'channel', common: {} });
        adapter.objects.set('status.Forecast.SolarDetails.days', state);
        adapter.objects.set('status.Forecast.Solar.today', state);
        await adapter.alignStatusObjects();
        assert.deepEqual([...adapter.objects.keys()], ['status.Forecast.Solar.today']);
    });
});
