import * as utils from '@iobroker/adapter-core';
import axios from 'axios';
import {
    describeRequestError,
    EVCC_CONTROL_MAPPING,
    formatDuration,
    normalizeHost,
    formatEvccPathEntry,
    isEmptyEvccValue,
    isIgnoredEvccEntry,
} from './lib/tools';
import type { Loadpoint } from './lib/loadpoint';
import { currencySymbol, PERIOD_STATS_FIELDS, REPLACED_BY_PERIOD_STATS, statusCommon, statusFieldKey } from './lib/units';
import { findMissing, statusKeyOf } from './lib/stale';
import { isObsoleteForecast, unifyForecast } from './lib/forecast';
import { findObsolete } from './lib/structure';
import { EvccSocket } from './lib/socket';
import type { EvccState } from './lib/stateMerge';
import { WriteCache } from './lib/writeCache';
import { BATTERY_MODE_REFRESH_MS, toBatteryModeRequest, type BatteryModeRequest } from './lib/batteryMode';
import {
    LOADPOINT_PLAN_STATES,
    loadpointControlStates,
    loadpointParents,
    priceUnit,
    siteControlStates,
    VEHICLE_STATES,
    vehicleParents,
    type ParentDefinition,
    type StateDefinition,
} from './lib/objects';
import { planTimeOrDefault, resolveLoadpointPlan } from './lib/plan';
import type { Vehicle } from './lib/vehicle';
import { SendEvcc } from './lib/sendEvcc';
import {
    ALWAYS_CHARGE_VALUES,
    hasSmartModeApi,
    isAlwaysChargeValue,
    PvControl,
    toPvControl,
    type EvccAlwaysCharge,
    type EvccMode,
} from './lib/mode';

/** Ein zu schreibender State-Wert (ack = true), gesammelt pro Abfrage */
interface StateWrite {
    id: string;
    /** undefined = evcc liefert das Feld nicht, wird nicht geschrieben */
    val: ioBroker.StateValue | undefined;
}

/** Anzahl gleichzeitiger setState-Aufrufe beim Schreiben einer Abfrage */
const WRITE_CONCURRENCY = 50;

/**
 * Checks for a plain object (not null, not an array).
 *
 * @param value value from evcc
 * @returns true for { ... }
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Felder, die evcc mit einem Wert meldet (null zählt als nicht gemeldet, so meldet die Live-Verbindung entfallene Werte).
 *
 * @param data evcc-Objekt
 * @returns Feldnamen
 */
function presentKeys(data: object): string[] {
    return Object.entries(data)
        .filter(([, value]) => value !== null && value !== undefined)
        .map(([key]) => key);
}

/** Buttons (write-only): Auslösen wird mit ack = true bestätigt */
const BUTTON_ACTIONS = new Set(['off', 'now', 'smart', 'min', 'pv']);

/** Beschriftung der pvControl-Werte */
const PV_CONTROL_STATES: Record<number, string> = {
    [PvControl.Off]: 'off',
    [PvControl.Smart]: 'smart (pv)',
    [PvControl.SmartAlwaysCharge]: 'smart + always charge (min+pv)',
    [PvControl.Now]: 'now',
};

