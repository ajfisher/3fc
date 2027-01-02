import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderGamePage } from "../../app/dist/ui/layout.js";
import { expectTeamTotalAlignment } from "./team-total-assertions.js";

// Production-built HTML/CSS/controller with fictional, fully intercepted data.
// No API server, AWS, email, QA account or real match is used. Build first; run
// with THREEFC_SKIP_WEB_SERVER=1 and one worker under the repository guard.
const origin = "https://3fc.fixture.test";
const gameId = "fictional-live-scoring";
const leagueId = "fictional-scoring-league";
const seasonId = "fictional-scoring-season";
const gamePath = `/games/${gameId}`;
const apiPath = `/v1${gamePath}`;
const now = "2026-09-13T01:05:00.000Z";
const kickoff = "2026-09-13T00:00:00.000Z";
const teamIds = ["red", "blue", "yellow"] as const;
type TeamId = (typeof teamIds)[number];
type Status = "scheduled" | "live" | "finished";
type Role = "admin" | "scorekeeper" | "viewer" | "unknown";
type RequestRecord = { method: string; path: string; body: Record<string, unknown> | null; key?: string };
type Goal = {
  gameId: string; eventId: string; third: number; thirdMinute: number; gameMinute: number;
  elapsedSeconds: number; stoppageMinute: number | null; displayTime: string;
  scoringTeamId: TeamId | null; concedingTeamId: TeamId; scorerPlayerId: string;
  assistPlayerIds: string[]; ownGoal: boolean; createdAt: string; updatedAt: string;
};
type Options = { status?: Status; role?: Role; emptyGoals?: boolean; unavailableGoals?: boolean; malformedColors?: boolean; stoppage?: boolean };
type Plan = { kind: "goal" | "clock"; gate?: ReturnType<typeof deferred>; status?: number; commit?: boolean; failGoalRead?: boolean; failGameRead?: boolean };
const assets = new Map(["player-proof.js", "player-consolidation.js", "player-presentation-browser.js", "styles.css", "icons.css", "setup-flow.js", "auth-flow.js", "modal.js"].map(name => [
  `/ui/${name}`, readFileSync(resolve("app/dist/ui", name), "utf8"),
]));

function deferred() {
  let release: () => void = () => {};
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

function snapshot<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }

