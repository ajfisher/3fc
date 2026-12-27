import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { JSDOM } from "jsdom";
import { renderPlayerLinkPage, renderSignInPage } from "../ui/layout.js";

const script = readFileSync(resolve(process.cwd(), "src/ui/player-proof.js"), "utf8");
const proofId = "proof-id-for-test-123456";
const secret = Buffer.alloc(32, 17).toString("base64url");
const origin = "https://qa.3fc.football";
const expiresAt = new Date(Date.now() + 7 * 86400_000).toISOString();
const calls: Array<{ path: string; body: any }> = [];
const response = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, async json() { return body; } });
const previewResponse = (playerId = "xavier", alreadyLinked = false) => response(200, { preview: { proofId, expiresAt,
  player: { playerId, nickname: "Xavier" }, league: { leagueId: "league+id", name: "League" }, confirmation: "bound-confirmation", alreadyLinked },
  account: { id: "account-A", email: "A@example.com" } });
const accountPreview = (id: string, email = "same@example.com") => response(200, {
  preview: { proofId, expiresAt, player: { playerId: "xavier", nickname: "Xavier" },
    league: { leagueId: "league", name: "League" }, confirmation: `confirmation-${id}`, alreadyLinked: false }, account: { id, email },
});
async function settle() { for (let i = 0; i < 15; i += 1) await new Promise<void>((resolve) => setImmediate(resolve)); }

function page(input: { url: string; html?: string; storage?: Map<string, string>; channel?: unknown;
  fetch?: (path: string, body: any, target: string) => unknown; blockedStorage?: boolean; blockedRemoval?: boolean }) {
  const dom = new JSDOM(input.html ?? renderPlayerLinkPage(origin), { url: input.url, runScripts: "outside-only", pretendToBeVisual: true });
  const storage = input.storage ?? new Map<string, string>();
  const navigations: string[] = [];
  Object.defineProperty(dom.window, "__THREEFC_NAVIGATE__", { writable: true, value: (url: string) => navigations.push(url) });
  Object.defineProperty(dom.window, "crypto", { value: webcrypto });
  Object.defineProperty(dom.window, "TextEncoder", { value: TextEncoder });
  Object.defineProperty(dom.window, "sessionStorage", { value: {
    get length() { return storage.size; },
    key(index: number) { return [...storage.keys()][index] ?? null; },
    getItem(key: string) { return storage.get(key) ?? null; },
    setItem(key: string, value: string) { if (input.blockedStorage) throw new Error("blocked"); storage.set(key, value); },
    removeItem(key: string) { if (input.blockedRemoval) throw new Error("blocked"); storage.delete(key); },
  } });
  if (input.channel) Object.defineProperty(dom.window, "BroadcastChannel", { value: input.channel });
  Object.defineProperty(dom.window, "fetch", { value: async (url: URL, options: { body?: string }) => {
    assert.equal(dom.window.location.hash, "", "fragment is scrubbed before a request starts");
    const path = new URL(String(url)).pathname;
    const body = JSON.parse(options.body ?? "{}");
    calls.push({ path, body });
    if (input.fetch) return input.fetch(path, body, path + new URL(String(url)).search);
    return response(200, { preview: { proofId, expiresAt, player: { playerId: "xavier", nickname: "Xavier" },
      league: { leagueId: "league", name: "Melbourne 3FC" }, confirmation: "opaque-account-B-binding", alreadyLinked: false },
      account: { id: "account-B", email: "account-B@example.com" } });
  } });
  dom.window.eval(script);
  return { dom, storage, navigations, document: dom.window.document, proof: (dom.window as any).ThreeFcPlayerProof };
}

