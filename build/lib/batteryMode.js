"use strict";
/**
 * External home battery mode (evcc REST API: POST /api/batterymode/{mode}, DELETE /api/batterymode).
 *
 * According to the evcc API documentation the external mode overrules evcc's own battery control and is
 * reset by evcc after 60 s, so the external system has to repeat the request regularly. The adapter does
 * this as long as `control.batteryMode` is not `off`.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.BATTERY_MODE_REFRESH_MS = exports.BATTERY_MODE_STATES = void 0;
exports.toBatteryModeRequest = toBatteryModeRequest;
exports.evccModeNames = evccModeNames;
exports.externalModeFromResponse = externalModeFromResponse;
/** Labels of the allowed values (common.states) */
exports.BATTERY_MODE_STATES = {
    off: 'off (evcc controls the battery)',
    normal: 'normal',
    holddischarge: 'hold discharge (no discharging)',
    charge: 'charge from grid',
    holdcharge: 'hold charge (no charging)',
    discharge: 'discharge to grid',
};
/** Old names that are still accepted in `control.batteryMode` */
// evcc 0.320 renamed `hold` to `holddischarge` and rejects the old name. Scripts written for
// adapter 0.3.3 may still write `hold`, so it stays accepted and is mapped to the new name.
const LEGACY_NAMES = { hold: 'holddischarge' };
/** Repeat interval, well below evcc's reset after 60 s */
exports.BATTERY_MODE_REFRESH_MS = 30_000;
/**
 * Checks a value written to `control.batteryMode` and maps old names to the current ones.
 *
 * @param value written value
 * @returns the mode, or null for an invalid value
 */
function toBatteryModeRequest(value) {
    if (typeof value !== 'string') {
        return null;
    }
    if (Object.prototype.hasOwnProperty.call(exports.BATTERY_MODE_STATES, value)) {
        return value;
    }
    return LEGACY_NAMES[value] ?? null;
}
/**
 * Names evcc may accept for a mode in the REST API, most likely first.
 * evcc >= 0.320 knows `holddischarge`, older versions `hold`.
 *
 * @param mode requested mode (not off)
 * @param preferLegacy true once evcc rejected the current name (older evcc)
 * @returns names to try in this order
 */
function evccModeNames(mode, preferLegacy = false) {
    const legacy = Object.keys(LEGACY_NAMES).filter(name => LEGACY_NAMES[name] === mode);
    return preferLegacy ? [...legacy, mode] : [mode, ...legacy];
}
/** evcc's BatteryMode enum in order (the API answers with the numeric value) */
const EVCC_BATTERY_MODES = ['unknown', 'normal', 'holddischarge', 'charge', 'holdcharge', 'discharge'];
/**
 * Reads the external battery mode from an evcc response.
 * evcc answers with the numeric enum value (e.g. 1 = normal), older versions possibly wrapped in `{ result }`.
 *
 * @param data response body
 * @returns mode name with current naming, or '' if evcc reports no external mode (e.g. no controllable battery)
 */
function externalModeFromResponse(data) {
    const value = data !== null && typeof data === 'object' && 'result' in data ? (data).result : data;
    const mode = typeof value === 'number' ? EVCC_BATTERY_MODES[value] : value;
    if (typeof mode !== 'string' || mode === 'unknown') {
        return '';
    }
    return LEGACY_NAMES[mode] ?? mode;
}
//# sourceMappingURL=batteryMode.js.map