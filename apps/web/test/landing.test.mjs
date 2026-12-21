import { test } from "node:test";
import assert from "node:assert/strict";
import { clients, groups } from "../lib/landing/content.ts";
import { contours, sample } from "../lib/hero/geometry.ts";
import { createClock } from "../lib/hero/clock.ts";
import { existsSync } from "node:fs";

test("the landing directory stays curated and every mark is local", () => {
  assert.deepEqual(
    clients.map((c) => c.name),
    ["ChatGPT", "Claude", "Grok Bot", "Grok Build", "Muse", "Gemini"],
  );
  assert.deepEqual(
    groups.map((g) => g.providers.map(([name]) => name)),
    [
      ["Firecrawl", "Exa", "SerpApi"],
      ["Headcount Labs", "Jobo", "JobPostings", "JobsPipe", "TheirStack"],
      ["Greenhouse"],
    ],
  );
  const icons = [
    ...clients.map((c) => c.icon),
    ...groups.flatMap((g) => g.providers.map(([, icon]) => icon)),
  ];
  for (const icon of icons.filter(Boolean))
    assert.ok(
      existsSync(new URL("../public/logos/" + icon, import.meta.url)),
      icon,
    );
  const muse = clients.find((c) => c.name === "Muse");
  assert.equal(muse.guide, "muse");
  assert.equal(muse.transport, "Repo URL");
  assert.equal(muse.auth, "Custom connector");
  assert.equal(muse.icon, "muse-color.svg");
  const grokBot = clients.find((c) => c.name === "Grok Bot");
  const grokBuild = clients.find((c) => c.name === "Grok Build");
  assert.equal(grokBot.icon, "grokbot.png");
  assert.equal(grokBuild.icon, "grok-build.svg");
});

test("the passage is deterministic, fits its frame, and leaves the arch open", () => {
  for (const { points } of contours(43)) {
    const path = sample(points);
    assert.deepEqual(path, sample(points));
    for (let i = 0; i < path.length; i += 2) {
      const x = path[i],
        y = path[i + 1];
      assert.ok(x >= 0 && x <= 600 && y >= 0 && y <= 465);
      assert.ok(x <= 258 || x >= 314 || y <= 263 || y >= 299);
      if (i > 0)
        assert.ok(Math.hypot(x - path[i - 2], y - path[i - 1]) <= 1.001);
    }
  }
});

test("desktop and mobile throttling preserve time and discard suspended intervals", () => {
  for (const fps of [30, 60]) {
    const clock = createClock();
    clock.advance(0, fps);
    let frames = 0;
    for (let i = 0; i < 120; i++) if (clock.advance(1000 / 120, fps)) frames++;
    assert.equal(frames, fps);
    assert.ok(Math.abs(clock.time - 1) < 0.001);
    clock.resume();
    assert.equal(clock.advance(30000, fps), 0);
    assert.ok(Math.abs(clock.time - 1) < 0.001);
  }
});