for (const path of ["/link-player", "/link-player/"]) {
  test(`private player link scrubs ${path}, pairs account display and requires one explicit confirmation`, async (t) => {
    calls.length = 0;
    const fragment = path.endsWith("/") ? `${proofId}.${secret}` : `proofId=${proofId}&secret=${secret}`;
    const view = page({ url: `${origin}${path}#${fragment}`, fetch: (path) =>
      path.endsWith("/claim") ? response(200, { player: { playerId: "xavier" }, claim: { claimedByCurrentUser: true } })
        : response(200, { preview: { proofId, expiresAt, player: { playerId: "xavier", nickname: "Xavier" }, league: { leagueId: "winter/3fc", name: "Melbourne 3FC" },
          confirmation: "paired-binding", alreadyLinked: false }, account: { id: "account-B", email: "B@example.com" } }),
    });
    t.after(() => view.dom.window.close());
    await settle();
    assert.equal(view.dom.window.location.hash, "");
    assert.equal(view.dom.window.location.search, `?proofId=${proofId}`);
    assert.equal(view.document.getElementById("player-link-account")?.textContent, "B@example.com");
    assert.equal(view.document.getElementById("player-link-name")?.textContent, "Xavier");
    assert.equal(view.document.getElementById("player-link-league")?.parentElement?.textContent, "League: Melbourne 3FC");
    assert.equal(calls.filter((call) => call.path.endsWith("/claim")).length, 0);
    const button = view.document.getElementById("player-link-confirm") as HTMLButtonElement;
    assert.ok(button.matches('[data-ui="button"][data-variant="primary"]'));
    button.click(); button.click();
    await settle();
    assert.equal(calls.filter((call) => call.path.endsWith("/claim")).length, 1);
    assert.equal(calls.at(-1)?.body.proof.confirmation, "paired-binding");
    assert.equal(button.hidden, true);
    assert.deepEqual(view.navigations, ["/player?leagueId=winter%2F3fc&playerId=xavier"]);
    assert.equal(view.document.getElementById("player-link-status")?.textContent, "Player linked to B@example.com.");
    assert.ok(!view.document.documentElement.innerHTML.includes(secret));
    assert.equal(view.document.querySelector('meta[name="referrer"]')?.getAttribute("content"), "no-referrer");
  });
}

test("an already-linked invitation opens the verified profile without another claim", async (t) => {
  const view = page({ url: `${origin}/link-player#${proofId}.${secret}`, fetch: (path) => {
    assert.equal(path, "/v1/player-proofs/preview");
    return previewResponse("player/retained", true);
  } });
  t.after(() => view.dom.window.close());
  await settle();
  assert.deepEqual(view.navigations, ["/player?leagueId=league%2Bid&playerId=player%2Fretained"]);
});

test("private player proof is persisted before use, reused for a retry and purged on sign-out", async (t) => {
  const view = page({ url: `${origin}/sign-in`, html: renderSignInPage(origin, "/setup") });
  t.after(() => view.dom.window.close());
  const first = await view.proof.create("join:one-key");
  assert.match(first.verifier, /^[a-f0-9]{64}$/);
  assert.ok(view.storage.get("threefc.player-proof.v1")?.includes(first.secret));
  assert.deepEqual(await view.proof.create("join:one-key"), first);
  assert.equal(view.dom.window.localStorage.length, 0);
  view.proof.clear();
  assert.equal(view.storage.size, 0);
  assert.equal(await view.proof.read(first.proofId), null);
});

test("sign-out away from the join page removes account-owned returning drafts", (t) => {
  const storage = new Map([["threefc.returning-join.v1:account:ABCDEFGH", "private draft"], ["unrelated", "keep"]]);
  const view = page({ url: `${origin}/sign-in`, html: renderSignInPage(origin, "/setup"), storage });
  t.after(() => view.dom.window.close());
  assert.equal(view.proof.clear(), true);
  assert.deepEqual([...storage], [["unrelated", "keep"]]);
});

test("sign-out fails closed when a returning draft cannot be removed", (t) => {
  const storage = new Map([["threefc.returning-join.v1:account:ABCDEFGH", "private draft"]]);
  const view = page({ url: `${origin}/sign-in`, html: renderSignInPage(origin, "/setup"), storage, blockedRemoval: true });
  t.after(() => view.dom.window.close());
  assert.equal(view.proof.clear(), false);
  assert.ok(view.document.getElementById("player-proof-purge-recovery"));
});

