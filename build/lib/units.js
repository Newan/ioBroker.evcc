"use strict";
/**
 * Units and roles for evcc status values.
 *
 * Only fields whose unit was verified against a live evcc 0.316 instance (incl. an active charging session)
 * are listed. Unknown fields keep role "value" without unit.
 * Note: evcc mixes units, e.g. chargeTotalImport/pvEnergy are kWh, chargedEnergy/todayEnergy are Wh.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.REPLACED_BY_PERIOD_STATS = exports.PERIOD_STATS_FIELDS = exports.EVCC_FIELD_META = exports.CURRENCY_PLACEHOLDER = void 0;
exports.statusFieldKey = statusFieldKey;
exports.currencySymbol = currencySymbol;
exports.getFieldMeta = getFieldMeta;
exports.stateType = stateType;
exports.statusCommon = statusCommon;
/** Placeholder replaced by the currency configured in evcc. */
exports.CURRENCY_PLACEHOLDER = '{currency}';
const power = { unit: 'W', role: 'value.power' };
const energyWh = { unit: 'Wh', role: 'value.energy' };
const energyKWh = { unit: 'kWh', role: 'value.energy' };
const percent = { unit: '%', role: 'value' };
const current = { unit: 'A', role: 'value.current' };
const seconds = { unit: 's', role: 'value.interval' };
const remaining = { unit: 's', role: 'value.timer' };
const distance = { unit: 'km', role: 'value.distance' };
const pricePerKWh = { unit: `${exports.CURRENCY_PLACEHOLDER}/kWh`, role: 'value' };
const co2 = { unit: 'g/kWh', role: 'value' };
/** Field name (as in /api/state) -> unit/role. Used for site (status.*) and loadpoint (loadpoint.X.status.*) values. */
exports.EVCC_FIELD_META = {
    // power (W)
    homePower: power,
    pvPower: power,
    chargePower: power,
    residualPower: power,
    enableThreshold: power,
    disableThreshold: power,
    gridExportLimit: power,
    gridPeak: power,
    gridPeakBaseline: power,
    gridPeakTarget: power,
    // energy
    chargedEnergy: energyWh,
    sessionEnergy: energyWh,
    chargeRemainingEnergy: energyWh,
    todayEnergy: energyWh,
    last24hEnergy: energyWh,
    last7dEnergy: energyWh,
    chargeTotalImport: energyKWh,
    pvEnergy: energyKWh,
    // state of charge / percent
    vehicleSoc: { unit: '%', role: 'value.battery' },
    limitSoc: percent,
    effectiveLimitSoc: percent,
    minSoc: percent,
    effectiveMinSoc: percent,
    vehicleLimitSoc: percent,
    bufferSoc: percent,
    bufferStartSoc: percent,
    prioritySoc: percent,
    sessionSolarPercentage: percent,
    // current (A)
    minCurrent: current,
    maxCurrent: current,
    effectiveMinCurrent: current,
    effectiveMaxCurrent: current,
    offeredCurrent: current,
    // durations (s)
    enableDelay: seconds,
    disableDelay: seconds,
    chargeRemainingDuration: remaining,
    phaseRemaining: remaining,
    pvRemaining: remaining,
    // distance (km)
    vehicleRange: distance,
    vehicleOdometer: distance,
    // tariffs / prices
    tariffGrid: pricePerKWh,
    tariffFeedIn: pricePerKWh,
    tariffPriceHome: pricePerKWh,
    tariffPriceLoadpoints: pricePerKWh,
    sessionPricePerKWh: pricePerKWh,
    sessionPrice: { unit: exports.CURRENCY_PLACEHOLDER, role: 'value' },
    tariffCo2: co2,
    tariffCo2Home: co2,
    tariffCo2Loadpoints: co2,
    sessionCo2PerKWh: co2,
    tariffTemperature: { unit: '°C', role: 'value.temperature' },
    // values below a period statistic (loadpoint.X.status.last24h.*), see PERIOD_STATS_FIELDS
    'period.energy': energyWh,
    'period.pvEnergy': energyWh,
    'period.batteryEnergy': energyWh,
    'period.pricePerKWh': pricePerKWh,
    'period.price': { unit: exports.CURRENCY_PLACEHOLDER, role: 'value' },
};
/**
 * Loadpoint fields that evcc (>= 0.320) reports as period statistics object
 * ({ energy, pvEnergy, batteryEnergy, pricePerKWh, price }). They replace last24hEnergy / last7dEnergy.
 */
exports.PERIOD_STATS_FIELDS = ['last24h', 'last7d'];
/** Fields replaced by the period statistics, removed once evcc reports the new ones */
exports.REPLACED_BY_PERIOD_STATS = {
    last24h: 'last24hEnergy',
    last7d: 'last7dEnergy',
};
/**
 * Key for EVCC_FIELD_META of a status state id. Values inside a period statistic get the prefix `period.`,
 * because e.g. pvEnergy there is Wh, while the site value pvEnergy is kWh.
 *
 * @param id state id, e.g. loadpoint.1.status.last24h.pvEnergy or status.pvPower
 * @returns field key, e.g. period.pvEnergy or pvPower
 */
function statusFieldKey(id) {
    const parts = id.split('.');
    const field = parts[parts.length - 1] ?? '';
    const parent = parts[parts.length - 2] ?? '';
    return exports.PERIOD_STATS_FIELDS.includes(parent) && parts[parts.length - 3] === 'status' ? `period.${field}` : field;
}
/**
 * Maps an ISO currency code to a display symbol.
 *
 * @param currency currency code from evcc (e.g. EUR)
 * @returns symbol (€, CHF …) or the code itself
 */
function currencySymbol(currency) {
    const symbols = { EUR: '€', USD: '$', GBP: '£' };
    return typeof currency === 'string' && currency !== '' ? (symbols[currency] ?? currency) : '€';
}
/**
 * Returns unit and role for a status field.
 *
 * @param field field name as in /api/state
 * @param valueType typeof the value (unit only for numbers)
 * @param currency currency symbol used for price units
 * @returns unit (optional) and role (indicator for booleans, json for objects, text for strings)
 */
function getFieldMeta(field, valueType, currency = '€') {
    if (valueType === 'boolean') {
        return { role: 'indicator' };
    }
    if (valueType === 'object') {
        return { role: 'json' };
    }
    if (valueType === 'string') {
        return { role: 'text' };
    }
    const meta = exports.EVCC_FIELD_META[field];
    if (!meta || valueType !== 'number') {
        return { role: 'value' };
    }
    return meta.unit ? { role: meta.role, unit: meta.unit.replace(exports.CURRENCY_PLACEHOLDER, currency) } : { role: meta.role };
}
/**
 * ioBroker state type for an evcc value. Objects and arrays are stored as JSON string.
 *
 * @param valueType typeof the value
 * @returns common.type
 */
function stateType(valueType) {
    return valueType === 'object' ? 'string' : valueType;
}
/**
 * Expected common of a read-only status state, used when creating it and to update objects of older versions.
 *
 * @param field field name as in /api/state
 * @param valueType typeof the value, or common.type of an existing object (object/json/array = JSON string)
 * @param currency currency symbol used for price units
 * @returns role, type and unit (optional)
 */
function statusCommon(field, valueType, currency = '€') {
    const jsonTypes = ['object', 'json', 'array'];
    const type = jsonTypes.includes(valueType) ? 'object' : valueType;
    return { ...getFieldMeta(field, type, currency), type: stateType(type) };
}
//# sourceMappingURL=units.js.map