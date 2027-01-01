"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const utils = __importStar(require("@iobroker/adapter-core"));
const axios_1 = __importDefault(require("axios"));
const tools_1 = require("./lib/tools");
const units_1 = require("./lib/units");
const stale_1 = require("./lib/stale");
const forecast_1 = require("./lib/forecast");
const structure_1 = require("./lib/structure");
const socket_1 = require("./lib/socket");
const writeCache_1 = require("./lib/writeCache");
const batteryMode_1 = require("./lib/batteryMode");
const objects_1 = require("./lib/objects");
const plan_1 = require("./lib/plan");
const sendEvcc_1 = require("./lib/sendEvcc");
const mode_1 = require("./lib/mode");
/** Anzahl gleichzeitiger setState-Aufrufe beim Schreiben einer Abfrage */
const WRITE_CONCURRENCY = 50;
/**
 * Checks for a plain object (not null, not an array).
 *
 * @param value value from evcc
 * @returns true for { ... }
 */
function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/**
 * Felder, die evcc mit einem Wert meldet (null zählt als nicht gemeldet, so meldet die Live-Verbindung entfallene Werte).
 *
 * @param data evcc-Objekt
 * @returns Feldnamen
 */
function presentKeys(data) {
    return Object.entries(data)
        .filter(([, value]) => value !== null && value !== undefined)
        .map(([key]) => key);
}
/** Buttons (write-only): Auslösen wird mit ack = true bestätigt */
const BUTTON_ACTIONS = new Set(['off', 'now', 'smart', 'min', 'pv']);
/** Beschriftung der pvControl-Werte */
const PV_CONTROL_STATES = {
    [mode_1.PvControl.Off]: 'off',
    [mode_1.PvControl.Smart]: 'smart (pv)',
    [mode_1.PvControl.SmartAlwaysCharge]: 'smart + always charge (min+pv)',
    [mode_1.PvControl.Now]: 'now',
};
class Evcc extends utils.Adapter {
    ip = '';
    polltime = 0;
    timeout = 1000;
    maxLoadpointIndex = -1;
    adapterIntervals; //halten von allen Intervallen
    evcc;
    adapterStart = false;
    /** true when evcc >= 0.316.0 (smart + alwaysCharge), detected on every poll */
    smartModeApi = false;
    /** Objekte, die in dieser Laufzeit schon angelegt/angepasst wurden: id -> Signatur (Objekt-Typ + State-Typ) */
    knownObjects = new Map();
    /** Fahrzeuge, deren Objekte und Subscriptions schon angelegt wurden */
    knownVehicles = new Set();
    /** verhindert überlappende Abfragen, falls evcc langsamer antwortet als das Intervall */
    pollRunning = false;
    /** Währungssymbol aus evcc (für Preis-Einheiten) */
    currency = '€';
    /** Währung, mit der die Preis-Limits unter control angelegt wurden */
    controlCurrency = '';
    /** Verbindungszustand zu evcc (undefined = noch keine Abfrage), für einmalige Log-Meldungen */
    evccReachable = undefined;
    /** bekannte Status-States (status.*, loadpoint.X.status.*), relativ zur Instanz */
    statusIds = new Set();
    /** Status-States, die evcc nicht mehr liefert und die schon auf null gesetzt wurden */
    clearedIds = new Set();
    /** Name (evcc-Titel) je angelegtem Ladepunkt / Fahrzeug, um Umbenennungen in evcc zu übernehmen */
    parentTitles = new Map();
    /** true bis der Objektbaum nach dem Start bzw. nach einem evcc-Neustart mit evcc abgeglichen wurde */
    structureSyncPending = true;
    /** Externer Hausakku-Modus, den der Adapter wiederholt an evcc sendet (evcc setzt ihn nach 60 s zurück) */
    batteryModeTimer = undefined;
    /** Requested external battery mode, off = evcc controls the battery */
    batteryMode = 'off';
    /** Control states written by users or scripts (ack = false) that were not confirmed yet */
    unconfirmed = new Set();
    /** Live-Verbindung (WebSocket): evcc schickt Änderungen sofort, die Abfrage per REST ist dann nur Rückfall */
    socket = undefined;
    /** zuletzt von evcc per WebSocket erhaltener Gesamtzustand, wird gebündelt verarbeitet */
    pendingSocketState = undefined;
    processTimer = undefined;
    /** true während ein evcc-Zustand verarbeitet wird (REST oder WebSocket), nie parallel */
    processing = false;
    /** true während die Live-Verbindung Daten liefert (für eine einmalige Log-Info je Verbindung) */
    socketActive = false;
    /** zuletzt geschriebene Werte: unveränderte Werte werden nicht erneut geschrieben */
    writeCache = new writeCache_1.WriteCache();
    /** true sobald der Adapter beendet wird: laufende Abfrage schreibt nichts mehr */
    stopping = false;
    constructor(options = {}) {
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
    async onReady() {
        const host = (0, tools_1.normalizeHost)(this.config.ip);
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
        }
        else {
            this.log.error('Wrong Polltime (polltime < 0), adapter stop');
            return;
        }
        this.evcc = new sendEvcc_1.SendEvcc(this.ip, this.timeout, this.log);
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
    onUnload(callback) {
        this.stopping = true;
        try {
            this.clearInterval(this.adapterIntervals);
            this.clearInterval(this.batteryModeTimer);
            this.clearTimeout(this.processTimer);
            this.socket?.stop();
            callback();
        }
        catch {
            callback();
        }
    }
    /**
     * Handles messages from the admin config page (sendTo button "Test connection").
     *
     * @param obj message from admin
     */
    async onMessage(obj) {
        if (!obj || typeof obj !== 'object' || !obj.callback) {
            return;
        }
        if (obj.command !== 'testConnection') {
            // the sender waits for an answer, also to a command the adapter does not know
            this.sendTo(obj.from, obj.command, { error: 'unknown command' }, obj.callback);
            return;
        }
        const reply = (response) => {
            this.sendTo(obj.from, obj.command, response, obj.callback);
        };
        let message = {};
        try {
            message = (typeof obj.message === 'string' ? JSON.parse(obj.message) : obj.message) ?? {};
        }
        catch {
            message = {};
        }
        // Antworttexte in Systemsprache (de/en), andere Sprachen erhalten Englisch
        const systemConfig = await this.getForeignObjectAsync('system.config');
        const de = systemConfig?.common?.language === 'de';
        const host = (0, tools_1.normalizeHost)(message.ip);
        const port = Number(message.port);
        if (host === '' || !Number.isInteger(port) || port < 1 || port > 65535) {
            reply({ error: de ? 'Bitte gültigen Host / IP und Port eingeben.' : 'Please enter a valid host / IP and port.' });
            return;
        }
        const url = `http://${host}:${port}`;
        try {
            const response = await axios_1.default.get(`${url}/api/state`, { timeout: 5000 });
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
        }
        catch (error) {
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
    async flushStates(writes) {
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
            const results = await Promise.allSettled(valid.slice(i, i + WRITE_CONCURRENCY).map(w => this.setStateAsync(w.id, { val: w.val, ack: true })));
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
    onStateChange(id, state) {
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
        let index;
        let group;
        let action;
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
        const doAction = (msg, fn, ...args) => {
            this.log.info(`${msg}${index !== undefined ? ` on loadpointindex: ${index}` : ''}`);
            // an die SendEvcc-Instanz binden (vorher: Adapter-Instanz, funktionierte nur zufällig über gleichnamige Felder)
            fn.apply(this.evcc, args);
        };
        // --- Fahrzeug-bezogene Gruppen ---
        // vehicle.<name>.<action> (5 Teile) bzw. vehicle.<name>.plan.<action> (6 Teile)
        if (group === 'vehicle') {
            const vehicleMap = {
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
            const evccRootMap = {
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
            const pvMap = {
                [mode_1.PvControl.Off]: () => void this.setChargeMode(index, 'off'),
                [mode_1.PvControl.Smart]: () => void this.setChargeMode(index, 'smart', 'off'),
                [mode_1.PvControl.SmartAlwaysCharge]: () => void this.setChargeMode(index, 'smart', 'on'),
                [mode_1.PvControl.Now]: () => void this.setChargeMode(index, 'now'),
            };
            return pvMap[Number(val)]?.();
        }
        // --- Direktes Mapping für einfache Fälle ---
        const actionMap = {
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
            smartCostLimit: () => doAction('Set smartCostLimit', this.evcc.setEvccsmartCostLimitLoadpoint, index, val),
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
    async handleVehiclePlan(vehicle, action, val) {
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
    async handleLoadpointPlan(index, action, val) {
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
            }
            else {
                await this.evcc.deleteLoadpointEnergyPlan(index);
            }
            return;
        }
        const read = async (key) => Number(action === key ? val : (await this.getStateAsync(`${base}.${key}`))?.val);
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
        const time = (0, plan_1.planTimeOrDefault)(await read('time'));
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
    async setChargeMode(index, mode, alwaysCharge) {
        if (index === undefined) {
            this.log.warn(`Cannot set mode ${mode}: missing loadpoint index`);
            return;
        }
        this.log.info(`Set mode ${mode}${alwaysCharge ? ` (alwaysCharge ${alwaysCharge})` : ''} on loadpointindex: ${index}`);
        if (!this.smartModeApi) {
            let legacyMode = mode;
            if (mode === 'smart') {
                legacyMode = alwaysCharge === 'on' || alwaysCharge === 'once' ? 'minpv' : 'pv';
            }
            await this.evcc.setEvccMode(index, legacyMode);
            return;
        }
        const ok = await this.evcc.setEvccMode(index, mode);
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
    async setAlwaysCharge(index, value) {
        if (index === undefined) {
            this.log.warn('Cannot set alwaysCharge: missing loadpoint index');
            return;
        }
        if (!(0, mode_1.isAlwaysChargeValue)(value)) {
            this.log.warn(`Invalid alwaysCharge value "${String(value)}", allowed: ${mode_1.ALWAYS_CHARGE_VALUES.join(', ')}`);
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
    async getEvccData() {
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
            const response = await (0, axios_1.default)(`http://${this.ip}/api/state`, { timeout: this.timeout });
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
        }
        catch (error) {
            if (this.stopping) {
                // Beim Beenden ist die Datenbank ggf. schon geschlossen: kein Fehler
                return;
            }
            const reason = (0, tools_1.describeRequestError)(error);
            if (reason === null) {
                // kein Verbindungsproblem, sondern ein Fehler beim Verarbeiten der Daten
                this.log.error(error?.message ?? String(error));
            }
            else if (this.evccReachable !== false) {
                // evcc nicht erreichbar (z. B. Neustart/Update): einmal warnen, info.connection zeigt den Zustand
                this.log.warn(`evcc at http://${this.ip} not reachable (${reason}), retrying every ${this.polltime} s`);
            }
            else {
                this.log.debug(`evcc still not reachable (${reason})`);
            }
            if (reason !== null) {
                this.evccReachable = false;
                // evcc startet ggf. mit geänderter Konfiguration neu: danach Objektbaum erneut abgleichen
                this.structureSyncPending = true;
            }
            await this.setStateChangedAsync('info.connection', false, true);
        }
        finally {
            this.pollRunning = false;
        }
    }
    /**
     * Verarbeitet einen kompletten evcc-Zustand (aus REST oder WebSocket) und schreibt geänderte Werte.
     *
     * @param data Zustand wie GET /api/state
     */
    async processState(data) {
        // flache Kopie: die Live-Verbindung behält ihren Zustand, Änderungen hier dürfen ihn nicht verfälschen
        const respData = { ...data };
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
            const loadpoints = Array.isArray(respData.loadpoints) ? respData.loadpoints : [];
            for (const [index, loadpoint] of loadpoints.entries()) {
                await this.setLoadPointdata(loadpoint, index, respData.vehicles);
            }
            for (const [vehicleKey, vehicle] of Object.entries(respData.vehicles ?? {})) {
                await this.setVehicleData(vehicleKey, vehicle);
            }
            // Objektbaum einmal nach dem Start und nach jedem evcc-Neustart abgleichen (entfernte Ladepunkte/Fahrzeuge)
            if (this.structureSyncPending && respData.startupCompleted !== false) {
                await this.removeObsoleteObjects(loadpoints.length, Object.keys(respData.vehicles ?? {}));
                this.structureSyncPending = false;
            }
        }
        finally {
            this.processing = false;
        }
    }
    /**
     * Merkt sich die Verbindung zu evcc als bestehend (Log-Info nach einem Ausfall, info.connection).
     */
    async markReachable() {
        if (this.evccReachable === false) {
            this.log.info(`Connection to evcc at http://${this.ip} restored`);
        }
        this.evccReachable = true;
        await this.setStateChangedAsync('info.connection', true, true);
    }
    /**
     * Öffnet die Live-Verbindung (WebSocket). Fällt sie aus, übernimmt die Abfrage per REST im Intervall.
     */
    startSocket() {
        this.socket = new socket_1.EvccSocket(`ws://${this.ip}/ws`, {
            onState: state => this.scheduleSocketProcessing(state),
            onDisconnect: reason => {
                this.socketActive = false;
                this.log.debug(`Live connection to evcc closed (${reason}), using polling until it is back`);
                // evcc startet ggf. mit geänderter Konfiguration neu: danach Objektbaum erneut abgleichen
                this.structureSyncPending = true;
                void this.getEvccData();
            },
            log: message => this.log.debug(message),
        }, {
            timers: {
                setTimeout: (cb, ms) => this.setTimeout(cb, ms),
                clearTimeout: handle => this.clearTimeout(handle),
                setInterval: (cb, ms) => this.setInterval(cb, ms),
                clearInterval: handle => this.clearInterval(handle),
            },
        });
        this.socket.start();
    }
    /**
     * Bündelt die Live-Nachrichten eines evcc-Regelzyklus und verarbeitet sie einmal.
     *
     * @param state aktueller Gesamtzustand der Live-Verbindung
     */
    scheduleSocketProcessing(state) {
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
    async processSocketState() {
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
        }
        catch (error) {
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
    async removeObsoleteObjects(loadpointCount, vehicleNames) {
        const objects = await this.getAdapterObjectsAsync();
        const ids = Object.keys(objects).map(id => id.slice(this.namespace.length + 1));
        const obsolete = (0, structure_1.findObsolete)(ids, loadpointCount, vehicleNames);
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
    forgetObjects(prefix) {
        const inside = (id) => id === prefix || id.startsWith(`${prefix}.`);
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
    async resumeBatteryMode() {
        const state = await this.getStateAsync('control.batteryMode');
        const mode = (0, batteryMode_1.toBatteryModeRequest)(state?.val);
        if (mode && mode !== 'off') {
            this.log.info(`Home battery mode "${mode}" is set in control.batteryMode, continuing it`);
            await this.setBatteryMode(mode);
        }
        else if (state && (!mode || !state.ack)) {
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
    async setBatteryMode(value) {
        // old names (hold) are mapped to the current name
        const val = (0, batteryMode_1.toBatteryModeRequest)(value);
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
    async confirmBatteryMode(mode, result) {
        if (mode !== 'off' && result !== mode) {
            this.log.warn(`evcc did not accept home battery mode "${mode}" – a battery that evcc can control is required`);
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
    startBatteryModeRefresh(mode, confirmed) {
        const refresh = async () => {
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
        this.batteryModeTimer = this.setInterval(() => void refresh(), batteryMode_1.BATTERY_MODE_REFRESH_MS);
    }
    /**
     * Gleicht beim Start alle vorhandenen Status-Objekte an die aktuellen Rollen/Typen an und merkt sie sich.
     * Felder, die evcc gerade nicht liefert, würden sonst erst angepasst, wenn evcc sie wieder sendet.
     */
    async alignStatusObjects() {
        const objects = await this.getAdapterObjectsAsync();
        for (const [fullId, obj] of Object.entries(objects)) {
            const id = fullId.slice(this.namespace.length + 1);
            if (!(0, stale_1.statusKeyOf)(id)) {
                continue;
            }
            if ((0, forecast_1.isObsoleteForecast)(id)) {
                await this.delObjectAsync(id);
                continue;
            }
            if (obj.type === 'channel' && obj.common.role !== undefined) {
                // Kanäle haben keine State-Rolle (ältere Versionen setzten role: value)
                const { role: _role, ...common } = obj.common;
                await this.setObjectAsync(id, { type: 'channel', common, native: obj.native ?? {} });
                continue;
            }
            if (obj.type !== 'state') {
                continue;
            }
            this.statusIds.add(id);
            const common = obj.common;
            const expected = (0, units_1.statusCommon)((0, units_1.statusFieldKey)(id), common.type ?? 'mixed', this.currency);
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
    clearMissing(scope, presentKeys, writes) {
        const missing = new Set((0, stale_1.findMissing)(this.statusIds, scope, presentKeys));
        for (const id of missing) {
            if (!this.clearedIds.has(id)) {
                writes.push({ id, val: null });
                this.clearedIds.add(id);
            }
        }
        for (const id of this.clearedIds) {
            if ((0, stale_1.statusKeyOf)(id)?.scope === scope && !missing.has(id)) {
                this.clearedIds.delete(id);
            }
        }
    }
    /**
     * Legt die beschreibbaren Site-States unter control an bzw. gleicht Rolle/Einheit bestehender Objekte an.
     */
    async createEvccControl() {
        await this.ensureParents([{ id: 'control', type: 'channel', name: 'Control' }]);
        await this.ensureStates('control', (0, objects_1.siteControlStates)(this.currency));
        this.controlCurrency = this.currency;
    }
    /**
     * Legt Ordner, Geräte und Kanäle an bzw. aktualisiert deren Namen (einmal pro Laufzeit).
     *
     * @param parents Elternobjekte, äußerstes zuerst
     */
    async ensureParents(parents) {
        for (const parent of parents) {
            await this.ensureObjectOnce(parent.id, { type: parent.type, common: { name: parent.name }, native: {} }, 'extend');
        }
    }
    /**
     * Legt beschreibbare States an bzw. gleicht Rolle, Einheit und Grenzen bestehender Objekte an.
     * extendObject ändert keine Werte, VIS und Skripte bleiben unberührt.
     *
     * @param base Elternpfad (z. B. loadpoint.1.control)
     * @param states State-Definitionen
     */
    async ensureStates(base, states) {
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
    async replaceStatesList(id, states) {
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
        obj.common.states = states;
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
    async ensureObjectOnce(id, obj, mode = 'notExists') {
        const signature = `${obj.type}:${obj.common?.type ?? ''}`;
        if (this.knownObjects.get(id) === signature) {
            return;
        }
        if (mode === 'extend') {
            await this.extendObjectAsync(id, obj);
        }
        else {
            await this.setObjectNotExistsAsync(id, obj);
        }
        this.knownObjects.set(id, signature);
    }
    async ensureEvccChannel(path, name) {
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
    async ensureEvccState(path, name, type) {
        await this.ensureObjectOnce(path, {
            type: 'state',
            common: { name, read: true, write: false, ...(0, units_1.statusCommon)(name, type, this.currency) },
            native: {},
        }, 'extend');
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
    async writeEvccState(path, name, value, writes) {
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
    async writeEvccNestedObject(basePath, data, writes) {
        for (const [entry, value] of Object.entries(data)) {
            if (value === undefined || (0, tools_1.isIgnoredEvccEntry)(entry)) {
                continue;
            }
            const formattedEntry = (0, tools_1.formatEvccPathEntry)(entry);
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
    async setStatusEvcc(daten) {
        this.currency = (0, units_1.currencySymbol)(daten.currency);
        if (this.currency !== this.controlCurrency) {
            // control wird vor der ersten Abfrage angelegt: Einheit an die Währung aus evcc anpassen
            for (const id of ['control.smartCostLimit', 'control.batteryGridChargeLimit']) {
                await this.extendObjectAsync(id, { common: { unit: (0, objects_1.priceUnit)(this.currency) } });
            }
            this.controlCurrency = this.currency;
        }
        const writes = [];
        // Handle forecast conditionally when weatherForecast is enabled
        if (this.config.weatherForecast && daten.forecast && !(0, tools_1.isEmptyEvccValue)(daten.forecast)) {
            const forecastData = daten.forecast;
            if (typeof forecastData === 'object') {
                const basePath = 'status.Forecast';
                await this.ensureEvccChannel(basePath, 'Forecast');
                await this.writeEvccNestedObject(basePath, (0, forecast_1.unifyForecast)(forecastData), writes);
            }
            else {
                await this.writeEvccState('status.forecast', 'forecast', forecastData, writes);
            }
        }
        // evcc lässt nicht gesetzte globale Limits ganz weg -> ohne das bliebe nach dem Löschen der alte Wert stehen
        if (!('batteryGridChargeLimit' in daten)) {
            writes.push({ id: tools_1.EVCC_CONTROL_MAPPING.batteryGridChargeLimit, val: 0 });
        }
        // Ein globales smartCostLimit gibt es in /api/state nicht (evcc setzt es je Ladepunkt).
        // Haben alle Ladepunkte denselben Wert, wird dieser angezeigt, sonst bleibt der State unverändert.
        if (!('smartCostLimit' in daten) && Array.isArray(daten.loadpoints) && daten.loadpoints.length > 0) {
            const limits = daten.loadpoints.map(lp => lp.smartCostLimit ?? 0);
            const same = limits.every(limit => limit === limits[0]);
            writes.push({ id: tools_1.EVCC_CONTROL_MAPPING.smartCostLimit, val: same ? limits[0] : undefined });
        }
        for (const key of ['bufferSoc', 'bufferStartSoc', 'prioritySoc']) {
            if (!(key in daten)) {
                writes.push({ id: tools_1.EVCC_CONTROL_MAPPING[key], val: undefined });
            }
        }
        for (const [lpEntry, lpData] of Object.entries(daten)) {
            if (tools_1.EVCC_CONTROL_MAPPING[lpEntry]) {
                // null = kein Limit gesetzt -> 0 (entspricht "0 = delete"), daher vor der Leer-Prüfung
                writes.push({ id: tools_1.EVCC_CONTROL_MAPPING[lpEntry], val: (lpData ?? 0) });
                continue;
            }
            if ((0, tools_1.isIgnoredEvccEntry)(lpEntry) || (0, tools_1.isEmptyEvccValue)(lpData)) {
                continue;
            }
            const lpType = typeof lpData;
            if (lpType === 'object' && this.config.dissolveObjects) {
                const formattedEntry = (0, tools_1.formatEvccPathEntry)(lpEntry);
                const basePath = `status.${formattedEntry}`;
                await this.ensureEvccChannel(basePath, formattedEntry);
                await this.writeEvccNestedObject(basePath, lpData, writes);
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
    async createVehicleObjects(vehicleIndex, title) {
        this.parentTitles.set(`vehicle.${vehicleIndex}`, title);
        await this.ensureParents((0, objects_1.vehicleParents)(vehicleIndex, title));
        await this.ensureStates(`vehicle.${vehicleIndex}`, objects_1.VEHICLE_STATES);
    }
    /**
     * Schreibt die Werte eines Fahrzeugs. Objekte werden nur beim ersten Aufruf angelegt.
     *
     * @param vehicleIndex Fahrzeugname in evcc (z. B. db:6)
     * @param vehicleData Fahrzeugdaten aus /api/state
     */
    async setVehicleData(vehicleIndex, vehicleData) {
        this.log.debug(`Vehicle mit index ${vehicleIndex} gefunden...`);
        if (!this.knownVehicles.has(vehicleIndex)) {
            await this.createVehicleObjects(vehicleIndex, vehicleData.title ?? '');
            this.knownVehicles.add(vehicleIndex);
        }
        else if (this.parentTitles.get(`vehicle.${vehicleIndex}`) !== (vehicleData.title ?? '')) {
            await this.extendObjectAsync(`vehicle.${vehicleIndex}`, { common: { name: vehicleData.title || vehicleIndex } });
            this.parentTitles.set(`vehicle.${vehicleIndex}`, vehicleData.title ?? '');
        }
        const base = `vehicle.${vehicleIndex}`;
        // evcc liefert den Plan als vehicles[x].plan, ältere Versionen als plans[]
        const firstPlan = vehicleData.plan ?? vehicleData.plans?.[0];
        const planTime = firstPlan?.time ? Date.parse(firstPlan.time) : NaN;
        const writes = [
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
    async setLoadPointdata(loadpoint, index, vehicles) {
        //Ladepunkt kann es X fach geben
        index = index + 1; // +1 why Evcc starts with 1
        this.log.debug(`Ladepunkt mit index ` + `loadpoint.${index} gefunden...`);
        const title = typeof loadpoint.title === 'string' ? loadpoint.title : '';
        if (this.maxLoadpointIndex < index) {
            //Ladepunkt noch nicht angelegt für diesen Instanzstart
            this.log.debug(`Create loadpoint ${index} (${title})`);
            await this.createLoadPoint(index, title);
            this.maxLoadpointIndex = index;
        }
        else if (this.parentTitles.get(`loadpoint.${index}`) !== title) {
            // in evcc umbenannt oder Reihenfolge geändert: Gerätenamen nachziehen
            await this.extendObjectAsync(`loadpoint.${index}`, { common: { name: title || `Loadpoint ${index}` } });
            this.parentTitles.set(`loadpoint.${index}`, title);
        }
        //Update der Werte (gesammelt, gebündelt geschrieben)
        const control = `loadpoint.${index}.control`;
        const writes = [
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
        this.smartModeApi = (0, mode_1.hasSmartModeApi)(loadpoint);
        const pvControl = (0, mode_1.toPvControl)(loadpoint.mode, loadpoint.alwaysCharge);
        writes.push({ id: `${control}.pvControl`, val: pvControl ?? undefined });
        writes.push({
            id: `${control}.alwaysCharge`,
            val: (0, mode_1.isAlwaysChargeValue)(loadpoint.alwaysCharge) ? loadpoint.alwaysCharge : undefined,
        });
        // Ladeplan am Ladepunkt: aktiv immer, Werte nur bei gesetztem Plan (vorbereitete Werte bleiben stehen)
        const plan = (0, plan_1.resolveLoadpointPlan)(loadpoint, vehicles);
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
    async setStatusLoadPoint(loaddata, index, writes) {
        for (const lpEntry in loaddata) {
            if (loaddata[lpEntry] === null || loaddata[lpEntry] === undefined) {
                continue; // no value: clearMissing() empties the state if it exists
            }
            let lpType = typeof loaddata[lpEntry]; // get Type of Variable as String, like string/number/boolean
            let res = loaddata[lpEntry];
            if (units_1.PERIOD_STATS_FIELDS.includes(lpEntry) && isPlainObject(res)) {
                await this.setPeriodStats(`loadpoint.${index}.status`, lpEntry, res, writes);
                continue;
            }
            if (lpType === 'object') {
                res = JSON.stringify(res);
            }
            if (lpEntry === 'chargeDuration' || lpEntry === 'connectedDuration') {
                res = (0, tools_1.formatDuration)(res);
                lpType = 'string';
            }
            const id = `loadpoint.${index}.status.${lpEntry}`;
            await this.ensureObjectOnce(id, {
                type: 'state',
                common: { name: lpEntry, read: true, write: false, ...(0, units_1.statusCommon)(lpEntry, lpType, this.currency) },
                native: {},
            }, 'extend');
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
    async setPeriodStats(scope, field, stats, writes) {
        const channel = `${scope}.${field}`;
        if (!this.knownObjects.has(channel)) {
            // earlier versions stored the whole object as JSON text in a state with the same id
            const existing = await this.getObjectAsync(channel);
            if (existing?.type === 'state') {
                await this.delObjectAsync(channel);
                this.statusIds.delete(channel);
                this.clearedIds.delete(channel);
            }
            const replaced = `${scope}.${units_1.REPLACED_BY_PERIOD_STATS[field]}`;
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
            await this.ensureObjectOnce(id, {
                type: 'state',
                common: {
                    name: key,
                    read: true,
                    write: false,
                    ...(0, units_1.statusCommon)((0, units_1.statusFieldKey)(id), 'number', this.currency),
                },
                native: {},
            }, 'extend');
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
    async createLoadPoint(index, title) {
        this.parentTitles.set(`loadpoint.${index}`, title);
        await this.ensureParents((0, objects_1.loadpointParents)(index, title));
        await this.ensureStates(`loadpoint.${index}.control`, (0, objects_1.loadpointControlStates)(this.currency, PV_CONTROL_STATES));
        await this.ensureStates(`loadpoint.${index}.control.plan`, objects_1.LOADPOINT_PLAN_STATES);
    }
}
if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options) => new Evcc(options);
}
else {
    // otherwise start the instance directly
    (() => new Evcc())();
}
//# sourceMappingURL=main.js.map