class Evcc extends utils.Adapter {
    private ip = '';
    private polltime = 0;
    private timeout = 1000;
    private maxLoadpointIndex = -1;
    private adapterIntervals: any; //halten von allen Intervallen
    private evcc: any;
    private adapterStart = false;
    /** true when evcc >= 0.316.0 (smart + alwaysCharge), detected on every poll */
    private smartModeApi = false;
    /** Objekte, die in dieser Laufzeit schon angelegt/angepasst wurden: id -> Signatur (Objekt-Typ + State-Typ) */
    private readonly knownObjects = new Map<string, string>();
    /** Fahrzeuge, deren Objekte und Subscriptions schon angelegt wurden */
    private readonly knownVehicles = new Set<string>();
    /** verhindert überlappende Abfragen, falls evcc langsamer antwortet als das Intervall */
    private pollRunning = false;
    /** Währungssymbol aus evcc (für Preis-Einheiten) */
    private currency = '€';
    /** Währung, mit der die Preis-Limits unter control angelegt wurden */
    private controlCurrency = '';
    /** Verbindungszustand zu evcc (undefined = noch keine Abfrage), für einmalige Log-Meldungen */
    private evccReachable: boolean | undefined = undefined;
    /** bekannte Status-States (status.*, loadpoint.X.status.*), relativ zur Instanz */
    private readonly statusIds = new Set<string>();
    /** Status-States, die evcc nicht mehr liefert und die schon auf null gesetzt wurden */
    private readonly clearedIds = new Set<string>();
    /** Name (evcc-Titel) je angelegtem Ladepunkt / Fahrzeug, um Umbenennungen in evcc zu übernehmen */
    private readonly parentTitles = new Map<string, string>();
    /** true bis der Objektbaum nach dem Start bzw. nach einem evcc-Neustart mit evcc abgeglichen wurde */
    private structureSyncPending = true;
    /** Externer Hausakku-Modus, den der Adapter wiederholt an evcc sendet (evcc setzt ihn nach 60 s zurück) */
    private batteryModeTimer: ioBroker.Interval | undefined = undefined;
    /** Requested external battery mode, off = evcc controls the battery */
    private batteryMode: BatteryModeRequest = 'off';
    /** Control states written by users or scripts (ack = false) that were not confirmed yet */
    private readonly unconfirmed = new Set<string>();
    /** Live-Verbindung (WebSocket): evcc schickt Änderungen sofort, die Abfrage per REST ist dann nur Rückfall */
    private socket: EvccSocket | undefined = undefined;
    /** zuletzt von evcc per WebSocket erhaltener Gesamtzustand, wird gebündelt verarbeitet */
    private pendingSocketState: EvccState | undefined = undefined;
    private processTimer: ioBroker.Timeout | undefined = undefined;
    /** true während ein evcc-Zustand verarbeitet wird (REST oder WebSocket), nie parallel */
    private processing = false;
    /** true während die Live-Verbindung Daten liefert (für eine einmalige Log-Info je Verbindung) */
    private socketActive = false;
    /** zuletzt geschriebene Werte: unveränderte Werte werden nicht erneut geschrieben */
    private readonly writeCache = new WriteCache();
    /** true sobald der Adapter beendet wird: laufende Abfrage schreibt nichts mehr */
    private stopping = false;
    public constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({
            ...options,
            name: 'evcc',
        });

        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
        this.on('message', this.onMessage.bind(this));
    }

    /**
     * Is called when databases are connected and adapter received configuration.
     */
    private async onReady(): Promise<void> {

        const host = normalizeHost(this.config.ip);
        if (host === '' || host === '0.0.0.0') {
            this.log.error('No evcc host / IP is set, adapter stop');
            return;
        }
        // add port to host
        this.ip = `${host}:${this.config.port}`;
        this.log.debug(`Final Ip:${this.ip}`);

        if (this.config.polltime > 0) {
            this.polltime = this.config.polltime;
            this.timeout = this.polltime * 1000 - 500; //'500ms unter interval'
        } else {
            this.log.error('Wrong Polltime (polltime < 0), adapter stop');
            return;
        }

        this.evcc = new SendEvcc(this.ip, this.timeout, this.log);

        await this.createEvccControl();
        await this.alignStatusObjects();
        // beschreibbare States: einmal per Muster statt je State abonnieren
        this.subscribeStates('control.*');
        this.subscribeStates('loadpoint.*.control.*');
        this.subscribeStates('vehicle.*');
        await this.resumeBatteryMode();
        this.adapterStart = false;

        // Erste Daten sofort per REST, danach Live-Verbindung; die Abfrage im Intervall läuft nur ohne Live-Verbindung
        void this.getEvccData();
        this.startSocket();
        this.adapterIntervals = this.setInterval(() => {
            if (!this.socket?.isLive()) {
                void this.getEvccData();
            }
        }, this.polltime * 1000);

        this.log.debug(`config ip: ${this.config.ip}`);
        this.log.debug(`config polltime: ${this.config.polltime}`);
    }

    /**
     * Is called when adapter shuts down - callback has to be called under any circumstances!
     *
     * @param callback
     */
    private onUnload(callback: () => void): void {
        this.stopping = true;
        try {
            this.clearInterval(this.adapterIntervals);
            this.clearInterval(this.batteryModeTimer);
            this.clearTimeout(this.processTimer);
            this.socket?.stop();
            callback();
        } catch {
            callback();
        }
    }

    /**
     * Handles messages from the admin config page (sendTo button "Test connection").
     *
     * @param obj message from admin
     */
    private async onMessage(obj: ioBroker.Message): Promise<void> {
        if (!obj || typeof obj !== 'object' || !obj.callback) {
            return;
        }
        if (obj.command !== 'testConnection') {
            // the sender waits for an answer, also to a command the adapter does not know
            this.sendTo(obj.from, obj.command, { error: 'unknown command' }, obj.callback);
            return;
        }
        const reply = (response: { result?: string; error?: string }): void => {
            this.sendTo(obj.from, obj.command, response, obj.callback);
        };
        let message: { ip?: unknown; port?: unknown } = {};
        try {
            message = (typeof obj.message === 'string' ? JSON.parse(obj.message) : obj.message) ?? {};
        } catch {
            message = {};
        }
        // Antworttexte in Systemsprache (de/en), andere Sprachen erhalten Englisch
        const systemConfig = await this.getForeignObjectAsync('system.config');
        const de = systemConfig?.common?.language === 'de';

        const host = normalizeHost(message.ip);
        const port = Number(message.port);
        if (host === '' || !Number.isInteger(port) || port < 1 || port > 65535) {
            reply({ error: de ? 'Bitte gültigen Host / IP und Port eingeben.' : 'Please enter a valid host / IP and port.' });
            return;
        }
        const url = `http://${host}:${port}`;
        try {
            const response = await axios.get(`${url}/api/state`, { timeout: 5000 });
            const data = response.data?.result ?? response.data;
            if (!data || typeof data !== 'object' || !Array.isArray(data.loadpoints)) {
                reply({
                    error: de
                        ? `${url} antwortet, aber das ist offenbar kein evcc.`
                        : `${url} answered, but this does not look like evcc.`,
                });
                return;
            }
            const loadpoints = data.loadpoints.length;
            const vehicles = data.vehicles && typeof data.vehicles === 'object' ? Object.keys(data.vehicles).length : 0;
            const version = data.version ?? '?';
            reply({
                result: de
                    ? `Verbunden mit evcc ${version} (${host}:${port}): ${loadpoints} Ladepunkt(e), ${vehicles} Fahrzeug(e).`
                    : `Connected to evcc ${version} (${host}:${port}): ${loadpoints} loadpoint(s), ${vehicles} vehicle(s).`,
            });
        } catch (error: any) {
            const reason = error?.message ?? String(error);
            reply({ error: de ? `Keine Verbindung zu ${url}: ${reason}` : `No connection to ${url}: ${reason}` });
        }
    }

    /**
     * Schreibt gesammelte Werte gebündelt (bis zu WRITE_CONCURRENCY gleichzeitig) mit ack = true.
     * Einzelnes Abwarten jedes Werts machte eine Abfrage mit vielen States (z. B. Wettervorhersage)
     * länger als das Abfrageintervall.
     *
     * @param writes gesammelte State-Werte
     */
    private async flushStates(writes: StateWrite[]): Promise<void> {
        for (const write of writes) {
            // every command has to be confirmed: a value that evcc does not report (e.g. alwaysCharge with an
            // older evcc) is confirmed as null = unknown, otherwise the state would stay unacknowledged forever
            if (this.unconfirmed.delete(write.id) && write.val === undefined) {
                write.val = null;
            }
        }
        // Felder, die evcc nicht liefert (undefined), nicht schreiben
        // unveränderte Werte nicht erneut schreiben
        const valid = writes.filter(w => w.val !== undefined && this.writeCache.update(w.id, w.val));
        let failed = 0;
        for (let i = 0; i < valid.length && !this.stopping; i += WRITE_CONCURRENCY) {
            // allSettled: ein einzelner fehlerhafter State bricht nicht die ganze Abfrage ab
            const results = await Promise.allSettled(
                valid.slice(i, i + WRITE_CONCURRENCY).map(w => this.setStateAsync(w.id, { val: w.val, ack: true })),
            );
            results.forEach((result, j) => {
                if (result.status === 'rejected') {
                    failed++;
                    this.writeCache.forget(valid[i + j].id);
                    this.log.debug(`setState ${valid[i + j].id} failed: ${String(result.reason)}`);
                }
            });
        }
        if (failed > 0 && !this.stopping) {
            this.log.warn(`${failed} state(s) could not be written in this poll (details in debug log)`);
        }
    }

    /**
     * Is called if a subscribed state changes
     *
     * @param id
     * @param state
     */
    private onStateChange(id: string, state: ioBroker.State | null | undefined): void {
        if (!state) {
            this.log.info(`state ${id} deleted`);
            return;
        }

        // von außen (Nutzer, Skript) geänderter Wert: beim nächsten Abgleich mit evcc wieder schreiben
        // (auch wenn evcc den Wert schon hat, sonst bliebe der Befehl unbestätigt)
        const relativeId = id.slice(this.namespace.length + 1);
        if (!state.ack || !this.writeCache.matches(relativeId, state.val)) {
            this.writeCache.forget(relativeId);
        }

        if (state.ack) {
            return;
        } // nur auf manuelle Änderungen reagieren
        if (!relativeId.includes('.plan.')) {
            // plan values may be prepared without an active plan, they are confirmed by their handlers
            this.unconfirmed.add(relativeId);
        }

        const idParts = id.split('.');

        // Erwartete Formate (absolut):
        // 4 Teile: <adapter>.<instance>.<channel>.<action>
        // 5 Teile: <adapter>.<instance>.<channel>.<index>.<action>
        // 6 Teile: <adapter>.<instance>.<channel>.<index>.<group>.<action>
        // 7 Teile: <adapter>.<instance>.loadpoint.<index>.control.plan.<action> (Ladeplan am Ladepunkt, Issue #73)
        if (idParts.length === 7 && idParts[2] === 'loadpoint' && idParts[4] === 'control' && idParts[5] === 'plan') {
            this.log.info(`state ${id} changed: ${state.val} (ack = ${state.ack})`);
            void this.handleLoadpointPlan(idParts[3], idParts[6], state.val);
            return;
        }

        let index: string | undefined;
        let group: string | undefined;
        let action: string | undefined;

        switch (idParts.length) {
            case 4: {
                action = idParts[3];
                break;
            }
            case 5: {
                index = idParts[3];
                group = idParts[2];
                action = idParts[4];
                break;
            }
            case 6: {
                index = idParts[3];
                group = idParts[4];
                action = idParts[5];
                break;
            }
            default:
                this.log.warn(`Unexpected state ID format: ${id}`);
                return;
        }

        if (!action) {
            this.log.warn(`Unexpected state ID format (missing action): ${id}`);
            return;
        }

        const val = state.val;

        this.log.info(`state ${id} changed: ${val} (ack = ${state.ack})`);

        // --- Helper: Logging + Funktionsaufruf ---
        const doAction = (msg: string, fn: (...args: any[]) => void, ...args: any[]): void => {
            this.log.info(`${msg}${index !== undefined ? ` on loadpointindex: ${index}` : ''}`);
            // an die SendEvcc-Instanz binden (vorher: Adapter-Instanz, funktionierte nur zufällig über gleichnamige Felder)
            fn.apply(this.evcc, args);
        };

        // --- Fahrzeug-bezogene Gruppen ---
        // vehicle.<name>.<action> (5 Teile) bzw. vehicle.<name>.plan.<action> (6 Teile)
        if (group === 'vehicle') {
            const vehicleMap: Record<string, () => void> = {
                minSoc: () => this.evcc.setVehicleMinSoc(index, Number(val)),
                limitSoc: () => this.evcc.setVehicleLimitSoc(index, Number(val)),
            };
            return vehicleMap[action]?.();
        }
        if (group === 'plan' && idParts[2] === 'vehicle') {
            void this.handleVehiclePlan(index, action, val);
            return;
        }

        // --- EVCC-Root-Werte (control.<action>, kein Index) ---
        if (index === undefined) {
            const evccRootMap: Record<string, () => void> = {
                bufferSoc: () => this.evcc.setEvccBufferSoc(Number(val)),
                bufferStartSoc: () => this.evcc.setEvccBufferStartSoc(Number(val)),
                prioritySoc: () => this.evcc.setEvccPrioritySoc(Number(val)),
                smartCostLimit: () => void this.evcc.setEvccsmartCostLimit(Number(val)),
                batteryMode: () => void this.setBatteryMode(val),
                batteryGridChargeLimit: () => void this.evcc.setEvccBatteryGridChargeLimit(Number(val)),
            };
            if (evccRootMap[action]) {
                return evccRootMap[action]();
            }
        }

        // --- pvControl separat behandeln ---
        if (action === 'pvControl') {
            const pvMap: Record<number, () => void> = {
                [PvControl.Off]: () => void this.setChargeMode(index, 'off'),
                [PvControl.Smart]: () => void this.setChargeMode(index, 'smart', 'off'),
                [PvControl.SmartAlwaysCharge]: () => void this.setChargeMode(index, 'smart', 'on'),
                [PvControl.Now]: () => void this.setChargeMode(index, 'now'),
            };
            return pvMap[Number(val)]?.();
        }

        // --- Direktes Mapping für einfache Fälle ---
        const actionMap: Record<string, () => void> = {
            off: () => void this.setChargeMode(index, 'off'),
            now: () => void this.setChargeMode(index, 'now'),
            smart: () => void this.setChargeMode(index, 'smart'),
            // deprecated since evcc 0.316.0: pv = smart without alwaysCharge, min = smart with alwaysCharge
            pv: () => void this.setChargeMode(index, 'smart', 'off'),
            min: () => void this.setChargeMode(index, 'smart', 'on'),
            alwaysCharge: () => void this.setAlwaysCharge(index, val),
            minCurrent: () => doAction('Set minCurrent', this.evcc.setEvccMinCurrent, index, val),
            maxCurrent: () => doAction('Set maxCurrent', this.evcc.setEvccMaxCurrent, index, val),
            phasesConfigured: () => doAction('Set phasesConfigured', this.evcc.setEvccPhases, index, val),
            disableThreshold: () => doAction('Set disable threshold', this.evcc.setEvccDisableThreshold, index, val),
            enableThreshold: () => doAction('Set enable threshold', this.evcc.setEvccEnableThreshold, index, val),
            limitSoc: () => doAction('Set limitSoc', this.evcc.setEvccLimitSoc, index, Number(val)),
            vehicleName: () => doAction('Set vehicleName', this.evcc.setEvccVehicle, index, val),
            batteryBoost: () => void this.evcc.setLoadpointBatteryBoost(index, val),
            batteryBoostLimit: () => void this.evcc.setLoadpointNumber(index, 'batteryboostlimit', val),
            limitEnergy: () => void this.evcc.setLoadpointNumber(index, 'limitenergy', val),
            priority: () => void this.evcc.setLoadpointNumber(index, 'priority', val),
            smartCostLimit: () =>
                doAction('Set smartCostLimit', this.evcc.setEvccsmartCostLimitLoadpoint, index, val),
        };

        // --- Wenn direkte Aktion existiert ---
        if (index !== undefined && actionMap[action]) {
            actionMap[action]();
            if (BUTTON_ACTIONS.has(action)) {
                // Buttons: Auslösen bestätigen (State-Rollen: button events are confirmed with ack = true)
                void this.setStateAsync(id, { val: state.val, ack: true });
            }
            return;
        }

        // --- Fallback ---
        this.log.debug(JSON.stringify(idParts));
        this.log.warn(`Unhandled state change: ${id} -> ${val}`);
    }

    /**
     * Handles writes to vehicle.<name>.plan.(active|planSoc|time).
     * active=true creates a plan from planSoc (default 100 %) and time (default now + 24 h),
     * active=false deletes it. planSoc/time update an active plan, otherwise they are only stored.
     *
     * @param vehicle vehicle name as used by evcc (e.g. db:6)
     * @param action active | planSoc | time
     * @param val written value
     */
    private async handleVehiclePlan(
        vehicle: string | undefined,
        action: string,
        val: ioBroker.StateValue,
    ): Promise<void> {
        if (vehicle === undefined) {
            this.log.warn('Cannot set plan: missing vehicle name');
            return;
        }
        const base = `vehicle.${vehicle}.plan`;

        if (action === 'active' && !val) {
            this.log.info(`Delete plan on vehicle: ${vehicle}`);
            await this.evcc.deleteVehiclePlan(vehicle);
            return;
        }
        if (action !== 'active' && action !== 'planSoc' && action !== 'time') {
            this.log.warn(`Unhandled plan state: ${base}.${action}`);
            return;
        }

        const activeState = await this.getStateAsync(`${base}.active`);
        const socState = await this.getStateAsync(`${base}.planSoc`);
        const timeState = await this.getStateAsync(`${base}.time`);

        const soc = Number(action === 'planSoc' ? val : socState?.val);
        const time = Number(action === 'time' ? val : timeState?.val);
        const active = action === 'active' ? true : activeState?.val === true;

        if (!active) {
            // Plan nicht aktiv: Wert nur übernehmen, wird beim Aktivieren verwendet
            await this.setStateAsync(`${base}.${action}`, { val, ack: true });
            return;
        }

        const planSoc = soc > 0 && soc <= 100 ? soc : 100;
        const planTime = time > Date.now() ? new Date(time) : new Date(Date.now() + 24 * 3600 * 1000);
        this.log.info(`Set plan on vehicle: ${vehicle} to ${planSoc} % at ${planTime.toISOString()}`);
        await this.evcc.setVehiclePlan(vehicle, planSoc, planTime);
    }

    /**
     * Handles writes to loadpoint.<index>.control.plan.(active|time|soc|energy) (issue #73).
     * With a vehicle assigned to the loadpoint the soc plan of that vehicle is set,
     * otherwise the energy plan of the loadpoint (vehicle without soc / guest vehicle).
     * Values written while no plan is active are only stored and used on activation.
     *
     * @param index loadpoint index (starts with 1)
     * @param action active | time | soc | energy
     * @param val written value
     */
    private async handleLoadpointPlan(index: string, action: string, val: ioBroker.StateValue): Promise<void> {
        const base = `loadpoint.${index}.control.plan`;
        if (!['active', 'time', 'soc', 'energy'].includes(action)) {
            this.log.warn(`Unhandled plan state: ${base}.${action}`);
            return;
        }

        const vehicleState = await this.getStateAsync(`loadpoint.${index}.control.vehicleName`);
        const vehicleName = typeof vehicleState?.val === 'string' ? vehicleState.val : '';
        const useVehicle = vehicleName !== '' && this.knownVehicles.has(vehicleName);

        if (action === 'active' && !val) {
            this.log.info(`Delete plan on loadpointindex: ${index}${useVehicle ? ` (vehicle ${vehicleName})` : ''}`);
            if (useVehicle) {
                await this.evcc.deleteVehiclePlan(vehicleName);
            } else {
                await this.evcc.deleteLoadpointEnergyPlan(index);
            }
            return;
        }

        const read = async (key: string): Promise<number> =>
            Number(action === key ? val : (await this.getStateAsync(`${base}.${key}`))?.val);
        const active = action === 'active' ? true : (await this.getStateAsync(`${base}.active`))?.val === true;

        if (!active) {
            // Plan nicht aktiv: Wert nur übernehmen, wird beim Aktivieren verwendet
            await this.setStateAsync(`${base}.${action}`, { val, ack: true });
            return;
        }

        if (action === (useVehicle ? 'energy' : 'soc')) {
            // the active plan does not use this value (soc plan of a vehicle / energy plan): only store it
            await this.setStateAsync(`${base}.${action}`, { val, ack: true });
            return;
        }

        const time = planTimeOrDefault(await read('time'));

        if (useVehicle) {
            const soc = await read('soc');
            const planSoc = soc > 0 && soc <= 100 ? soc : 100;
            this.log.info(`Set plan on loadpointindex: ${index} (vehicle ${vehicleName}) to ${planSoc} % at ${time.toISOString()}`);
            await this.evcc.setVehiclePlan(vehicleName, planSoc, time);
            return;
        }

        const energy = await read('energy');
        if (!(energy > 0)) {
            this.log.warn(`Cannot set energy plan on loadpointindex: ${index}: ${base}.energy must be > 0 kWh`);
            return;
        }
        this.log.info(`Set energy plan on loadpointindex: ${index} to ${energy} kWh at ${time.toISOString()}`);
        await this.evcc.setLoadpointEnergyPlan(index, energy, time);
    }

    /**
     * Sets the charge mode of a loadpoint, using the API of the detected evcc version.
     * evcc < 0.316.0: smart is sent as pv, smart + alwaysCharge on as minpv.
     * evcc >= 0.316.0: mode and alwaysCharge are sent separately.
     *
     * @param index loadpoint index (starts with 1)
     * @param mode target mode (off | smart | now)
     * @param alwaysCharge optional alwaysCharge value, only used together with smart
     */
    private async setChargeMode(
        index: string | undefined,
        mode: 'off' | 'smart' | 'now',
        alwaysCharge?: EvccAlwaysCharge,
    ): Promise<void> {
        if (index === undefined) {
            this.log.warn(`Cannot set mode ${mode}: missing loadpoint index`);
            return;
        }
        this.log.info(`Set mode ${mode}${alwaysCharge ? ` (alwaysCharge ${alwaysCharge})` : ''} on loadpointindex: ${index}`);

        if (!this.smartModeApi) {
            let legacyMode: EvccMode = mode;
            if (mode === 'smart') {
                legacyMode = alwaysCharge === 'on' || alwaysCharge === 'once' ? 'minpv' : 'pv';
            }
            await this.evcc.setEvccMode(index, legacyMode);
            return;
        }

        const ok: boolean = await this.evcc.setEvccMode(index, mode);
        if (ok && mode === 'smart' && alwaysCharge !== undefined) {
            await this.evcc.setEvccAlwaysCharge(index, alwaysCharge);
        }
    }

    /**
     * Sets alwaysCharge of a loadpoint (evcc >= 0.316.0 only).
     *
     * @param index loadpoint index (starts with 1)
     * @param value off | on | once
     */
    private async setAlwaysCharge(index: string | undefined, value: ioBroker.StateValue): Promise<void> {
        if (index === undefined) {
            this.log.warn('Cannot set alwaysCharge: missing loadpoint index');
            return;
        }
        if (!isAlwaysChargeValue(value)) {
            this.log.warn(`Invalid alwaysCharge value "${String(value)}", allowed: ${ALWAYS_CHARGE_VALUES.join(', ')}`);
            return;
        }
        if (!this.smartModeApi) {
            this.log.warn('alwaysCharge requires evcc >= 0.316.0, use control.min / pvControl = 2 instead');
            return;
        }
        this.log.info(`Set alwaysCharge ${value} on loadpointindex: ${index}`);
        await this.evcc.setEvccAlwaysCharge(index, value);
    }

    /**
     * Hole Daten vom EVCC
     */
    /**
     * Holt /api/state von evcc und schreibt alle Werte. Läuft nie parallel zu sich selbst.
     */
    private async getEvccData(): Promise<void> {
        if (this.stopping) {
            return;
        }
        if (this.pollRunning) {
            this.log.debug('Previous poll still running, skipping this interval');
            return;
        }
        this.pollRunning = true;
        const pollStart = Date.now();
        try {
            this.log.debug(`call: http://${this.ip}/api/state`);
            const response = await axios(`http://${this.ip}/api/state`, { timeout: this.timeout });
            this.log.debug(`Get-Data from evcc:${JSON.stringify(response.data)}`);

            const respData = Object.prototype.hasOwnProperty.call(response.data, 'result')
                ? response.data.result // https://github.com/evcc-io/evcc/pull/22299
                : response.data;
            // läuft gerade eine Verarbeitung der Live-Verbindung, nur die Erreichbarkeit merken
            if (!this.processing) {
                await this.processState(respData);
            }

            if (!this.stopping) {
                await this.markReachable();
                this.log.debug(`Poll finished in ${Date.now() - pollStart} ms`);
            }
        } catch (error: any) {
            if (this.stopping) {
                // Beim Beenden ist die Datenbank ggf. schon geschlossen: kein Fehler
                return;
            }
            const reason = describeRequestError(error);
            if (reason === null) {
                // kein Verbindungsproblem, sondern ein Fehler beim Verarbeiten der Daten
                this.log.error(error?.message ?? String(error));
            } else if (this.evccReachable !== false) {
                // evcc nicht erreichbar (z. B. Neustart/Update): einmal warnen, info.connection zeigt den Zustand
                this.log.warn(
                    `evcc at http://${this.ip} not reachable (${reason}), retrying every ${this.polltime} s`,
                );
            } else {
                this.log.debug(`evcc still not reachable (${reason})`);
            }
            if (reason !== null) {
                this.evccReachable = false;
                // evcc startet ggf. mit geänderter Konfiguration neu: danach Objektbaum erneut abgleichen
                this.structureSyncPending = true;
            }
            await this.setStateChangedAsync('info.connection', false, true);
        } finally {
            this.pollRunning = false;
        }
    }

    /**
     * Verarbeitet einen kompletten evcc-Zustand (aus REST oder WebSocket) und schreibt geänderte Werte.
     *
     * @param data Zustand wie GET /api/state
     */
    private async processState(data: EvccState): Promise<void> {
        // flache Kopie: die Live-Verbindung behält ihren Zustand, Änderungen hier dürfen ihn nicht verfälschen
        const respData: EvccState = { ...data };
        if (this.adapterStart) {
            respData.eebus = [];
            respData.hems = [];
            respData.influx = [];
            respData.messagingEvents = [];
            respData.mqtt = [];
            respData.network = [];
            respData.sponsor = [];
            respData.shm = [];
        }

        this.processing = true;
        try {
            await this.setStatusEvcc(respData);
            this.adapterStart = true;

            const loadpoints: Loadpoint[] = Array.isArray(respData.loadpoints) ? respData.loadpoints : [];
            for (const [index, loadpoint] of loadpoints.entries()) {
                await this.setLoadPointdata(loadpoint, index, respData.vehicles);
            }

            for (const [vehicleKey, vehicle] of Object.entries(respData.vehicles ?? {})) {
                await this.setVehicleData(vehicleKey, vehicle as Vehicle);
            }

            // Objektbaum einmal nach dem Start und nach jedem evcc-Neustart abgleichen (entfernte Ladepunkte/Fahrzeuge)
            if (this.structureSyncPending && respData.startupCompleted !== false) {
                await this.removeObsoleteObjects(loadpoints.length, Object.keys(respData.vehicles ?? {}));
                this.structureSyncPending = false;
            }
        } finally {
            this.processing = false;
        }
    }

    /**
     * Merkt sich die Verbindung zu evcc als bestehend (Log-Info nach einem Ausfall, info.connection).
     */
    private async markReachable(): Promise<void> {
        if (this.evccReachable === false) {
            this.log.info(`Connection to evcc at http://${this.ip} restored`);
        }
        this.evccReachable = true;
        await this.setStateChangedAsync('info.connection', true, true);
    }

    /**
     * Öffnet die Live-Verbindung (WebSocket). Fällt sie aus, übernimmt die Abfrage per REST im Intervall.
     */
    private startSocket(): void {
        this.socket = new EvccSocket(
            `ws://${this.ip}/ws`,
            {
                onState: state => this.scheduleSocketProcessing(state),
                onDisconnect: reason => {
                    this.socketActive = false;
                    this.log.debug(`Live connection to evcc closed (${reason}), using polling until it is back`);
                    // evcc startet ggf. mit geänderter Konfiguration neu: danach Objektbaum erneut abgleichen
                    this.structureSyncPending = true;
                    void this.getEvccData();
                },
                log: message => this.log.debug(message),
            },
            {
                timers: {
                    setTimeout: (cb, ms) => this.setTimeout(cb, ms),
                    clearTimeout: handle => this.clearTimeout(handle as ioBroker.Timeout | undefined),
                    setInterval: (cb, ms) => this.setInterval(cb, ms),
                    clearInterval: handle => this.clearInterval(handle as ioBroker.Interval | undefined),
                },
            },
        );
        this.socket.start();
    }

    /**
     * Bündelt die Live-Nachrichten eines evcc-Regelzyklus und verarbeitet sie einmal.
     *
     * @param state aktueller Gesamtzustand der Live-Verbindung
     */
    private scheduleSocketProcessing(state: EvccState): void {
        if (!this.socketActive) {
            this.socketActive = true;
            this.log.info(`Live connection to evcc at ws://${this.ip}/ws active, changes arrive immediately`);
        }
        this.pendingSocketState = state;
        if (this.processTimer !== undefined) {
            return;
        }
        this.processTimer = this.setTimeout(() => {
            this.processTimer = undefined;
            void this.processSocketState();
        }, 1000);
    }

    private async processSocketState(): Promise<void> {
        const state = this.pendingSocketState;
        if (!state || this.stopping) {
            return;
        }
        if (this.processing) {
            // eine Verarbeitung läuft noch: kurz danach erneut
            this.scheduleSocketProcessing(state);
            return;
        }
        this.pendingSocketState = undefined;
        try {
            await this.processState(state);
            if (!this.stopping) {
                await this.markReachable();
            }
        } catch (error: any) {
            if (!this.stopping) {
                this.log.error(error?.message ?? String(error));
            }
        }
    }

    /**
     * Löscht die Objekte von Ladepunkten und Fahrzeugen, die es in evcc nicht mehr gibt.
     *
     * @param loadpointCount Anzahl der Ladepunkte, die evcc meldet
     * @param vehicleNames Fahrzeuge, die evcc meldet
     */
    private async removeObsoleteObjects(loadpointCount: number, vehicleNames: string[]): Promise<void> {
        const objects = await this.getAdapterObjectsAsync();
        const ids = Object.keys(objects).map(id => id.slice(this.namespace.length + 1));
        const obsolete = findObsolete(ids, loadpointCount, vehicleNames);
        const prefixes = [
            ...obsolete.loadpoints.map(index => `loadpoint.${index}`),
            ...obsolete.vehicles.map(name => `vehicle.${name}`),
        ];
        for (const prefix of prefixes) {
            this.log.info(`${prefix} does not exist in evcc anymore, removing its objects`);
            await this.delObjectAsync(prefix, { recursive: true });
            this.forgetObjects(prefix);
        }
        if (obsolete.loadpoints.length > 0) {
            this.maxLoadpointIndex = Math.min(this.maxLoadpointIndex, loadpointCount);
        }
        for (const name of obsolete.vehicles) {
            this.knownVehicles.delete(name);
        }
    }

    /**
     * Entfernt gelöschte Objekte aus den Laufzeit-Caches.
     *
     * @param prefix z. B. loadpoint.3 oder vehicle.db:7
     */
    private forgetObjects(prefix: string): void {
        const inside = (id: string): boolean => id === prefix || id.startsWith(`${prefix}.`);
        for (const id of [...this.knownObjects.keys()].filter(inside)) {
            this.knownObjects.delete(id);
        }
        for (const set of [this.statusIds, this.clearedIds]) {
            for (const id of [...set].filter(inside)) {
                set.delete(id);
            }
        }
        this.parentTitles.delete(prefix);
        this.writeCache.forgetBelow(prefix);
    }

    /**
     * Setzt beim Start einen zuvor gewählten externen Hausakku-Modus fort.
     */
    private async resumeBatteryMode(): Promise<void> {
        const state = await this.getStateAsync('control.batteryMode');
        const mode = toBatteryModeRequest(state?.val);
        if (mode && mode !== 'off') {
            this.log.info(`Home battery mode "${mode}" is set in control.batteryMode, continuing it`);
            await this.setBatteryMode(mode);
        } else if (state && (!mode || !state.ack)) {
            // written while the adapter was stopped
            await this.setStateAsync('control.batteryMode', 'off', true);
        }
    }

    /**
     * Setzt den externen Hausakku-Modus in evcc (oder gibt die Steuerung mit off an evcc zurück).
     * evcc setzt den Modus laut API-Dokumentation nach 60 s zurück, der Adapter wiederholt ihn daher alle 30 s.
     *
     * @param value value of control.batteryMode (the old name hold is accepted)
     */
    private async setBatteryMode(value: ioBroker.StateValue): Promise<void> {
        // old names (hold) are mapped to the current name
        const val = toBatteryModeRequest(value);
        if (!val) {
            this.log.warn(`control.batteryMode: invalid value "${String(value)}"`);
            await this.setStateAsync('control.batteryMode', this.batteryMode, true);
            return;
        }
        this.clearInterval(this.batteryModeTimer);
        this.batteryModeTimer = undefined;
        this.batteryMode = val;

        const result = await this.evcc.setExternalBatteryMode(val);
        if (this.stopping || this.batteryMode !== val) {
            return; // replaced by a newer request in the meantime
        }
        if (result === null && val !== 'off') {
            // evcc nicht erreichbar: Wunsch merken und weiter versuchen
            this.startBatteryModeRefresh(val, false);
            return;
        }
        // off is confirmed even if evcc is not reachable: without repetition evcc drops the mode after 60 s
        if (await this.confirmBatteryMode(val, result)) {
            this.startBatteryModeRefresh(val, true);
        }
    }

    /**
     * Confirms control.batteryMode after an answer from evcc, with off if evcc did not accept the mode.
     *
     * @param mode requested mode
     * @param result external mode reported by evcc
     * @returns true if the mode has to be repeated
     */
    private async confirmBatteryMode(mode: BatteryModeRequest, result: string | null): Promise<boolean> {
        if (mode !== 'off' && result !== mode) {
            this.log.warn(
                `evcc did not accept home battery mode "${mode}" – a battery that evcc can control is required`,
            );
            this.batteryMode = 'off';
            await this.setStateAsync('control.batteryMode', 'off', true);
            return false;
        }
        this.log.info(mode === 'off' ? 'Home battery is controlled by evcc again' : `Home battery mode set to "${mode}"`);
        await this.setStateAsync('control.batteryMode', mode, true);
        // a newer request may have arrived while writing
        return mode !== 'off' && this.batteryMode === mode && !this.stopping;
    }

    /**
     * Wiederholt den externen Hausakku-Modus regelmäßig, damit evcc ihn nicht zurücksetzt.
     *
     * @param mode aktiver Modus
     * @param confirmed false if evcc was not reachable: the first answer confirms or rejects the mode
     */
    private startBatteryModeRefresh(mode: BatteryModeRequest, confirmed: boolean): void {
        const refresh = async (): Promise<void> => {
            const result = await this.evcc.setExternalBatteryMode(mode, true);
            if (confirmed || result === null || this.stopping || this.batteryMode !== mode) {
                return;
            }
            confirmed = true;
            if (!(await this.confirmBatteryMode(mode, result)) && this.batteryMode === 'off') {
                this.clearInterval(this.batteryModeTimer);
                this.batteryModeTimer = undefined;
            }
        };
        this.clearInterval(this.batteryModeTimer);
        this.batteryModeTimer = this.setInterval(() => void refresh(), BATTERY_MODE_REFRESH_MS);
    }

    /**
     * Gleicht beim Start alle vorhandenen Status-Objekte an die aktuellen Rollen/Typen an und merkt sie sich.
     * Felder, die evcc gerade nicht liefert, würden sonst erst angepasst, wenn evcc sie wieder sendet.
     */
    private async alignStatusObjects(): Promise<void> {
        const objects = await this.getAdapterObjectsAsync();
        for (const [fullId, obj] of Object.entries(objects)) {
            const id = fullId.slice(this.namespace.length + 1);
            if (!statusKeyOf(id)) {
                continue;
            }
            if (isObsoleteForecast(id)) {
                await this.delObjectAsync(id);
                continue;
            }
            if (obj.type === 'channel' && (obj.common as { role?: string }).role !== undefined) {
                // Kanäle haben keine State-Rolle (ältere Versionen setzten role: value)
                const { role: _role, ...common } = obj.common as ioBroker.ChannelCommon & { role?: string };
                await this.setObjectAsync(id, { type: 'channel', common, native: obj.native ?? {} });
                continue;
            }
            if (obj.type !== 'state') {
                continue;
            }
            this.statusIds.add(id);
            const common = obj.common;
            const expected = statusCommon(statusFieldKey(id), common.type ?? 'mixed', this.currency);
            if (common.role !== expected.role || common.type !== expected.type) {
                await this.extendObjectAsync(id, { common: { role: expected.role, type: expected.type } });
            }
        }
    }

    /**
     * Setzt Status-States, die evcc nicht mehr liefert, einmalig auf null (z. B. fatal, Restladezeit nach dem Laden).
     *
     * @param scope status oder loadpoint.X.status
     * @param presentKeys Felder der aktuellen evcc-Antwort
     * @param writes Sammlung der zu schreibenden Werte
     */
    private clearMissing(scope: string, presentKeys: string[], writes: StateWrite[]): void {
        const missing = new Set(findMissing(this.statusIds, scope, presentKeys));
        for (const id of missing) {
            if (!this.clearedIds.has(id)) {
                writes.push({ id, val: null });
                this.clearedIds.add(id);
            }
        }
        for (const id of this.clearedIds) {
            if (statusKeyOf(id)?.scope === scope && !missing.has(id)) {
                this.clearedIds.delete(id);
            }
        }
    }

    /**
     * Legt die beschreibbaren Site-States unter control an bzw. gleicht Rolle/Einheit bestehender Objekte an.
     */
    async createEvccControl(): Promise<void> {
        await this.ensureParents([{ id: 'control', type: 'channel', name: 'Control' }]);
        await this.ensureStates('control', siteControlStates(this.currency));
        this.controlCurrency = this.currency;
    }

    /**
     * Legt Ordner, Geräte und Kanäle an bzw. aktualisiert deren Namen (einmal pro Laufzeit).
     *
     * @param parents Elternobjekte, äußerstes zuerst
     */
    private async ensureParents(parents: ParentDefinition[]): Promise<void> {
        for (const parent of parents) {
            await this.ensureObjectOnce(
                parent.id,
                { type: parent.type, common: { name: parent.name }, native: {} },
                'extend',
            );
        }
    }

    /**
     * Legt beschreibbare States an bzw. gleicht Rolle, Einheit und Grenzen bestehender Objekte an.
     * extendObject ändert keine Werte, VIS und Skripte bleiben unberührt.
     *
     * @param base Elternpfad (z. B. loadpoint.1.control)
     * @param states State-Definitionen
     */
    private async ensureStates(base: string, states: readonly StateDefinition[]): Promise<void> {
        for (const state of states) {
            const id = `${base}.${state.id}`;
            await this.extendObjectAsync(id, { type: 'state', common: state.common, native: {} });
            await this.replaceStatesList(id, state.common.states);
        }
    }

    /**
     * Replaces the value list (common.states) of an object if it differs.
     *
     * @param id object id (relative to the instance)
     * @param states expected value list
     */
    private async replaceStatesList(id: string, states: ioBroker.StateCommon['states']): Promise<void> {
        if (!states || typeof states !== 'object' || Array.isArray(states)) {
            return;
        }
        // extendObject merges common.states and never removes entries, so e.g. the old battery mode `hold`
        // would stay in the value list
        const obj = await this.getObjectAsync(id);
        const current = obj?.common && 'states' in obj.common ? obj.common.states : undefined;
        if (!obj || JSON.stringify(current) === JSON.stringify(states)) {
            return;
        }
        (obj.common as ioBroker.StateCommon).states = states;
        await this.setObjectAsync(id, obj);
    }

    /**
     * Legt ein Objekt nur einmal pro Laufzeit an bzw. passt es an, wenn sich der State-Typ ändert.
     * Ohne Cache wurde jedes Objekt bei jeder Abfrage gelesen bzw. neu geschrieben.
     *
     * @param id Objekt-ID (relativ zur Instanz)
     * @param obj Objekt-Definition
     * @param mode notExists: nur anlegen, extend: anlegen oder bei geändertem Typ anpassen
     */
    private async ensureObjectOnce(
        id: string,
        obj: ioBroker.SettableObject,
        mode: 'notExists' | 'extend' = 'notExists',
    ): Promise<void> {
        const signature = `${obj.type}:${(obj.common as { type?: string })?.type ?? ''}`;
        if (this.knownObjects.get(id) === signature) {
            return;
        }
        if (mode === 'extend') {
            await this.extendObjectAsync(id, obj);
        } else {
            await this.setObjectNotExistsAsync(id, obj);
        }
        this.knownObjects.set(id, signature);
    }

    private async ensureEvccChannel(path: string, name: string): Promise<void> {
        await this.ensureObjectOnce(path, {
            type: 'channel',
            common: { name },
            native: {},
        });
    }

    /**
     * Legt einen read-only Status-State an (einmal pro Laufzeit), inkl. Einheit und Rolle bekannter evcc-Felder.
     *
     * @param path State-ID (relativ zur Instanz)
     * @param name Feldname aus evcc
     * @param type typeof des Werts
     */
    private async ensureEvccState(path: string, name: string, type: string): Promise<void> {
        await this.ensureObjectOnce(
            path,
            {
                type: 'state',
                common: { name, read: true, write: false, ...statusCommon(name, type, this.currency) },
                native: {},
            },
            'extend',
        );
        this.statusIds.add(path);
    }

    /**
     * Legt den State (einmalig) an und merkt den Wert zum gebündelten Schreiben vor.
     *
     * @param path State-ID
     * @param name Feldname aus evcc
     * @param value Wert
     * @param writes Sammlung der zu schreibenden Werte
     */
    private async writeEvccState(path: string, name: string, value: any, writes: StateWrite[]): Promise<void> {
        if (value === null) {
            // no value: empty an existing state, but do not create one with a guessed type
            if (this.statusIds.has(path)) {
                writes.push({ id: path, val: null });
            }
            return;
        }
        const valueType = typeof value;
        await this.ensureEvccState(path, name, valueType);
        writes.push({ id: path, val: valueType === 'object' ? JSON.stringify(value) : value });
    }

    private async writeEvccNestedObject(basePath: string, data: Record<string, any>, writes: StateWrite[]): Promise<void> {
        for (const [entry, value] of Object.entries(data)) {
            if (value === undefined || isIgnoredEvccEntry(entry)) {
                continue;
            }

            const formattedEntry = formatEvccPathEntry(entry);
            const entryPath = `${basePath}.${formattedEntry}`;

            if (typeof value === 'object' && value !== null) {
                await this.ensureEvccChannel(entryPath, formattedEntry);

                for (const [dataPoint, keyData] of Object.entries(value)) {
                    await this.writeEvccState(`${entryPath}.${dataPoint}`, dataPoint, keyData, writes);
                }
                continue;
            }

            await this.writeEvccState(entryPath, entry, value, writes);
        }
    }

    async setStatusEvcc(daten: any): Promise<void> {
        this.currency = currencySymbol(daten.currency);
        if (this.currency !== this.controlCurrency) {
            // control wird vor der ersten Abfrage angelegt: Einheit an die Währung aus evcc anpassen
            for (const id of ['control.smartCostLimit', 'control.batteryGridChargeLimit']) {
                await this.extendObjectAsync(id, { common: { unit: priceUnit(this.currency) } });
            }
            this.controlCurrency = this.currency;
        }
        const writes: StateWrite[] = [];

        // Handle forecast conditionally when weatherForecast is enabled
        if (this.config.weatherForecast && daten.forecast && !isEmptyEvccValue(daten.forecast)) {
            const forecastData = daten.forecast;
            if (typeof forecastData === 'object') {
                const basePath = 'status.Forecast';
                await this.ensureEvccChannel(basePath, 'Forecast');
                await this.writeEvccNestedObject(basePath, unifyForecast(forecastData as Record<string, any>), writes);
            } else {
                await this.writeEvccState('status.forecast', 'forecast', forecastData, writes);
            }
        }

        // evcc lässt nicht gesetzte globale Limits ganz weg -> ohne das bliebe nach dem Löschen der alte Wert stehen
        if (!('batteryGridChargeLimit' in daten)) {
            writes.push({ id: EVCC_CONTROL_MAPPING.batteryGridChargeLimit, val: 0 });
        }
        // Ein globales smartCostLimit gibt es in /api/state nicht (evcc setzt es je Ladepunkt).
        // Haben alle Ladepunkte denselben Wert, wird dieser angezeigt, sonst bleibt der State unverändert.
        if (!('smartCostLimit' in daten) && Array.isArray(daten.loadpoints) && daten.loadpoints.length > 0) {
            const limits = (daten.loadpoints as Loadpoint[]).map(lp => lp.smartCostLimit ?? 0);
            const same = limits.every(limit => limit === limits[0]);
            writes.push({ id: EVCC_CONTROL_MAPPING.smartCostLimit, val: same ? limits[0] : undefined });
        }

        for (const key of ['bufferSoc', 'bufferStartSoc', 'prioritySoc']) {
            if (!(key in daten)) {
                writes.push({ id: EVCC_CONTROL_MAPPING[key], val: undefined });
            }
        }

        for (const [lpEntry, lpData] of Object.entries(daten)) {
            if (EVCC_CONTROL_MAPPING[lpEntry]) {
                // null = kein Limit gesetzt -> 0 (entspricht "0 = delete"), daher vor der Leer-Prüfung
                writes.push({ id: EVCC_CONTROL_MAPPING[lpEntry], val: (lpData ?? 0) as ioBroker.StateValue });
                continue;
            }

            if (isIgnoredEvccEntry(lpEntry) || isEmptyEvccValue(lpData)) {
                continue;
            }

            const lpType = typeof lpData;

            if (lpType === 'object' && this.config.dissolveObjects) {
                const formattedEntry = formatEvccPathEntry(lpEntry);
                const basePath = `status.${formattedEntry}`;
                await this.ensureEvccChannel(basePath, formattedEntry);
                await this.writeEvccNestedObject(basePath, lpData as Record<string, any>, writes);
                continue;
            }

            await this.writeEvccState(`status.${lpEntry}`, lpEntry, lpData, writes);
        }

        this.clearMissing('status', presentKeys(daten), writes);
        await this.flushStates(writes);
    }

    /**
     * Hole Daten von und für Vehicle
     *
     * @param vehicleIndex
     * @param vehicleData
     */
    /**
     * Legt die Objekte eines Fahrzeugs an (einmal pro Laufzeit).
     *
     * @param vehicleIndex Fahrzeugname in evcc (z. B. db:6)
     * @param title Fahrzeugname für das Geräte-Objekt
     */
    private async createVehicleObjects(vehicleIndex: string, title: string): Promise<void> {
        this.parentTitles.set(`vehicle.${vehicleIndex}`, title);
        await this.ensureParents(vehicleParents(vehicleIndex, title));
        await this.ensureStates(`vehicle.${vehicleIndex}`, VEHICLE_STATES);
    }

    /**
     * Schreibt die Werte eines Fahrzeugs. Objekte werden nur beim ersten Aufruf angelegt.
     *
     * @param vehicleIndex Fahrzeugname in evcc (z. B. db:6)
     * @param vehicleData Fahrzeugdaten aus /api/state
     */
    async setVehicleData(vehicleIndex: string, vehicleData: Vehicle): Promise<void> {
        this.log.debug(`Vehicle mit index ${vehicleIndex} gefunden...`);
        if (!this.knownVehicles.has(vehicleIndex)) {
            await this.createVehicleObjects(vehicleIndex, vehicleData.title ?? '');
            this.knownVehicles.add(vehicleIndex);
        } else if (this.parentTitles.get(`vehicle.${vehicleIndex}`) !== (vehicleData.title ?? '')) {
            await this.extendObjectAsync(`vehicle.${vehicleIndex}`, { common: { name: vehicleData.title || vehicleIndex } });
            this.parentTitles.set(`vehicle.${vehicleIndex}`, vehicleData.title ?? '');
        }

        const base = `vehicle.${vehicleIndex}`;
        // evcc liefert den Plan als vehicles[x].plan, ältere Versionen als plans[]
        const firstPlan = vehicleData.plan ?? vehicleData.plans?.[0];
        const planTime = firstPlan?.time ? Date.parse(firstPlan.time) : NaN;

        const writes: StateWrite[] = [
            { id: `${base}.title`, val: vehicleData.title ?? '' },
            { id: `${base}.minSoc`, val: vehicleData.minSoc ?? 0 },
            { id: `${base}.limitSoc`, val: vehicleData.limitSoc ?? 100 },
            { id: `${base}.plan.active`, val: firstPlan !== undefined },
        ];
        // Ohne Plan in evcc vorbereitete Werte (planSoc/time) nicht überschreiben
        if (firstPlan) {
            writes.push({ id: `${base}.plan.planSoc`, val: firstPlan.soc });
            if (!Number.isNaN(planTime)) {
                writes.push({ id: `${base}.plan.time`, val: planTime });
            }
        }
        await this.flushStates(writes);
    }

    /**
     * Hole Daten für Ladepunkte
     *
     * @param loadpoint
     * @param index
     */
    async setLoadPointdata(loadpoint: Loadpoint, index: number, vehicles?: Record<string, any>): Promise<void> {
        //Ladepunkt kann es X fach geben
        index = index + 1; // +1 why Evcc starts with 1
        this.log.debug(`Ladepunkt mit index ` + `loadpoint.${index} gefunden...`);

        const title = typeof loadpoint.title === 'string' ? loadpoint.title : '';
        if (this.maxLoadpointIndex < index) {
            //Ladepunkt noch nicht angelegt für diesen Instanzstart
            this.log.debug(`Create loadpoint ${index} (${title})`);
            await this.createLoadPoint(index, title);
            this.maxLoadpointIndex = index;
        } else if (this.parentTitles.get(`loadpoint.${index}`) !== title) {
            // in evcc umbenannt oder Reihenfolge geändert: Gerätenamen nachziehen
            await this.extendObjectAsync(`loadpoint.${index}`, { common: { name: title || `Loadpoint ${index}` } });
            this.parentTitles.set(`loadpoint.${index}`, title);
        }

        //Update der Werte (gesammelt, gebündelt geschrieben)
        const control = `loadpoint.${index}.control`;
        const writes: StateWrite[] = [
            { id: `${control}.maxCurrent`, val: loadpoint.maxCurrent },
            { id: `${control}.minCurrent`, val: loadpoint.minCurrent },
            { id: `${control}.disableThreshold`, val: loadpoint.disableThreshold },
            { id: `${control}.enableThreshold`, val: loadpoint.enableThreshold },
            { id: `${control}.phasesConfigured`, val: loadpoint.phasesConfigured },
            { id: `${control}.smartCostLimit`, val: loadpoint.smartCostLimit ?? 0 },
            { id: `${control}.limitSoc`, val: loadpoint.limitSoc },
            { id: `${control}.vehicleName`, val: loadpoint.vehicleName },
            { id: `${control}.batteryBoost`, val: loadpoint.batteryBoost === undefined ? undefined : Boolean(loadpoint.batteryBoost) },
            { id: `${control}.batteryBoostLimit`, val: loadpoint.batteryBoostLimit },
            { id: `${control}.limitEnergy`, val: loadpoint.limitEnergy },
            { id: `${control}.priority`, val: loadpoint.priority },
        ];

        // Mode: evcc >= 0.316.0 reports smart + alwaysCharge, older versions pv/minpv
        this.smartModeApi = hasSmartModeApi(loadpoint);

        const pvControl = toPvControl(loadpoint.mode, loadpoint.alwaysCharge);
        writes.push({ id: `${control}.pvControl`, val: pvControl ?? undefined });

        writes.push({
            id: `${control}.alwaysCharge`,
            val: isAlwaysChargeValue(loadpoint.alwaysCharge) ? loadpoint.alwaysCharge : undefined,
        });

        // Ladeplan am Ladepunkt: aktiv immer, Werte nur bei gesetztem Plan (vorbereitete Werte bleiben stehen)
        const plan = resolveLoadpointPlan(loadpoint, vehicles);
        writes.push({ id: `${control}.plan.active`, val: plan.active });
        if (plan.active) {
            if (plan.time !== undefined) {
                writes.push({ id: `${control}.plan.time`, val: plan.time });
            }
            if (plan.soc !== undefined) {
                writes.push({ id: `${control}.plan.soc`, val: plan.soc });
            }
            if (plan.energy !== undefined) {
                writes.push({ id: `${control}.plan.energy`, val: plan.energy });
            }
        }

        //Alle Werte unter Status veröffentlichen
        await this.setStatusLoadPoint(loadpoint, index, writes);
        this.clearMissing(`loadpoint.${index}.status`, presentKeys(loadpoint), writes);
        await this.flushStates(writes);
    }

    async setStatusLoadPoint(loaddata: any, index: number, writes: StateWrite[]): Promise<void> {
        for (const lpEntry in loaddata) {
            if (loaddata[lpEntry] === null || loaddata[lpEntry] === undefined) {
                continue; // no value: clearMissing() empties the state if it exists
            }
            let lpType: any = typeof loaddata[lpEntry]; // get Type of Variable as String, like string/number/boolean

            let res = loaddata[lpEntry];

            if (PERIOD_STATS_FIELDS.includes(lpEntry) && isPlainObject(res)) {
                await this.setPeriodStats(`loadpoint.${index}.status`, lpEntry, res, writes);
                continue;
            }

            if (lpType === 'object') {
                res = JSON.stringify(res);
            }

            if (lpEntry === 'chargeDuration' || lpEntry === 'connectedDuration') {
                res = formatDuration(res);
                lpType = 'string';
            }

            const id = `loadpoint.${index}.status.${lpEntry}`;
            await this.ensureObjectOnce(
                id,
                {
                    type: 'state',
                    common: { name: lpEntry, read: true, write: false, ...statusCommon(lpEntry, lpType, this.currency) },
                    native: {},
                },
                'extend',
            );
            this.statusIds.add(id);

            writes.push({ id: `loadpoint.${index}.status.${lpEntry}`, val: res });
        }
    }

    /**
     * Writes a period statistic of a loadpoint (evcc >= 0.320: last24h / last7d) as single values with units.
     * Replaces the JSON state of earlier adapter versions and the old fields last24hEnergy / last7dEnergy.
     *
     * @param scope loadpoint.X.status
     * @param field last24h or last7d
     * @param stats { energy, pvEnergy, batteryEnergy, pricePerKWh, price }
     * @param writes collected writes
     */
    private async setPeriodStats(
        scope: string,
        field: string,
        stats: Record<string, unknown>,
        writes: StateWrite[],
    ): Promise<void> {
        const channel = `${scope}.${field}`;
        if (!this.knownObjects.has(channel)) {
            // earlier versions stored the whole object as JSON text in a state with the same id
            const existing = await this.getObjectAsync(channel);
            if (existing?.type === 'state') {
                await this.delObjectAsync(channel);
                this.statusIds.delete(channel);
                this.clearedIds.delete(channel);
            }
            const replaced = `${scope}.${REPLACED_BY_PERIOD_STATS[field]}`;
            if (await this.getObjectAsync(replaced)) {
                await this.delObjectAsync(replaced);
                this.statusIds.delete(replaced);
                this.clearedIds.delete(replaced);
                this.knownObjects.delete(replaced);
            }
        }
        await this.ensureEvccChannel(channel, field === 'last24h' ? 'last 24 hours' : 'last 7 days');
        for (const [key, value] of Object.entries(stats)) {
            if (typeof value !== 'number') {
                continue;
            }
            const id = `${channel}.${key}`;
            await this.ensureObjectOnce(
                id,
                {
                    type: 'state',
                    common: {
                        name: key,
                        read: true,
                        write: false,
                        ...statusCommon(statusFieldKey(id), 'number', this.currency),
                    },
                    native: {},
                },
                'extend',
            );
            this.statusIds.add(id);
            writes.push({ id, val: value });
        }
    }

    /**
     * Legt Gerät, Kanäle und beschreibbare States eines Ladepunkts an bzw. gleicht bestehende Objekte an.
     *
     * @param index Ladepunkt-Index (ab 1)
     * @param title Name des Ladepunkts in evcc
     */
    async createLoadPoint(index: number, title: string): Promise<void> {
        this.parentTitles.set(`loadpoint.${index}`, title);
        await this.ensureParents(loadpointParents(index, title));
        await this.ensureStates(`loadpoint.${index}.control`, loadpointControlStates(this.currency, PV_CONTROL_STATES));
        await this.ensureStates(`loadpoint.${index}.control.plan`, LOADPOINT_PLAN_STATES);
    }

}

if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new Evcc(options);
} else {
    // otherwise start the instance directly
    (() => new Evcc())();
}
