import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { GET } from "@/app/api/search/route";
import type { Atlas } from "./atlas/types";
import { searchAtlas } from "./search";

const index = JSON.parse(readFileSync(join(process.cwd(), "public", "data", "index.json"), "utf8")) as { cities: Array<{ city: string }> };

describe("searching for a line", () => {
  for (const { city } of index.cities) {
    it(`${city}: finds every line numbered with one digit`, () => {
      const atlas = JSON.parse(readFileSync(join(process.cwd(), "public", "data", city, "atlas.json"), "utf8")) as Atlas;
      for (const name of new Set(atlas.routes.map((route) => route.shortName).filter((short) => /^\d$/.test(short)))) {
        assert.ok(searchAtlas(atlas, name).some((hit) => hit.kind === "route" && hit.route.shortName === name), `line ${name}`);
      }
      assert.deepEqual(searchAtlas(atlas, "q"), [], "a lone letter still says nothing");
    });
  }

  it("does not call a known city unknown because the query is too long", async () => {
    const ask = async (city: string, q: string) => {
      const res = await GET(new Request(`http://rive.test/api/search?city=${city}&q=${q}`));
      return [res.status, ((await res.json()) as { error?: string }).error];
    };
    assert.deepEqual(await ask("quebec", "a".repeat(161)), [400, "Recherche trop longue."]);
    assert.deepEqual(await ask("ottawa", "a"), [400, "Ville inconnue."]);
  });
});