async function installScoringFixture(page: Page, options: Options = {}) {
  await page.clock.setFixedTime(new Date(now));
  const role = options.role ?? "admin";
  const status = options.status ?? "live";
  const players = Array.from({ length: 18 }, (_, index) => ({
    playerId: `fictional-player-${String(index + 1).padStart(2, "0")}`,
    nickname: index === 0 ? "Alexandra Francesca Montgomery-Williams"
      : index === 6 ? "Ibrahim O’Connell-Rodríguez"
        : index === 12 ? "Morgan Alexandra Montgomery-Williams"
          : index === 1 || index === 7 ? "Sam" : `Fictional Player ${index + 1}`,
    createdAt: kickoff, updatedAt: kickoff,
  }));
  const assignment = new Map(players.map((player, index) => [player.playerId, teamIds[Math.floor(index / 6)]]));
  let sequence = 0;
  const goals: Goal[] = [];
  function appendGoal(input: Partial<Goal> = {}) {
    sequence += 1;
    const third = input.third ?? 3;
    const elapsedSeconds = input.elapsedSeconds ?? 300;
    const thirdMinute = Math.floor(elapsedSeconds / 60) + 1;
    const goal: Goal = {
      gameId, eventId: `fictional-goal-${sequence}`, third, thirdMinute,
      gameMinute: (third - 1) * 20 + thirdMinute, elapsedSeconds, stoppageMinute: null,
      displayTime: `${(third - 1) * 20 + thirdMinute}′`,
      scoringTeamId: "red", concedingTeamId: "blue", scorerPlayerId: players[0].playerId,
      assistPlayerIds: [], ownGoal: false,
      createdAt: new Date(Date.parse(kickoff) + sequence * 60_000).toISOString(), updatedAt: now,
      ...input,
    };
    goals.push(goal);
    return goal;
  }
  if (!options.emptyGoals && status !== "scheduled") {
    appendGoal({ third: 1, elapsedSeconds: 180, assistPlayerIds: [players[6].playerId] });
    appendGoal({ third: 2, elapsedSeconds: 60, scoringTeamId: "blue", concedingTeamId: "red", scorerPlayerId: players[6].playerId, assistPlayerIds: [players[12].playerId] });
    appendGoal({ third: 3, scoringTeamId: null, concedingTeamId: "yellow", scorerPlayerId: players[12].playerId, ownGoal: true });
  }
  const scoreboardTeams = () => teamIds.map((teamId, index) => ({
    gameId, teamId, name: ["Red", "Blue", "Yellow"][index],
    color: options.malformedColors ? ["not-a-colour", null, "#ffffff"][index] : ["#d83b36", "#2364d2", "#e0a612"][index],
    scored: goals.filter(goal => !goal.ownGoal && goal.scoringTeamId === teamId).length,
    conceded: goals.filter(goal => goal.concedingTeamId === teamId).length,
    createdAt: kickoff, updatedAt: now,
  }));
  function finalResult() {
    const ordered = [...scoreboardTeams()].sort((a, b) => a.conceded - b.conceded || b.scored - a.scored);
    const tied = ordered[0].conceded === ordered[1].conceded && ordered[0].scored === ordered[1].scored;
    return {
      winnerTeamId: tied ? null : ordered[0].teamId, outcome: tied ? "draw" : "win",
      comparator: "fewest_conceded_then_most_scored", computedAt: now,
      teams: scoreboardTeams().map(team => ({ ...team, rank: ordered.findIndex(candidate => candidate.teamId === team.teamId) + 1,
        outcome: tied && team.conceded === ordered[0].conceded && team.scored === ordered[0].scored ? "draw" : !tied && team.teamId === ordered[0].teamId ? "win" : "loss" })),
    };
  }
  const game = {
    gameId, leagueId, seasonId, sessionId: "20260913", joinCode: "FICTIONALJOIN", status,
    gameStartTs: kickoff, thirdLengthMinutes: 20, createdAt: kickoff, updatedAt: now,
    thirds: [1, 2, 3].map(third => ({ third,
      startedAt: status === "scheduled" ? null : third === 3 && status === "live"
        ? new Date(Date.parse(now) - (options.stoppage ? 21 * 60 + 45 : 5 * 60) * 1000).toISOString()
        : new Date(Date.parse(kickoff) + (third - 1) * 20 * 60_000).toISOString(),
      finishedAt: status === "scheduled" || (third === 3 && status === "live") ? null
        : new Date(Date.parse(kickoff) + third * 20 * 60_000).toISOString(),
    })),
    finishedAt: status === "finished" ? now : null,
    result: status === "finished" ? finalResult() : null,
  };
  const requests: RequestRecord[] = [];
  const unexpected: string[] = [];
  const plans: Plan[] = [];
  const replays = new Map<string, { body: string; status: number; json: unknown }>();
  let failedGoalReads = options.unavailableGoals ? Infinity : 0;
  let failedGameReads = 0;
  const goalPayload = (extra: Record<string, unknown> = {}) => ({ ...extra, timeline: snapshot(goals), scoreboard: { teams: scoreboardTeams() } });
  const publicRoster = () => players.map(player => ({ gameId, playerId: player.playerId, teamId: assignment.get(player.playerId), player, createdAt: kickoff, updatedAt: kickoff }));

  await page.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) { unexpected.push(`External ${url.origin}${url.pathname}`); return route.abort(); }
    const asset = assets.get(url.pathname);
    if (request.method() === "GET" && asset !== undefined) return route.fulfill({ body: asset, contentType: url.pathname.endsWith(".css") ? "text/css" : "text/javascript" });
    if (request.method() === "GET" && url.pathname === "/favicon.ico") return route.fulfill({ status: 204, body: "" });
    if (request.method() === "GET" && url.pathname === gamePath) return route.fulfill({ body: renderGamePage(origin, { gameId }), contentType: "text/html" });
    const method = request.method();
    const body = request.postData() ? request.postDataJSON() as Record<string, unknown> : null;
    const record: RequestRecord = { method, path: url.pathname, body, key: request.headers()["idempotency-key"] };
    requests.push(record);
    const reject = (code: number, message: string) => route.fulfill({ status: code, json: { error: code === 503 ? "unavailable" : "rejected", message } });
    if (method === "GET" && url.pathname === "/v1/auth/session") return route.fulfill({ headers: { "cache-control": "no-store" }, json: { authenticated: true, session: { sessionId: "fictional-scoring-session", email: "scoring.fixture@example.com", userId: "fictional-scorekeeper" } } });
    if (method === "GET" && url.pathname === `/v1/leagues/${leagueId}`) return role === "unknown"
      ? reject(503, "League access could not be loaded.")
      : route.fulfill({ json: { leagueId, name: "Fictional Community Football League", access: { role } } });
    if (method === "GET" && url.pathname === `/v1/leagues/${leagueId}/seasons/${seasonId}`) return route.fulfill({ json: { leagueId, seasonId, name: "Fictional Spring Season", startsOn: "2026-09-01", endsOn: "2027-02-28" } });
    if (method === "GET" && url.pathname === apiPath) return failedGameReads-- > 0 ? reject(503, "Result refresh unavailable.") : route.fulfill({ json: game });
    if (method === "GET" && url.pathname === `${apiPath}/teams`) return route.fulfill({ json: { teams: scoreboardTeams() } });
    if (method === "GET" && url.pathname === `${apiPath}/roster`) return route.fulfill({ json: { teams: scoreboardTeams(), roster: publicRoster() } });
    if (method === "GET" && url.pathname === `${apiPath}/players`) return role === "admin" || role === "scorekeeper"
      ? route.fulfill({ json: { players: players.filter(player => player.nickname.toLowerCase().includes((url.searchParams.get("search") ?? "").toLowerCase())) } })
      : reject(403, "Operator access is required.");
    if (method === "GET" && url.pathname === `${apiPath}/goals`) return failedGoalReads-- > 0 ? reject(503, "Goal details unavailable.") : route.fulfill({ json: goalPayload() });

    const goalRoute = new RegExp(`^${apiPath}/goals(?:/([^/]+))?$`).exec(url.pathname);
    const thirdRoute = new RegExp(`^${apiPath}/thirds/([123])/(start|finish)$`).exec(url.pathname);
    const isGoalWrite = Boolean(goalRoute && ["POST", "PATCH", "DELETE"].includes(method));
    const isClockWrite = method === "POST" && (Boolean(thirdRoute) || url.pathname === `${apiPath}/finish`);
    if (!isGoalWrite && !isClockWrite) { unexpected.push(`${method} ${url.pathname}`); return route.abort(); }
    if ((role !== "admin" && role !== "scorekeeper") || (game.status === "finished" && role !== "admin")) return reject(403, "Scoring access is required.");
    if (isGoalWrite && !record.key) return reject(400, "An idempotency key is required.");
    const replayKey = record.key ? `${method} ${url.pathname} ${record.key}` : null;
    const serializedBody = JSON.stringify(body);
    const replay = replayKey ? replays.get(replayKey) : null;
    if (replay) return replay.body !== serializedBody ? reject(409, "The retry payload changed.") : route.fulfill({ status: replay.status, json: replay.json });
    const planIndex = plans.findIndex(plan => plan.kind === (isGoalWrite ? "goal" : "clock"));
    const plan = planIndex >= 0 ? plans.splice(planIndex, 1)[0] : undefined;
    if (plan?.gate) await plan.gate.promise;
    if (plan?.status && !plan.commit) return reject(plan.status, plan.status === 400 ? "Choose valid goal details." : "The response could not be confirmed.");
    let json: unknown;
    let responseStatus = 200;
    if (isGoalWrite && goalRoute) {
      const eventId = goalRoute[1];
      if (method === "POST" && eventId === "undo-last") {
        if (body?.expectedEventId !== goals.at(-1)?.eventId) return reject(409, "The latest goal changed.");
        const removed = goals.pop();
        json = goalPayload({ deletedEventId: removed?.eventId });
      } else if (method === "DELETE" && eventId) {
        const index = goals.findIndex(goal => goal.eventId === eventId);
        if (index < 0) return reject(404, "Goal not found.");
        goals.splice(index, 1);
        json = goalPayload({ deletedEventId: eventId });
      } else if ((method === "POST" && !eventId) || (method === "PATCH" && eventId)) {
        const existing = eventId ? goals.find(goal => goal.eventId === eventId) : undefined;
        if (eventId && !existing) return reject(404, "Goal not found.");
        if (!existing && game.status !== "finished" && !game.thirds.some(third => third.startedAt && !third.finishedAt)) return reject(409, "Start a third before recording a goal.");
        const input = { ...existing, ...body };
        const scorer = String(input.scorerPlayerId ?? "");
        const assists = Array.isArray(input.assistPlayerIds) ? input.assistPlayerIds.map(String) : [];
        const ownGoal = input.ownGoal === true;
        const scoringTeamId = ownGoal ? null : input.scoringTeamId as TeamId;
        const concedingTeamId = input.concedingTeamId as TeamId;
        if (!teamIds.includes(concedingTeamId) || (!ownGoal && (!teamIds.includes(scoringTeamId as TeamId) || scoringTeamId === concedingTeamId))
          || assignment.get(scorer) !== (ownGoal ? concedingTeamId : scoringTeamId)
          || assists.length > 3 || new Set(assists).size !== assists.length || assists.includes(scorer) || assists.some(id => !assignment.has(id))) return reject(400, "Choose valid goal details.");
        const fields = { scoringTeamId, concedingTeamId, scorerPlayerId: scorer, assistPlayerIds: assists, ownGoal, updatedAt: now };
        const goal = existing ? Object.assign(existing, fields) : appendGoal({ ...fields, third: game.thirds.find(third => third.startedAt && !third.finishedAt)?.third ?? 3 });
        json = goalPayload({ goal: snapshot(goal) });
        responseStatus = existing ? 200 : 201;
      } else { unexpected.push(`${method} ${url.pathname}`); return route.abort(); }
      if (game.status === "finished") game.result = finalResult();
    } else if (thirdRoute) {
      const third = game.thirds[Number(thirdRoute[1]) - 1];
      if (thirdRoute[2] === "start") {
        if (third.startedAt) return reject(409, "Third already started.");
        third.startedAt = now;
        game.status = "live";
      } else {
        if (!third.startedAt || third.finishedAt) return reject(409, "Third is not running.");
        third.finishedAt = now;
      }
      json = snapshot(game);
    } else {
      if (!game.thirds.every(third => third.finishedAt)) return reject(409, "Finish all thirds first.");
      game.status = "finished"; game.finishedAt = now; game.result = finalResult();
      json = snapshot(game);
    }
    if (replayKey) replays.set(replayKey, { body: serializedBody, status: responseStatus, json: snapshot(json) });
    if (plan?.failGoalRead) failedGoalReads = 1;
    if (plan?.failGameRead) failedGameReads = 1;
    if (plan?.status) return reject(plan.status, "The response could not be confirmed.");
    return route.fulfill({ status: responseStatus, json });
  });
  return { requests, unexpected, players, goals, game, plans, appendGoal,
    mutations: () => requests.filter(request => request.method !== "GET") };
}

const teamRadio = (page: Page, group: "scoring" | "conceding", team: TeamId) => page.locator(`#goal-${group}-team input[type="radio"][value="${team}"]`);
const assist = (page: Page, playerId: string) => page.locator(`#goal-assists input[type="checkbox"][value="${playerId}"]`);
const latestGoals = (page: Page) => page.locator('#goal-timeline [data-ui="goal-event"]');
const retryGoal = (page: Page) => page.locator('[data-action="retry-goal-operation"]');

async function openScoring(page: Page, fixture: Awaited<ReturnType<typeof installScoringFixture>>) {
  await page.goto(`${origin}${gamePath}${fixture.game.status === "finished" ? "" : "#score"}`);
  await expect(page.locator("#game-title")).not.toHaveText("Game");
  await expect(page.locator('[data-ui="roster-member"]')).toHaveCount(18);
  if (fixture.game.status === "finished") {
    await expect(page.getByTestId("game-mode-final")).toBeVisible();
    await page.locator('[data-action="correct-finished-result"]').click();
  }
  await expect(page.getByTestId("game-mode-run")).toBeVisible();
  await expect(page.locator("#goal-form")).toBeHidden();
}

