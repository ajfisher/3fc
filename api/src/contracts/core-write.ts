import { z } from "zod";
import { MAX_CLOCK_HOLDS, MAX_ASSISTS, TEAM_IDS, THIRD_LENGTH_MINUTES } from "@3fc/contracts";
import { PROOF_ID_PATTERN, PROOF_SECRET_PATTERN, PROOF_VERIFIER_PATTERN } from "../auth/player-proof.js";

const nonEmptyTrimmedString = z.string().trim().min(1, "must be a non-empty string");
const optionalNullableString = z.string().nullable().optional();
const opaqueNonEmptyString = z.string().refine((value) => value.trim().length > 0, "must be a non-empty string");

// Public reads never inherit the optional administrator-only access fields.
export const publicPlayerSchema = z.object({
  playerId: opaqueNonEmptyString,
  nickname: opaqueNonEmptyString,
  createdAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true }),
}).strict();

export const joinPlayerContextResponseSchema = z.object({
  gameId: opaqueNonEmptyString,
  joinCode: z.string().regex(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/),
  player: publicPlayerSchema,
}).strict();

export type PublicPlayer = z.infer<typeof publicPlayerSchema>;
const teamIdSchema = z.enum(TEAM_IDS);
const delegatedLeagueRoleSchema = z.enum(["admin", "scorekeeper"]);
const joinCodePathPattern = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/;
export const PUBLIC_JOIN_NICKNAME_MAX_LENGTH = 80;
const thirdLengthMinutesSchema = z.union([
  z.literal(THIRD_LENGTH_MINUTES[0]),
  z.literal(THIRD_LENGTH_MINUTES[1]),
  z.literal(THIRD_LENGTH_MINUTES[2]),
]);

export const idempotencyKeyHeaderSchema = z
  .string()
  .trim()
  .min(1, "must be a non-empty string")
  .max(128, "must be 128 characters or fewer");

export const createLeagueRequestSchema = z
  .object({
    leagueId: nonEmptyTrimmedString,
    name: nonEmptyTrimmedString,
    slug: optionalNullableString,
  })
  .strict();

export const createSeasonRequestSchema = z
  .object({
    seasonId: nonEmptyTrimmedString,
    name: nonEmptyTrimmedString,
    slug: optionalNullableString,
    startsOn: optionalNullableString,
    endsOn: optionalNullableString,
  })
  .strict();

export const createSessionRequestSchema = z
  .object({
    sessionId: nonEmptyTrimmedString,
    sessionDate: nonEmptyTrimmedString,
  })
  .strict();

export const createGameRequestSchema = z
  .object({
    gameId: nonEmptyTrimmedString,
    gameStartTs: nonEmptyTrimmedString,
    status: z.enum(["scheduled", "live"]).optional(),
    thirdLengthMinutes: thirdLengthMinutesSchema.optional(),
  })
  .strict();

export const upsertTeamRequestSchema = z
  .object({
    name: nonEmptyTrimmedString,
    color: optionalNullableString,
  })
  .strict();

export const quickCreateGamePlayerRequestSchema = z
  .object({
    playerId: nonEmptyTrimmedString.optional(),
    nickname: nonEmptyTrimmedString,
  })
  .strict();

export const playerProofCreationSchema = z.object({
  proofId: z.string().regex(PROOF_ID_PATTERN),
  verifier: z.string().regex(PROOF_VERIFIER_PATTERN),
}).strict();

export const playerProofCredentialSchema = z.object({
  proofId: z.string().regex(PROOF_ID_PATTERN),
  secret: z.string().regex(PROOF_SECRET_PATTERN),
}).strict();

export const playerProofReferenceSchema = playerProofCredentialSchema.pick({ proofId: true });

export const createPlayerInvitationRequestSchema = playerProofCreationSchema.extend({
  replacesProofId: z.string().regex(PROOF_ID_PATTERN).nullable().optional(),
}).strict();

const emailInviteRequest = z.object({ email: z.string().trim().max(254).email(), requestId: z.uuid() }).strict();
export const emailPlayerInvitationRequestSchema = z.union([
  emailInviteRequest.extend({ replacesProofId: z.string().regex(PROOF_ID_PATTERN).nullable() }),
  emailInviteRequest.extend({ resendProofId: z.string().regex(PROOF_ID_PATTERN) }),
]);

export const revokePlayerInvitationRequestSchema = z.object({ proofId: z.string().regex(PROOF_ID_PATTERN) }).strict();

export const joinGameRequestSchema = z
  .object({
    nickname: nonEmptyTrimmedString.max(
      PUBLIC_JOIN_NICKNAME_MAX_LENGTH,
      `must be ${PUBLIC_JOIN_NICKNAME_MAX_LENGTH} characters or fewer`,
    ),
    claimProof: playerProofCreationSchema.optional(),
  })
  .strict();

export const claimPlayerRequestSchema = z.object({
  proof: z.union([
    playerProofCredentialSchema.extend({ confirmation: z.string().max(100) }),
    playerProofReferenceSchema.extend({ confirmation: z.string().max(100) }),
  ]).optional(),
}).strict();

export const grantLeagueAccessRequestSchema = z
  .object({
    userId: nonEmptyTrimmedString,
    role: delegatedLeagueRoleSchema,
  })
  .strict();

