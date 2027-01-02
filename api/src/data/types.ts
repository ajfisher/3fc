import type {
  GameResult,
  TeamId,
  ThirdLengthMinutes,
  ThirdNumber,
  ThirdTimerSegment,
} from "@3fc/contracts";

export type GameStatus = "scheduled" | "live" | "finished";
export type LeagueRole = "admin" | "scorekeeper" | "viewer";

export interface LeagueRecord {
  leagueId: string;
  name: string;
  slug: string | null;
  createdByUserId: string;
  createdAt: string;
  updatedAt: string;
}

export interface SeasonRecord {
  leagueId: string;
  seasonId: string;
  name: string;
  slug: string | null;
  startsOn: string | null;
  endsOn: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TeamRecord {
  leagueId?: string;
  seasonId: string;
  teamId: TeamId;
  name: string;
  color: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface GameTeamRecord {
  gameId: string;
  teamId: TeamId;
  name: string;
  color: string | null;
  scored: number;
  conceded: number;
  createdAt: string;
  updatedAt: string;
}

export interface SessionRecord {
  leagueId?: string;
  seasonId: string;
  sessionId: string;
  sessionDate: string;
  createdAt: string;
  updatedAt: string;
}

export interface GameRecord {
  gameId: string;
  joinCode: string;
  createRequestHash?: string;
  leagueId: string;
  seasonId: string;
  sessionId: string;
  status: GameStatus;
  gameStartTs: string;
  thirdLengthMinutes: ThirdLengthMinutes;
  thirds: ThirdTimerSegment[];
  finishedAt: string | null;
  result: GameResult | null;
  createdAt: string;
  updatedAt: string;
}

export interface SessionGameRecord {
  sessionId: string;
  gameId: string;
  gameStartTs: string;
  leagueId: string;
  seasonId: string;
  createdAt: string;
  updatedAt: string;
}

export interface GameJoinCodeRecord {
  joinCode: string;
  gameId: string;
  createdAt: string;
  updatedAt: string;
}

export interface PlayerRecord {
  playerId: string;
  nickname: string;
  claimedByUserId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface GamePlayerRecord {
  gameId: string;
  playerId: string;
  registrationRevision?: string;
  createdAt: string;
  updatedAt: string;
}

export interface LeagueAclRecord {
  leagueId: string;
  userId: string;
  role: LeagueRole;
  grantedByUserId: string;
  createdAt: string;
  updatedAt: string;
}

export type LeagueInviteKind = "share" | "email";

export interface LeagueInviteRecord {
  leagueId: string;
  inviteCode: string;
  kind: LeagueInviteKind;
  role: "admin";
  email: string | null;
  createdByUserId: string;
  acceptedByUserId: string | null;
  acceptedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RosterAssignmentRecord {
  gameId: string;
  teamId: TeamId;
  playerId: string;
  createdAt: string;
  updatedAt: string;
}

export interface RosterRemovalRecord {
  gameId: string;
  leagueId: string;
  playerId: string;
  teamId: TeamId | null;
  removedAt: string;
  requestHash: string;
  actorRef: string;
  actorRole: "admin" | "scorekeeper";
  createdAt: string;
  updatedAt: string;
}

export interface GoalEventRecord {
  gameId: string;
  eventId: string;
  third: 1 | 2 | 3;
  thirdMinute: number;
  gameMinute: number;
  elapsedSeconds: number;
  stoppageMinute: number | null;
  displayTime: string;
  scoringTeamId: TeamId | null;
  concedingTeamId: TeamId;
  scorerPlayerId: string;
  assistPlayerIds: string[];
  ownGoal: boolean;
  timingProvenance?: { version: 1; kind: 'live' | 'post_completion' };
  createdAt: string;
  updatedAt: string;
}

export type GoalAuditAction =
  | "goal_created"
  | "goal_updated"
  | "goal_deleted"
  | "goal_undo_last";

export interface GoalAuditSnapshotRecord {
  eventId: string;
  third: 1 | 2 | 3;
  thirdMinute: number;
  gameMinute: number;
  elapsedSeconds: number;
  stoppageMinute: number | null;
  displayTime: string;
  scoringTeamId: TeamId | null;
  concedingTeamId: TeamId;
  scorerPlayerId: string;
  assistPlayerIds: string[];
  ownGoal: boolean;
  timingProvenance?: { version: 1; kind: 'live' | 'post_completion' };
}

export interface GoalAuditRecord {
  auditId: string;
  gameId: string;
  eventId: string;
  actorUserId: string;
  action: GoalAuditAction;
  before: GoalAuditSnapshotRecord | null;
  after: GoalAuditSnapshotRecord | null;
  createdAt: string;
  updatedAt: string;
}

export interface GoalStateRecord {
  gameId: string;
  latestEventId: string | null;
  latestGoalSk: string | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface GoalCorrectionOperationRecord {
  gameId: string;
  eventId: string;
  operationId: string;
  requestHash: string;
  action: Extract<GoalAuditAction, "goal_updated" | "goal_deleted" | "goal_undo_last">;
  result: UpdateGoalResult | DeleteGoalResult;
  createdAt: string;
  updatedAt: string;
}

export interface IdempotencyRecord {
  scope: string;
  key: string;
  requestHash: string;
  responseStatusCode: number;
  responseBody: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateLeagueInput {
  leagueId: string;
  name: string;
  slug?: string | null;
  createdByUserId: string;
}

export interface CreateSeasonInput {
  leagueId: string;
  seasonId: string;
  name: string;
  slug?: string | null;
  startsOn?: string | null;
  endsOn?: string | null;
}

export interface CreateTeamInput {
  leagueId?: string;
  seasonId: string;
  teamId: TeamId;
  name: string;
  color?: string | null;
  createOnly?: boolean;
}

export interface CreateGameTeamInput {
  gameId: string;
  teamId: TeamId;
  name: string;
  color?: string | null;
  allowFinished?: boolean;
  createOnly?: boolean;
}

export interface CreateSessionInput {
  leagueId?: string;
  seasonId: string;
  sessionId: string;
  sessionDate: string;
}

export interface CreateGameInput {
  gameId: string;
  joinCode?: string | null;
  createRequestHash?: string | null;
  leagueId: string;
  seasonId: string;
  sessionId: string;
  status?: GameStatus;
  gameStartTs: string;
  thirdLengthMinutes?: ThirdLengthMinutes;
  linkSession?: boolean;
}

export interface CreateSessionGameInput {
  sessionId: string;
  gameId: string;
  gameStartTs: string;
  leagueId: string;
  seasonId: string;
  requireExistingGame?: boolean;
}

export interface CreatePlayerInput {
  playerId: string;
  nickname: string;
  claimedByUserId?: string | null;
}

export interface CreateAndLinkGamePlayerInput extends CreatePlayerInput {
  gameId: string;
  allowFinished?: boolean;
  /** Server-derived key of the quick-create replay record. */
  creationReceiptPk?: string;
}

export interface ListPlayersInput {
  search?: string | null;
  limit?: number;
}

export interface LinkGamePlayerInput {
  gameId: string;
  playerId: string;
  allowFinished?: boolean;
}

export interface JoinGameByCodeInput {
  joinCode: string;
  playerId: string;
  nickname: string;
  claimProof?: PlayerProofCreation;
}

export interface JoinGameByCodeResult {
  linkingUnavailable?: true;
  game: GameRecord;
  player: PlayerRecord;
  link: GamePlayerRecord;
  claimProof?: PlayerProofMetadata;
}

export interface ClaimPlayerInput {
  playerId: string;
  userId: string;
  sessionId?: string;
  proof?: PlayerProofAuthority & { confirmation: string };
}

export interface PlayerProofCreation {
  proofId: string;
  verifier: string;
}

export interface PlayerProofCredential {
  proofId: string;
  secret: string;
}

/** A verifier is accepted only from an already validated server session. */
export type PlayerProofAuthority = PlayerProofCredential | PlayerProofCreation;

export interface PlayerProofMetadata {
  proofId: string;
  expiresAt: string;
}

export interface PlayerProofRecord extends PlayerProofMetadata {
  kind: "registration" | "invitation";
  recipientSubject?: string;
  verifier: string;
  playerId: string;
  scope?: "game" | "league";
  gameId: string | null;
  leagueId: string;
  playerRevision: string;
  identityRootId?: string;
  identityVersion?: number;
  leagueName: string;
  issuerAclUserId: string | null;
  replacesProofId: string | null;
  state: "pending" | "revoked" | "consumed";
  consumedByUserId: string | null;
  committedPlayer: PlayerRecord | null;
}

export interface PlayerProofPreview {
  proofId: string;
  player: Pick<PlayerRecord, "playerId" | "nickname">;
  league: Pick<LeagueRecord, "leagueId" | "name">;
  expiresAt: string;
  alreadyLinked: boolean;
  confirmation: string;
}

export interface GrantLeagueAccessInput {
  leagueId: string;
  userId: string;
  role: LeagueRole;
  grantedByUserId: string;
}

export interface CreateLeagueOrganiserInviteInput {
  leagueId: string;
  email?: string | null;
  createdByUserId: string;
  inviteCode?: string | null;
  kind?: LeagueInviteKind;
}

export interface AcceptLeagueOrganiserInviteInput {
  inviteCode: string;
  userId: string;
  email: string;
}

export interface AcceptLeagueOrganiserInviteResult {
  invite: LeagueInviteRecord;
  access: LeagueAclRecord;
}

export interface AssignRosterInput {
  gameId: string;
  teamId: TeamId;
  playerId: string;
  allowFinished?: boolean;
}

export interface RemoveGamePlayerInput {
  gameId: string;
  playerId: string;
  expectedRegistrationRevision: string;
  userIds: readonly string[];
  idempotencyKey: string;
}

export interface CreateGoalInput {
  clock?: { third: number; version: number };
  gameId: string;
  eventId: string;
  actorUserId: string;
  allowFinished?: boolean;
  scoringTeamId: TeamId | null;
  concedingTeamId: TeamId;
  scorerPlayerId: string;
  assistPlayerIds: string[];
  ownGoal: boolean;
}

export interface CreateGoalResult {
  goal: GoalEventRecord;
  scoreboard: {
    teams: GameTeamRecord[];
  };
  timeline: GoalEventRecord[];
}

export interface UpdateGoalInput {
  gameId: string;
  eventId: string;
  actorUserId: string;
  operationId?: string | null;
  operationRequestHash?: string | null;
  allowFinished?: boolean;
  scoringTeamId?: TeamId | null;
  concedingTeamId?: TeamId;
  scorerPlayerId?: string;
  assistPlayerIds?: string[];
  ownGoal?: boolean;
}

export interface UpdateGoalResult {
  goal: GoalEventRecord;
  previousGoal: GoalEventRecord;
  scoreboard: {
    teams: GameTeamRecord[];
  };
  timeline: GoalEventRecord[];
  audit: GoalAuditRecord;
}

export interface DeleteGoalInput {
  gameId: string;
  eventId: string;
  actorUserId: string;
  operationId?: string | null;
  operationRequestHash?: string | null;
  allowFinished?: boolean;
  action?: Extract<GoalAuditAction, "goal_deleted" | "goal_undo_last">;
  expectedLatestEventId?: string;
}

export interface DeleteGoalResult {
  deletedGoal: GoalEventRecord;
  scoreboard: {
    teams: GameTeamRecord[];
  };
  timeline: GoalEventRecord[];
  audit: GoalAuditRecord;
}

export interface UndoLastGoalInput {
  gameId: string;
  actorUserId: string;
  operationId?: string | null;
  operationRequestHash?: string | null;
  allowFinished?: boolean;
  expectedEventId: string;
}

export interface FinishGameInput {
  gameId: string;
}

export interface ThirdTransitionInput {
  expectedVersion?: number;
  gameId: string;
  third: ThirdNumber;
}

export interface CreateIdempotencyRecordInput {
  scope: string;
  key: string;
  requestHash: string;
  responseStatusCode: number;
  responseBody: string;
}

export interface CompleteIdempotencyRecordInput extends CreateIdempotencyRecordInput {
  expectedResponseStatusCode: number;
  expectedResponseBody: string;
  expectedUpdatedAt?: string;
}

export interface DeleteIdempotencyRecordInput {
  scope: string;
  key: string;
  requestHash: string;
  responseStatusCode: number;
  responseBody: string;
  updatedAt?: string;
}