async function normalDraft(page: Page, fixture: Awaited<ReturnType<typeof installScoringFixture>>) {
  await page.locator("#open-goal").click();
  await teamRadio(page, "scoring", "red").locator("..").click();
  await teamRadio(page, "conceding", "blue").locator("..").click();
  await page.locator(`#scorer-choices [data-player-id="${fixture.players[0].playerId}"]`).click({ timeout: 5000 });
  await expect(page.getByTestId("add-goal")).toBeEnabled();
}

async function expectReset(page: Page) {
  await expect(page.locator('#goal-scoring-team input:checked, #goal-conceding-team input:checked, #goal-assists input:checked')).toHaveCount(0);
  await expect(page.locator("#goal-scorer")).toHaveValue("");
  await expect(page.locator("#goal-own-goal")).not.toBeChecked();
  await expect(page.getByTestId("goal-assists-dropdown")).not.toHaveAttribute("open", "");
}

async function expectGeometry(page: Page) {
  const geometry = await page.evaluate(() => {
    const zoom = Number.parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
    const visible = [...document.querySelectorAll<HTMLElement>("button, a[href], input:not([type=hidden]), select, summary")]
      .filter(element => element.checkVisibility({ checkVisibilityCSS: true }));
    const targets = [...new Set(visible.map(element => element.matches('input[type="radio"], input[type="checkbox"]') ? element.closest("label") ?? element : element))];
    return {
      width: innerWidth, scroll: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
      badTargets: targets.flatMap(element => {
        const rect = element.getBoundingClientRect();
        const minimum = element.closest('[data-ui="run-console"]') ? 48 * zoom : 44 * zoom;
        return rect.width < minimum - 0.5 || rect.height < minimum - 0.5 || rect.left < -0.5 || rect.right > innerWidth + 0.5
          ? [{ text: element.getAttribute("aria-label") || element.textContent?.trim() || element.id, width: rect.width, height: rect.height, left: rect.left, right: rect.right }] : [];
      }),
      clippedNames: [...document.querySelectorAll<HTMLElement>('[data-ui="goal-scorer"], [data-ui="assist-summary"]')]
        .filter(element => element.checkVisibility({ checkVisibilityCSS: true }))
        .flatMap(element => element.scrollWidth > element.clientWidth + 1 || getComputedStyle(element).textOverflow === "ellipsis" ? [element.textContent] : []),
    };
  });
  expect(geometry.scroll, "No horizontal page scrolling").toBeLessThanOrEqual(geometry.width);
  expect(geometry.badTargets, "Native labels/controls remain fully on canvas with usable targets").toEqual([]);
  expect(geometry.clippedNames, "Goal and selected-assist names must not be ellipsised or clipped").toEqual([]);
}

async function expectClockAlignment(page: Page) {
  const [third, clock, pause, end] = await page.getByTestId("run-timer-bar").evaluate(bar =>
    ["#timer-third-label", "#timer-display-value", '[data-action="hold-clock"]', '[data-action="finish-active-third"]'].map(selector => {
      const { left, right, top, height } = bar.querySelector(selector)!.getBoundingClientRect();
      return { left, right, centre: top + height / 2 };
    }));
  for (const item of [third, pause, end]) expect(Math.abs(item.centre - clock.centre)).toBeLessThan(1);
  expect(clock.left).toBeGreaterThan(third.right);
  expect(clock.right).toBeLessThan(pause.left);
  expect(Math.abs((clock.left - third.right) - (pause.left - clock.right))).toBeLessThan(1);
}

async function expectScoreAndGoalAlignment(page: Page) {
  await expectTeamTotalAlignment(page, '#live-scoreboard [data-ui="score-team"]');
  const rows = await page.locator('#goal-timeline [data-ui="goal-event"]').evaluateAll(elements => elements.map(row => {
    const style = getComputedStyle(row);
    return { latest: row.getAttribute("data-state") === "latest", padding: [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft] };
  }));
  expect(rows.length).toBeGreaterThan(1);
  expect(rows.filter(row => row.latest)).toHaveLength(1);
  for (const row of rows) expect(row.padding, "Latest highlighting must not change the shared goal-row inset").toEqual(rows[0].padding);
}

async function capture(page: Page, testInfo: TestInfo, name: string) {
  const path = testInfo.outputPath(`${name}.png`);
  await page.screenshot({ path, fullPage: true });
  await testInfo.attach(name, { path, contentType: "image/png" });
}

test.use({ timezoneId: "Australia/Melbourne", locale: "en-AU" });

test("team choices hide radio chrome but retain native keyboard and disabled behaviour", async ({ page }) => {
  const fixture = await installScoringFixture(page);
  await openScoring(page, fixture);
  await page.locator("#open-goal").click();
  const red = teamRadio(page, "scoring", "red"), blue = teamRadio(page, "scoring", "blue");
  await red.focus(); await page.keyboard.press("Space"); await expect(red).toBeChecked();
  await page.keyboard.press("ArrowRight"); await expect(blue).toBeChecked(); await expect(blue).toBeFocused();
  const style = await blue.evaluate(input => {
    const radio = getComputedStyle(input), label = getComputedStyle(input.closest("label")!);
    return { display: radio.display, visibility: radio.visibility, width: radio.width, clip: radio.clipPath, outline: label.outlineWidth };
  });
  expect(style.display).not.toBe("none"); expect(style.visibility).toBe("visible");
  expect(style.width).toBe("1px"); expect(style.clip).toBe("inset(50%)"); expect(style.outline).toBe("2px");
  await expect(teamRadio(page, "conceding", "blue")).toBeDisabled();
  const concedingRed = teamRadio(page, "conceding", "red");
  await concedingRed.focus(); await page.keyboard.press("Space"); await page.keyboard.press("ArrowRight");
  await expect(teamRadio(page, "conceding", "yellow")).toBeChecked();
  await red.locator("..").click(); await expect(red).toBeChecked();
  await page.emulateMedia({ forcedColors: "active" });
  await expect(red.locator("..")).toHaveCSS("border-top-width", "3px");
  await expect(blue.locator("..")).toHaveCSS("border-top-width", "1px");
  await expect(red).toBeChecked();
  await expect(page.locator("#goal-own-goal")).toBeVisible();
  expect(fixture.mutations()).toEqual([]); expect(fixture.unexpected).toEqual([]);
});

for (const width of [320, 390, 430, 768, 1280]) test(`scheduled totals share alignment ${width}`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  const fixture = await installScoringFixture(page, { status: "scheduled" });
  await openScoring(page, fixture);
  await expectTeamTotalAlignment(page, '#live-scoreboard [data-ui="score-team"]');
  expect(fixture.mutations()).toEqual([]);
});

