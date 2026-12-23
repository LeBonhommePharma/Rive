import {
  boardAt,
  findJourneys,
  ridePath,
  wallMinutes,
  type Clock,
  type Network,
} from "../../public/Transit/schedule.js";
import type { AtlasStop, Itinerary, Place, TripLeg } from "./atlas/types";
import type { BikeStation } from "./bikeshare";
import { bikeMinutes, nearbyStations } from "./bikeshare";
import { decodePolyline, haversineMeters, roadMinutes, walkMinutes } from "./geo";
import { MIX_FAMILIES, mixFamily } from "./mix-name";
import { isFinitePoint } from "./search";

/*
 * The server's answers. The schedule itself is read in one place, for the page
 * riders load and for these routes alike: public/Transit/schedule.js.
 */

export type Departure = {
  routeId: string;
  shortName: string;
  color: string;
  textColor: string;
  headsign: string;
  type: number;
  agencyId?: string;
  /** Minutes since midnight today; past midnight, 1440 and up. */
  depart: number;
  wait: number;
  times: number[];
  /** The line has run out for today, and this is its first departure tomorrow. */
  tomorrow: boolean;
};

/** One row for each line and direction still to leave a stop. */
export function departuresAtStop(net: Network, stop: AtlasStop, clock: Clock): Departure[] {
  return boardAt(net, stop, clock).map((row) => ({
    ...row,
    depart: wallMinutes(clock, row.depart),
    times: row.times.map((minute) => wallMinutes(clock, minute)),
  }));
}

const CLOSE_ENOUGH_METERS = 40;
const WALK_LIMIT_METERS = 2800;
const BIKE_ACCESS_METERS = 480;
const OPTIONS = 6;

/** The whole way by one mode of one's own. */
function ownWay(kind: "walk" | "road", from: Place, to: Place, meters: number, minutes: number, now: number): Itinerary {
  return {
    id: [kind, from.label, to.label].join("|"),
    minutes,
    walkMeters: kind === "walk" ? Math.round(meters) : 0,
    transfers: 0,
    depart: now,
    arrive: now + minutes,
    legs: [{ kind, minutes, meters: Math.round(meters), from, to }],
  };
}

function byBike(from: Place, to: Place, bikes: BikeStation[], now: number): Itinerary[] {
  const start = nearbyStations(bikes, from, BIKE_ACCESS_METERS, "bikes", 1)[0];
  const end = nearbyStations(bikes, to, BIKE_ACCESS_METERS, "docks", 1)[0];
  if (!start || !end || start.id === end.id) return [];
  const place = (station: BikeStation): Place => ({ label: station.name, lon: station.lon, lat: station.lat });
  const legs: TripLeg[] = [];
  const walk = (a: Place, b: Place) => {
    const meters = haversineMeters(a, b);
    if (meters > CLOSE_ENOUGH_METERS) {
      legs.push({ kind: "walk", minutes: walkMinutes(meters), meters: Math.round(meters), from: a, to: b });
    }
  };
  const ride = haversineMeters(start, end);
  walk(from, place(start));
  legs.push({
    kind: "bike",
    minutes: bikeMinutes(ride),
    meters: Math.round(ride),
    system: start.system,
    from: place(start),
    to: place(end),
  });
  walk(place(end), to);
  const minutes = legs.reduce((sum, leg) => sum + leg.minutes, 0);
  return [
    {
      id: ["bike", start.id, end.id].join("|"),
      minutes,
      walkMeters: legs.reduce((sum, leg) => sum + (leg.kind === "walk" ? leg.meters : 0), 0),
      transfers: 0,
      depart: now,
      arrive: now + minutes,
      legs,
    },
  ];
}

/** Ways to get there, quickest first: the few best, and the best of every mode there is. */
export function planTrip(net: Network, from: Place, to: Place, clock: Clock, bikes: BikeStation[] = []): Itinerary[] {
  if (!isFinitePoint(from) || !isFinitePoint(to) || !Number.isFinite(clock.now)) return [];
  const now = wallMinutes(clock, clock.now);
  const found: Itinerary[] = findJourneys(net, { from, to, clock }).map((journey) => ({
    ...journey,
    depart: wallMinutes(clock, journey.depart),
    arrive: wallMinutes(clock, journey.arrive),
    legs: journey.legs.map((leg): TripLeg => {
      if (leg.kind === "walk") return leg as TripLeg;
      const drawn = net.routes.get(leg.routeId)?.dirs.find((dir) => dir.id === leg.dir);
      return {
        ...leg,
        depart: wallMinutes(clock, leg.depart),
        arrive: wallMinutes(clock, leg.arrive),
        line: drawn?.line ?? "",
        path: ridePath(net, leg, decodePolyline),
      } as TripLeg;
    }),
  }));

  const meters = haversineMeters(from, to);
  const onFoot = walkMinutes(meters);
  if (meters <= WALK_LIMIT_METERS && onFoot > 0) found.push(ownWay("walk", from, to, meters, onFoot, now));
  const byRoad = roadMinutes(meters);
  if (meters >= 500 && meters < 200_000 && byRoad > 0 && byRoad !== onFoot) {
    found.push(ownWay("road", from, to, meters, byRoad, now));
  }
  found.push(...byBike(from, to, bikes, now));

  const soonest = (a: Itinerary, b: Itinerary) => a.minutes - b.minutes || a.walkMeters - b.walkMeters;
  found.sort(soonest);
  const kept = found.slice(0, OPTIONS);
  for (const family of MIX_FAMILIES) {
    if (kept.some((item) => mixFamily(item) === family)) continue;
    const best = found.find((item) => mixFamily(item) === family);
    if (best) kept.push(best);
  }
  return kept.sort(soonest);
}
