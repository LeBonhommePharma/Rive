import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mergeStations } from "./bikeshare";

const at = { lat: 46.81, lon: -71.21 };
const merge = (info: Record<string, unknown>, status: Record<string, unknown>) =>
  mergeStations({ data: { stations: [{ station_id: "a", ...at, ...info }] } }, { data: { stations: [{ station_id: "a", ...status }] } }, "avelo");

describe("GBFS stations", () => {
  it("reads a version 3 feed: vehicles, and a name per language", () => {
    const [station] = merge(
      { name: [{ text: "Youville Square", language: "en" }, { text: "Place D'Youville", language: "fr-CA" }] },
      { num_vehicles_available: 4, num_docks_available: 8, is_installed: true, is_renting: true, is_returning: true },
    );
    assert.deepEqual([station.name, station.bikes, station.docks], ["Place D'Youville", 4, 8]);
    assert.equal(merge({ name: [{ text: "Only", language: "en" }] }, { num_docks_available: 1 })[0].name, "Only");
    for (const name of [undefined, null, [], [null], { text: "x" }]) {
      assert.equal(merge({ name }, { num_docks_available: 1 })[0].name, "a", "the station id, never [object Object]");
    }
  });

  it("offers no bike from a station that is closed, whatever it still counts", () => {
    const counts = { num_bikes_available: 5, num_docks_available: 7 };
    for (const off of [false, 0]) {
      assert.deepEqual(merge({ name: "x" }, { ...counts, is_installed: off }), []);
      const [parking] = merge({ name: "x" }, { ...counts, is_renting: off });
      assert.deepEqual([parking.bikes, parking.docks], [0, 7]);
      const [rental] = merge({ name: "x" }, { ...counts, is_returning: off });
      assert.deepEqual([rental.bikes, rental.docks], [5, 0]);
    }
    for (const on of [true, 1, undefined]) {
      const [open] = merge({ name: "x" }, { ...counts, is_installed: on, is_renting: on, is_returning: on });
      assert.deepEqual([open.bikes, open.docks], [5, 7]);
    }
  });
});