test("scoring is a stable native navigation destination with no redundant return action", async ({ page }) => {
  const fixture = await installScoringFixture(page, { status: "scheduled" });
  await page.goto(`${origin}${gamePath}#overview`);
  const entry = page.getByTestId("game-mode-nav").getByRole("link", { name: "Score", exact: true });
  const overview = page.getByTestId("game-mode-structure-tab");
  await expect(entry).toHaveAttribute("href", "#score");
  await expect(page.getByRole("button", { name: "Score", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Back to game", exact: true })).toHaveCount(0);
  await entry.click();
  await expect(page.getByTestId("game-mode-run")).toBeVisible();
  await expect(entry).toBeVisible();
  await expect(entry).toHaveAttribute("aria-current", "page");
  await overview.click();
  await expect(page.getByTestId("game-mode-structure")).toBeVisible();
  await expect(entry).toBeVisible();
  await expect(entry).not.toHaveAttribute("aria-current", "page");
  await page.goBack();
  await expect(page.getByTestId("game-mode-run")).toBeVisible();
  await expect(entry).toBeVisible();
  await expect(entry).toHaveAttribute("aria-current", "page");
  await page.goForward();
  await expect(page.getByTestId("game-mode-structure")).toBeVisible();
  await expect(entry).toBeVisible();
  expect(fixture.mutations()).toEqual([]);
  expect(fixture.unexpected).toEqual([]);
});

for (const colorScheme of ["light", "dark"] as const) {
  for (const width of [320, 390, 430, 768, 1280]) {
    test(`live scoring native form and readable goals ${colorScheme} ${width}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme });
      const fixture = await installScoringFixture(page, { malformedColors: true, stoppage: true });
      await openScoring(page, fixture);
      for (const [group, legend] of [["scoring", "Scoring team"], ["conceding", "Against"]] as const) {
        const fieldset = page.locator(`#goal-${group}-team`);
        await expect(fieldset).toHaveJSProperty("tagName", "FIELDSET");
        await expect(fieldset.locator("legend")).toHaveText(legend);
        await expect(fieldset.locator(`input[type="radio"][name="goal-${group}-team"]`)).toHaveCount(3);
        await expect(fieldset.locator("select")).toHaveCount(0);
      }
      await expect(page.locator('#live-scoreboard [data-ui="score-team"]')).toHaveCount(3);
      await expect(page.getByTestId("run-match-summary").getByTestId("live-scoreboard")).toBeVisible();
      await expect(page.getByTestId("run-match-summary").getByTestId("timer-display")).toBeVisible();
      await expect(page.getByTestId("add-goal")).toHaveAttribute("type", "submit");
      await expect(page.getByTestId("add-goal")).toHaveText("Save goal");
      await expect(page.getByTestId("run-latest-goals")).toHaveJSProperty("tagName", "SECTION");
      await expect(page.getByTestId("undo-last-goal")).toHaveCount(0);
      await expect(latestGoals(page).locator('[data-action="toggle-action-menu"]:visible')).toHaveCount(3);
      await expect(latestGoals(page).locator('[data-action="delete-goal"]:visible, [data-action="edit-goal"]:visible')).toHaveCount(0);
      await expectGeometry(page);
      expect(await page.locator('#live-scoreboard [data-ui="score-team"]').evaluateAll(elements => elements.map(element => element.getAttribute("data-team-id")))).toEqual(teamIds);
      const phase = page.locator("#timer-phase-label");
      await expect(phase).toHaveText("Stoppage");
      const statusBox = (await phase.boundingBox())!;
      const red = (await page.locator("#live-scoreboard article header").first().boundingBox())!;
      expect(statusBox.y).toBeCloseTo(red.y, 0);
      expect(statusBox.x + statusBox.width).toBeLessThan(red.x);
      await expectClockAlignment(page);
      await expect(latestGoals(page)).toHaveCount(3);
      await expectScoreAndGoalAlignment(page);
      await expect(page.getByTestId("goal-timeline")).not.toContainText(/Assists: None|conceding tally only/);
      for (const chip of await page.locator('#goal-timeline [data-ui="goal-team-chip"]').all()) {
        await expect(chip).toHaveAttribute("aria-label", /^(Scoring|Conceding) team: (Red|Blue|Yellow)$/);
        await expect(chip).toHaveText("");
      }
      await expect(page.locator('#goal-timeline [data-ui="third-indicator"][aria-label="Third 1 of 3"]')).toBeVisible();
      await normalDraft(page, fixture);
      await page.locator("#choose-assists").click();
      await assist(page, fixture.players[6].playerId).check();
      await assist(page, fixture.players[12].playerId).check();
      await expectGeometry(page);
      await capture(page, testInfo, `live-scoring-${colorScheme}-${width}`);
      expect(fixture.mutations()).toEqual([]);
      expect(fixture.unexpected).toEqual([]);
    });
  }
  test(`live scoring enlarged text and short landscape ${colorScheme}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 768, height: 700 });
    await page.emulateMedia({ colorScheme });
    const fixture = await installScoringFixture(page);
    await openScoring(page, fixture);
    await page.locator("html").evaluate(element => { element.style.zoom = "2"; });
    await normalDraft(page, fixture);
    await page.locator("#choose-assists").click();
    await assist(page, fixture.players[12].playerId).check();
    await expectGeometry(page);
    await expectScoreAndGoalAlignment(page);
    await capture(page, testInfo, `live-scoring-simulated-css-zoom-200-${colorScheme}-768`);
    await page.locator("html").evaluate(element => { element.style.zoom = "1"; });
    await page.setViewportSize({ width: 640, height: 360 });
    await page.locator("#choose-assists").click();
    await page.locator("#scorer-choices button").first().focus();
    await expect(page.locator("#scorer-choices button").first()).toBeFocused();
    const unobscured = await page.locator("#scorer-choices button").first().evaluate(element => {
      const rect = element.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return { top: rect.top, bottom: rect.bottom, height: innerHeight, hit: hit === element || element.contains(hit) };
    });
    expect(unobscured.top).toBeGreaterThanOrEqual(0);
    expect(unobscured.bottom).toBeLessThanOrEqual(unobscured.height);
    expect(unobscured.hit, "Short-viewport focus is not covered by score/clock content").toBe(true);
    await expectGeometry(page);
    expect(fixture.unexpected).toEqual([]);
  });
}

for (const width of [320, 390, 430]) test(`pinned scoring frees space and expands on pull-down ${width}`, async ({ page }) => {
  await page.setViewportSize({ width, height: 640 });
  const fixture = await installScoringFixture(page, { stoppage: true });
  await openScoring(page, fixture);
  await normalDraft(page, fixture);
  await page.locator("#choose-assists").click();
  const bar = page.getByTestId("game-mode-nav");
  const summary = page.getByTestId("run-match-summary");
  const height = async () => (await bar.boundingBox())!.height + (await summary.boundingBox())!.height;
  await page.evaluate(() => scrollTo(0, 0));
  await expect.poll(async () => (await bar.boundingBox())!.y).toBeGreaterThan(0);
  const expanded = await height();
  await page.evaluate(() => scrollBy(0, document.querySelector('[data-ui="game-mode-panels"]')!.getBoundingClientRect().top + 40));
  await expect.poll(height).toBeLessThan(expanded - 24);
  const nav = (await bar.boundingBox())!;
  expect(nav.y).toBeCloseTo(0, 0);
  expect((await summary.boundingBox())!.y).toBeCloseTo(nav.height, 0);
  await expect(page.getByTestId("hold-clock")).toBeInViewport({ ratio: 1 });
  await expectGeometry(page);
  await expectTeamTotalAlignment(page, '#live-scoreboard [data-ui="score-team"]');
  // A phone keyboard can shrink just the visual viewport.
  await page.evaluate(() => {
    Object.defineProperty(visualViewport!, "height", { configurable: true, value: 300 });
    visualViewport!.dispatchEvent(new Event("resize"));
  });
  await expect(summary).toHaveCSS("position", "static");
  await page.evaluate(() => {
    Reflect.deleteProperty(visualViewport!, "height");
    visualViewport!.dispatchEvent(new Event("resize"));
  });
  await expect(summary).toHaveCSS("position", "sticky");
  await page.evaluate(() => scrollTo(0, 0));
  await expect.poll(height).toBe(expanded);
  await expect(page.getByTestId("add-goal")).toBeEnabled();
  await page.setViewportSize({ width, height: 375 });
  await expect(summary).toHaveCSS("position", "static");
  expect(fixture.mutations()).toEqual([]);
});

test("short scoring keeps the focused control visible below the unpinned clock", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const fixture = await installScoringFixture(page, { emptyGoals: true });
  await openScoring(page, fixture);
  await page.evaluate(() => { document.documentElement.style.zoom = "2"; });
  await expect(page.getByTestId("run-match-summary")).toHaveCSS("position", "static");
  const add = page.locator("#open-goal");
  await add.press("Enter");
  const red = teamRadio(page, "scoring", "red");
  await expect(red).toBeFocused();
  await expect(red.locator("..")).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Space");
  await teamRadio(page, "conceding", "blue").press("Space");
  await page.locator(`#scorer-choices [data-player-id="${fixture.players[0].playerId}"]`).press("Space");
  await page.locator("#choose-assists").press("Enter");
  await expect(page.locator("#goal-assists input:focus").locator("..")).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await page.getByTestId("add-goal").press("Enter");
  await expect(add).toBeFocused();
  await expect(add).toBeInViewport({ ratio: 1 });
  expect(fixture.mutations()).toHaveLength(1);
});

test("keyboard native submission records cross-team assists, enforces three and resets focus", async ({ page }) => {
  const fixture = await installScoringFixture(page, { emptyGoals: true, role: "scorekeeper" });
  await openScoring(page, fixture);
  await page.locator("#open-goal").press("Enter");
  await expect(teamRadio(page, "scoring", "red")).toBeFocused();
  await page.keyboard.press("Space");
  await expect(teamRadio(page, "scoring", "red")).toBeChecked();
  await teamRadio(page, "conceding", "blue").focus();
  await page.keyboard.press("Space");
  await page.locator(`#scorer-choices [data-player-id="${fixture.players[0].playerId}"]`).press("Space");
  const summary = page.locator("#choose-assists");
  await summary.focus(); await page.keyboard.press("Enter");
  const chosen = [fixture.players[1], fixture.players[6], fixture.players[12]];
  for (const player of chosen) { await assist(page, player.playerId).focus(); await page.keyboard.press("Space"); }
  await expect(page.locator('#goal-assists input:checked')).toHaveCount(3);
  await expect(assist(page, fixture.players[7].playerId)).toBeDisabled();
  await expect(assist(page, fixture.players[0].playerId)).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(summary).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByTestId("add-goal")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(latestGoals(page)).toHaveCount(1);
  expect(fixture.mutations()).toHaveLength(1);
  expect(fixture.mutations()[0].body).toEqual({ clock: { third: 3, version: 0 }, scoringTeamId: "red", concedingTeamId: "blue", scorerPlayerId: fixture.players[0].playerId, ownGoal: false, assistPlayerIds: [...chosen].sort((a, b) => a.nickname.localeCompare(b.nickname)).map(player => player.playerId) });
  await expectReset(page);
  await expect(page.locator("#open-goal")).toBeFocused();
  const announcement = page.locator("#setup-status");
  await expect(announcement).toHaveText("Goal recorded.");
  await expect(announcement).toHaveRole("status");
  await expect(announcement).toHaveCSS("position", "absolute");
  await expect(announcement).toHaveCSS("clip", "rect(0px, 0px, 0px, 0px)");
  await page.keyboard.press("Enter");
  await expect(page.locator("#goal-form")).toBeVisible();
  await expect(page.locator("#setup-status")).toBeHidden();
  expect(fixture.mutations()).toHaveLength(1);
  expect(fixture.unexpected).toEqual([]);
});

test("own goal records a null scoring team and only the conceding tally", async ({ page }) => {
  const fixture = await installScoringFixture(page, { emptyGoals: true });
  await openScoring(page, fixture);
  await page.locator("#open-goal").click();
  await page.locator("#goal-own-goal").check();
  await expect(page.locator('#goal-scoring-team input:enabled')).toHaveCount(0);
  await teamRadio(page, "conceding", "blue").locator("..").click();
  await page.locator(`#scorer-choices [data-player-id="${fixture.players[6].playerId}"]`).click();
  await page.locator("#choose-assists").click();
  await assist(page, fixture.players[12].playerId).check();
  await page.getByTestId("add-goal").click();
  await expect(latestGoals(page)).toHaveCount(1);
  expect(fixture.mutations()[0].body).toEqual({ clock: { third: 3, version: 0 }, ownGoal: true, scoringTeamId: null, concedingTeamId: "blue", scorerPlayerId: fixture.players[6].playerId, assistPlayerIds: [fixture.players[12].playerId] });
  await expect(page.locator('[data-ui="score-team"][data-team-id="blue"]')).toContainText(/Conceded\s*1/);
  for (const teamId of teamIds) await expect(page.locator(`[data-ui="score-team"][data-team-id="${teamId}"]`)).toContainText(/Scored\s*0/);
  await expect(latestGoals(page).locator('[data-ui="goal-team-chip"]')).toHaveCount(1);
  await expect(latestGoals(page).locator('[data-ui="own-goal-marker"]')).toBeVisible();
  await expectReset(page);
  expect(fixture.unexpected).toEqual([]);
});

for (const width of [320, 390, 430]) test(`the ref can read the clock throughout entry, save and return at ${width}`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width, height: width === 320 ? 568 : 800 });
  const fixture = await installScoringFixture(page);
  fixture.appendGoal({ scorerPlayerId: fixture.players[1].playerId });
  await openScoring(page, fixture);
  await expectClockAlignment(page);
  const row = latestGoals(page).first();
  const boxesInOrder = await row.evaluate(element =>
    ["third-indicator", "goal-time", "goal-scorer", "goal-team-relationship", "action-menu"].map(name => {
      const { left, right, top, height } = element.querySelector(`[data-ui="${name}"]`)!.getBoundingClientRect();
      return { left, right, centre: top + height / 2 };
    }));
  for (const [i, box] of boxesInOrder.slice(1).entries()) {
    expect(box.left).toBeGreaterThanOrEqual(boxesInOrder[i].right);
    expect(Math.abs(box.centre - boxesInOrder[0].centre)).toBeLessThan(1);
  }
  await normalDraft(page, fixture);
  await expect(page.getByTestId("finish-third")).toBeHidden();
  await capture(page, testInfo, `entry-${width}`);
  await page.locator("#choose-assists").click();
  const rows = page.locator("#goal-assists label");
  await expect(page.locator("#timer-phase-label")).toHaveClass(/sr-only/);
  await expect(page.locator("#timer-display-value")).toBeVisible();
  await expect(page.locator("#assist-count")).toHaveText("Assists · 0 of 3");
  const boxes = await rows.evaluateAll(labels => labels.map(label => label.getBoundingClientRect().toJSON()));
  expect(boxes[0].y).toBe(boxes[1].y);
  expect(boxes[0].right).toBeLessThan(boxes[1].left);
  expect(boxes[2].y).toBeGreaterThan(boxes[0].y);
  expect(Math.min(...boxes.map(box => box.height))).toBeGreaterThanOrEqual(48);
  const names = await rows.evaluateAll(labels => labels.map(label => label.querySelector("span")!.firstChild!.textContent!.trim()));
  expect(names).toEqual([...names].sort((a,b) => a.localeCompare(b, "en", { sensitivity: "base" })));
  await rows.last().click();
  await expect(page.locator("#assist-count")).toHaveText("Assists · 1 of 3");
  await expect(page.locator("#timer-display")).toBeInViewport();
  await expect(page.locator("#live-scoreboard")).toBeInViewport();
  await page.goBack();
  await expect(page.locator("#scorer-choices")).toBeVisible();
  await expect(page.locator("#goal-assists input:checked")).toHaveCount(1);
  const gate = deferred();
  fixture.plans.push({ kind: "goal", gate });
  try {
    await page.getByTestId("add-goal").click();
    await expect(page.locator("#setup-status")).toHaveText("Saving goal…");
    await expect(page.locator("#live-scoreboard")).toContainText("Last confirmed score");
    await expect(page.locator("#live-scoreboard dd").last()).toBeInViewport();
  } finally { gate.release(); }
  await expect(page.locator("#open-goal")).toBeEnabled();
  await expect(page.locator("#timer-display")).toBeInViewport();
  await expect(page.locator("#live-scoreboard")).toBeInViewport();
  await expect(page.locator('#goal-timeline [data-ui="goal-event"]:visible')).toHaveCount(3);
  await page.locator("#show-goals").click();
  await expect(latestGoals(page).last()).toBeVisible();
  await expect(page.locator("#open-goal")).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath(`saved-${width}.png`), scale: "css" });
  expect(fixture.mutations()).toHaveLength(1);
});

