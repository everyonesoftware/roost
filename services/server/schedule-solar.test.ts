import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clockInstant, localDay, solarInstants } from './schedule-solar.js';

test('clock triggers skip DST gaps and choose the first occurrence in a fold', () => {
  assert.equal(clockInstant('2026-03-08', '02:30', 'America/Los_Angeles'), null);
  assert.equal(clockInstant('2026-11-01', '01:30', 'America/Los_Angeles'), Date.parse('2026-11-01T08:30Z'));
  assert.equal(clockInstant('2026-10-04', '02:15', 'Australia/Lord_Howe'), null);
  assert.equal(clockInstant('2011-12-30', '12:00', 'Pacific/Apia'), null);
  assert.equal(clockInstant('2026-01-01', '07:30', 'Asia/Kathmandu'), Date.parse('2026-01-01T01:45Z'));
});

test('solar crossings follow the saved local calendar day across extreme date-line offsets', () => {
  const events = solarInstants('2026-06-21', {latitude:1.87, longitude:-157.4, time_zone:'Pacific/Kiritimati'});
  assert.equal(Object.keys(events).length, 12);
  for (const event of Object.values(events)) {
    assert.notEqual(event, null);
    assert.equal(localDay(event!, 'Pacific/Kiritimati'), '2026-06-21');
  }
  assert.ok(Math.abs(events.sunrise! - Date.parse('2026-06-20T16:24Z')) < 8 * 60_000);
  assert.ok(events.civil_dawn! < events.sunrise! && events.sunrise! < events.solar_noon! && events.solar_noon! < events.sunset!);
  const adak = solarInstants('2026-06-21', {latitude:51.88, longitude:-176.66, time_zone:'America/Adak'});
  assert.ok(Math.abs(adak.sunset! - Date.parse('2026-06-22T08:10Z')) < 15 * 60_000);
  assert.equal(localDay(adak.sunset!, 'America/Adak'), '2026-06-21');
});

test('polar days preserve meridian events without inventing altitude crossings', () => {
  const [summer, winter] = ['2026-06-21', '2026-12-21'].map(day => solarInstants(day, {latitude:78.22, longitude:15.63, time_zone:'Arctic/Longyearbyen'}));
  for (const events of [summer, winter]) {
    assert.equal(events.sunrise, null);
    assert.equal(events.sunset, null);
    assert.notEqual(events.solar_noon, null);
    assert.notEqual(events.solar_midnight, null);
  }
  assert.equal(summer.civil_dusk, null);
  assert.notEqual(winter.astronomical_night_end, null);
});
