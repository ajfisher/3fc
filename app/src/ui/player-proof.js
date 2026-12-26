(() => {
  const KEY = "threefc.player-proof.v1";
  const CHANNEL = "threefc.player-proof.handoff.v1";
  const WEEK = 7 * 24 * 60 * 60 * 1000;
  const ID = /^[A-Za-z0-9_-]{20,64}$/;
  const SECRET = /^[A-Za-z0-9_-]{43}$/;
  const validAccount = (value) => typeof value === "string" && value.length > 0 && value.length <= 1024;
  const validId = (value, prefix) => {
    try { return typeof value === "string" && value.trim().length > 0 &&
      encodeURIComponent(value) !== "" && new TextEncoder().encode(`${prefix}#${value}`).length <= 2048; }
    catch { return false; }
  };
  const validPlayerId = (value) => validId(value, "PLAYER");
  let generation = 0;
  let channel = null;
  let stopped = false;
  const waiting = new Map();
  let records = [];
  let purgeBlocked = false;
  let purgeRecovery = null;
  const inertBeforePurge = new Map();

  function valid(value) {
    return value && ID.test(value.proofId) && SECRET.test(value.secret) &&
      Number.isFinite(value.createdAt) && Number.isFinite(value.expiresAt) &&
      value.expiresAt > Date.now() && value.createdAt <= Date.now() && value.expiresAt <= value.createdAt + WEEK &&
      (!Object.hasOwn(value, "accountId") || validAccount(value.accountId));
  }
  try {
    const raw = sessionStorage.getItem(KEY);
    const parsed = raw && raw.length < 50_000 ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) records = parsed.filter(valid).slice(-20);
  } catch { /* A missing storage API produces an explicit recovery below. */ }

  function save(record, retiredProofId = null) {
    if (purgeBlocked) throw new Error("proof_purge_failed");
    if (!valid(record)) throw new Error("proof_unavailable");
    const prior = lookup(record.proofId);
    if (prior && (prior.secret !== record.secret ||
        (prior.accountId && record.accountId && prior.accountId !== record.accountId))) {
      clear();
      throw new Error("proof_account_changed");
    }
    const clean = { proofId: record.proofId, secret: record.secret, createdAt: record.createdAt, expiresAt: record.expiresAt,
      ...(prior?.accountId || record.accountId ? { accountId: prior?.accountId || record.accountId } : {}),
      ...(typeof record.operation === "string" && record.operation.length <= 400 ? { operation: record.operation } : {}),
      ...(validPlayerId(record.playerId) ? { playerId: record.playerId } : {}),
    };
    if (retiredProofId) {
      const retired = lookup(retiredProofId);
      if (retiredProofId === clean.proofId || (retired?.playerId && retired.playerId !== clean.playerId)) throw new Error("proof_identity_mismatch");
    }
    const next = [...records.filter((item) => valid(item) && item.proofId !== clean.proofId && item.proofId !== retiredProofId), clean];
    if (next.length > 20) throw new Error("proof_storage_full");
    // Persist before dispatching a registration/invitation. Never issue a proof
    // whose only copy could disappear on the subsequent sign-in navigation.
    sessionStorage.setItem(KEY, JSON.stringify(next));
    records = next;
    return clean;
  }
  function lookup(id) { return records.find((record) => record.proofId === id && valid(record)) || null; }
  function discardDraft(record) {
    const current = lookup(record?.proofId);
    if (!current) return;
    if (current.secret !== record.secret || current.playerId) throw new Error("proof_not_draft");
    const next = records.filter((item) => item.proofId !== record.proofId);
    // If storage rejects cleanup, retain the attempt so retry cannot accumulate
    // fresh drafts or evict an unrelated live link.
    sessionStorage.setItem(KEY, JSON.stringify(next));
    records = next;
  }
  function retireInvitation(proofId, playerId) {
    const current = lookup(proofId);
    if (!current) return;
    // A fragment-captured copy has no local player attachment. The confirmed
    // server operation identifies the exact retired proof; do not block it on
    // absent display metadata, but reject an explicitly different identity.
    if (!playerId || (current.playerId && current.playerId !== playerId)) throw new Error("proof_identity_mismatch");
    const next = records.filter((item) => item.proofId !== proofId);
    sessionStorage.setItem(KEY, JSON.stringify(next));
    records = next;
  }
  function discardRejected(record) {
    const current = lookup(record?.proofId);
    if (!current) return;
    if (current.secret !== record.secret) throw new Error("proof_identity_mismatch");
    const next = records.filter((item) => item.proofId !== record.proofId);
    sessionStorage.setItem(KEY, JSON.stringify(next));
    records = next;
  }
  function showPurgeRecovery() {
    if (purgeRecovery) return;
    purgeRecovery = document.createElement("section");
    purgeRecovery.setAttribute("data-ui", "panel");
    purgeRecovery.id = "player-proof-purge-recovery";
    purgeRecovery.setAttribute("role", "alertdialog");
    purgeRecovery.setAttribute("aria-modal", "true");
    purgeRecovery.setAttribute("aria-labelledby", "player-proof-purge-title");
    purgeRecovery.setAttribute("aria-describedby", "player-proof-purge-copy");
    purgeRecovery.innerHTML = '<h2 id="player-proof-purge-title">Saved links could not be cleared</h2><p id="player-proof-purge-copy">Your browser blocked removal of private player links. Allow site storage and try again, or close this tab. Do not reload or switch accounts in this tab until the links are cleared.</p><button type="button">Try clearing saved links</button>';
    for (const child of document.body.children) {
      inertBeforePurge.set(child, child.hasAttribute("inert"));
      child.setAttribute("inert", "");
    }
    document.body.prepend(purgeRecovery);
    const button = purgeRecovery.querySelector("button");
    button.setAttribute("data-ui", "button");
    button.addEventListener("keydown", (event) => { if (event.key === "Tab") { event.preventDefault(); button.focus(); } });
    button.addEventListener("click", () => {
      if (clear()) {
        if (typeof window.__THREEFC_NAVIGATE__ === "function") window.__THREEFC_NAVIGATE__(location.href, "reload");
        else location.reload();
      }
    });
    button.focus();
  }
  function cancelHandoffs() {
    generation += 1;
    for (const pending of waiting.values()) { clearTimeout(pending.timer); pending.resolve(null); }
    waiting.clear();
    channel?.close(); channel = null;
  }
  function clear(broadcast = true) {
    records = [];
    let persisted = false;
    try { sessionStorage.removeItem(KEY); persisted = sessionStorage.getItem(KEY) === null; } catch { /* Try an overwrite below. */ }
    if (!persisted) try { sessionStorage.setItem(KEY, "[]"); persisted = sessionStorage.getItem(KEY) === "[]"; } catch { /* Block use until cleanup succeeds. */ }
    // A join receipt draft belongs to the signed-in account, even when signing
    // out from a page that does not load the returning-player controller.
    try {
      const joinKeys = [];
      for (let index = 0; index < sessionStorage.length; index += 1) {
        const key = sessionStorage.key(index);
        if (key?.startsWith("threefc.returning-join.v1:")) joinKeys.push(key);
      }
      for (const key of joinKeys) {
        sessionStorage.removeItem(key);
        if (sessionStorage.getItem(key) !== null) persisted = false;
      }
    } catch { persisted = false; }
    purgeBlocked = !persisted;
    if (broadcast) try { channel?.postMessage({ version: 1, type: "purge" }); } catch { /* Local purge must still finish. */ }
    cancelHandoffs();
    window.dispatchEvent(new Event(persisted ? "threefc:player-proof-cleared" : "threefc:player-proof-invalidated"));
    if (!persisted) showPurgeRecovery();
    else if (purgeRecovery) {
      for (const [child, wasInert] of inertBeforePurge) if (!wasInert) child.removeAttribute("inert");
      inertBeforePurge.clear(); purgeRecovery.remove(); purgeRecovery = null;
    }
    return persisted;
  }
  function connect() {
    if (purgeBlocked) return;
    stopped = false;
    if (channel || typeof BroadcastChannel !== "function") return;
    try { channel = new BroadcastChannel(CHANNEL); } catch { return; }
    channel.onmessage = (event) => {
      const message = event.data;
      if (!message || message.version !== 1) return;
      if (message.type === "purge") { clear(false); return; }
      if (message.type === "bound" && ID.test(message.proofId) && validAccount(message.accountId)) {
        const record = lookup(message.proofId);
        // Metadata only; never create a secret from an unsolicited message.
        // Existing holders must not later hand off an unbound copy.
        if (record) try { save({ ...record, accountId: message.accountId }); } catch { clear(); }
        for (const pending of waiting.values()) {
          if (pending.proofId !== message.proofId) continue;
          if (pending.accountId && pending.accountId !== message.accountId) { clear(); return; }
          pending.accountId = message.accountId;
        }
        return;
      }
      if (!ID.test(message.proofId) || !ID.test(message.nonce)) return;
      if (message.type === "request") {
        const record = lookup(message.proofId);
        if (record) channel?.postMessage({ version: 1, type: "response", proofId: message.proofId, nonce: message.nonce, record });
      } else if (message.type === "response") {
        const pending = waiting.get(message.nonce);
        if (!pending || pending.proofId !== message.proofId || !valid(message.record) || message.record.proofId !== message.proofId) return;
        if (pending.accountId && message.record.accountId && pending.accountId !== message.record.accountId) { clear(); return; }
        waiting.delete(message.nonce); clearTimeout(pending.timer);
        try { pending.resolve(save({ ...message.record, ...(pending.accountId ? { accountId: pending.accountId } : {}) })); }
        catch { pending.resolve(null); }
      }
    };
  }
  function random(bytes) {
    const values = crypto.getRandomValues(new Uint8Array(bytes));
    return btoa(String.fromCharCode(...values)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  }
  async function verifier(record) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(record.secret));
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  async function create(operation) {
    if (purgeBlocked) throw new Error("proof_purge_failed");
    if (stopped || typeof operation !== "string" || !operation || operation.length > 400) throw new Error("proof_unavailable");
    const current = generation;
    const prior = records.find((record) => record.operation === operation && valid(record));
    const stamp = Date.now();
    const record = prior || save({ proofId: random(18), secret: random(32), createdAt: stamp, expiresAt: stamp + WEEK, operation });
    const digest = await verifier(record);
    if (current !== generation || stopped) throw new Error("proof_unavailable");
    return { ...record, verifier: digest };
  }
  async function read(id) {
    if (!ID.test(id) || stopped || purgeBlocked) return null;
    const own = lookup(id);
    if (own) return own;
    if (!channel) return null;
    const nonce = random(18);
    return new Promise((resolve) => {
      const timer = setTimeout(() => { waiting.delete(nonce); resolve(null); }, 2000);
      waiting.set(nonce, { proofId: id, resolve, timer });
      // Correlation only, not authentication: every same-origin receiver can
      // observe this exchange. The server validates the proof independently.
      channel.postMessage({ version: 1, type: "request", proofId: id, nonce });
    });
  }
  function attach(record, metadata, playerId, retiredProofId = null) {
    if (lookup(record.proofId)?.secret !== record.secret) throw new Error("proof_cleared");
    if (metadata?.proofId !== record.proofId || !Number.isFinite(Date.parse(metadata.expiresAt))) throw new Error("proof_unconfirmed");
    // Local retention is bounded even when a slow request was committed later.
    return save({ ...record, playerId, expiresAt: Math.min(Date.parse(metadata.expiresAt), record.createdAt + WEEK) }, retiredProofId);
  }
  function destination(id) { return `/link-player?proofId=${encodeURIComponent(id)}`; }
  function shareLink(record, compact = false) {
    const url = new URL("/link-player", location.origin);
    // The compact fragment fits the local QR encoder without shortening the proof.
    url.hash = compact ? `${record.proofId}.${record.secret}`
      : new URLSearchParams({ proofId: record.proofId, secret: record.secret }).toString();
    return url.toString();
  }

  // Run before the auth/controller scripts. Fragments never reach the server,
  // and no secret enters a return target, log or history entry after capture.
  let captureFailed = false;
  let fromClaimEmail = false;
  if (/^\/link-player\/?$/.test(location.pathname)) {
    const raw = location.hash.slice(1);
    const compact = /^([A-Za-z0-9_-]{20,64})\.([A-Za-z0-9_-]{43})$/.exec(raw);
    const fragment = new URLSearchParams(raw);
    const query = new URLSearchParams(location.search);
    const id = compact?.[1] || fragment.get("proofId") || query.get("proofId") || "";
    const secret = compact?.[2] || fragment.get("secret");
    fromClaimEmail = !raw && query.getAll("from").length === 1 && query.get("from") === "claim-email";
    try { history.replaceState(null, "", ID.test(id) ? destination(id) + (fromClaimEmail ? "&from=claim-email" : "") : "/link-player"); }
    catch { captureFailed = true; }
    if (secret) {
      const stamp = Date.now();
      try { save({ proofId: id, secret, createdAt: stamp, expiresAt: stamp + WEEK }); } catch { captureFailed = true; }
    }
  }
  connect();
  window.addEventListener("pagehide", () => { stopped = true; cancelHandoffs(); });
  window.addEventListener("pageshow", (event) => {
    if (purgeBlocked) return;
    connect();
    if (event.persisted && /^\/link-player\/?$/.test(location.pathname)) location.reload();
  });
  window.ThreeFcPlayerProof = Object.freeze({ create, read, attach, shareLink, destination, clear, discardDraft, retireInvitation,
    isBlocked: () => purgeBlocked,
    forPlayer: (id) => records.findLast((record) => record.playerId === id && valid(record)) || null,
  });

  const panel = document.getElementById("player-link-panel");
  if (!panel) return;
  const status = document.getElementById("player-link-status");
  const details = document.getElementById("player-link-details");
  const confirm = document.getElementById("player-link-confirm");
  const retry = document.getElementById("player-link-retry");
  const signIn = document.getElementById("player-link-signin");
  const emailForm = document.getElementById("player-link-email-form");
  const emailInput = document.getElementById("player-link-email");
  const emailSubmit = emailForm?.querySelector('button[type="submit"]');
  const switchAccount = document.getElementById("player-link-switch-account");
  const keepAccount = document.getElementById("player-link-keep-account");
  const signOut = document.getElementById("sign-out");
  const accountActions = document.getElementById("account-actions");
  const proofId = new URLSearchParams(location.search).get("proofId") || "";
  let record = null;
  let preview = null;
  let pending = false;
  let accountEmail = "";
  function invalidateRecipient() {
    record = null; preview = null;
    details.hidden = true; confirm.hidden = true; retry.hidden = true;
    if (emailForm) emailForm.hidden = true;
    if (emailInput) emailInput.value = "";
    if (switchAccount) switchAccount.hidden = true;
    if (keepAccount) keepAccount.hidden = true;
    message("Reopen the private link after signing in.", true);
  }
  window.addEventListener("threefc:player-proof-cleared", invalidateRecipient);
  window.addEventListener("threefc:player-proof-invalidated", invalidateRecipient);

  function message(text, error = false) {
    status.textContent = text;
    status.hidden = !text;
    status.setAttribute("role", error ? "alert" : "status");
    status.dataset.state = error ? "error" : "success";
  }
  function navigate(url) {
    if (purgeBlocked) return;
    if (typeof window.__THREEFC_NAVIGATE__ === "function") window.__THREEFC_NAVIGATE__(url, "replace");
    else location.replace(url);
  }
  function openProfile() {
    navigate(`/player?${new URLSearchParams({ leagueId: preview.league.leagueId, playerId: preview.player.playerId })}`);
  }
  function ownFocus(control) {
    let owned = document.activeElement === control;
    const moved = (event) => { if (event.target !== control) owned = false; };
    const navigated = () => { owned = false; };
    document.addEventListener("focusin", moved);
    window.addEventListener("popstate", navigated);
    window.addEventListener("hashchange", navigated);
    return (target) => {
      document.removeEventListener("focusin", moved);
      window.removeEventListener("popstate", navigated);
      window.removeEventListener("hashchange", navigated);
      if (owned && target && !target.hidden) { if (target === status) target.tabIndex = -1; target.focus(); }
    };
  }
  function nextFocus() {
    if (!confirm.hidden) return confirm;
    if (!retry.hidden) return retry;
    if (emailForm && !emailForm.hidden) return emailInput;
    return !signIn.hidden ? signIn : status;
  }
  function signedOutRecovery(finishFocus) {
    if (!clear()) return;
    accountActions.hidden = true;
    signIn.href = `/sign-in?returnTo=${encodeURIComponent(destination(proofId))}`;
    signIn.hidden = false;
    message("Sign in again, then reopen the private link.", true);
    finishFocus(signIn);
  }
  async function request(path, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const base = document.body.dataset.apiBaseUrl || location.origin;
      const response = await fetch(new URL(path, base), { method: "POST", credentials: "include", cache: "no-store",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: controller.signal });
      if (path === "/v1/auth/logout") {
        if (response.status !== 204) throw new Error("logout_unconfirmed");
        return null;
      }
      const data = await response.json();
      if (!response.ok) throw Object.assign(new Error("link_request_failed"), { status: response.status, code: data?.code });
      return data;
    } finally { clearTimeout(timer); }
  }
  async function load() {
    if (pending || stopped || purgeBlocked) return;
    const finishFocus = ownFocus(retry);
    pending = true;
    const current = generation;
    confirm.hidden = true; retry.hidden = true; signIn.hidden = true;
    if (emailForm) emailForm.hidden = true;
    if (switchAccount) switchAccount.hidden = true;
    if (keepAccount) keepAccount.hidden = true;
    details.hidden = true; preview = null;
    message("Loading player…");
    try {
      record = captureFailed || fromClaimEmail ? null : await read(proofId);
      if (current !== generation || stopped) return;
      if (captureFailed || !ID.test(proofId) || (!record && !fromClaimEmail)) {
        message("Reopen the private link after signing in. If it’s no longer available, ask the organiser for a new link.", true);
        signIn.href = `/sign-in?returnTo=${encodeURIComponent(destination(proofId))}`;
        signIn.hidden = false;
        return;
      }
      const result = await request("/v1/player-proofs/preview", { proofId, ...(record ? { secret: record.secret } : {}) });
      if (current !== generation || stopped) return;
      if (result.preview?.proofId !== proofId || typeof result.preview?.player?.nickname !== "string" ||
          !validPlayerId(result.preview?.player?.playerId) || typeof result.preview?.confirmation !== "string" ||
          typeof result.preview?.alreadyLinked !== "boolean" || !Number.isFinite(Date.parse(result.preview?.expiresAt)) ||
          typeof result.preview?.league?.name !== "string" || !validId(result.preview?.league?.leagueId, "LEAGUE") ||
          typeof result.account?.email !== "string" ||
          !validAccount(result.account?.id)) throw new Error("preview_unconfirmed");
      if (record) {
        // Save compares the latest retained binding before enabling confirmation.
        try { record = save({ ...record, accountId: result.account.id }); }
        catch (error) {
          if (error.message === "proof_account_changed") {
            message("Your signed-in account changed. Reopen the private link to continue.", true);
            finishFocus(status); return;
          }
          throw error;
        }
        channel?.postMessage({ version: 1, type: "bound", proofId, accountId: record.accountId });
      }
      preview = result.preview;
      if (preview.alreadyLinked) { openProfile(); return; }
      accountEmail = result.account.email;
      document.getElementById("player-link-name").textContent = preview.player.nickname;
      document.getElementById("player-link-league").textContent = preview.league.name;
      document.getElementById("player-link-account").textContent = accountEmail;
      details.hidden = false;
      accountActions.hidden = false;
      signOut.disabled = false;
      confirm.hidden = false;
      confirm.disabled = false;
      if (switchAccount) switchAccount.hidden = !record || !emailForm;
      message("");
    } catch (error) {
      if (current !== generation || stopped) return;
      if (fromClaimEmail && (error.status === 401 || (error.status === 403 && error.code === "claim_proof_required"))) {
        message("Reopen the invitation email to sign in and continue linking your profile.", true);
      } else if (error.status === 401) {
        if (record?.accountId || lookup(proofId)?.accountId) { signedOutRecovery(finishFocus); return; }
        if (record && emailForm) {
          message(""); emailForm.hidden = false;
        } else {
          message(""); signIn.href = `/sign-in?returnTo=${encodeURIComponent(destination(proofId))}`; signIn.hidden = false;
        }
      } else if ((error.status === 400 && error.code === "invalid_claim_proof") ||
          ([404, 409].includes(error.status) && ["invalid_claim_proof", "claim_proof_unavailable", "claim_profile_changed"].includes(error.code))) {
        try {
          if (record) discardRejected(record);
          record = null;
          message("This player link is no longer available. Ask the organiser for a new link.", true);
        } catch {
          message("This player link is no longer available. Your browser couldn’t clear its saved copy. Allow site storage and try again.", true);
          retry.hidden = false;
        }
      } else {
        message([403, 404, 409].includes(error.status)
          ? "This player link is no longer available. Ask the organiser for help."
          : "Could not load this player. Please try again.", true);
        retry.hidden = false;
      }
    } finally { pending = false; finishFocus(current === generation ? nextFocus() : null); }
  }
  confirm.addEventListener("click", async () => {
    if (pending || !preview || (!record && !fromClaimEmail) || stopped || purgeBlocked) return;
    const finishFocus = ownFocus(confirm);
    pending = true; confirm.disabled = true; signOut.disabled = true;
    const current = generation;
    message("Linking player…");
    try {
      const playerId = preview.player.playerId;
      if (!validPlayerId(playerId)) throw Object.assign(new Error("unaddressable_player"), { status: 409 });
      let component;
      try { component = encodeURIComponent(playerId); } catch { throw Object.assign(new Error("unaddressable_player"), { status: 409 }); }
      const result = await request(`/v1/player-proofs/claim?playerId=${component}`,
        { proof: { proofId, ...(record ? { secret: record.secret } : {}), confirmation: preview.confirmation } });
      if (current !== generation || stopped) return;
      if (result.player?.playerId !== preview.player.playerId || result.claim?.claimedByCurrentUser !== true) throw new Error("claim_unconfirmed");
      confirm.hidden = true;
      message(`Player linked to ${accountEmail}.`);
      openProfile();
    } catch (error) {
      if (current !== generation || stopped) return;
      if (error.status === 401 && (record?.accountId || lookup(proofId)?.accountId)) { signedOutRecovery(finishFocus); return; }
      if ([401, 403, 404, 409].includes(error.status)) {
        confirm.hidden = true; retry.hidden = false;
        message("Please check the player link and your signed-in account again before continuing.", true);
      } else {
        message("Linking could not be confirmed. Try again to check the same request.", true);
        confirm.disabled = false;
      }
    } finally { pending = false; signOut.disabled = false; finishFocus(current === generation ? nextFocus() : null); }
  });
  retry.addEventListener("click", () => { void load(); });
  keepAccount?.addEventListener("click", () => { void load(); });
  switchAccount?.addEventListener("click", () => {
    if (pending || stopped || purgeBlocked || !record || switchAccount.hidden) return;
    preview = null;
    confirm.hidden = true;
    details.hidden = true;
    switchAccount.hidden = true;
    emailForm.hidden = false;
    if (keepAccount) keepAccount.hidden = false;
    emailInput?.focus();
    message("");
  });
  emailForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (pending || stopped || purgeBlocked || !record || emailForm.hidden || !emailInput || !emailSubmit) return;
    const email = emailInput.value.trim();
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      message("Enter a valid email address.", true); emailInput.focus(); return;
    }
    const current = generation;
    pending = true;
    emailInput.readOnly = true;
    emailSubmit.disabled = true;
    message("Sending sign-in link…");
    try {
      const result = await request("/v1/auth/magic/start", { email, playerProof: { proofId, secret: record.secret } });
      if (current !== generation || stopped) return;
      if (result?.status !== "sent") throw new Error("delivery_unconfirmed");
      if (result.playerClaim !== true) {
        message("After signing in, reopen this private link to continue.", true);
        return;
      }
      message(`Check ${email} for the link to continue.`);
    } catch (error) {
      if (current !== generation || stopped) return;
      if ([400, 403, 404, 409].includes(error.status)) {
        message("This player link is no longer available. Ask the organiser for a new link.", true);
      } else if (error.status === 429) {
        message("Too many requests. Wait before trying again.", true);
      } else {
        message("Email delivery could not be confirmed. Check your inbox before trying again.", true);
      }
    } finally {
      pending = false;
      emailInput.readOnly = false;
      emailSubmit.disabled = false;
    }
  });
  signOut.addEventListener("click", async () => {
    if (pending || signOut.disabled) return;
    pending = true; signOut.disabled = true; confirm.disabled = true;
    if (!clear()) { pending = false; signOut.disabled = false; return; }
    record = null; preview = null;
    details.hidden = true; confirm.hidden = true; retry.hidden = true;
    try {
      await request("/v1/auth/logout", {});
      navigate(`/sign-in?returnTo=${encodeURIComponent(destination(proofId))}`);
    } catch {
      message("Sign out could not be confirmed. Try again. Reopen the private link after signing in.", true);
      signOut.disabled = false;
    } finally { pending = false; }
  });
  void load();
})();