test("pending submit is latched and a later navigation keeps its focus", async ({ page }) => {
  const fixture = await installScoringFixture(page, { emptyGoals: true });
  await openScoring(page, fixture); await normalDraft(page, fixture);
  const gate = deferred(); fixture.plans.push({ kind: "goal", gate });
  try {
    await page.getByTestId("add-goal").click();
    await expect.poll(() => fixture.mutations().length).toBe(1);
    await expect(page.getByTestId("add-goal")).toBeDisabled();
    await expect(page.getByTestId("finish-third")).toBeDisabled();
    await page.keyboard.press("Enter");
    expect(fixture.mutations()).toHaveLength(1);
    await page.getByTestId("game-mode-players-tab").click();
    await expect(page.getByTestId("game-mode-players")).toBeFocused();
    gate.release();
    await expect.poll(() => fixture.goals.length).toBe(1);
    await expect(page.locator("#setup-status")).toBeHidden();
    await expectReset(page);
    await expect(page.getByTestId("game-mode-players")).toBeVisible();
    await expect(page.getByTestId("game-mode-players")).toBeFocused();
    expect(fixture.mutations()).toHaveLength(1);
    expect(fixture.unexpected).toEqual([]);
  } finally { gate.release(); }
});

test("unconfirmed committed goal retries the same identity and refreshes newer events", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 900 });
  await page.emulateMedia({ colorScheme: "dark" });
  const fixture = await installScoringFixture(page, { emptyGoals: true });
  await openScoring(page, fixture); await normalDraft(page, fixture);
  fixture.plans.push({ kind: "goal", commit: true, status: 503 });
  await page.getByTestId("add-goal").click();
  await expect(retryGoal(page)).toBeVisible();
  await expect(retryGoal(page)).toBeFocused();
  await expect(page.getByTestId("add-goal")).toBeDisabled();
  await expect(latestGoals(page).locator("button:enabled")).toHaveCount(0);
  await expect(page.getByTestId("finish-third")).toBeDisabled();
  expect(fixture.goals).toHaveLength(1);
  const first = snapshot(fixture.mutations()[0]);
  fixture.appendGoal({ scoringTeamId: "yellow", concedingTeamId: "red", scorerPlayerId: fixture.players[12].playerId });
  await expectGeometry(page);
  await capture(page, testInfo, "live-scoring-unconfirmed-dark-320");
  await retryGoal(page).click();
  await expect(latestGoals(page)).toHaveCount(2);
  expect(fixture.mutations()).toHaveLength(2);
  expect(fixture.mutations()[1]).toEqual(first);
  expect(first.key).toBeTruthy();
  expect(fixture.goals).toHaveLength(2);
  await expect(page.locator('[data-ui="score-team"][data-team-id="yellow"]')).toContainText(/Scored\s*1/);
  await expectReset(page);
  expect(fixture.unexpected).toEqual([]);
});