test("private player link with missing or blocked storage offers real recovery without consuming proof", async (t) => {
  for (const blockedStorage of [false, true]) {
    calls.length = 0;
    const view = page({ url: `${origin}/link-player?proofId=${proofId}${blockedStorage ? `#secret=${secret}` : ""}`, blockedStorage });
    t.after(() => view.dom.window.close());
    await settle();
    assert.equal(calls.length, 0);
    assert.equal((view.document.getElementById("player-link-confirm") as HTMLButtonElement).hidden, true);
    assert.match(view.document.getElementById("player-link-status")?.textContent ?? "", /Reopen the private link/);
    assert.equal(view.document.querySelectorAll('[role="alert"]:not([hidden])').length, 1);
  }
});

for (const [code, status] of [["invalid_claim_proof", 400], ["invalid_claim_proof", 404], ["claim_proof_unavailable", 409], ["claim_profile_changed", 409]] as const) {
  test(`terminal recipient preview retires exact stale proofs without filling storage: ${code}/${status}`, async () => {
    const storage = new Map<string, string>();
    const holder = page({ url: `${origin}/sign-in`, storage, html: renderSignInPage(origin, "/setup") });
    const unrelated = await holder.proof.create("unrelated"); holder.dom.window.close();
    for (let i = 0; i < 25; i += 1) {
      const id = `stale-recipient-proof-${String(i).padStart(3, "0")}`;
      const view = page({ url: `${origin}/link-player#proofId=${id}&secret=${secret}`, storage,
        fetch: () => response(status, { code }) });
      try {
        await settle();
        assert.deepEqual(JSON.parse(storage.get("threefc.player-proof.v1")!).map((record: any) => record.proofId), [unrelated.proofId]);
        assert.equal((view.document.getElementById("player-link-retry") as HTMLButtonElement).hidden, true);
        assert.match(view.document.getElementById("player-link-status")!.textContent!, /Ask the organiser for a new link/);
      } finally { view.dom.window.close(); }
    }
  });
}

for (const failure of [{ status: 503, code: "player_claim_disabled" }, { status: 409, code: "player_already_claimed" }, { status: 404, code: "not_found" }]) {
  test(`recipient preview retains recoverable credentials: ${failure.code}`, async (t) => {
    const view = page({ url: `${origin}/link-player#proofId=${proofId}&secret=${secret}`, fetch: () => response(failure.status, { code: failure.code }) });
    t.after(() => view.dom.window.close()); await settle();
    assert.equal((await view.proof.read(proofId)).secret, secret);
    assert.equal((view.document.getElementById("player-link-retry") as HTMLButtonElement).hidden, false);
  });
}

test("recipient stale-proof cleanup failure retains exact record until storage recovers", async (t) => {
  const input = { url: `${origin}/link-player#proofId=${proofId}&secret=${secret}`, blockedStorage: false,
    fetch: () => { input.blockedStorage = true; return response(409, { code: "claim_proof_unavailable" }); } };
  const view = page(input); t.after(() => view.dom.window.close()); await settle();
  assert.equal((await view.proof.read(proofId)).secret, secret);
  assert.match(view.document.getElementById("player-link-status")!.textContent!, /couldn’t clear/);
  input.blockedStorage = false; input.fetch = () => response(409, { code: "claim_proof_unavailable" });
  (view.document.getElementById("player-link-retry") as HTMLButtonElement).click(); await settle();
  assert.equal(await view.proof.read(proofId), null);
});

test("purge uses verified overwrite if removal fails", async (t) => {
  const view = page({ url: `${origin}/sign-in`, html: renderSignInPage(origin, "/setup"), blockedRemoval: true });
  t.after(() => view.dom.window.close()); await view.proof.create("retained");
  assert.equal(view.proof.clear(), true);
  assert.equal(view.storage.get("threefc.player-proof.v1"), "[]");
  assert.equal(view.proof.isBlocked(), false);
});

test("failed purge blocks use and navigation until explicit verified cleanup", async (t) => {
  const input = { url: `${origin}/link-player#proofId=${proofId}&secret=${secret}`, blockedStorage: false, blockedRemoval: false };
  const view = page(input); t.after(() => view.dom.window.close()); await settle();
  let cleared = 0; let invalidated = 0; let navigation = 0;
  view.dom.window.addEventListener("threefc:player-proof-cleared", () => cleared++);
  view.dom.window.addEventListener("threefc:player-proof-invalidated", () => invalidated++);
  (view.dom.window as any).__THREEFC_NAVIGATE__ = () => navigation++;
  input.blockedStorage = true; input.blockedRemoval = true;
  calls.length = 0;
  (view.document.getElementById("sign-out") as HTMLButtonElement).click(); await settle();
  assert.equal(calls.length, 0, "no logout or navigation claims cleanup succeeded");
  assert.equal(cleared, 0); assert.equal(invalidated, 1);
  assert.equal(view.proof.isBlocked(), true);
  assert.ok(view.storage.get("threefc.player-proof.v1")!.includes(secret));
  assert.equal(await view.proof.read(proofId), null);
  await assert.rejects(view.proof.create("new"), /proof_purge_failed/);
  const recovery = view.document.getElementById("player-proof-purge-recovery")!;
  assert.equal(recovery.getAttribute("role"), "alertdialog");
  assert.equal(view.document.activeElement, recovery.querySelector("button"));
  assert.ok([...view.document.body.children].filter(child => child !== recovery).every(child => child.hasAttribute("inert")));
  const event = new view.dom.window.Event("pageshow"); Object.defineProperty(event, "persisted", { value: true });
  view.dom.window.dispatchEvent(event); assert.equal(navigation, 0);
  input.blockedStorage = false;
  (recovery.querySelector("button") as HTMLButtonElement).click();
  assert.equal(cleared, 1); assert.equal(navigation, 1);
  assert.equal(view.storage.get("threefc.player-proof.v1"), "[]");
  assert.equal(view.proof.isBlocked(), false);
  assert.equal(view.document.getElementById("player-proof-purge-recovery"), null);
});

test("private proof draft retirement is exact and capacity never evicts live records", async (t) => {
  const view = page({ url: `${origin}/sign-in`, html: renderSignInPage(origin, "/setup") });
  t.after(() => view.dom.window.close());
  const live = await view.proof.create("live");
  view.proof.attach(live, { proofId: live.proofId, expiresAt }, "player");
  const draft = await view.proof.create("draft");
  assert.throws(() => view.proof.discardDraft({ ...draft, secret: "wrong" }));
  assert.throws(() => view.proof.discardDraft(live));
  view.proof.discardDraft(draft);
  assert.equal(await view.proof.read(draft.proofId), null);
  assert.equal((await view.proof.read(live.proofId)).secret, live.secret);
  for (let index = 0; index < 19; index += 1) await view.proof.create(`held-${index}`);
  const before = view.storage.get("threefc.player-proof.v1");
  await assert.rejects(view.proof.create("overflow"), /proof_storage_full/);
  assert.equal(view.storage.get("threefc.player-proof.v1"), before);
  assert.equal((await view.proof.read(live.proofId)).secret, live.secret);
});

test("confirmed invitation retirement is exact and replacement storage is atomic", async (t) => {
  const view = page({ url: `${origin}/sign-in`, html: renderSignInPage(origin, "/setup") });
  t.after(() => view.dom.window.close());
  const old = await view.proof.create("invite:old"), other = await view.proof.create("invite:other");
  view.proof.attach(old, { proofId: old.proofId, expiresAt }, "player");
  view.proof.attach(other, { proofId: other.proofId, expiresAt }, "other");
  const next = await view.proof.create("invite:next");
  assert.throws(() => view.proof.attach(next, { proofId: next.proofId, expiresAt }, "player", other.proofId), /identity_mismatch/);
  assert.throws(() => view.proof.retireInvitation(other.proofId, "player"), /identity_mismatch/);
  const before = view.storage.get("threefc.player-proof.v1");
  const originalSet = view.dom.window.sessionStorage.setItem;
  view.dom.window.sessionStorage.setItem = () => { throw new Error("blocked"); };
  assert.throws(() => view.proof.attach(next, { proofId: next.proofId, expiresAt }, "player", old.proofId), /blocked/);
  assert.equal(view.storage.get("threefc.player-proof.v1"), before);
  assert.equal((await view.proof.read(old.proofId)).secret, old.secret);
  view.dom.window.sessionStorage.setItem = originalSet;
  view.proof.attach(next, { proofId: next.proofId, expiresAt }, "player", old.proofId);
  assert.equal(await view.proof.read(old.proofId), null);
  assert.equal((await view.proof.read(next.proofId)).playerId, "player");
  view.proof.retireInvitation(next.proofId, "player");
  assert.equal(await view.proof.read(next.proofId), null);
  assert.equal((await view.proof.read(other.proofId)).secret, other.secret);
  const fragment = await view.proof.create("unattached-fragment");
  const replacement = await view.proof.create("replacement");
  view.proof.attach(replacement, { proofId: replacement.proofId, expiresAt }, "player", fragment.proofId);
  assert.equal(await view.proof.read(fragment.proofId), null);
  const unbound = await view.proof.create("unattached-revoked");
  view.proof.retireInvitation(unbound.proofId, "player");
  assert.equal(await view.proof.read(unbound.proofId), null);
});

test("private player link preserves the exact request after an uncertain acceptance", async (t) => {
  const attempts: unknown[] = [];
  const view = page({ url: `${origin}/link-player#proofId=${proofId}&secret=${secret}`, fetch: (path, body) => {
    if (path.endsWith("/claim")) { attempts.push(body); throw new Error("response lost"); }
    return response(200, { preview: { proofId, expiresAt, player: { playerId: "xavier", nickname: "Xavier" }, league: { leagueId: "league", name: "League" },
      confirmation: "same-binding", alreadyLinked: false }, account: { id: "account-A", email: "A@example.com" } });
  } });
  t.after(() => view.dom.window.close());
  await settle();
  const button = view.document.getElementById("player-link-confirm") as HTMLButtonElement;
  button.click(); await settle();
  assert.equal(button.disabled, false);
  button.click(); await settle();
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0], attempts[1]);
  assert.match(view.document.getElementById("player-link-status")?.textContent ?? "", /could not be confirmed/);
});

