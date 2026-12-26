/** Where to? What the rider sees from the first letter to the stop to get off at, on the page they load. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { files, open, type Files } from "./small-city-testkit";

const HOURLY = Array.from({ length: 17 }, (_, i) => `${String(i + 6).padStart(2, "0")}:00`);
const CAMPUS = { id: "campus", name: "Université du Test", category: "université", lon: -71.1005, lat: 46.8003, popularity: 60 };

/** The page at a quarter to eight, on a city where line 1 leaves the centre on the hour. */
async function page(clock = "07:45", { query = "?city=quebec", network = { quebec: files("quebec", "a", HOURLY) } as Record<string, Files | Promise<Files>>, wait = true } = {}) {
  const it = await open(network, clock, undefined, query);
  const addresses: string[] = [];
  it.run("Object.assign(history, { state: null, pushState(state, _, url) { this.state = state; addresses.push('push ' + url); }, replaceState(state, _, url) { this.state = state; addresses.push('replace ' + url); } })", { addresses });
  if (wait) await it.load("quebec");
  await it.settled();
  const dest = it.box("dest");
  return {
    ...it,
    addresses,
    dest,
    write(text: string) {
      dest.value = text;
      dest.fire("input");
      it.run("renderDestHits()"); // what the page does once the typing pauses
    },
    /** What the board, or another part drawn as text, does when the rider presses `act` on it. */
    act: (act: string) => (it.box("board") as unknown as { onclick: (event: unknown) => void }).onclick({ target: { closest: () => ({ dataset: { act } }) } }),
    /** Where the browser says the page is, after Back or a link within the page. */
    gone: (search: string) => it.run("(location.search = search, followAddress())", { search }),
    pick: (index = 0) => it.run("selectSearchHit(searchPlaces(state.atlas, state.destQuery)[index], true)", { index }),
    trips: () => it.run("JSON.stringify(state.trips.map(({ id, other, legs }) => ({ id, other: Boolean(other), by: legs.map((leg) => leg.kind) })))"),
    press: (id: string) => (it.box(id) as unknown as { onclick: () => void }).onclick(),
  };
}