test("a definite rejected save keeps the draft and usable retry focus", async ({ page }) => {
  const fixture = await installScoringFixture(page, { emptyGoals: true });
  await openScoring(page, fixture); await normalDraft(page, fixture);
  fixture.plans.push({ kind: "goal", status: 400 });
  await page.getByTestId("add-goal").click();
  await expect(page.locator("#setup-error")).toBeVisible();
  await expect(teamRadio(page, "scoring", "red")).toBeChecked();
  await expect(teamRadio(page, "conceding", "blue")).toBeChecked();
  await expect(page.locator("#goal-scorer")).toHaveValue(fixture.players[0].playerId);
  await expect(page.getByTestId("add-goal")).toBeEnabled();
  await expect(page.getByTestId("add-goal")).toBeFocused();
  await expect(retryGoal(page)).toBeHidden();
  expect(fixture.goals).toHaveLength(0);
  await page.keyboard.press("Enter");
  await expect(latestGoals(page)).toHaveCount(1);
  await expect(page.locator("#setup-status")).toHaveText("Goal recorded.");
  await latestGoals(page).locator('[data-action="toggle-action-menu"]').click();
  await page.locator('[data-action="edit-goal"]').click();
  await expect(page.getByTestId("add-goal")).toHaveText("Save changes");
  await expect(page.locator("#setup-status")).toBeHidden();
  expect(fixture.mutations()).toHaveLength(2);
  expect(fixture.unexpected).toEqual([]);
});

test("editing after the final third returns focus to that goal when Add goal is hidden", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const fixture = await installScoringFixture(page);
  fixture.game.thirds[2].finishedAt = fixture.game.updatedAt;
  await openScoring(page, fixture);
  await page.evaluate(() => { document.documentElement.style.zoom = "2"; });
  await expect(page.locator("#open-goal")).toBeHidden();
  const row = latestGoals(page).last();
  const menu = row.locator('[data-action="toggle-action-menu"]');
  for (const save of [false, true]) {
    await menu.press("Enter");
    await row.locator('[data-action="edit-goal"]').press("Enter");
    if (save) await page.locator(`#scorer-choices [data-player-id="${fixture.players[1].playerId}"]`).press("Space");
    await page.getByTestId(save ? "add-goal" : "cancel-goal-edit").press("Enter");
    await expect(menu).toBeFocused();
    await expect(menu).toBeInViewport({ ratio: 1 });
    expect(fixture.mutations()).toHaveLength(save ? 1 : 0);
  }
  expect(fixture.mutations()[0].method).toBe("PATCH");
  expect(fixture.goals[0].scorerPlayerId).toBe(fixture.players[1].playerId);
});

test("older goal edit, deletion cancel/confirm and undo retain their event targets", async ({ page }) => {
  const fixture = await installScoringFixture(page);
  await openScoring(page, fixture);
  const oldest = fixture.goals[0].eventId;
  const menu = latestGoals(page).last().locator('[data-action="toggle-action-menu"]');
  await menu.focus();
  await page.keyboard.press("Enter");
  await expect(menu).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(menu).toBeFocused();
  await menu.locator('[data-ui="icon"]').click();
  await page.locator(`[data-action="edit-goal"][data-event-id="${oldest}"] [data-ui="icon"]`).click();
  await expect(page.getByTestId("add-goal")).toHaveText("Save changes");
  await page.locator(`#scorer-choices [data-player-id="${fixture.players[1].playerId}"]`).click();
  await page.getByTestId("add-goal").click();
  await expect(page.locator(`#goal-timeline [data-event-id="${oldest}"] [data-ui="goal-scorer"]`)).toHaveText("Sam");
  expect(fixture.mutations()[0].path).toBe(`${apiPath}/goals/${oldest}`);
  expect(fixture.mutations()[0].method).toBe("PATCH");
  const deletion = page.locator(`[data-action="delete-goal"][data-event-id="${oldest}"]`);
  page.once("dialog", dialog => dialog.dismiss());
  await menu.click();
  await deletion.locator('[data-ui="icon"]').click();
  expect(fixture.mutations()).toHaveLength(1);
  await expect(menu).toBeFocused();
  page.once("dialog", dialog => dialog.accept());
  await menu.click();
  await deletion.locator('[data-ui="icon"]').click();
  await expect(latestGoals(page)).toHaveCount(2);
  expect(fixture.mutations()[1].path).toBe(`${apiPath}/goals/${oldest}`);
  expect(fixture.mutations()[1].method).toBe("DELETE");
  const expectedEventId = fixture.goals.at(-1)?.eventId;
  page.once("dialog", dialog => dialog.accept());
  await latestGoals(page).first().locator('[data-action="toggle-action-menu"]').click();
  await latestGoals(page).first().locator('[data-action="delete-goal"]').click();
  await expect(latestGoals(page)).toHaveCount(1);
  expect(fixture.mutations()[2].body).toEqual({ expectedEventId });
  expect(fixture.unexpected).toEqual([]);
});

test("unconfirmed undo retries its original event without removing a newer goal", async ({ page }) => {
  const fixture = await installScoringFixture(page);
  await openScoring(page, fixture);
  const originalLatest = fixture.goals.at(-1)?.eventId;
  fixture.plans.push({ kind: "goal", commit: true, status: 503 });
  page.once("dialog", dialog => dialog.accept());
  await latestGoals(page).first().locator('[data-action="toggle-action-menu"]').click();
  await latestGoals(page).first().locator('[data-action="delete-goal"]').click();
  await expect(retryGoal(page)).toHaveText("Retry goal deletion");
  const newer = fixture.appendGoal({ scoringTeamId: "yellow", concedingTeamId: "red", scorerPlayerId: fixture.players[12].playerId });
  await retryGoal(page).click();
  await expect(page.locator(`#goal-timeline [data-ui="goal-event"][data-event-id="${newer.eventId}"]`)).toBeVisible();
  await expect(page.locator(`#goal-timeline [data-ui="goal-event"][data-event-id="${originalLatest}"]`)).toHaveCount(0);
  expect(fixture.mutations()).toHaveLength(2);
  expect(fixture.mutations()[1]).toEqual(fixture.mutations()[0]);
  expect(fixture.mutations()[0].body).toEqual({ expectedEventId: originalLatest });
  expect(fixture.unexpected).toEqual([]);
});