for (const scenario of ["retry", "reload", "recapture", "same-account", "preview-401", "claim-401"] as const) {
  test(`private player retained account boundary ${scenario}`, async (t) => {
    calls.length = 0;
    let account = "A";
    let signedIn = true;
    let email = "same@example.com";
    const fetch = (path: string) => path.endsWith("/claim")
      ? response(signedIn ? 409 : 401, { code: "claim_confirmation_changed" })
      : signedIn ? accountPreview(account, email) : response(401, {});
    let view = page({ url: `${origin}/link-player#proofId=${proofId}&secret=${secret}`, fetch });
    t.after(() => view.dom.window.close());
    await settle();
    assert.equal(JSON.parse(view.storage.get("threefc.player-proof.v1")!)[0].accountId, "A");
    const click = (id: string) => { const button = view.document.getElementById(id) as HTMLButtonElement; button.focus(); button.click(); };
    if (scenario === "claim-401") signedIn = false;
    click("player-link-confirm"); await settle();
    if (scenario !== "same-account") account = "B";
    if (scenario === "preview-401") signedIn = false;
    if (scenario === "reload" || scenario === "recapture") {
      const storage = view.storage;
      view.dom.window.close();
      view = page({ url: `${origin}/link-player?proofId=${proofId}${scenario === "recapture" ? `#secret=${secret}` : ""}`, storage, fetch });
    } else if (scenario !== "claim-401") {
      if (scenario === "same-account") {
        // A changed email label or renewed confirmation is not another account.
        email = "renamed@example.com";
      }
      click("player-link-retry");
    }
    await settle();
    if (scenario === "same-account") {
      assert.equal((view.document.getElementById("player-link-confirm") as HTMLButtonElement).hidden, false);
      assert.equal(JSON.parse(view.storage.get("threefc.player-proof.v1")!)[0].accountId, "A");
    } else {
      assert.equal(view.storage.has("threefc.player-proof.v1"), false);
      assert.equal(await view.proof.read(proofId), null);
      assert.equal((view.document.getElementById("player-link-confirm") as HTMLButtonElement).hidden, true);
      assert.match(view.document.getElementById("player-link-status")?.textContent ?? "", /reopen the private link/i);
      assert.equal(calls.filter(call => call.path.endsWith("/claim")).length, 1);
    }
  });
}

test("private player proof can hand off from the sign-in tab without any secret in its return URL", async (t) => {
  const channels = new Set<Channel>();
  class Channel {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    constructor(_name: string) { channels.add(this); }
    postMessage(data: unknown) { for (const channel of channels) if (channel !== this) queueMicrotask(() => channel.onmessage?.({ data })); }
    close() { channels.delete(this); this.onmessage = null; }
  }
  const source = page({ url: `${origin}/sign-in`, html: renderSignInPage(origin, "/setup"), channel: Channel });
  t.after(() => { source.proof.clear(); source.dom.window.close(); });
  const record = await source.proof.create("join:handoff");
  const target = page({ url: origin + source.proof.destination(record.proofId), channel: Channel,
    fetch: () => response(401, { error: "unauthorized" }) });
  t.after(() => { target.proof.clear(); target.dom.window.close(); });
  await settle();
  assert.ok(target.storage.get("threefc.player-proof.v1")?.includes(record.secret));
  assert.equal(target.document.getElementById("player-link-email-form")?.hidden, false);
  assert.equal(target.document.getElementById("player-link-signin")?.hidden, true);
});

test("a copied invitation emails sign-in and resumes with fresh browser storage", async (t) => {
  const invite = page({ url: `${origin}/link-player#${proofId}.${secret}`, fetch: (path, body) => {
    if (path.endsWith("/preview")) return response(401, {});
    assert.equal(path, "/v1/auth/magic/start");
    assert.deepEqual(body, { email: "player@example.com", playerProof: { proofId, secret } });
    return response(202, { status: "sent", playerClaim: true });
  } });
  t.after(() => invite.dom.window.close());
  await settle();
  const form = invite.document.getElementById("player-link-email-form") as HTMLFormElement;
  assert.equal(form.hidden, false);
  (invite.document.getElementById("player-link-email") as HTMLInputElement).value = "player@example.com";
  form.dispatchEvent(new invite.dom.window.Event("submit", { cancelable: true }));
  await settle();
  assert.match(invite.document.getElementById("player-link-status")?.textContent ?? "", /Check player@example.com/);
  const seen: unknown[] = [];
  const fresh = page({ url: `${origin}/link-player?proofId=${proofId}&from=claim-email`, fetch: (path, body) => {
    seen.push(body);
    return path.endsWith("/preview") ? previewResponse()
      : response(200, { player: { playerId: "xavier" }, claim: { claimedByCurrentUser: true } });
  } });
  t.after(() => fresh.dom.window.close());
  await settle();
  assert.deepEqual(seen, [{ proofId }]);
  (fresh.document.getElementById("player-link-confirm") as HTMLButtonElement).click();
  await settle();
  assert.deepEqual(seen[1], { proof: { proofId, confirmation: "bound-confirmation" } });
  assert.deepEqual(fresh.navigations, ["/player?leagueId=league%2Bid&playerId=xavier"]);
  assert.equal(fresh.storage.size, 0);
});

test("private player binding reaches original holders and cannot be downgraded by handoff", async (t) => {
  const channels = new Set<Channel>();
  class Channel {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    constructor(_name: string) { channels.add(this); }
    postMessage(data: unknown) { for (const channel of channels) if (channel !== this) queueMicrotask(() => channel.onmessage?.({ data })); }
    close() { channels.delete(this); this.onmessage = null; }
  }
  const stamp = Date.now();
  const storage = new Map([["threefc.player-proof.v1", JSON.stringify([{ proofId, secret, createdAt: stamp, expiresAt: stamp + 7 * 86400_000 }])]]);
  const source = page({ url: `${origin}/sign-in`, html: renderSignInPage(origin, "/setup"), storage, channel: Channel });
  const recipient = page({ url: `${origin}/link-player?proofId=${proofId}`, channel: Channel, fetch: () => accountPreview("A") });
  t.after(() => { source.proof.clear(); source.dom.window.close(); recipient.dom.window.close(); });
  await settle();
  assert.equal((await source.proof.read(proofId)).accountId, "A", "original unbound holder receives binding");
  // attach receives an older unbound object but must retain its stored binding.
  source.proof.attach({ proofId, secret, createdAt: stamp, expiresAt: stamp + 7 * 86400_000 }, { proofId, expiresAt }, "xavier");
  assert.equal((await source.proof.read(proofId)).accountId, "A");
  recipient.dom.window.dispatchEvent(new recipient.dom.window.Event("pagehide"));
  recipient.dom.window.close();
  const other = page({ url: `${origin}/link-player?proofId=${proofId}`, channel: Channel, fetch: () => accountPreview("B") });
  t.after(() => other.dom.window.close());
  await settle();
  assert.equal(other.storage.has("threefc.player-proof.v1"), false, "B cannot adopt A's handed-off capability");
  assert.equal(source.storage.has("threefc.player-proof.v1"), false, "mismatch purges the original holder too");
  assert.equal((other.document.getElementById("player-link-confirm") as HTMLButtonElement).hidden, true);
});

test("private player preview cannot overwrite a binding received while it was pending", async (t) => {
  let channel: any;
  class Channel {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    constructor(_name: string) { channel = this; }
    postMessage(_data: unknown) {}
    close() {}
  }
  let release: ((value: unknown) => void) | undefined;
  const view = page({ url: `${origin}/link-player#proofId=${proofId}&secret=${secret}`, channel: Channel,
    fetch: () => new Promise(resolve => { release = resolve; }) });
  t.after(() => view.dom.window.close());
  await settle(); assert(release);
  channel.onmessage({ data: { version: 1, type: "bound", proofId, accountId: "A" } });
  release(accountPreview("B")); await settle();
  assert.equal(view.storage.has("threefc.player-proof.v1"), false);
  assert.equal((view.document.getElementById("player-link-confirm") as HTMLButtonElement).hidden, true);
});

test("private player handoff retains binding received before an older unbound response", async (t) => {
  let channel: any;
  let handoff: any;
  class Channel {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    constructor(_name: string) { channel = this; }
    postMessage(data: any) { if (data.type === "request") handoff = data; }
    close() {}
  }
  const view = page({ url: `${origin}/link-player?proofId=${proofId}`, channel: Channel, fetch: () => accountPreview("B") });
  t.after(() => view.dom.window.close());
  await settle(); assert(handoff);
  channel.onmessage({ data: { version: 1, type: "bound", proofId, accountId: "A" } });
  const stamp = Date.now();
  channel.onmessage({ data: { ...handoff, type: "response", record: { proofId, secret, createdAt: stamp, expiresAt: stamp + 7 * 86400_000 } } });
  await settle();
  assert.equal(view.storage.has("threefc.player-proof.v1"), false);
  assert.equal((view.document.getElementById("player-link-confirm") as HTMLButtonElement).hidden, true);
  assert.match(view.document.getElementById("player-link-status")?.textContent ?? "", /account changed/);
});

for (const stage of ["preview", "claim"] as const) for (const focus of ["owned", "outside"] as const) {
  test(`private player bound ${stage}401 offers sign-in and preserves ${focus} focus`, async (t) => {
    let release: ((value: unknown) => void) | undefined;
    let rechecking = false;
    const view = page({ url: `${origin}/link-player#proofId=${proofId}&secret=${secret}`, fetch: (path) => {
      if (path.endsWith("/claim")) return stage === "claim" ? new Promise(resolve => { release = resolve; }) : response(409, {});
      if (rechecking) return new Promise(resolve => { release = resolve; });
      return accountPreview("A");
    } });
    t.after(() => view.dom.window.close());
    await settle();
    const confirm = view.document.getElementById("player-link-confirm") as HTMLButtonElement;
    confirm.focus(); confirm.click(); await settle();
    if (stage === "preview") {
      rechecking = true;
      const retry = view.document.getElementById("player-link-retry") as HTMLButtonElement;
      retry.focus(); retry.click(); await settle();
    }
    assert(release);
    const outside = view.document.createElement("button"); view.document.body.append(outside);
    if (focus === "outside") outside.focus();
    release(response(401, {})); await settle();
    const signIn = view.document.getElementById("player-link-signin") as HTMLAnchorElement;
    assert.equal(signIn.hidden, false);
    assert.equal(view.document.activeElement, focus === "outside" ? outside : signIn);
    assert.equal(view.storage.has("threefc.player-proof.v1"), false);
    assert.ok(!signIn.href.includes(secret));
    assert.equal((view.document.getElementById("account-actions") as HTMLElement).hidden, true);
  });
}

for (const outcome of ["success", "rejected", "wrong-player", "not-claimed"] as const) {
  for (const focus of ["retained", "outside"] as const) {
    test(`private player confirmation ${outcome} preserves ${focus} focus`, async (t) => {
      let release: ((result: unknown) => void) | undefined;
      const view = page({ url: `${origin}/link-player#proofId=${proofId}&secret=${secret}`,
        fetch: (path) => path.endsWith("/claim") ? new Promise(resolve => { release = resolve; }) : previewResponse() });
      t.after(() => view.dom.window.close());
      await settle();
      const button = view.document.getElementById("player-link-confirm") as HTMLButtonElement;
      button.focus(); button.click(); await settle(); assert(release);
      const outside = view.document.createElement("button"); view.document.body.append(outside);
      if (focus === "outside") outside.focus();
      release(outcome === "rejected" ? response(409, {}) : response(200, {
        player: { playerId: outcome === "wrong-player" ? "someone-else" : "xavier" },
        claim: { claimedByCurrentUser: outcome !== "not-claimed" },
      }));
      await settle();
      assert.equal(view.navigations.length, outcome === "success" ? 1 : 0);
      assert.equal(view.document.activeElement, focus === "outside" ? outside
        : view.document.getElementById(outcome === "success" ? "player-link-status" : outcome === "rejected" ? "player-link-retry" : "player-link-confirm"));
      assert.equal(button.hidden, outcome === "success" || outcome === "rejected");
      if (outcome === "wrong-player" || outcome === "not-claimed") {
        assert.match(view.document.getElementById("player-link-status")?.textContent ?? "", /could not be confirmed/);
      }
    });
  }
}

for (const stage of ["preview", "claim"] as const) {
  test(`private player purge fences a late ${stage} response`, async (t) => {
    let release: ((result: unknown) => void) | undefined;
    const view = page({ url: `${origin}/link-player#proofId=${proofId}&secret=${secret}`,
      fetch: (path) => path.endsWith(stage === "preview" ? "/preview" : "/claim")
        ? new Promise(resolve => { release = resolve; }) : previewResponse() });
    t.after(() => view.dom.window.close());
    await settle();
    if (stage === "claim") { (view.document.getElementById("player-link-confirm") as HTMLButtonElement).click(); await settle(); }
    assert(release); view.proof.clear();
    release(stage === "preview" ? previewResponse() : response(200, { player: { playerId: "xavier" }, claim: { claimedByCurrentUser: true } }));
    await settle();
    assert.equal(view.storage.has("threefc.player-proof.v1"), false);
    assert.deepEqual(view.navigations, []);
    assert.equal((view.document.getElementById("player-link-details") as HTMLElement).hidden, true);
    assert.equal((view.document.getElementById("player-link-confirm") as HTMLElement).hidden, true);
    assert.doesNotMatch(view.document.getElementById("player-link-status")?.textContent ?? "", /Player linked/);
    assert.equal(await view.proof.read(proofId), null);
  });
}

for (const playerId of [".", "..", "player/opaque", "player%2Fopaque", "player+ space", "player-\ud800", "player\\legacy", "player-" + "x".repeat(1025), "é".repeat(1020)]) {
  test(`private player confirmation safely addresses ${playerId.length > 50 ? "long" : JSON.stringify(playerId)} identity`, async (t) => {
    const targets: string[] = [];
    const view = page({ url: `${origin}/link-player#proofId=${proofId}&secret=${secret}`,
      fetch: (path, _body, target) => {
        if (path.endsWith("/preview")) return previewResponse(playerId);
        targets.push(target); return response(503, {});
      } });
    t.after(() => view.dom.window.close());
    await settle(); (view.document.getElementById("player-link-confirm") as HTMLButtonElement).click(); await settle();
    assert.deepEqual(targets, playerId.includes("\ud800") ? []
      : [`/v1/player-proofs/claim?playerId=${encodeURIComponent(playerId)}`]);
  });
}
