/**
 * The schedule engine, asked the way most tests here ask it: an atlas, a
 * timetable, a minute, and the services that run yesterday, today and tomorrow.
 *
 * A shipped atlas gets the trips.json shipped with it. A fixture has only a
 * timetable, so each time in it becomes a trip from that stop to the end of its
 * direction, at the direction's own hops.
 */
import { readFileSync } from "node:fs";
import { civilTime, openNetwork, servicesOn, type Clock, type Network } from "../../public/Transit/schedule.js";
import type { Atlas, AtlasStop, Place, Timetable } from "./atlas/types";
import type { BikeStation } from "./bikeshare";
import * as lines from "./lines";
import * as planner from "./planner";
import * as trajectory from "./trajectory";

const networks = new WeakMap<Atlas, Network>();

export function networkOf(atlas: Atlas, timetable: Timetable): Network {
  let net = networks.get(atlas);
  if (!net) {
    const shipped = atlas.meta?.build && new URL(`../../public/data/${atlas.meta.city}/trips.json`, import.meta.url);
    net = openNetwork(atlas, shipped ? JSON.parse(readFileSync(shipped, "utf8")) : tripsOf(atlas, timetable));
    networks.set(atlas, net);
  }
  return net;
}

function tripsOf(atlas: Atlas, timetable: Timetable) {
  const stops: string[] = [];
  const indexOf = (id: string) => (stops.includes(id) ? stops.indexOf(id) : stops.push(id) - 1);
  const patterns = Object.entries(timetable).flatMap(([stopId, rows]) =>
    rows.map((row) => {
      const dir = atlas.routes.find((route) => route.id === row.r)?.dirs.find((item) => item.id === row.d);
      const at = dir?.stops.indexOf(stopId) ?? -1;
      const course = at < 0 ? [stopId] : dir!.stops.slice(at);
      const hops = at < 0 ? [] : dir!.hops.slice(at);
      // Nothing leaves the last stop of a trip, so a lone stop needs one after it.
      if (course.length === 1) course.push(`${stopId}, plus loin`);
      while (hops.length < course.length - 1) hops.push(1);
      return {
        r: row.r, d: row.d, h: row.h,
        s: course.map(indexOf),
        k: [[0, ...hops].join(",")],
        t: [[row.s, [...row.t].sort((a, b) => a - b), 0]],
      };
    }),
  );
  return { v: 1, build: atlas.meta?.build, from: "19700101", services: atlas.services.map((id) => [id, ""]), stops, patterns };
}

/**
 * Days until anything runs, by what riders are sent: 0 for today, null for
 * nothing within `limit` days. An empty day is not an expired feed. Sherbrooke
 * and Trois-Rivières publish 25 December and 1 January with no service at all,
 * and Trois-Rivières adds 2 January. The atlas would not do: once an agency has
 * put next season's file up, it holds that one, and trips.json has the days before.
 */
export function daysUntilService(net: Network, date: Date, limit = 3): number | null {
  const today = civilTime(date.getTime()).day;
  for (let days = 0; days <= limit; days += 1) if (servicesOn(net, today + days).size > 0) return days;
  return null;
}

const NONE = new Set<number>();
let latest: { key: unknown[]; clock: Clock } | undefined;

/** `now`, and the services of today, yesterday and tomorrow. One not given runs nothing. */
export function clockAt(now: number, today: Set<number>, yesterday = NONE, tomorrow = NONE): Clock {
  const key = [now, today, yesterday, tomorrow];
  // The engine keeps its working on the clock it was asked with, so the same question gets the same clock.
  if (latest?.key.every((part, i) => Object.is(part, key[i]))) return latest.clock;
  const passes = [yesterday, today, tomorrow].map((services, i) => ({ day: i - 1, shift: (i - 1) * 1440, services }));
  latest = { key, clock: { now, day: 0, passes } };
  return latest.clock;
}

export function departuresAtStop(
  atlas: Atlas, timetable: Timetable, stop: AtlasStop, now: number, active: Set<number>, limit = 32,
  carriedOver?: Set<number>, following?: Set<number>,
) {
  return planner
    .departuresAtStop(networkOf(atlas, timetable), stop, clockAt(now, active, carriedOver, following))
    .slice(0, limit);
}

export function planTrip(
  atlas: Atlas, timetable: Timetable, from: Place, to: Place, now: number, active: Set<number>,
  bikes: BikeStation[] = [], carriedOver?: Set<number>, following?: Set<number>,
) {
  return planner.planTrip(networkOf(atlas, timetable), from, to, clockAt(now, active, carriedOver, following), bikes);
}

export function planTrajectories(
  atlas: Atlas, timetable: Timetable, from: Place, to: Place, now: number, active: Set<number>, bikes: BikeStation[] = [],
) {
  return trajectory.planTrajectories(networkOf(atlas, timetable), from, to, clockAt(now, active), bikes);
}

export function nextDueOnLine(
  atlas: Atlas, timetable: Timetable, here: { lon: number; lat: number }, routeId: string, now: number, active: Set<number>,
) {
  return lines.nextDueOnLine(networkOf(atlas, timetable), here, routeId, clockAt(now, active));
}
