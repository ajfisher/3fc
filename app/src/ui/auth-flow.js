(() => {
  function resolveApiBaseUrl() {
    const root = document.querySelector("[data-api-base-url]");
    const rootValue = root?.getAttribute("data-api-base-url");
    if (rootValue && rootValue.length > 0) {
      return rootValue;
    }

    const bodyValue = document.body.getAttribute("data-api-base-url");
    if (bodyValue && bodyValue.length > 0) {
      return bodyValue;
    }

    return window.location.origin;
  }

  const apiBaseUrl = resolveApiBaseUrl();
  const RETURN_TO_STORAGE_KEY = "threefc.auth.return_to";
  const CALLBACK_STORAGE_KEY = "threefc.auth.callback";
  const CALLBACK_RECOVERY_MAX_AGE_MS = 15 * 60 * 1000;
  const COMPLETION_REQUEST_TIMEOUT_MS = 15 * 1000;

  function resolveBrowserTimeZone() {
    try {
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      return typeof timeZone === "string" && timeZone.length > 0 ? timeZone : null;
    } catch {
      return null;
    }
  }

  function resolveReturnTargetPatterns() {
    try {
      const raw = document.body.getAttribute("data-return-target-patterns");
      const sources = raw ? JSON.parse(raw) : null;
      if (!Array.isArray(sources) || !sources.every((source) => typeof source === "string")) {
        return [];
      }
      return sources.map((source) => new RegExp(source, "u"));
    } catch {
      return [];
    }
  }

  const RETURN_TARGET_PATHS = resolveReturnTargetPatterns();

  function navigateTo(url, mode = "assign") {
    if (window.ThreeFcPlayerProof?.isBlocked?.()) return;
    if (typeof window.__THREEFC_NAVIGATE__ === "function") {
      window.__THREEFC_NAVIGATE__(url, mode);
      return;
    }

    if (mode === "replace") {
      window.location.replace(url);
      return;
    }

    window.location.assign(url);
  }

  function buildApiUrl(path) {
    const normalizedBase = apiBaseUrl.endsWith("/") ? apiBaseUrl : `${apiBaseUrl}/`;
    const normalizedPath = path.startsWith("/") ? path.slice(1) : path;
    return new URL(normalizedPath, normalizedBase).toString();
  }

  function normalizeReturnTo(value) {
    if (typeof value !== "string" || value.length === 0 || value.length > 2048) {
      return null;
    }

    if (!value.startsWith("/") || value.startsWith("//") || /[\\\u0000-\u001f\u007f]/u.test(value)) {
      return null;
    }

    let decoded = value;
    for (let index = 0; index < 2; index += 1) {
      try {
        const next = decodeURIComponent(decoded);
        if (next === decoded) {
          break;
        }
        decoded = next;
      } catch {
        if (index === 0) {
          return null;
        }
        break;
      }
    }

    if (/[\\\u0000-\u001f\u007f]/u.test(decoded)) {
      return null;
    }

    try {
      const target = new URL(value, window.location.origin);
      if (/^\/player(?:-settings)?\/?$/.test(target.pathname)) {
        const allowed = target.pathname.startsWith("/player-settings")
          ? ["playerId", "leagueId", "seasonId", "viewerPlayerId"] : ["leagueId", "playerId", "seasonId", "viewerPlayerId"];
        const discovery = /^\/player\/?$/.test(target.pathname) && !target.search;
        if (target.hash || !discovery && (!target.searchParams.get("playerId")?.trim() ||
          !target.searchParams.get("leagueId")?.trim())) return null;
        for (const [key, item] of target.searchParams) {
          if (!allowed.includes(key) || target.searchParams.getAll(key).length !== 1 || !item.trim() || /[\\\u0000-\u001f\u007f]/u.test(item)) return null;
        }
      }
      if (/^\/achievements\/?$/.test(target.pathname)) {
        const allowed = ["leagueId", "playerId", "seasonId", "viewerPlayerId", "scope", "achievementId"];
        for (const [key, item] of target.searchParams) {
          if (!allowed.includes(key) || target.searchParams.getAll(key).length !== 1 || !item.trim() || /[\\\u0000-\u001f\u007f]/u.test(item)) return null;
        }
        const paired = target.searchParams.has("leagueId") && target.searchParams.has("playerId");
        const scope = target.searchParams.get("scope");
        const achievementId = target.searchParams.get("achievementId");
        if (target.hash || target.searchParams.has("leagueId") !== target.searchParams.has("playerId") ||
          (!paired && ["scope", "seasonId", "viewerPlayerId"].some(key => target.searchParams.has(key))) ||
          (scope !== null && scope !== "season" && scope !== "career") ||
          (scope === "career" && target.searchParams.has("seasonId"))) return null;
        const achievementIds = JSON.parse(document.body.getAttribute("data-achievement-ids") || "[]");
        if (!Array.isArray(achievementIds) || !achievementIds.every(id => typeof id === "string")) return null;
        if (achievementId !== null && !(achievementIds.includes(achievementId))) return null;
      }
      const candidate = /^\/(?:link-player|combine-players)\/?$/.test(target.pathname)
        ? `${target.pathname}${target.search}${target.hash}` : target.pathname;
      if (
        target.origin !== window.location.origin ||
        !RETURN_TARGET_PATHS.some((pattern) => pattern.test(candidate))
      ) {
        return null;
      }
      const pathname = target.pathname.length > 1 && target.pathname.endsWith("/")
        ? target.pathname.slice(0, -1)
        : target.pathname;
      return `${pathname}${target.search}${target.hash}`;
    } catch {
      return null;
    }
  }

  function resolveReturnTo(fallback = "/setup") {
    const hiddenInput = document.getElementById("auth-return-to");
    const hiddenValue =
      hiddenInput instanceof HTMLInputElement && hiddenInput.value.trim().length > 0
        ? hiddenInput.value.trim()
        : fallback;

    try {
      const requested = new URL(window.location.href).searchParams.get("returnTo");
      if (requested && requested.trim().length > 0) {
        return normalizeReturnTo(requested.trim()) ?? fallback;
      }
    } catch {
      // Fall back to hidden input value when URL parsing fails.
    }

    return normalizeReturnTo(hiddenValue) ?? fallback;
  }

  // Entry pages reuse the same allow-list and validation before preserving
  // their deliberately reconstructed destination during account switching.
  window.__THREEFC_NORMALIZE_RETURN_TO__ = normalizeReturnTo;

  async function requestJson(path, init) {
    const response = await fetch(buildApiUrl(path), init);
    const text = await response.text();
    let body = {};

    if (text.length > 0) {
      try {
        body = JSON.parse(text);
      } catch {
        body = { error: text };
      }
    }

    return {
      ok: response.ok,
      status: response.status,
      body,
    };
  }

  function setStatus(element, message, state = "default") {
    if (!element) {
      return;
    }

    element.textContent = message;
    element.hidden = message.length === 0;
    if (state === "default") {
      element.removeAttribute("data-state");
      return;
    }

    element.setAttribute("data-state", state);
  }

  function isEmailLike(value) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
  }

  function setFieldMessage(fieldId, state = "default", message = null) {
    const input = document.getElementById(fieldId);
    const notice = document.getElementById(`${fieldId}-notice`);
    if (!(input instanceof HTMLElement) || !(notice instanceof HTMLElement)) {
      return;
    }

    if (state === "invalid") {
      input.setAttribute("data-state", "invalid");
      input.setAttribute("aria-invalid", "true");
      notice.setAttribute("data-ui", "field-notice");
      notice.setAttribute("data-state", "invalid");
      notice.setAttribute("role", "alert");
      notice.removeAttribute("aria-live");
      notice.textContent = message ?? "";
      return;
    }

    if (state === "valid") {
      input.setAttribute("data-state", "valid");
      input.removeAttribute("aria-invalid");
      notice.setAttribute("data-ui", "field-notice");
      notice.setAttribute("data-state", "valid");
      notice.setAttribute("aria-live", "polite");
      notice.removeAttribute("role");
      notice.textContent = message ?? "";
      return;
    }

    input.setAttribute("data-state", "default");
    input.removeAttribute("aria-invalid");

    const defaultKind = notice.getAttribute("data-default-kind") ?? "empty";
    const defaultMessage = notice.getAttribute("data-default-message") ?? "";

    if (defaultKind === "hint") {
      notice.setAttribute("data-ui", "field-hint");
      notice.removeAttribute("data-state");
      notice.removeAttribute("role");
      notice.removeAttribute("aria-live");
      notice.textContent = defaultMessage;
      return;
    }

    if (defaultKind === "valid") {
      notice.setAttribute("data-ui", "field-notice");
      notice.setAttribute("data-state", "valid");
      notice.removeAttribute("role");
      notice.setAttribute("aria-live", "polite");
      notice.textContent = defaultMessage;
      return;
    }

    notice.setAttribute("data-ui", "field-hint");
    notice.removeAttribute("data-state");
    notice.removeAttribute("role");
    notice.removeAttribute("aria-live");
    notice.textContent = defaultMessage;
  }

  function persistReturnTo(returnTo) {
    try {
      const safeReturnTo = normalizeReturnTo(returnTo);
      if (safeReturnTo) {
        localStorage.setItem(RETURN_TO_STORAGE_KEY, safeReturnTo);
      } else {
        localStorage.removeItem(RETURN_TO_STORAGE_KEY);
      }
    } catch {
      // Ignore storage failures.
    }
  }

  function readStoredReturnTo(fallback = "/setup") {
    try {
      const value = localStorage.getItem(RETURN_TO_STORAGE_KEY);
      if (value && value.length > 0) {
        const safeReturnTo = normalizeReturnTo(value);
        if (safeReturnTo) {
          return safeReturnTo;
        }
        localStorage.removeItem(RETURN_TO_STORAGE_KEY);
      }
    } catch {
      // Ignore storage failures.
    }

    return fallback;
  }

  function clearStoredReturnTo() {
    try {
      localStorage.removeItem(RETURN_TO_STORAGE_KEY);
    } catch {
      // Ignore storage failures.
    }
  }

  // Retire invalid values saved by older clients even if sign-in is abandoned.
  readStoredReturnTo();

  async function initSignInPage() {
    const form = document.getElementById("auth-magic-form");
    if (!(form instanceof HTMLFormElement)) {
      return;
    }

    const emailInput = form.querySelector("#auth-email");
    const statusElement = document.getElementById("auth-status");
    const errorElement = document.getElementById("auth-error");
    const submitButton = form.querySelector('[data-action="send-magic-link"]');

    const returnTo = resolveReturnTo("/setup");
    let submissionRevision = 0;
    let sending = false;

    function showError(message) {
      if (!errorElement) {
        return;
      }

      errorElement.textContent = message;
      errorElement.hidden = false;
    }

    function clearError() {
      if (!errorElement) {
        return;
      }

      errorElement.hidden = true;
      errorElement.textContent = "";
    }

    async function checkSession() {
      const revision = submissionRevision;
      const result = await requestJson("/v1/auth/session", {
        method: "GET",
        credentials: "include",
        cache: "no-store",
      });

      if (revision !== submissionRevision) {
        return;
      }

      if (result.ok && result.body?.session?.email) {
        clearError();
        setStatus(statusElement, "Sign-in complete. Redirecting…", "success");
        setTimeout(() => {
          if (revision !== submissionRevision) {
            return;
          }
          clearStoredReturnTo();
          navigateTo(returnTo, "replace");
        }, 500);
        return;
      }

      setStatus(statusElement, "", "default");
    }

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (sending) {
        return;
      }
      submissionRevision += 1;
      clearError();
      setStatus(statusElement, "");

      if (!(emailInput instanceof HTMLInputElement)) {
        showError("Email input is unavailable.");
        return;
      }

      const email = emailInput.value.trim();
      if (!isEmailLike(email)) {
        setFieldMessage("auth-email", "invalid", "Enter a valid email address.");
        emailInput.focus();
        return;
      }

      setFieldMessage("auth-email");

      persistReturnTo(returnTo);
      sending = true;

      if (submitButton instanceof HTMLButtonElement) {
        submitButton.disabled = true;
      }

      setStatus(statusElement, "Sending sign-in link…", "default");

      try {
        const requestBody = { email };
        const timeZone = resolveBrowserTimeZone();
        if (timeZone) {
          requestBody.timeZone = timeZone;
        }

        const result = await requestJson("/v1/auth/magic/start", {
          method: "POST",
          credentials: "include",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify(requestBody),
        });

        if (!result.ok) {
          showError(result.status === 429
            ? "Too many requests. Please wait before trying again."
            : result.status === 408 || result.status >= 500
            ? "We couldn't confirm the email was sent. Check your inbox before trying again."
            : "The sign-in link could not be sent. Please try again.");
          setStatus(statusElement, "", "default");
          return;
        }

        setStatus(statusElement, `Sign-in link sent to ${email}. Open it to continue.`, "success");
      } catch {
        showError("We couldn't confirm the email was sent. Check your inbox before trying again.");
        setStatus(statusElement, "", "default");
      } finally {
        sending = false;
        if (submitButton instanceof HTMLButtonElement) {
          submitButton.disabled = false;
        }
      }
    });

    if (emailInput instanceof HTMLInputElement) {
      emailInput.addEventListener("input", () => {
        setFieldMessage("auth-email");
      });
    }

    try {
      await checkSession();
    } catch {
      if (submissionRevision === 0) {
        setStatus(statusElement, "", "default");
      }
    }
  }

  async function initAuthCallbackPage() {
    if (
      window.location.pathname !== "/auth/callback" &&
      window.location.pathname !== "/auth/callback/"
    ) {
      return;
    }

    const statusElement = document.getElementById("auth-callback-status");
    const errorElement = document.getElementById("auth-callback-error");
    const recoveryLink = document.getElementById("auth-callback-recovery");
    const copyElement = document.getElementById("auth-callback-copy");
    const completeButton = document.querySelector('[data-action="complete-magic-link"]');
    let completionTimer = null;
    let completionStarted = false;
    const params = new URLSearchParams(window.location.search);
    const fragment = new URLSearchParams(window.location.hash.slice(1));
    const incomingClaim = fragment.has("claim");
    let claimCancelled = false;
    let claimRequest = null;
    let callbackState = null;
    try {
      const storedCallback = sessionStorage.getItem(CALLBACK_STORAGE_KEY);
      callbackState = storedCallback ? JSON.parse(storedCallback) : null;
      const capturedAt = callbackState?.capturedAt;
      if (
        typeof capturedAt !== "number" ||
        !Number.isFinite(capturedAt) ||
        capturedAt > Date.now() ||
        Date.now() - capturedAt > CALLBACK_RECOVERY_MAX_AGE_MS
      ) {
        sessionStorage.removeItem(CALLBACK_STORAGE_KEY);
        callbackState = null;
      }
    } catch {
      callbackState = null;
    }
    const incomingToken = params.get("token");
    const incomingCode = params.get("code");
    const incomingOauthError = params.has("error");
    const hasIncomingEnvelope = window.location.search.length > 0 || window.location.hash.length > 0;
    const playerClaim = incomingClaim || (!hasIncomingEnvelope && callbackState?.playerClaim === true);
    const token = incomingClaim ? fragment.get("claim") : incomingToken ??
      (!hasIncomingEnvelope && typeof callbackState?.token === "string" ? callbackState.token : null);
    const oauthError = !playerClaim && (incomingOauthError || (!hasIncomingEnvelope && callbackState?.oauthError === true));
    const code = playerClaim ? null : incomingCode ??
      (!hasIncomingEnvelope && typeof callbackState?.code === "string" ? callbackState.code : null);
    const callbackReturnTo = playerClaim ? null : normalizeReturnTo(
      params.get("returnTo") ?? (!hasIncomingEnvelope ? callbackState?.returnTo : null),
    );
    const callbackCapturedAt = hasIncomingEnvelope ? Date.now() : callbackState?.capturedAt;

    try {
      sessionStorage.setItem(
        CALLBACK_STORAGE_KEY,
        JSON.stringify({
          capturedAt: callbackCapturedAt,
          ...(token ? { token } : {}),
          ...(playerClaim ? { playerClaim: true } : {}),
          ...(code ? { code } : {}),
          ...(oauthError ? { oauthError: true } : {}),
          ...(callbackReturnTo ? { returnTo: callbackReturnTo } : {}),
        }),
      );
    } catch {
      // The in-memory values still support completion when session storage is unavailable.
    }
    window.history.replaceState(null, "", "/auth/callback");

    function clearCallbackState() {
      try {
        sessionStorage.removeItem(CALLBACK_STORAGE_KEY);
      } catch {
        // Ignore storage failures.
      }
    }

    function showCallbackError(message, fatal = false, moveFocus = false) {
      if (copyElement instanceof HTMLElement) {
        copyElement.hidden = true;
      }
      if (errorElement) {
        errorElement.textContent = message;
        errorElement.hidden = false;
      }

      setStatus(statusElement, "", "default");
      if (recoveryLink instanceof HTMLAnchorElement && (!playerClaim || fatal)) {
        recoveryLink.hidden = false;
      }
      if (completeButton instanceof HTMLButtonElement) {
        completeButton.hidden = fatal;
        completeButton.disabled = fatal;
      }
      if (moveFocus) {
        const target = fatal ? (playerClaim ? errorElement : recoveryLink) : completeButton;
        if (target instanceof HTMLElement && !target.hidden) {
          if (target === errorElement) target.tabIndex = -1;
          target.focus();
        }
      }
    }

    function clearCallbackError() {
      if (!errorElement) {
        return;
      }

      errorElement.hidden = true;
      errorElement.textContent = "";
      if (recoveryLink instanceof HTMLAnchorElement) {
        recoveryLink.hidden = true;
      }
    }

    const returnTo = playerClaim ? null : callbackReturnTo ?? readStoredReturnTo("/setup");
    if (recoveryLink instanceof HTMLAnchorElement) {
      recoveryLink.href = returnTo ? `/sign-in?returnTo=${encodeURIComponent(returnTo)}` : "/sign-in";
      recoveryLink.addEventListener("click", clearCallbackState);
    }

    if (oauthError) {
      clearCallbackState();
      showCallbackError("Sign in failed. The authorization request could not be completed.", true);
      return;
    }

    if (token) {
      if (!(completeButton instanceof HTMLButtonElement)) {
        showCallbackError("Sign-in confirmation control was not available.");
        return;
      }

      completeButton.hidden = false;
      completeButton.disabled = false;
      let action = "complete";
      if (playerClaim) {
        if (copyElement instanceof HTMLElement) copyElement.hidden = true;
        completeButton.textContent = "Continue";
        const cancelClaim = () => {
          claimCancelled = true;
          claimRequest?.abort();
          clearCallbackState();
          showCallbackError("Reopen the invitation email to continue linking your profile.", true);
        };
        window.addEventListener("threefc:player-proof-cleared", cancelClaim);
        window.addEventListener("threefc:player-proof-invalidated", cancelClaim);
        window.addEventListener("pagehide", () => claimRequest?.abort());
      }
      const completeMagicLink = async () => {
        if (completionStarted || claimCancelled || window.ThreeFcPlayerProof?.isBlocked?.()) {
          return;
        }

        completionStarted = true;
        if (completionTimer !== null) {
          window.clearTimeout(completionTimer);
          completionTimer = null;
        }
        clearCallbackError();
        if (copyElement instanceof HTMLElement) {
          copyElement.hidden = true;
        }
        completeButton.disabled = true;
        const resending = action === "resend";
        setStatus(statusElement, resending ? "Sending sign-in link…" : "Completing sign-in…", "default");
        const abortController = new AbortController();
        if (playerClaim) claimRequest = abortController;
        const requestTimeout = window.setTimeout(() => {
          abortController.abort();
        }, COMPLETION_REQUEST_TIMEOUT_MS);
        let result;
        try {
          result = await requestJson(resending ? "/v1/auth/magic/resend-player-claim" : "/v1/auth/magic/complete", {
            method: "POST",
            credentials: "include",
            headers: {
              "Content-Type": "application/json",
            },
            signal: abortController.signal,
            body: JSON.stringify({ token, ...(action === "replace" ? { replaceAccount: true } : {}) }),
          });
        } catch {
          if (claimCancelled) return;
          completionStarted = false;
          showCallbackError(resending ? "Email delivery could not be confirmed. Check your inbox before trying again." : "Sign in could not be completed. Please try again.");
          return;
        } finally {
          window.clearTimeout(requestTimeout);
          if (claimRequest === abortController) claimRequest = null;
        }

        if (claimCancelled) return;
        if (resending && result.ok) {
          completeButton.hidden = true;
          statusElement?.classList.remove("sr-only");
          setStatus(statusElement, "Check your inbox for a fresh link to continue.", "success");
          return;
        }

        if (!result.ok) {
          const code = result.body?.code ?? result.body?.error;
          if (playerClaim && !resending && result.status === 409 && code === "player_claim_account_conflict") {
            action = "replace";
            completionStarted = false;
            completeButton.textContent = "Use the invited account";
            showCallbackError("You’re signed in to a different account. Use the invited account to continue.", false, true);
            return;
          }
          if (playerClaim && !resending && result.status === 401 && code === "player_claim_sign_in_expired") {
            action = "resend";
            completionStarted = false;
            completeButton.textContent = "Email me a fresh link";
            showCallbackError("This sign-in link has expired. Request a fresh one to keep linking your profile.", false, true);
            return;
          }
          if (result.status === 400 || result.status === 401 ||
              (playerClaim && result.status === 409 && code === "player_claim_unavailable")) {
            clearCallbackState();
            showCallbackError(playerClaim ? "This link is no longer available. Ask the organiser for a new invitation." : "Sign in failed. Invalid or expired magic link.", true, true);
          } else {
            completionStarted = false;
            showCallbackError(result.status === 429 ? "Too many requests. Wait before trying again."
              : resending ? "Email delivery could not be confirmed. Check your inbox before trying again."
              : "Sign in could not be completed. Please try again.");
          }
          return;
        }

        clearCallbackState();
        clearStoredReturnTo();
        setStatus(statusElement, "Sign-in complete. Redirecting…", "success");
        const proofId = result.body?.claimProofId;
        if (typeof proofId === "string" && /^[A-Za-z0-9_-]{20,64}$/.test(proofId)) {
          navigateTo(`/link-player?${new URLSearchParams({ proofId, from: "claim-email" })}`, "replace");
        } else if (playerClaim) {
          showCallbackError("The player invitation could not be resumed. Reopen your invitation to try again.", true, true);
        } else {
          navigateTo(returnTo, "replace");
        }
      };
      completeButton.addEventListener("click", () => {
        void completeMagicLink();
      });
      if (!playerClaim) {
        completionTimer = window.setTimeout(() => {
          completionTimer = null;
          void completeMagicLink();
        }, 3000);
      }
      return;
    }

    if (code) {
      clearCallbackState();
      clearStoredReturnTo();
      setStatus(statusElement, "OAuth callback received. Redirecting…", "success");
      setTimeout(() => {
        navigateTo(returnTo, "replace");
      }, 700);
      return;
    }

    clearCallbackState();
    showCallbackError(playerClaim ? "This invitation email link is incomplete. Ask the organiser for a new invitation." : "Sign in failed. The callback link is incomplete.", true);
  }

  void initSignInPage();
  void initAuthCallbackPage();
})();
