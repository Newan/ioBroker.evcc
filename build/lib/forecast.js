"use strict";
/**
 * evcc 0.322 publishes the solar forecast in a new structure: `forecast.solar` is the plain time series and
 * `forecast.solarDetails` holds the scale and one entry per day. Before, `forecast.solar` was an object with
 * `scale`, `today`, `tomorrow`, `dayAfterTomorrow` and `timeseries`.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.unifyForecast = unifyForecast;
exports.isObsoleteForecast = isObsoleteForecast;
/** Names of the first three days in evcc before 0.322, used as data point ids */
const DAY_NAMES = ['today', 'tomorrow', 'dayAfterTomorrow'];
/**
 * Brings the solar forecast of evcc 0.322 and newer into the structure of older versions, so the data points
 * below `status.Forecast.Solar` keep their ids and content. All days are available as `days`.
 *
 * @param forecast evcc forecast, is not changed
 * @returns forecast in the structure of evcc before 0.322
 */
function unifyForecast(forecast) {
    const { solar, solarDetails, ...others } = forecast;
    if (!solarDetails && !Array.isArray(solar)) {
        // older evcc version or no solar forecast configured
        return solar ? forecast : others;
    }
    const unified = { ...solarDetails };
    if (solarDetails && !('today' in solarDetails)) {
        DAY_NAMES.forEach((name, index) => {
            const day = solarDetails.days?.[index];
            unified[name] = { energy: day?.energy ?? 0, complete: day?.complete ?? false };
        });
    }
    if (solar) {
        unified.timeseries = solar;
    }
    return { ...others, solar: unified };
}
/**
 * Tells whether an object was created by an adapter version that did not know the structure of evcc 0.322:
 * one state per entry of the time series and the channel `SolarDetails`.
 *
 * @param id object id (relative to the instance)
 * @returns true if the object is not used anymore
 */
function isObsoleteForecast(id) {
    return /^status\.Forecast\.(Solar\.\d+|SolarDetails(\..+)?)$/.test(id);
}
//# sourceMappingURL=forecast.js.map