test("finished correction has an explicit zero-write exit and cannot be rearmed by browser history", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 900 });
  await page.emulateMedia({ colorScheme: "dark" });
  const fixture = await installScoringFixture(page, { status: "finished" });
  await openScoring(page, fixture);
  const correction = page.getByTestId("game-mode-nav").getByRole("link", { name: "Correction", exact: true });
  await expect(correction).toHaveAttribute("href", "#score");
  await expect(correction).toHaveAttribute("aria-current", "page");
  await expect(page.locator("#finished-correction-actions").getByRole("heading", { name: "Correct result", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Score", exact: true })).toHaveCount(0);
  await page.getByTestId("game-mode-players-tab").click();
  await expect(correction).toBeVisible();
  await correction.click();
  const exit = page.getByRole("button", { name: "Exit correction", exact: true });
  await exit.focus();
  await expectGeometry(page);
  await capture(page, testInfo, "finished-correction-exit-dark-320");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("game-mode-final")).toBeVisible();
  await expect(page.getByTestId("game-mode-final")).toBeFocused();
  await expect(page).toHaveURL(`${origin}${gamePath}#results`);
  await expect(page.getByTestId("game-mode-run-tab")).toBeHidden();
  await expect(page.locator('[data-action="correct-finished-result"]')).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId("game-mode-final")).toBeVisible();
  await expect(page.getByTestId("game-mode-run-tab")).toBeHidden();
  await page.locator('[data-action="correct-finished-result"]').click();
  await expect(correction).toBeVisible();
  expect(fixture.mutations()).toEqual([]);
  expect(fixture.unexpected).toEqual([]);
});

test("pending and uncertain correction protects retry ownership until a confirmed exit", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.emulateMedia({ colorScheme: "dark" });
  const fixture = await installScoringFixture(page, { status: "finished" });
  await openScoring(page, fixture);
  await normalDraft(page, fixture);
  const gate = deferred();
  fixture.plans.push({ kind: "goal", gate, status: 503, commit: true });
  await page.getByTestId("add-goal").click();
  await expect.poll(() => fixture.mutations().length).toBe(1);
  const exit = page.getByRole("button", { name: "Exit correction", exact: true });
  await expect(exit).toBeDisabled();
  await page.getByTestId("game-mode-final-tab").click();
  await expect(page.getByTestId("game-mode-final")).toBeVisible();
  await page.getByRole("link", { name: "Correction", exact: true }).click();
  gate.release();
  await expect(retryGoal(page)).toBeEnabled();
  await expect(exit).toBeDisabled();
  const reasonIds = (await exit.getAttribute("aria-describedby"))?.trim().split(/\s+/) ?? [];
  expect(reasonIds.length, "Blocked exit has an associated readable reason").toBeGreaterThan(0);
  for (const id of reasonIds) await expect(page.locator(`[id="${id}"]`)).toBeVisible();
  await exit.dispatchEvent("click");
  await expect(page.getByTestId("game-mode-run")).toBeVisible();
  const messageBox = await page.locator('#live-scoreboard > [data-ui="empty-note"]').boundingBox();
  const scoreboardBox = await page.locator("#live-scoreboard").boundingBox();
  expect(messageBox).not.toBeNull(); expect(scoreboardBox).not.toBeNull();
  expect(Math.abs(messageBox!.width - scoreboardBox!.width), "Recovery occupies the full scoreboard, not one empty team column").toBeLessThan(2);
  await expectGeometry(page);
  await capture(page, testInfo, "finished-correction-unconfirmed-dark-390");
  await page.getByTestId("game-mode-final-tab").click();
  await page.getByRole("link", { name: "Correction", exact: true }).click();
  await retryGoal(page).click();
  await expect(exit).toBeEnabled();
  await expect(retryGoal(page)).toBeHidden();
  expect(fixture.mutations()).toHaveLength(2);
  expect(fixture.mutations()[1]).toEqual(fixture.mutations()[0]);
  expect(fixture.goals).toHaveLength(4);
  await exit.click();
  await expect(page.getByTestId("game-mode-final")).toBeVisible();
  expect(fixture.mutations()).toHaveLength(2);
  expect(fixture.goals).toHaveLength(4);
  expect(fixture.unexpected).toEqual([]);
});

test("fresh finished correction permits assists and clears a committed draft when reads fail", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const fixture = await installScoringFixture(page, { status: "finished" });
  await openScoring(page, fixture); await normalDraft(page, fixture);
  await page.locator("#choose-assists").click();
  await expect(assist(page, fixture.players[12].playerId)).toBeEnabled();
  await assist(page, fixture.players[12].playerId).check();
  fixture.plans.push({ kind: "goal", failGoalRead: true, failGameRead: true });
  await page.getByTestId("add-goal").click();
  await expect(page.locator("#setup-error")).toBeVisible();
  await expect(page.locator("#setup-error")).toBeFocused();
  await expect(page.locator("#setup-error")).toBeInViewport({ ratio: 1 });
  await expectReset(page);
  expect(fixture.goals).toHaveLength(4);
  expect(fixture.mutations()).toHaveLength(1);
  expect(fixture.mutations()[0].body?.assistPlayerIds).toEqual([fixture.players[12].playerId]);
  await expect(page.locator("#setup-error")).not.toContainText(/was not saved|save failed/i);
  expect(fixture.unexpected).toEqual([]);
});

for (const count of [0, 30]) test(`Finish game stays with the final clock after ${count} goals`, async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const fixture = await installScoringFixture(page, { emptyGoals: true });
  for (let i = 0; i < count; ++i) fixture.appendGoal({ third: 1 + Math.floor(i / 10), elapsedSeconds: 10 * i });
  await openScoring(page, fixture);
  if (count) {
    await page.locator("#show-goals").click();
    await expect(page.locator('#goal-timeline [data-ui="goal-event"]:visible')).toHaveCount(count);
    await latestGoals(page).last().scrollIntoViewIfNeeded();
    // A click would scroll a detached clock back into view and hide the regression.
    await expect(page.locator("#timer-display")).toBeInViewport({ ratio: 1 });
    await expect(page.getByTestId("finish-third")).toBeInViewport({ ratio: 1 });
  }
  const finish = page.getByTestId("run-match-summary").getByTestId("finish-game");
  await expect(finish).toBeHidden();
  // The awards label wraps on small phones and can extend below the viewport.
  await page.locator("#setup-flow-root").evaluate(root => root.setAttribute("data-awards", "true"));
  const endThird = page.getByTestId("finish-third");
  // Some touch browsers activate the button without moving focus to it.
  if (!count) await endThird.evaluate(button => button.addEventListener("mousedown", event => event.preventDefault(), { once: true }));
  await endThird.click();
  await page.locator("#confirm-end-third").click();
  await expect(finish).toHaveText("Finish game and award achievements");
  await expect(page.locator("#timer-display-value")).toHaveText("FT");
  await expect(page.locator("#timer-phase-label")).toHaveText("Full time");
  await expect(page.locator("#timer-third-label")).toBeHidden();
  await expect(page.locator("#setup-status")).toBeHidden();
  await expect(page.locator("#timer-display-value")).toHaveAttribute("aria-hidden", "true");
  const time = await page.locator("#timer-display-value").boundingBox();
  const firstTeam = await page.locator("#live-scoreboard article header").first().boundingBox();
  expect(time!.x + time!.width).toBeLessThan(firstTeam!.x);
  expect(Math.abs(time!.y - firstTeam!.y)).toBeLessThan(5);
  await expect(finish).toBeEnabled();
  await expect(page.locator("#timer-display")).toBeInViewport({ ratio: 1 });
  await expect(finish).toBeInViewport({ ratio: 1 });
  await expect(finish).toBeFocused();
  expect(fixture.mutations().map(request => request.path)).toEqual([`${apiPath}/thirds/3/finish`]);
  page.once("dialog", dialog => dialog.accept());
  await finish.click();
  await expect(page.getByTestId("game-mode-final")).toBeVisible();
  await expect(page.locator("#setup-status")).toBeHidden();
  await expect(page.locator("#setup-status")).toHaveText("");
});

