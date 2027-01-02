import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { JSDOM } from "jsdom";
import { playerInitial, playerTone, profileHref, renderPlayerIdentity } from "../ui/player-presentation.js";

test("player initials use one safe Unicode grapheme", () => {
  for (const [name, initial] of [[" Xavier", "X"], ["Ari Fisher", "A"], ["  ", "P"], ["éclair", "É"], ["e\u0301clair", "E\u0301"], ["🧑🏽‍⚽ Alex", "🧑🏽‍⚽"], ["ßam", "S"]]) {
    assert.equal(playerInitial(name), initial);
  }
});

test("player tones use the display name alone and stay consistent across roles", () => {
  assert.equal(playerTone(" Éclair "), playerTone("e\u0301clair"));
  const colors = new Set(["Ari", "Kesh", "Maya", "Alex", "Chris", "Sam"].map(playerTone));
  assert.ok(colors.size >= 3);
  for (const linkState of ["unknown", "linked", "unlinked"] as const) {
    assert.match(renderPlayerIdentity({ name: "Ari", linkState }), new RegExp(`data-tone="${playerTone("Ari")}"`));
  }
});

test("server and browser share escaped identity markup and truthful link states", () => {
  const dom = new JSDOM("<body></body>", { runScripts: "outside-only" });
  try {
    dom.window.eval(readFileSync(resolve(process.cwd(), "dist/ui/player-presentation-browser.js"), "utf8"));
    for (const linkState of ["linked", "unlinked", "unknown"] as const) {
      const input = { name: '<img src=x onerror="bad()">', context: "Winter & spring", linkState };
      const html = renderPlayerIdentity(input);
      assert.equal(dom.window.ThreeFcPlayers.renderPlayerIdentity(input), html);
      dom.window.document.body.innerHTML = html;
      assert.equal(dom.window.document.querySelector("img"), null);
      assert.equal(dom.window.document.querySelector("strong")?.textContent, input.name);
      assert.equal(dom.window.document.querySelectorAll('[data-ui="player-linked-tick"]').length, linkState === "linked" ? 1 : 0);
      assert.equal(dom.window.document.querySelectorAll(".sr-only").length, linkState === "unknown" ? 0 : 1);
      assert.equal(dom.window.document.querySelector('[data-ui="player-initial"]')?.getAttribute("aria-hidden"), "true");
    }
    dom.window.eval("Intl.Segmenter = undefined");
    assert.equal(dom.window.ThreeFcPlayers.playerInitial("😀 Alex"), "😀");
    assert.equal(dom.window.ThreeFcPlayers.playerInitial("  "), "P");
  } finally { dom.window.close(); }
});


test("profile links retain opaque scope and escape identity without changing selectable identities", () => {
  const profile = { leagueId: "league /?&雪", playerId: "player +%/#<x>", seasonId: "winter & 2026" };
  const href = profileHref(profile)!;
  const target = new URL(href, "https://3fc.football");
  assert.equal(target.pathname, "/player");
  for (const [key, value] of Object.entries(profile)) assert.equal(target.searchParams.get(key), value);
  const dom = new JSDOM(renderPlayerIdentity({ name: '<script>name</script>', profile }));
  try {
    const link = dom.window.document.querySelector("a")!;
    assert.equal(link.getAttribute("href"), href);
    assert.equal(link.textContent, "<script>name</script>");
    assert.equal(dom.window.document.querySelector("script"), null);
    assert.equal(dom.window.document.querySelectorAll("a a, button a").length, 0);
    assert.doesNotMatch(renderPlayerIdentity({ name: "Selector" }), /<a /);
    assert.equal(profileHref({ leagueId: "", playerId: "p" }), null);
    assert.equal(profileHref({ leagueId: "l", playerId: "bad\ud800" }), null);
  } finally { dom.window.close(); }
});