describe("a destination", () => {
  it("is answered with public transit, and never with a car", async () => {
    const at = await page();
    at.write("Arrivée");
    at.pick();
    const trips = JSON.parse(at.trips() as string) as { id: string; other: boolean; by: string[] }[];
    assert.ok(trips[0].by.includes("transit"), "the first answer is a ride");
    assert.ok(trips.some((trip) => trip.id === "road"), "the car is still there to compare with");
    assert.deepEqual(trips.map((trip) => trip.other), [...trips.map((trip) => trip.other)].sort((a, b) => Number(a) - Number(b)), "what is not transit comes after what is");
    assert.equal(at.run("currentTrip().id"), trips[0].id);
    const text = at.see("trips");
    assert.match(text, /Arrive en premier.*Autrement.*En auto/);
    assert.equal(text.match(/Aller/g)?.length, 1, "only the ride that is open can be started");
    assert.doesNotMatch(text, /Le plus vite/);
  });

  it("says when to leave, where to board, where to get off and when one is there", async () => {
    const at = await page();
    at.write("Arrivée");
    at.pick();
    assert.match(at.see("trips"), /08:00 → 08:20 20 min 1 Arrive en premier · Pars dans 15 min 08:00 1 Arrivée Monte à Départ 1 arrêt · 20 min Descends à Arrivée, 08:20 08:20 Arrivée/);
  });

  it("is told plainly when no bus goes there any more", async () => {
    const at = await page("23:30", { network: { quebec: files("quebec", "a", ["08:00"], { end: "20260915" }) } });
    at.write("Arrivée");
    at.pick();
    assert.match(at.see("trips"), /Aucun trajet en transport en commun à 23:30\. L’heure se change en haut de la fiche\./);
    assert.doesNotMatch(at.see("trips"), /Arrive en premier/, "a car arrives first of nothing");
  });

  it("goes with its trips as soon as the field says something else", async () => {
    const at = await page();
    at.write("Arrivée");
    at.pick();
    assert.equal(at.dest.value, "Arrivée");
    assert.equal(at.box("trips").hidden, false);
    at.write("Arriv");
    assert.equal(at.box("trips").hidden, true);
    assert.equal(at.run("state.dest"), null);
    assert.match(at.see("dest-hits"), /Arrivée/);

    at.pick();
    at.press("dest-clear");
    assert.equal(at.dest.value, "");
    assert.equal(at.box("trips").hidden, true);
    assert.equal(at.see("dest-hits"), "");
  });

  it("is a place: a line shows its departures instead, and leaves the field free", async () => {
    const at = await page();
    at.write("Arrivée");
    at.pick();
    at.write("1");
    assert.match(at.see("dest-hits"), /^1 · Un ligne · T/);
    at.pick();
    assert.equal(at.dest.value, "");
    assert.equal(at.see("dest-hits"), "");
    assert.equal(at.run("state.dest"), null);
    assert.equal(at.box("trips").hidden, true);
    assert.equal(at.box("due").hidden, false);
    assert.match(at.see("due"), /Arrivée/);
  });

  it("cannot also be the start: the open stop is let go when one goes there", async () => {
    const at = await page();
    at.run("openStop(findStop('B'))");
    assert.equal(at.see("geo-title"), "Arrivée");
    at.act("go");
    assert.equal(at.run("state.stop"), null);
    assert.equal(at.box("board").hidden, true);
    assert.match(at.see("trips"), /Monte à Départ/);
  });

  it("keeps its start while the rider looks at stops on the way", async () => {
    const at = await page();
    at.run("openStop(findStop('A'))");
    at.write("Arrivée");
    at.pick();
    const trips = at.see("trips");
    for (const folded of [false, true]) {
      if (folded) at.run("minimizeSheet()");
      at.run("(state.sheetOpen ? openStop : lookAtStop)(findStop('B'))");
      assert.equal(at.box("board").hidden, false);
      assert.match(at.see("board"), /^Arrivée Passages/, "the end of the trip is offered neither as its end nor as its start");
      assert.equal(at.see("trips"), trips);
      assert.equal(at.see("geo-title"), "Départ");
    }
    assert.match(at.see("map-hud"), /^Vers Arrivée 08:00 → 08:20 · 20 min 1 à 08:00, Départ Arrivée · 7\.6 km/, "the trip stays, and the stop comes beside it");
    at.act("close");
    assert.equal(at.see("trips"), trips);
    assert.equal(at.see("geo-title"), "Départ");
  });

  it("is reached from another stop when the rider says so", async () => {
    const at = await page();
    at.write("Arrivée");
    at.pick();
    assert.match(at.see("geo-title"), /^Centre de/);
    at.run("openStop(findStop('A'))");
    assert.match(at.see("board"), /Y aller Partir d’ici/);
    at.act("from");
    assert.equal(at.see("geo-title"), "Départ");
    assert.match(at.see("trips"), /depuis l’arrêt Départ/);
    assert.doesNotMatch(at.see("board"), /Partir d’ici/);
    at.press("dest-clear");
    assert.match(at.see("board"), /Y aller Passages/, "with no trip there is no other start to offer");
  });

  it("ends the trip under way when the rider leaves from somewhere else", async () => {
    const at = await page();
    at.write("Arrivée");
    at.pick();
    for (const elsewhere of ["leaveFrom(findStop('A'))", "confirmMapOrigin()"]) {
      at.run("startTrip(0)");
      assert.equal(at.box("nav").hidden, false);
      at.run(elsewhere);
      assert.equal(at.run("state.navigating"), false, elsewhere);
      assert.equal(at.box("nav").hidden, true, elsewhere);
    }
    assert.match(at.see("trips"), /depuis ton départ choisi/);
  });

  it("says which day, wherever the trip is shown", async () => {
    const at = await page("23:30");
    at.write("Arrivée");
    at.pick();
    assert.match(at.see("trips"), /demain 06:00 → 06:20/);
    at.run("minimizeSheet()");
    assert.match(at.see("map-hud"), /demain 06:00 → 06:20 · 20 min 1 demain à 06:00, Départ/);
    at.run("startTrip(0)");
    assert.match(at.see("nav"), /1 demain à 06:00, Départ Arrivée demain 06:20/);
  });

  it("never passes a car off as a bus on the folded page", async () => {
    const at = await page("23:30", { network: { quebec: files("quebec", "a", ["08:00"], { end: "20260915" }) } });
    at.write("Arrivée");
    at.pick();
    at.run("minimizeSheet()");
    assert.match(at.see("map-hud"), /^Vers Arrivée Aucun trajet en transport en commun à 23:30\..* En auto · ≈ 13 min/);
    assert.doesNotMatch(at.see("map-hud"), /→/);

    // Nor a walk, when it is all there is.
    at.run("(state.here = { lon: -71.115, lat: 46.8, source: 'manual' }, startMoved(), minimizeSheet())");
    assert.match(at.see("trips"), /Aucun trajet en transport en commun/);
    assert.match(at.see("map-hud"), /^Vers Arrivée Aucun trajet en transport en commun à 23:30\..* À pied · 23:30 → /);
  });

  it("goes back to public transit once there is some, unless the rider picked the car", async () => {
    const at = await page("23:30", { network: { quebec: files("quebec", "a", ["08:00"], { end: "20260916" }) } });
    at.type("08:30");
    at.write("Arrivée");
    at.pick();
    assert.equal(at.run("currentTrip().id"), "road", "nothing else goes there after half past eight tomorrow");
    at.type("07:45");
    assert.match(at.run("currentTrip().legs.map((leg) => leg.kind).join()") as string, /transit/);
  });

  it("keeps the day of a trip under way when midnight passes", async () => {
    const at = await page("23:45", { network: { quebec: files("quebec", "a", ["23:50"]) } });
    at.write("Arrivée");
    at.pick();
    assert.match(at.see("trips"), /23:50 → 00:10/);
    at.run("startTrip(0)");
    assert.match(at.see("nav"), /1 à 23:50, Départ Arrivée demain 00:10/);
    at.at("00:05", "20260916");
    assert.match(at.see("nav"), /Arrivée 00:10/, "that is today by now");
    assert.match(at.see("map-hud"), /23:50 → 00:10 · 20 min/);
  });

  it("is planned anew when a trip under way is ended", async () => {
    const at = await page();
    at.write("Arrivée");
    at.pick();
    at.run("startTrip(0)");
    at.at("08:05");
    assert.match(at.see("trips"), /08:00 → 08:20/, "the trip under way stays the one that was chosen");
    at.run("stopTrip()");
    assert.match(at.see("trips"), /09:00 → 09:20/);
  });

  it("is planned again from wherever the start moves to", async () => {
    const at = await page();
    at.write("Arrivée");
    at.pick();
    assert.match(at.see("trips"), /depuis le centre de quebec, par défaut\./i);
    at.run("(state.here = { lon: -71.199, lat: 46.8, source: 'manual' }, startMoved())");
    assert.match(at.see("trips"), /depuis ton départ choisi\./);
    assert.match(at.see("trips"), /Marche \d+ min \d+ m jusqu’à Départ/);
    assert.equal(at.see("geo-title"), "Départ choisi sur la carte");
  });
});