test("lost finish shows FT and recovery separately until the same request settles", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const fixture = await installScoringFixture(page);
  await openScoring(page, fixture);
  await page.getByTestId("finish-third").click();
  await page.locator("#confirm-end-third").click();
  fixture.plans.push({ kind: "clock", commit: true, status: 503, failGameRead: true });
  const finish = page.getByTestId("finish-game");
  page.once("dialog", dialog => dialog.accept());
  await finish.click();
  await expect(finish).toHaveText("Retry finish game");
  const phase = page.locator("#timer-phase-label"), time = page.locator("#timer-display-value");
  await expect(time).toHaveText("FT");
  await expect(phase).toHaveText("Unconfirmed");
  await expect(phase).not.toHaveClass(/sr-only/);
  const a = (await time.boundingBox())!, b = (await phase.boundingBox())!;
  expect(a.x + a.width <= b.x || a.y + a.height <= b.y).toBe(true);
  await expect(page.locator("#setup-error")).toBeVisible();
  await finish.click();
  await expect(page.getByTestId("game-mode-final")).toBeVisible();
  await expect(page.locator("#setup-error")).toBeHidden();
  await expect(page.locator("#setup-status")).toBeHidden();
  const writes = fixture.mutations().filter(request => request.path === `${apiPath}/finish`);
  expect(writes).toHaveLength(2);
  expect(writes[0].key).toBeTruthy();
  expect(writes[1].key).toBe(writes[0].key);
});

for (const theme of ["light", "dark"] as const) test(`end-third zoom focus and cancellation ${theme}`, async ({ page }) => {
  await page.emulateMedia({ colorScheme: theme });
  await page.setViewportSize({ width: 320, height: 568 });
  const fixture = await installScoringFixture(page, { stoppage: true });
  await openScoring(page, fixture);
  const trigger = page.getByTestId("finish-third");
  const dialog = page.getByRole("dialog", { name: "End third 3?" });
  const cancel = dialog.getByRole("button", { name: "Cancel" });
  const end = dialog.getByRole("button", { name: "End third" });
  for (const width of [320, 390, 430]) {
    await page.setViewportSize({ width, height: 568 });
    for (const zoom of [1, 2]) {
      await page.evaluate(z => { document.documentElement.style.zoom = String(z); }, zoom);
      if (zoom === 2) await expect(page.getByTestId("game-mode-nav")).toHaveCSS("position", "static");
      await trigger.click();
      await expect(cancel).toBeFocused();
      await expect(cancel).toBeInViewport({ ratio: 1 });
      await page.keyboard.press("Tab");
      await expect(end).toBeFocused();
      await expect(end).toBeInViewport({ ratio: 1 });
      expect(await dialog.evaluate(d => d.scrollWidth <= d.clientWidth && document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.keyboard.press("Escape");
      await expect(trigger).toBeFocused();
      await expect(dialog).toBeHidden();
      expect(fixture.mutations()).toHaveLength(0);
    }
  }
  expect(fixture.unexpected).toEqual([]);
});

test("a second tap or a held Enter cannot advance the next clock action", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 650 });
  const fixture = await installScoringFixture(page, { status: "scheduled" });
  await openScoring(page, fixture);
  const start = page.getByTestId("start-third");
  const end = page.getByTestId("finish-third");
  await page.evaluate(() => scrollBy(0, document.querySelector('[data-ui="game-mode-nav"]')!.getBoundingClientRect().top));
  const box = (await start.boundingBox())!;
  const tap = () => page.touchscreen.tap(box.x + box.width - 24, box.y + box.height / 2);
  await tap();
  await expect(end).toBeEnabled();
  await tap();
  const dialog = page.getByRole("dialog", { name: "End third 1?" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  expect(fixture.mutations()).toHaveLength(1);
  await page.keyboard.press("Escape");
  await expect(end).toBeFocused();
  await end.press("Enter");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(end).toBeFocused();
  expect(fixture.mutations()).toHaveLength(1);
  await end.press("Enter");
  await page.keyboard.press("Tab");
  await expect(page.locator("#confirm-end-third")).toBeFocused();
  await page.keyboard.down("Enter");
  await expect(start).toBeFocused();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(start).toBeEnabled();
  expect(fixture.mutations().map(request => request.path)).toEqual([`${apiPath}/thirds/1/start`, `${apiPath}/thirds/1/finish`]);
});

test("third controls preserve explicit game finalisation and browser history", async ({ page }) => {
  const fixture = await installScoringFixture(page, { status: "scheduled" });
  await openScoring(page, fixture);
  await expect(page.getByTestId("add-goal")).toBeDisabled();
  for (const third of [1, 2, 3]) {
    await page.getByTestId("start-third").click();
    await expect(page.locator("#timer-third-label")).toContainText(String(third));
    await expect(page.getByTestId("finish-third")).toBeEnabled();
    await expect(page.locator("#setup-status")).toBeHidden();
    await page.getByTestId("finish-third").click();
    const dialog = page.getByRole("dialog", { name: `End third ${third}?` });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "End third" }).click();
    await expect(page.getByTestId(third === 3 ? "finish-game" : "start-third")).toBeEnabled();
    await expect(page.locator("#setup-status")).toBeHidden();
    await expect(page.locator("#timer-phase-label")).toHaveText(third === 3 ? "Full time" : "Between thirds");
  }
  await expect(page.getByTestId("game-mode-run")).toBeVisible();
  await expect(page.getByTestId("game-mode-final-tab")).toBeHidden();
  page.once("dialog", dialog => dialog.dismiss());
  await page.getByTestId("finish-game").click();
  expect(fixture.mutations()).toHaveLength(6);
  page.once("dialog", dialog => dialog.accept());
  await page.getByTestId("finish-game").click();
  await expect(page.getByTestId("game-mode-final")).toBeVisible();
  await expect(page.locator("#setup-status")).toBeHidden();
  await expect(page.getByTestId("game-mode-final-tab")).toBeVisible();
  expect(fixture.mutations().map(request => request.path)).toEqual([1, 2, 3].flatMap(third => [`${apiPath}/thirds/${third}/start`, `${apiPath}/thirds/${third}/finish`]).concat(`${apiPath}/finish`));
  await page.getByTestId("game-mode-players-tab").click();
  await page.goBack();
  await expect(page.getByTestId("game-mode-final")).toBeVisible();
  expect(fixture.unexpected).toEqual([]);
});

test("delayed third response does not steal a later Teams destination", async ({ page }) => {
  const fixture = await installScoringFixture(page, { status: "scheduled" });
  await openScoring(page, fixture);
  const gate = deferred(); fixture.plans.push({ kind: "clock", gate });
  try {
    await page.getByTestId("start-third").click();
    await expect.poll(() => fixture.mutations().length).toBe(1);
    await page.getByTestId("game-mode-players-tab").click();
    await expect(page.getByTestId("game-mode-players")).toBeFocused();
    gate.release();
    await expect.poll(() => fixture.game.thirds[0]?.startedAt).toBe(now);
    await expect(page.locator("#setup-status")).toBeHidden();
    await expect(page).toHaveURL(`${origin}${gamePath}#teams`);
    await expect(page.getByTestId("game-mode-players")).toBeFocused();
    expect(fixture.unexpected).toEqual([]);
  } finally { gate.release(); }
});

test("lost clock response uses GET recovery without replaying the start POST", async ({ page }) => {
  const fixture = await installScoringFixture(page, { status: "scheduled" });
  await openScoring(page, fixture);
  fixture.plans.push({ kind: "clock", commit: true, status: 503, failGameRead: true });
  await page.getByTestId("start-third").click();
  const refresh = page.locator('[data-action="refresh-game-state"]');
  await expect(refresh).toBeVisible();
  await refresh.click();
  await expect(page.getByTestId("finish-third")).toBeEnabled();
  await expect(refresh).toBeHidden();
  expect(fixture.mutations()).toHaveLength(1);
  expect(fixture.requests.filter(request => request.method === "GET" && request.path === apiPath).length).toBeGreaterThan(1);
  expect(fixture.unexpected).toEqual([]);
});

for (const state of ["unknown-authority", "unavailable-timeline"] as const) {
  test(`scoring is fail-closed with ${state}`, async ({ page }) => {
    const fixture = await installScoringFixture(page, state === "unknown-authority" ? { role: "unknown" } : { unavailableGoals: true });
    await page.goto(`${origin}${gamePath}#score`);
    await expect(page.locator('[data-ui="roster-member"]')).toHaveCount(18);
    if (state === "unavailable-timeline") await expect(page.locator("#setup-error")).toBeVisible();
    else await expect(page.getByTestId("game-mode-structure")).toBeVisible();
    await expect(page.locator('#goal-form input:enabled, #goal-form select:enabled, #goal-form button[type="submit"]:enabled')).toHaveCount(0);
    expect(fixture.mutations()).toEqual([]);
    expect(fixture.unexpected).toEqual([]);
  });
}
