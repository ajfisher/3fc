import { z } from "zod";
import { createHash } from "node:crypto";
import {
  MagicLinkAuthError, magicLinkSubjectForEmail, normalizeMagicLinkEmail,
  type AuthSessionRecord, type MagicLinkService, type MagicLinkStartOptions, type PlayerClaimContinuation,
} from "./auth/magic-link.js";
import { PlayerProofError } from "./auth/player-proof.js";
import type { AuthRateLimiter } from "./auth/rate-limit.js";
import { emailPlayerInvitationRequestSchema, playerProofCredentialSchema } from "./contracts/core-write.js";
import type { PlayerInvitationTarget, ThreeFcRepository } from "./data/repository.js";
import type { PlayerProofAuthority } from "./data/types.js";

export const RESEND_PLAYER_CLAIM = "/v1/auth/magic/resend-player-claim";
export const DIRECTED_INVITATION_OPERATION = "/v1/player-proofs/email-invitation";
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

export type EmailInvitationRequest = z.infer<typeof emailPlayerInvitationRequestSchema>;
export type InvitationResponse = { statusCode: number; payload: unknown; headers?: Record<string, string> };
export type EmailInvitationRepository = Partial<Pick<ThreeFcRepository, "createEmailPlayerInvitation" | "getEmailPlayerInvitation">>;

export function directedInvitation(input: {
  context: PlayerInvitationTarget; request: EmailInvitationRequest; issuer: string; clientIp: string;
  repository: EmailInvitationRepository; magic: Pick<MagicLinkService, "start">;
  limiter: Pick<AuthRateLimiter, "consumeMagicLinkStart">;
}) {
  const { context, repository, request } = input;
  const email = normalizeMagicLinkEmail(request.email);
  const recipientSubject = magicLinkSubjectForEmail(email);
  const resend = "resendProofId" in request;
  const proofId = resend ? request.resendProofId : createHash("sha256")
    .update(JSON.stringify([input.issuer, "email player invite", request.requestId])).digest("base64url");
  const target = { ...context, proofId, recipientSubject };
  const requestPayload = {
    leagueId: context.leagueId, gameId: context.gameId, playerId: context.playerId,
    recipientSubject, proofId, resend, ...(resend ? {} : { replacesProofId: request.replacesProofId }),
  };
  function unavailable(error: unknown): InvitationResponse {
    const statusCode = error instanceof PlayerProofError ? error.statusCode : 503;
    return { statusCode, payload: { code: error instanceof PlayerProofError ? error.code : "claim_mail_unavailable",
      message: error instanceof PlayerProofError ? error.message : "Profile invitations are temporarily unavailable." } };
  }
  return {
    requestPayload,
    async recover(): Promise<InvitationResponse | null> {
      try {
        if (!repository.getEmailPlayerInvitation) return null;
        const { invitation } = await repository.getEmailPlayerInvitation(target);
        return { statusCode: 202, payload: { invitation, delivery: "unknown" } };
      } catch (error) {
        return error instanceof PlayerProofError && error.statusCode < 500 ? unavailable(error) : null;
      }
    },
    async send(markDeliveryStarted: () => Promise<void>): Promise<InvitationResponse> {
      let prepared;
      try {
        if (!repository.createEmailPlayerInvitation || !repository.getEmailPlayerInvitation) return unavailable(null);
        const limit = await input.limiter.consumeMagicLinkStart({ email, clientIp: input.clientIp });
        if (!limit.allowed) return { statusCode: 429, payload: { code: "rate_limited" }, headers: { "retry-after": String(limit.retryAfterSeconds) } };
        if (!resend) await repository.createEmailPlayerInvitation({ ...target, replacesProofId: request.replacesProofId });
        prepared = await repository.getEmailPlayerInvitation(target);
      } catch (error) { return unavailable(error); }
      await markDeliveryStarted();
      try {
        await input.magic.start(email, mailOptions(prepared.continuation));
        return { statusCode: resend ? 200 : 201, payload: { invitation: prepared.invitation, delivery: "sent" } };
      } catch {
        return { statusCode: 202, payload: { invitation: prepared.invitation, delivery: "unknown" } };
      }
    },
  };
}
