/**
 * The Area review card holds to one headline and at most 3 supporting lights (owner rules c133, c75): scripts/duties/area-review.ts
 * `cardLights`, which `runAreaReview` applies to every agent's review.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { cardLights, SUPPORTING_LIGHTS } from "../../scripts/duties/area-review.ts";
import type { Light } from "../../web/src/lib/api/shared/duty.ts";

const one = (label: string, color: Light["color"]): Light => ({ label, value: 0, target: "at most 0", color });

test("the headline stays first, then the 3 worst of the rest, red before amber before green and in their order within a colour", () => {
  const lights = [one("headline", "green"), one("jobs on fable", "green"), one("spec files", "amber"), one("chat tests", "red"),
    one("pi-host tests", "red"), one("public emails", "green"), one("kernel", "amber")];
  assert.equal(SUPPORTING_LIGHTS, 3);
  assert.deepEqual(cardLights(lights).map(light => light.label), ["headline", "chat tests", "pi-host tests", "spec files"]);
});

test("a card with 3 or fewer supporting lights keeps them all, worst first, and an empty one stays empty", () => {
  const lights = [one("headline", "red"), one("a", "green"), one("b", "red"), one("c", "amber")];
  assert.deepEqual(cardLights(lights).map(light => light.label), ["headline", "b", "c", "a"]);
  assert.deepEqual(cardLights([one("headline", "amber")]).map(light => light.label), ["headline"]);
  assert.deepEqual(cardLights([]), []);
});