describe("the default start", () => {
  it("is the middle of the place the rider picked, there and back", async () => {
    const at = await page();
    at.run("switchCity('quebec', CITY_VISITS.find((visit) => visit.id === 'levis'))");
    await at.settled();
    const [lon, lat] = JSON.parse(at.run("JSON.stringify([state.here.lon, state.here.lat])") as string);
    assert.deepEqual([lon, lat], JSON.parse(at.run("JSON.stringify((({ lon, lat }) => [lon, lat])(CITY_VISITS.find((visit) => visit.id === 'levis')))") as string));
    assert.equal(at.see("geo-title"), "Centre de Lévis");
    at.run("switchCity('quebec', null)");
    await at.settled();
    assert.deepEqual(JSON.parse(at.run("JSON.stringify([state.here.lon, state.here.lat])") as string), [-71.2, 46.8]);
    assert.match(at.see("geo-title"), /^Centre de quebec$/i);
  });
});

describe("the destination field", () => {
  const found = (at: Awaited<ReturnType<typeof page>>, text: string) => {
    at.write(text);
    return at.see("dest-hits");
  };

  it("answers from the first letters of a word", async () => {
    const at = await page();
    at.run("state.searchPois = [campus]", { campus: CAMPUS });
    for (const text of ["un", "uni", "université d", "test"]) assert.match(found(at, text), /Université du Test/, text);
    assert.match(found(at, "ar"), /Arrivée/);
    assert.equal(found(at, "u"), "", "one letter is no question yet");
    assert.match(found(at, "zz"), /Aucun résultat/);
  });

  it("reads digits as a line that is being typed, or as the whole number on a pole", async () => {
    const network = files("quebec", "a", HOURLY);
    Object.assign(network.atlas.routes[0], { shortName: "807" });
    Object.assign(network.atlas.stops[0], { code: "8002" });
    const at = await page("07:45", { network: { quebec: network } });
    for (const text of ["8", "80", "807"]) assert.match(found(at, text), /^807 · Un ligne/, text);
    assert.doesNotMatch(found(at, "80"), /8002/);
    assert.match(found(at, "8002"), /Départ arrêt · T · 8002/);
    assert.match(found(at, "8003"), /Aucun résultat/, "another pole is another stop");
  });

  it("keeps what was typed while the schedule was on its way", async () => {
    let arrive: (files: Files) => void = () => {};
    const quebec = new Promise<Files>((done) => (arrive = done));
    const at = await page("07:45", { network: { quebec }, wait: false });
    at.write("Arr");
    assert.match(at.see("dest-hits"), /Chargement des horaires/);
    arrive(files("quebec", "a", HOURLY));
    await at.settled();
    await at.settled();
    assert.equal(at.dest.value, "Arr");
    assert.match(at.see("dest-hits"), /Arrivée/);
  });

  it("finds a place that comes in after the stops", async () => {
    const at = await page();
    at.write("univ");
    assert.match(at.see("dest-hits"), /Aucun résultat/);
    at.run("(loadPois = async () => { state.searchPois = [campus]; }, loadRealtime = loadBikes = async () => {}, loadSurroundings('quebec'))", { campus: CAMPUS });
    await at.settled();
    assert.match(at.see("dest-hits"), /Université du Test/);
  });

  it("gives way to a stop touched on the map, and comes back when it is touched again", async () => {
    const at = await page();
    at.write("Arr");
    at.run("openStop(findStop('A'))");
    assert.equal(at.see("dest-hits"), "", "what it found would hide the board");
    at.dest.fire("focus");
    assert.match(at.see("dest-hits"), /Arrivée/);
  });

  it("does not go on waiting for a schedule that is not coming", async () => {
    const at = await page("07:45", { network: { quebec: new Error("503") as never }, wait: false });
    at.write("Arr");
    assert.match(at.see("load-err"), /Horaires indisponibles/);
    assert.equal(at.see("dest-hits"), "");
  });
});

