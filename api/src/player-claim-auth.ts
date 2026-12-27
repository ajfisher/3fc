import { z } from "zod";
import {
  MagicLinkAuthError, magicLinkSubjectForEmail,
  type AuthSessionRecord, type MagicLinkService, type MagicLinkStartOptions, type PlayerClaimContinuation,
} from "./auth/magic-link.js";
import { PlayerProofError } from "./auth/player-proof.js";
import type { AuthRateLimiter } from "./auth/rate-limit.js";
import { playerProofCredentialSchema } from "./contracts/core-write.js";
import type { ThreeFcRepository } from "./data/repository.js";
import type { PlayerProofAuthority } from "./data/types.js";

export const RESEND_PLAYER_CLAIM = "/v1/auth/magic/resend-player-claim";
export const CLAIM_AUTH_HEADERS = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
const resendBody = z.object({ token: z.string().min(1).max(256) }).strict();
type ClaimMailRepository = Partial<Pick<ThreeFcRepository, "validatePlayerClaimMail">>;

export function claimMailError(error: unknown): MagicLinkAuthError {
  return error instanceof MagicLinkAuthError ? error
    : new MagicLinkAuthError("claim_mail_unavailable", 503, "The request could not be confirmed. Please try again.");
}

export function publicAuthSession({ sessionId, email, subject, createdAt, expiresAt }: AuthSessionRecord) {
  return { sessionId, email, subject, createdAt, expiresAt };
}

async function validate(repository: ClaimMailRepository, proof: PlayerProofAuthority, email: string): Promise<PlayerClaimContinuation> {
  if (!repository.validatePlayerClaimMail) throw new MagicLinkAuthError("claims_unavailable", 503, "Profile linking is temporarily unavailable.");
  try {
    return await repository.validatePlayerClaimMail(proof, magicLinkSubjectForEmail(email));
  } catch (error) {
    if (error instanceof PlayerProofError) {
      if (error.statusCode === 503) throw claimMailError(error);
      throw new MagicLinkAuthError("player_claim_unavailable", 409,
        "This player invitation is no longer available. Ask the organiser for help.");
    }
    throw error;
  }
}

export function validateCompletedClaim(repository: ClaimMailRepository) {
  return async (claim: PlayerClaimContinuation, email: string) => {
    try { await validate(repository, claim, email); }
    catch (error) { throw claimMailError(error); }
  };
}

export async function readClaimCookie(read: () => Promise<{ session: AuthSessionRecord | null }>) {
  try { return (await read()).session; }
  catch (error) { throw claimMailError(error); }
}

function mailOptions(playerClaim: PlayerClaimContinuation): MagicLinkStartOptions {
  return { playerClaim, subject: "Open your 3FC player profile",
    introLines: ["Use this email to sign in and confirm your player profile."] };
}

export async function playerClaimStartOptions(repository: ClaimMailRepository, body: unknown, email: string) {
  const parsed = playerProofCredentialSchema.safeParse(body);
  if (!parsed.success || email.length > 254) {
    throw new MagicLinkAuthError("invalid_claim_proof", 400, "Check the invitation and email address.");
  }
  return mailOptions(await validate(repository, parsed.data, email));
}

export async function resendPlayerClaim(input: {
  body: unknown;
  clientIp: string;
  repository: ClaimMailRepository;
  magic: Pick<MagicLinkService, "start"> & Partial<Pick<MagicLinkService, "readPlayerClaimMail">>;
  limiter: Pick<AuthRateLimiter, "consumeMagicLinkStart">;
}) {
  const parsed = resendBody.safeParse(input.body);
  if (!parsed.success) throw new MagicLinkAuthError("invalid_request", 400, "Check the sign-in link.");
  if (!input.magic.readPlayerClaimMail) throw new MagicLinkAuthError("claims_unavailable", 503, "Profile linking is temporarily unavailable.");
  const { email, playerClaim } = await input.magic.readPlayerClaimMail(parsed.data.token);
  const limit = await input.limiter.consumeMagicLinkStart({ email, clientIp: input.clientIp });
  if (!limit.allowed) return { retryAfterSeconds: limit.retryAfterSeconds };
  const current = await validate(input.repository, playerClaim, email);
  await input.magic.start(email, mailOptions(current));
  return {};
}
