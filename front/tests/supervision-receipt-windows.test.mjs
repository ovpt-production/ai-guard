import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultEventFilter, filterEvents } from "../src/supervision-model.ts";
import { eventOf } from "./supervision-fixtures.mjs";

const project = { kind: "project", resource_id: "project-atelier" };
const event = (id, received_at) => eventOf(id, project, {
  received_at, timestamp: "2028-03-01T07:05:00.123456789Z",
});
const days = [["24h", "2028-02-29"], ["7d", "2028-02-23"], ["30d", "2028-01-31"]];
const references = ["2028-03-01T07:05:00.123456789Z", "2028-03-01T12:50:00.123456789+05:45",
  "2028-03-01T03:35:00.123456789-03:30"];

for (const [period, start] of days) {
  test(`Réceptions ${period} à une nanoseconde des bornes du 1er mars 2028`, () => {
    const rows = Object.freeze([
      event(1, "2028-03-01T07:05:00.123456790Z"),
      event(2, start + "T07:05:00.123456789Z"),
      event(3, "2028-03-01T07:05:00.123456788Z"),
      event(4, start + "T07:05:00.123456788Z"),
      event(5, "2028-03-01T12:50:00.123456789+05:45"),
      event(6, start + "T03:35:00.123456790-03:30"),
      event(7, "2028-02-30T12:00:00Z"),
    ]);
    for (const periodReference of references) {
      for (const input of [rows, [...rows].reverse()]) {
        const actual = filterEvents(input, { ...defaultEventFilter(), period, periodReference }, 0);
        const expected = input.filter((row) => [rows[1], rows[2], rows[4], rows[5]].includes(row));
        assert.deepEqual(actual.map((item) => item.metadata.id), expected.map((item) => item.metadata.id),
          period + " doit inclure ses deux bornes et préserver l’ordre de réception fourni");
        actual.forEach((item, index) => assert.equal(item, expected[index]));
      }
    }
  });

  test(`Réceptions ${period} avec horloge locale fournie en millisecondes`, () => {
    const now = Date.UTC(2028, 2, 1, 7, 5, 0, 123);
    const rows = [event(1, start + "T07:05:00.122999999Z"), event(2, start + "T07:05:00.123Z"),
      event(3, "2028-03-01T07:05:00.123000001Z"), event(4, "2028-03-01T07:05:00.123Z")];
    const query = { ...defaultEventFilter(), period };
    for (const periodReference of [null, undefined, ""]) {
      assert.deepEqual(filterEvents(rows, { ...query, periodReference }, now), [rows[1], rows[3]]);
    }
    assert.deepEqual(filterEvents(rows, query, Number.NaN), []);
    assert.deepEqual(filterEvents(rows, { ...query, periodReference: "2028-02-30T07:05:00Z" }, now), []);
  });
}

test("Réceptions sans période, ordre d’entrée et filtre textuel", () => {
  const rows = [event(8, "2028-02-29T11:00:00Z"), event(9, "2028-03-15T11:00:00Z")];
  const query = { ...defaultEventFilter(), text: "atelier completed" };
  assert.deepEqual(filterEvents(rows, query, 0), rows);
  const { period, ...omitted } = query;
  assert.equal(period, "all");
  assert.deepEqual(filterEvents(rows, omitted, 0), rows);
  assert.deepEqual(filterEvents(rows, { ...omitted, text: "hors-liste" }, 0), []);
});