describe("the address of a trip", () => {
  it("holds the destination, one step back from none", async () => {
    const at = await page();
    at.addresses.length = 0;
    at.write("Arrivée");
    at.pick();
    assert.deepEqual(at.addresses, ["push ?city=quebec&to=B"]);
    at.press("dest-clear");
    assert.equal(at.addresses.at(-1), "replace ?city=quebec");
    at.write("Arrivée");
    at.pick();
    assert.equal(at.addresses.at(-1), "replace ?city=quebec&to=B", "one step, however many destinations are tried");
  });

  it("leads back to the board the rider came from", async () => {
    const at = await page();
    at.run("openStop(findStop('B'))");
    at.addresses.length = 0;
    at.act("go");
    assert.deepEqual(at.addresses, ["push ?city=quebec&to=B"], "the step before still names the stop");
    at.gone("?city=quebec&stop=B");
    assert.match(at.see("board"), /^Arrivée Y aller Passages/);
  });

  it("leads back to a city although another is on its way", async () => {
    const montreal = new Promise<Files>(() => {});
    const at = await page("07:45", { network: { quebec: files("quebec", "a", HOURLY), montreal } });
    at.run("void switchCity('montreal', null)");
    assert.equal(at.run("coming.city"), "montreal");
    at.gone("");
    assert.equal(at.run("coming"), null);
    assert.equal(at.run("state.city"), "quebec");
    assert.equal(at.addresses.at(-1), "replace ?city=quebec");
  });

  it("is followed by Back, and by nothing within the page", async () => {
    const at = await page();
    at.write("Arrivée");
    at.pick();
    at.run("openStop(findStop('A'))");
    assert.equal(at.addresses.at(-1), "replace ?city=quebec&stop=A&to=B");
    at.gone("?city=quebec&stop=A&to=B"); // the logo links to the field
    assert.equal(at.run("state.dest.id"), "B");
    at.addresses.length = 0;
    at.gone("?city=quebec");
    assert.deepEqual([at.run("state.dest"), at.run("state.stop"), at.run("state.from"), at.dest.value], [null, null, null, ""]);
    assert.deepEqual(at.addresses, [], "the address leads");
    at.write("Dép"); // typed, and left at that
    at.gone("?city=quebec&to=B");
    assert.match(at.see("trips"), /depuis le centre de quebec, par défaut\. 08:00 → 08:20/i);
    assert.equal(at.dest.value, "Arrivée");
    at.gone("?city=quebec&from=A&to=B");
    assert.match(at.see("trips"), /depuis l’arrêt Départ\./, "another start is another trip");
    at.gone("?city=quebec&to=B");
    assert.match(at.see("trips"), /depuis le centre/);
  });

  it("does not name a stop the trip no longer leaves from, nor where the rider is", async () => {
    const at = await page();
    at.run("openStop(findStop('A'))");
    at.write("Arrivée");
    at.pick();
    at.act("close");
    assert.equal(at.addresses.at(-1), "replace ?city=quebec&from=A&to=B");
    at.run("applyHere(-71.199, 46.8, 'manual', Date.now(), false)");
    assert.match(at.see("trips"), /depuis ton départ choisi/);
    assert.equal(at.addresses.at(-1), "replace ?city=quebec&to=B");
  });

  it("is left as it came until there is something to say", async () => {
    const at = await page("07:45", { query: "" });
    assert.deepEqual(at.addresses, []);
  });

  it("goes with the city when a position leads to another", async () => {
    const at = await page("07:45", { network: { quebec: files("quebec", "a", HOURLY), montreal: files("montreal", "m", HOURLY) } });
    at.write("Arrivée");
    at.pick();
    await at.load("montreal");
    assert.equal(at.addresses.at(-1), "replace ?city=montreal");
  });

  it("opens the trip again, for a reload or for someone else", async () => {
    const at = await page("07:45", { query: "?city=quebec&to=B" });
    assert.equal(at.dest.value, "Arrivée");
    assert.match(at.see("trips"), /08:00 → 08:20/);
    assert.ok(!at.addresses.some((address) => address.startsWith("push")), "opening a link adds no step");
  });

  it("tells the stop one leaves from apart from a stop one looks at", async () => {
    const at = await page();
    at.run("openStop(findStop('A'))");
    at.write("Arrivée");
    at.pick();
    assert.equal(at.addresses.at(-1), "push ?city=quebec&from=A&stop=A&to=B");
    at.act("close");
    assert.equal(at.addresses.at(-1), "replace ?city=quebec&from=A&to=B");

    const from = await page("07:45", { query: "?city=quebec&from=A&to=B" });
    assert.equal(from.see("geo-title"), "Départ");
    assert.equal(from.box("board").hidden, true);

    const looked = await page("07:45", { query: "?city=quebec&stop=A&to=B" });
    assert.match(looked.see("geo-title"), /^Centre de/);
    assert.match(looked.see("board"), /^Départ Y aller Partir d’ici/);
  });

  it("waits for the places of the city it names, and means nothing in another", async () => {
    const at = await page("07:45", { network: { quebec: files("quebec", "a", HOURLY), montreal: files("montreal", "m", HOURLY) } });
    at.run("(linked = { city: 'quebec', from: null, stop: 'B', to: 'poi:campus' }, openLinked())");
    assert.deepEqual([at.run("state.dest"), at.run("state.stop")], [null, null]);
    at.run("syncUrl()");
    assert.equal(at.addresses.at(-1), "replace ?city=quebec&stop=B&to=poi%3Acampus", "a reload still asks for it");
    await at.load("montreal");
    at.run("(state.searchPois = [campus], openLinked(true))", { campus: CAMPUS });
    assert.equal(at.run("state.dest"), null);

    const there = await page();
    there.run("(state.searchPois = [campus], linked = { city: 'quebec', from: null, stop: 'B', to: 'poi:campus' }, openLinked(true))", { campus: CAMPUS });
    assert.equal(there.dest.value, "Université du Test");
    assert.match(there.see("board"), /^Arrivée/);
  });
});
