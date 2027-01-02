import assert from "node:assert/strict";
import test from "node:test";

import {
  buildExpiredSessionCookie,
  buildSessionCookie,
  DEFAULT_SESSION_TTL_SECONDS,
  isAuthenticatedApiRoute,
  resolveSessionCookieSecureFlag,
} from "../auth/session.js";

test("default session lifetime spans eight days", () => {
  assert.equal(DEFAULT_SESSION_TTL_SECONDS, 691_200);
});

test("resolveSessionCookieSecureFlag honours explicit env overrides", () => {
  assert.equal(resolveSessionCookieSecureFlag("true", "http://localhost:3000"), true);
  assert.equal(resolveSessionCookieSecureFlag("false", "https://app.3fc.football"), false);
});

test("resolveSessionCookieSecureFlag defaults by app protocol", () => {
  assert.equal(resolveSessionCookieSecureFlag(undefined, "https://app.3fc.football"), true);
  assert.equal(resolveSessionCookieSecureFlag(undefined, "http://localhost:3000"), false);
});

test("buildSessionCookie includes secure baseline attributes", () => {
  const cookie = buildSessionCookie(
    "threefc_session",
    "session-1",
    "2026-03-02T00:00:00.000Z",
    true,
  );

  assert.match(cookie, /^threefc_session=session-1;/);
  assert.match(cookie, /Path=\//);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Expires=Mon, 02 Mar 2026 00:00:00 GMT/);
  assert.equal(cookie.includes("Max-Age"), false);
  assert.match(cookie, /Secure/);
});

test("buildSessionCookie omits Secure when disabled for local development", () => {
  const cookie = buildSessionCookie(
    "threefc_session",
    "session-1",
    "2026-03-02T00:00:00.000Z",
    false,
  );
  assert.equal(cookie.includes("Secure"), false);
});

test("buildSessionCookie rejects invalid absolute expiries", () => {
  assert.throws(
    () => buildSessionCookie("threefc_session", "session-1", "invalid", true),
    /valid date/,
  );
});

test("expired session cookies match the host-only session scope and expire immediately", () => {
  const cookie = buildExpiredSessionCookie("threefc_session", true);
  assert.equal(
    cookie,
    "threefc_session=; Path=/; HttpOnly; SameSite=Lax; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Secure; Max-Age=0",
  );
  assert.equal(cookie.includes("Domain="), false);
  assert.equal(buildExpiredSessionCookie("local_session", false).includes("Secure"), false);
  assert.match(buildExpiredSessionCookie("local_session", false), /^local_session=;/);
});

test("isAuthenticatedApiRoute marks protected routes only", () => {
  for (const path of ["my-player-profiles", "player-access", "player-profile", "player-history", "player-achievements", "player-unlocks", "achievement-catalogue"]) {
    assert.equal(isAuthenticatedApiRoute("GET", `/v1/${path}`), true);
    assert.equal(isAuthenticatedApiRoute("OPTIONS", `/v1/${path}`), false);
  }
  for (const method of ["GET", "POST"]) assert.equal(isAuthenticatedApiRoute(method, "/v1/player-consolidations"), true);
  for (const action of ["approve", "commit"]) {
    assert.equal(isAuthenticatedApiRoute("POST", `/v1/player-consolidations/${action}`), true);
    assert.equal(isAuthenticatedApiRoute("GET", `/v1/player-consolidations/${action}`), false);
  }
  assert.equal(isAuthenticatedApiRoute("GET", "/v1/join/ABCD2345/player-context"), true);
  assert.equal(isAuthenticatedApiRoute("GET", "/v1/join/ABCD2345/players/player%2F1"), false);
  assert.equal(isAuthenticatedApiRoute("POST", "/v1/join/ABCD2345"), false);
  assert.equal(isAuthenticatedApiRoute("GET", "/v1/join/ABCD2345/players/player-1/claim"), false);
  assert.equal(isAuthenticatedApiRoute("GET", "/v1/leagues"), true);
  assert.equal(isAuthenticatedApiRoute("GET", "/v1/leagues/league-1"), true);
  assert.equal(isAuthenticatedApiRoute("GET", "/v1/leagues/league-1/seasons"), true);
  assert.equal(isAuthenticatedApiRoute("GET", "/v1/leagues/league-1/seasons/season-1"), true);
  assert.equal(isAuthenticatedApiRoute("DELETE", "/v1/leagues/league-1/seasons/season-1"), true);
  assert.equal(isAuthenticatedApiRoute("GET", "/v1/leagues/league-1/seasons/season-1/games"), true);
  assert.equal(isAuthenticatedApiRoute("DELETE", "/v1/leagues/league-1"), true);
  assert.equal(isAuthenticatedApiRoute("GET", "/v1/seasons/season-1"), true);
  assert.equal(isAuthenticatedApiRoute("GET", "/v1/seasons/season-1/games"), true);
  assert.equal(isAuthenticatedApiRoute("DELETE", "/v1/seasons/season-1"), true);
  assert.equal(isAuthenticatedApiRoute("GET", "/v1/games/game-1"), true);
  assert.equal(isAuthenticatedApiRoute("PATCH", "/v1/games/game-1"), true);
  assert.equal(isAuthenticatedApiRoute("DELETE", "/v1/games/game-1"), true);
  assert.equal(isAuthenticatedApiRoute("POST", "/v1/games/game-1/thirds/1/start"), true);
  for (const action of ["finish", "pause", "resume"]) {
    assert.equal(isAuthenticatedApiRoute("POST", `/v1/games/game-1/thirds/1/${action}`), true);
  }
  assert.equal(isAuthenticatedApiRoute("GET", "/v1/games/game-1/goals"), true);
  assert.equal(isAuthenticatedApiRoute("POST", "/v1/games/game-1/goals"), true);
  assert.equal(isAuthenticatedApiRoute("POST", "/v1/games/game-1/finish"), true);
  assert.equal(isAuthenticatedApiRoute("PATCH", "/v1/games/game-1/goals/goal-1"), true);
  assert.equal(isAuthenticatedApiRoute("DELETE", "/v1/games/game-1/goals/goal-1"), true);
  assert.equal(isAuthenticatedApiRoute("POST", "/v1/games/game-1/goals/undo-last"), true);
  assert.equal(isAuthenticatedApiRoute("POST", "/v1/players/player-1/claim"), true);
  assert.equal(isAuthenticatedApiRoute("DELETE", "/v1/games/game-1/player-registration"), true);
  assert.equal(isAuthenticatedApiRoute("GET", "/v1/league-player-deletion"), true);
  assert.equal(isAuthenticatedApiRoute("POST", "/v1/league-player-deletion"), true);
  assert.equal(isAuthenticatedApiRoute("OPTIONS", "/v1/league-player-deletion"), false);
  assert.equal(isAuthenticatedApiRoute("POST", "/v1/leagues/league-1/access"), true);
  assert.equal(isAuthenticatedApiRoute("POST", "/v1/leagues/league-1/organiser-invites"), true);
  assert.equal(isAuthenticatedApiRoute("POST", "/v1/invites/ABCD2345/accept"), true);
  assert.equal(isAuthenticatedApiRoute("GET", "/v1/auth/session"), true);
  assert.equal(isAuthenticatedApiRoute("POST", "/v1/leagues"), true);
  assert.equal(isAuthenticatedApiRoute("POST", "/v1/leagues/league-1/seasons"), true);
  assert.equal(isAuthenticatedApiRoute("POST", "/v1/leagues/league-1/seasons/season-1/sessions"), true);
  assert.equal(
    isAuthenticatedApiRoute("POST", "/v1/leagues/league-1/seasons/season-1/sessions/session-1/games"),
    true,
  );
  assert.equal(isAuthenticatedApiRoute("POST", "/v1/seasons/season-1/sessions"), true);
  assert.equal(isAuthenticatedApiRoute("POST", "/v1/sessions/session-1/games"), true);
  assert.equal(isAuthenticatedApiRoute("POST", "/v1/dev/items"), true);
  assert.equal(isAuthenticatedApiRoute("GET", "/v1/dev/items/demo"), true);
  assert.equal(isAuthenticatedApiRoute("POST", "/v1/dev/send-email"), true);

  assert.equal(isAuthenticatedApiRoute("GET", "/v1/health"), false);
  assert.equal(isAuthenticatedApiRoute("POST", "/v1/auth/magic/start"), false);
  assert.equal(isAuthenticatedApiRoute("POST", "/v1/auth/magic/complete"), false);
  assert.equal(isAuthenticatedApiRoute("POST", "/v1/auth/logout"), false);
  assert.equal(isAuthenticatedApiRoute("GET", "/v1/unknown"), false);
  assert.equal(isAuthenticatedApiRoute("PATCH", "/v1/unknown"), false);
});

test("owner profile GET and PATCH require sessions without opening unsupported methods", () => {
  assert.equal(isAuthenticatedApiRoute("GET", "/v1/owner-player-profile"), true);
  assert.equal(isAuthenticatedApiRoute("PATCH", "/v1/owner-player-profile"), true);
  assert.equal(isAuthenticatedApiRoute("POST", "/v1/owner-player-profile"), false);
  assert.equal(isAuthenticatedApiRoute("GET", "/v1/owner-player-profile/other"), false);
});


test("portrait reads and owner writes require sessions without exposing unsupported methods", () => {
  assert.equal(isAuthenticatedApiRoute("GET", "/v1/player-portrait"), true);
  assert.equal(isAuthenticatedApiRoute("PUT", "/v1/owner-player-portrait"), true);
  assert.equal(isAuthenticatedApiRoute("DELETE", "/v1/owner-player-portrait"), true);
  assert.equal(isAuthenticatedApiRoute("GET", "/v1/owner-player-portrait"), false);
  assert.equal(isAuthenticatedApiRoute("PUT", "/v1/player-portrait"), false);
});