export const createLeagueOrganiserInviteRequestSchema = z
  .object({
    email: z.string().trim().nullable().optional(),
  })
  .strict();

export const acceptLeagueOrganiserInviteRequestSchema = z.object({}).strict();

export function normalizeJoinCodePathParam(joinCode: string): string {
  return joinCode.trim().toUpperCase();
}

export function isJoinCodePathParamValid(joinCode: string): boolean {
  return joinCodePathPattern.test(joinCode);
}

export const assignRosterPlayerRequestSchema = z
  .object({
    teamId: teamIdSchema,
  })
  .strict();

export function expectedClockVersion(params: URLSearchParams, action: string): number | null {
  const values = params.getAll("expectedVersion");
  if (!values.length && action === "finish") return 0;
  if (values.length !== 1 || !/^(0|[1-9][0-9]{0,2})$/.test(values[0])) return null;
  const version = Number(values[0]);
  return version <= MAX_CLOCK_HOLDS * 2 ? version : null;
}

export const createGoalRequestSchema = z
  .object({
    clock: z.object({
      third: z.number().int().min(1).max(3),
      version: z.number().int().min(0).max(MAX_CLOCK_HOLDS * 2),
    }).strict().optional(),
    scoringTeamId: teamIdSchema.nullable(),
    concedingTeamId: teamIdSchema,
    scorerPlayerId: nonEmptyTrimmedString,
    assistPlayerIds: z
      .array(nonEmptyTrimmedString)
      .max(MAX_ASSISTS, `must contain no more than ${MAX_ASSISTS} player IDs`)
      .optional()
      .default([]),
    ownGoal: z.boolean(),
  })
  .strict()
  .superRefine((value, context) => {
    const assistPlayerIds = value.assistPlayerIds;
    const uniqueAssistPlayerIds = new Set(assistPlayerIds);

    if (uniqueAssistPlayerIds.size !== assistPlayerIds.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["assistPlayerIds"],
        message: "must be unique",
      });
    }

    if (uniqueAssistPlayerIds.has(value.scorerPlayerId)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["assistPlayerIds"],
        message: "must not include the scorer",
      });
    }

    if (value.ownGoal && value.scoringTeamId !== null) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["scoringTeamId"],
        message: "must be null for own goals",
      });
    }

    if (!value.ownGoal && value.scoringTeamId === null) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["scoringTeamId"],
        message: "is required for standard goals",
      });
    }

    if (!value.ownGoal && value.scoringTeamId === value.concedingTeamId) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["concedingTeamId"],
        message: "must differ from scoringTeamId for standard goals",
      });
    }
  });

export const updateGoalRequestSchema = z
  .object({
    scoringTeamId: teamIdSchema.nullable().optional(),
    concedingTeamId: teamIdSchema.optional(),
    scorerPlayerId: nonEmptyTrimmedString.optional(),
    assistPlayerIds: z
      .array(nonEmptyTrimmedString)
      .max(MAX_ASSISTS, `must contain no more than ${MAX_ASSISTS} player IDs`)
      .optional(),
    ownGoal: z.boolean().optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.scoringTeamId === undefined &&
      value.concedingTeamId === undefined &&
      value.scorerPlayerId === undefined &&
      value.assistPlayerIds === undefined &&
      value.ownGoal === undefined
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "must include at least one goal field to update",
      });
    }

    if (value.assistPlayerIds !== undefined) {
      const uniqueAssistPlayerIds = new Set(value.assistPlayerIds);

      if (uniqueAssistPlayerIds.size !== value.assistPlayerIds.length) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["assistPlayerIds"],
          message: "must be unique",
        });
      }

      if (
        value.scorerPlayerId !== undefined &&
        uniqueAssistPlayerIds.has(value.scorerPlayerId)
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["assistPlayerIds"],
          message: "must not include the scorer",
        });
      }
    }
  });

export const undoLastGoalRequestSchema = z
  .object({
    expectedEventId: nonEmptyTrimmedString,
  })
  .strict();

export type CreateLeagueRequest = z.infer<typeof createLeagueRequestSchema>;
export type CreateSeasonRequest = z.infer<typeof createSeasonRequestSchema>;
export type CreateSessionRequest = z.infer<typeof createSessionRequestSchema>;
export type CreateGameRequest = z.infer<typeof createGameRequestSchema>;
export type UpsertTeamRequest = z.infer<typeof upsertTeamRequestSchema>;
export type QuickCreateGamePlayerRequest = z.infer<typeof quickCreateGamePlayerRequestSchema>;
export type JoinGameRequest = z.infer<typeof joinGameRequestSchema>;
export type AssignRosterPlayerRequest = z.infer<typeof assignRosterPlayerRequestSchema>;
export type CreateGoalRequest = z.infer<typeof createGoalRequestSchema>;
export type UpdateGoalRequest = z.infer<typeof updateGoalRequestSchema>;
export type UndoLastGoalRequest = z.infer<typeof undoLastGoalRequestSchema>;

export function formatSchemaValidationError(error: z.ZodError): string {
  if (error.issues.length === 0) {
    return "Request body failed validation.";
  }

  return error.issues
    .map((issue) => {
      if (issue.path.length === 0) {
        return issue.message;
      }

      return `Field \`${issue.path.join(".")}\` ${issue.message}.`;
    })
    .join(" ");
}
