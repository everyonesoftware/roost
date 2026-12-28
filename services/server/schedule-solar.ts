const minute = 60_000;
const dayMs = 24 * 60 * minute;
const radians = Math.PI / 180;

export const solarKinds = [
  'astronomical_night_end', 'civil_dawn', 'am_golden_hour_start', 'sunrise', 'am_golden_hour_end',
  'solar_noon', 'pm_golden_hour_start', 'sunset', 'pm_golden_hour_end', 'civil_dusk',
  'astronomical_night_start', 'solar_midnight',
] as const;
export type SolarEvent = typeof solarKinds[number];
export type SolarCoordinates = {latitude: number; longitude: number; time_zone: string};

const formatters = new Map<string, Intl.DateTimeFormat>();
function wall(at: number, zone: string) {
  let formatter = formatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {timeZone:zone, calendar:'iso8601', numberingSystem:'latn',
      year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23'});
    formatters.set(zone, formatter);
  }
  const {year, month, day, hour, minute, second} = Object.fromEntries(formatter.formatToParts(at).map(part => [part.type, part.value]));
  return `${year.padStart(4,'0')}-${month}-${day}T${hour}:${minute}:${second}`;
}
export function localDay(at: number, zone: string) { return wall(at, zone).slice(0,10); }
export function offsetDay(day: string, offset: number) {
  return new Date(Date.parse(`${day}T00:00Z`) + offset * dayMs).toISOString().slice(0,10);
}
export function clockInstant(day: string, time: string, zone: string): number | null {
  const target = `${day}T${time}:00`;
  const nominal = Date.parse(`${target}Z`);
  let first = Infinity;
  // Collect the neighboring UTC offsets without assuming transitions are an hour
  // long or that midnight exists. Accept only exact wall-time round trips.
  for (let hours = -36; hours <= 36; hours += 6) {
    const probe = nominal + hours * 60 * minute;
    const offset = Date.parse(`${wall(probe, zone)}Z`) - probe;
    const candidate = nominal - offset;
    if (candidate < first && wall(candidate, zone) === target) first = candidate;
  }
  return Number.isFinite(first) ? first : null;
}

// NOAA fractional-year approximation, evaluated at the UTC instant, not at
// local noon. https://gml.noaa.gov/grad/solcalc/solareqns.PDF
function solarTerms(at: number) {
  // The fractional year turns over at noon. Keep the approximation continuous
  // across leap-year boundaries when locating altitude crossings.
  const year = new Date(at - dayMs / 2).getUTCFullYear();
  const start = Date.UTC(year,0,1);
  const g = 2 * Math.PI / ((Date.UTC(year + 1,0,1) - start) / dayMs) * ((at - start) / dayMs - .5);
  const {cos, sin} = Math;
  return {
    equation:229.18 * (.000075 + .001868*cos(g) - .032077*sin(g) - .014615*cos(2*g) - .040849*sin(2*g)),
    declination:.006918 - .399912*cos(g) + .070257*sin(g) - .006758*cos(2*g) + .000907*sin(2*g) - .002697*cos(3*g) + .00148*sin(3*g),
  };
}

const thresholds: readonly (readonly [SolarEvent, number, boolean])[] = [
  ['astronomical_night_end', -18, true], ['civil_dawn', -6, true], ['am_golden_hour_start', -4, true],
  ['sunrise', -.833, true], ['am_golden_hour_end', 6, true], ['pm_golden_hour_start', 6, false],
  ['sunset', -.833, false], ['pm_golden_hour_end', -4, false], ['civil_dusk', -6, false], ['astronomical_night_start', -18, false],
];
const heights = thresholds.map(([kind, angle, rising]) => ({kind, height:Math.sin(angle * radians), rising}));

export function solarInstants(day: string, {latitude, longitude, time_zone}: SolarCoordinates): Record<SolarEvent, number | null> {
  const events = Object.fromEntries(solarKinds.map(kind => [kind, null])) as Record<SolarEvent, number | null>;
  const nominal = Date.parse(`${day}T00:00Z`);
  // Bracket all possible instants on the named local day, including both sides
  // of the date line and days lengthened or skipped by a time-zone change.
  const start = nominal - dayMs;
  const end = nominal + 2 * dayMs;
  const set = (kind: SolarEvent, at: number) => {
    if (events[kind] === null && localDay(at,time_zone) === day) events[kind] = Math.floor(at / 1000) * 1000;
  };
  const latSin = Math.sin(latitude * radians), latCos = Math.cos(latitude * radians);
  const altitude = (at: number) => {
    const {equation, declination} = solarTerms(at);
    const angle = ((((at - nominal) / minute + equation) / 4) + longitude - 180) * radians;
    return latSin * Math.sin(declination) + latCos * Math.cos(declination) * Math.cos(angle);
  };
  const step = 30 * minute;
  const samples = Array.from({length:(end - start) / step + 1}, (_,i) => {
    const at = start + i * step;
    return {at, height:altitude(at)};
  });
  const points = [...samples];
  for (let i = 1; i < samples.length - 1; i++) {
    const [before, here, after] = samples.slice(i - 1, i + 2);
    const high = here.height >= before.height && here.height >= after.height;
    const low = here.height <= before.height && here.height <= after.height;
    if (high === low) continue;
    // Refine turning points before bracketing roots: near the polar limit,
    // both real crossings can fall between two otherwise same-side samples.
    let {at:lo} = before, {at:hi} = after;
    while (hi - lo > 250) {
      const a = lo + (hi - lo) / 3, b = hi - (hi - lo) / 3;
      if ((altitude(a) < altitude(b)) === high) lo = a;
      else hi = b;
    }
    const at = (lo + hi) / 2;
    points.push({at, height:altitude(at)});
  }
  points.sort((a,b) => a.at - b.at);
  for (let i = 1; i < points.length; i++) {
    const left = points[i - 1], right = points[i];
    for (const {kind, height, rising} of heights) {
      if (events[kind] !== null || !(rising ? left.height < height && right.height >= height : left.height > height && right.height <= height)) continue;
      let lo = left.at, hi = right.at;
      while (hi - lo > 250) {
        const middle = (lo + hi) / 2;
        if ((altitude(middle) < height) === rising) lo = middle;
        else hi = middle;
      }
      set(kind, (lo + hi) / 2);
    }
  }
  for (let cycle = -2; cycle <= 2; cycle++) {
    for (const [kind, minutes] of [['solar_midnight',0], ['solar_noon',720]] as const) {
      const base = nominal + cycle * dayMs + (minutes - 4 * longitude) * minute;
      let at = base;
      for (let pass = 0; pass < 3; pass++) at = base - solarTerms(at).equation * minute;
      set(kind, at);
    }
  }
  return events;
}
