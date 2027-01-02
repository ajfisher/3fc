export const DEFAULT_SESSION_TTL_SECONDS = 8 * 24 * 60 * 60;

export function resolveSessionCookieSecureFlag(
  explicitValue: string | undefined,
  appBaseUrl: string,
): boolean {
  if (explicitValue !== undefined) {
    return explicitValue.toLowerCase() === "true";
  }

  return appBaseUrl.startsWith("https://");
}

export function buildSessionCookie(
  cookieName: string,
  sessionId: string,
  expiresAt: string,
  secure: boolean,
): string {
  const expiresAtDate = new Date(expiresAt);

  if (Number.isNaN(expiresAtDate.getTime())) {
    throw new Error("Session cookie expiry must be a valid date.");
  }

  const parts = [
    `${cookieName}=${encodeURIComponent(sessionId)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Expires=${expiresAtDate.toUTCString()}`,
  ];

  if (secure) {
    parts.push("Secure");
  }

  return parts.join("; ");
}

export function buildExpiredSessionCookie(cookieName: string, secure: boolean): string {
  return `${buildSessionCookie(cookieName, "", "1970-01-01T00:00:00.000Z", secure)}; Max-Age=0`;
}

export function isAuthenticatedApiRoute(method: string, route: string): boolean {
  if ((method === "GET" && route === "/v1/player-portrait") || (["PUT", "DELETE"].includes(method) && route === "/v1/owner-player-portrait")) return true;
  if (["GET", "PATCH"].includes(method) && route === "/v1/owner-player-profile") return true;
  if ((method === "GET" && /^\/v1\/join\/[^/]+\/linked-players$/.test(route)) ||
      (method === "POST" && /^\/v1\/join\/[^/]+\/linked-player$/.test(route))) return true;
  if (method === "GET" && /^\/v1\/join\/[^/]+\/player-context$/.test(route)) {
    return true;
  }

  if (method === "GET" && route === "/v1/leagues") {
    return true;
  }

  if (method === "GET" && /^\/v1\/leagues\/[^/]+$/.test(route)) {
    return true;
  }

  if (method === "GET" && /^\/v1\/leagues\/[^/]+\/seasons$/.test(route)) {
    return true;
  }

  if (method === "GET" && /^\/v1\/leagues\/[^/]+\/seasons\/[^/]+$/.test(route)) {
    return true;
  }

  if (method === "DELETE" && /^\/v1\/leagues\/[^/]+\/seasons\/[^/]+$/.test(route)) {
    return true;
  }

  if (method === "GET" && /^\/v1\/leagues\/[^/]+\/seasons\/[^/]+\/games$/.test(route)) {
    return true;
  }

  if (method === "DELETE" && /^\/v1\/leagues\/[^/]+$/.test(route)) {
    return true;
  }

  if (method === "GET" && /^\/v1\/seasons\/[^/]+$/.test(route)) {
    return true;
  }

  if (method === "GET" && /^\/v1\/seasons\/[^/]+\/games$/.test(route)) {
    return true;
  }

  if (method === "GET" && /^\/v1\/seasons\/[^/]+\/teams$/.test(route)) {
    return true;
  }

  if (method === "PUT" && /^\/v1\/seasons\/[^/]+\/teams\/[^/]+$/.test(route)) {
    return true;
  }

  if (method === "DELETE" && /^\/v1\/seasons\/[^/]+$/.test(route)) {
    return true;
  }

  if (method === "GET" && /^\/v1\/games\/[^/]+$/.test(route)) {
    return true;
  }

  if (method === "PATCH" && /^\/v1\/games\/[^/]+$/.test(route)) {
    return true;
  }

  if (method === "DELETE" && /^\/v1\/games\/[^/]+$/.test(route)) {
    return true;
  }

  if (method === "GET" && /^\/v1\/games\/[^/]+\/teams$/.test(route)) {
    return true;
  }

  if (method === "PUT" && /^\/v1\/games\/[^/]+\/teams\/[^/]+$/.test(route)) {
    return true;
  }

  if (method === "GET" && /^\/v1\/games\/[^/]+\/players$/.test(route)) {
    return true;
  }

  if (method === "GET" && /^\/v1\/games\/[^/]+\/goals$/.test(route)) {
    return true;
  }

  if (method === "POST" && /^\/v1\/games\/[^/]+\/players$/.test(route)) {
    return true;
  }

  if (method === "GET" && /^\/v1\/games\/[^/]+\/roster$/.test(route)) {
    return true;
  }

  if (method === "PUT" && /^\/v1\/games\/[^/]+\/roster\/[^/]+$/.test(route)) {
    return true;
  }

  if (method === "POST" && /^\/v1\/games\/[^/]+\/thirds\/[^/]*\/start$/.test(route)) {
    return true;
  }

  if (method === "POST" && /^\/v1\/games\/[^/]+\/thirds\/[^/]*\/(finish|pause|resume)$/.test(route)) {
    return true;
  }

  if (method === "POST" && /^\/v1\/games\/[^/]+\/finish$/.test(route)) {
    return true;
  }

  if (method === "POST" && /^\/v1\/games\/[^/]+\/goals$/.test(route)) {
    return true;
  }

  if (method === "PATCH" && /^\/v1\/games\/[^/]+\/goals\/[^/]+$/.test(route)) {
    return true;
  }

  if (method === "DELETE" && /^\/v1\/games\/[^/]+\/goals\/[^/]+$/.test(route)) {
    return true;
  }

  if (method === "POST" && /^\/v1\/games\/[^/]+\/goals\/undo-last$/.test(route)) {
    return true;
  }

  if (method === "POST" && /^\/v1\/players\/[^/]+\/claim$/.test(route)) {
    return true;
  }

  if (method === "GET" && ["/v1/my-player-profiles", "/v1/player-access", "/v1/player-profile", "/v1/player-history",
    "/v1/player-achievements", "/v1/player-unlocks", "/v1/achievement-catalogue"].includes(route)) return true;
  if (method === "POST" && route === "/v1/player-proofs/preview") return true;
  if ((method === "GET" || method === "POST") && (route === "/v1/league-players" || route === "/v1/league-player-deletion")) return true;
  if ((method === "GET" || method === "POST") && route === "/v1/player-consolidations") return true;
  if (method === "POST" && ["/v1/player-consolidations/approve", "/v1/player-consolidations/commit"].includes(route)) return true;
  if (method === "POST" && route === "/v1/game-player-registrations") return true;
  if (method === "DELETE" && /^\/v1\/games\/[^/]+\/player-registration$/.test(route)) return true;
  if ((method === "GET" || method === "POST") && route === "/v1/player-proofs/league-invitation") return true;
  if (method === "POST" && route === "/v1/player-proofs/league-invitation/revoke") return true;
  if (method === "POST" && ["/v1/player-proofs/claim", "/v1/player-proofs/invitation/revoke"].includes(route)) return true;
  if ((method === "GET" || method === "POST") && route === "/v1/player-proofs/invitation") return true;
  if ((method === "GET" || method === "POST") && /^\/v1\/games\/[^/]+\/players\/[^/]+\/profile-invitation$/.test(route)) return true;
  if (method === "POST" && /^\/v1\/games\/[^/]+\/players\/[^/]+\/profile-invitation\/revoke$/.test(route)) return true;

  if (method === "POST" && /^\/v1\/leagues\/[^/]+\/access$/.test(route)) {
    return true;
  }

  if (method === "POST" && /^\/v1\/leagues\/[^/]+\/organiser-invites$/.test(route)) {
    return true;
  }

  if (method === "POST" && /^\/v1\/invites\/[^/]+\/accept$/.test(route)) {
    return true;
  }

  if (method === "GET" && route === "/v1/auth/session") {
    return true;
  }

  if (method === "POST" && route === "/v1/leagues") {
    return true;
  }

  if (method === "POST" && /^\/v1\/leagues\/[^/]+\/seasons$/.test(route)) {
    return true;
  }

  if (method === "POST" && /^\/v1\/leagues\/[^/]+\/seasons\/[^/]+\/sessions$/.test(route)) {
    return true;
  }

  if (method === "POST" && /^\/v1\/leagues\/[^/]+\/seasons\/[^/]+\/sessions\/[^/]+\/games$/.test(route)) {
    return true;
  }

  if (method === "POST" && /^\/v1\/seasons\/[^/]+\/sessions$/.test(route)) {
    return true;
  }

  if (method === "POST" && /^\/v1\/sessions\/[^/]+\/games$/.test(route)) {
    return true;
  }

  if (method === "POST" && route === "/v1/dev/items") {
    return true;
  }

  if (method === "GET" && route.startsWith("/v1/dev/items/")) {
    return true;
  }

  if (method === "POST" && route === "/v1/dev/send-email") {
    return true;
  }

  return false;
}
