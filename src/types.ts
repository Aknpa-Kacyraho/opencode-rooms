export type ID = string
export type RuntimeKind = "opencode" | "codex" | "gemini" | "claude-code" | "custom"
export type RoomMode = "flat" | "managed"
export type MemberRole = "manager" | "worker" | "observer"
export type MessageKind = "post" | "mention" | "reply" | "status" | "artifact" | "system"
export type ExpectsReply = "yes" | "if_useful" | "no"
export type TaskState =
  | "assigned"
  | "running"
  | "blocked"
  | "waiting_decision"
  | "review"
  | "done"
  | "failed"
  | "cancelled"
export type CompletionMode = "passive" | "notify_manager"
export type ReportType =
  | "progress"
  | "checkpoint"
  | "completed"
  | "blocked"
  | "decision_needed"
  | "critical_incident"
export type DecisionCategory =
  | "direction"
  | "scope_change"
  | "budget"
  | "permission"
  | "plan_review"
  | "quality_tradeoff"
  | "cross_project"
  | "conflict"
  | "incident"
  | "player_test"
  | "stage_acceptance"
export type StageState = "planning" | "executing" | "reviewing" | "verifying" | "awaiting_acceptance" | "accepted" | "cancelled"
export type StageVerdict = "pass" | "fail" | "blocked"
export type CriterionResultValue = "pass" | "fail" | "unverified"
export type DecisionState = "pending" | "approved" | "rejected" | "cancelled" | "expired" | "superseded"
export type ResolutionKind = "select_option" | "reject" | "new_instruction" | "continue"
export type RunState = "running" | "paused" | "waiting_decision" | "budget_exhausted" | "review_required" | "completed" | "cancelled"
export type DeliveryState = "queued" | "admitted" | "delivered" | "failed" | "cancelled" | "unknown"

export interface AgentRef {
  runtime: RuntimeKind
  sessionId: ID
  directory?: string
  projectId?: string
  workspaceId?: string
}

export interface Room {
  id: ID
  name: string
  mode: RoomMode
  objective: string
  rootManagerMemberId: ID | null
  hierarchyVersion: number
  policyVersion: number
  maxHierarchyDepth: number
  createdAt: number
  archivedAt: number | null
}

export interface RoomMember {
  id: ID
  roomId: ID
  agent: AgentRef
  name: string
  role: MemberRole
  reportsTo: ID | null
  membershipEpoch: number
  roleEpoch: number
  capabilities: string[]
  joinedAt: number
  leftAt: number | null
}

export interface RoomMessage {
  id: ID
  roomId: ID
  senderKind: "human" | "member" | "system"
  senderMemberId: ID | null
  kind: MessageKind
  text: string
  targets: ID[]
  expectsReply: ExpectsReply
  chainId: ID | null
  parentMessageId: ID | null
  depth: number
  artifactRefs: ID[]
  createdAt: number
}

export interface Artifact {
  id: ID
  roomId: ID
  publisherMemberId: ID
  name: string
  mimeType: string
  sizeBytes: number
  sha256: string
  description: string
  version: number
  createdAt: number
}

export interface WorkRun {
  id: ID
  roomId: ID
  stageId: ID | null
  objective: string
  state: RunState
  maxAutoWakes: number
  usedWakes: number
  reservedWakes: number
  maxChainDepth: number
  maxChainWakes: number
  maxConcurrentWakes: number
  maxPendingPerSession: number
  createdAt: number
  updatedAt: number
}

export interface WorkOrder {
  id: ID
  roomId: ID
  runId: ID
  stageId: ID | null
  iteration: number | null
  assignedByMemberId: ID
  assignedToMemberId: ID
  objective: string
  acceptanceCriteria: string[]
  allowedScope: string[]
  forbiddenActions: string[]
  state: TaskState
  completionMode: CompletionMode
  reviewRound: number
  attemptCount: number
  chainId: ID
  createdAt: number
  updatedAt: number
}

export interface WorkReport {
  id: ID
  roomId: ID
  taskId: ID
  workerMemberId: ID
  managerMemberId: ID | null
  type: ReportType
  text: string
  createdAt: number
}

export interface DecisionOption {
  id: string
  label: string
  description: string
  benefits?: string[]
  drawbacks?: string[]
  recommended?: boolean
  proposedActions?: string[]
}

export interface PlayerTestLaunch {
  kind: "url" | "command" | "file"
  value: string
  cwd?: string
}

export interface PlayerTestPayload {
  objective?: string
  preparation?: string[]
  steps: string[]
  expected?: string[]
  launch?: PlayerTestLaunch
}

export interface AcceptanceCriterion {
  id: string
  description: string
  required: boolean
}

export interface CriterionResult {
  criterionId: string
  result: CriterionResultValue
  evidenceRefs: string[]
  explanation: string
}

export interface Stage {
  id: ID
  roomId: ID
  goal: string
  state: StageState
  criteria: AcceptanceCriterion[]
  iteration: number
  maxIterations: number
  revision: number
  autoPaused: boolean
  noProgressCount: number
  lastRelayFingerprint: string | null
  createdAt: number
  updatedAt: number
  acceptedAt: number | null
}

export interface StageCheck {
  id: ID
  roomId: ID
  stageId: ID
  stageRevision: number
  iteration: number
  managerMemberId: ID
  verdict: StageVerdict
  criteriaResults: CriterionResult[]
  integrationSummary: string
  testedRevision: string | null
  artifactRefs: string[]
  remainingIssues: string[]
  createdAt: number
}

export interface DecisionRequest {
  test?: PlayerTestPayload | null
  id: ID
  roomId: ID
  runId: ID
  stageId: ID | null
  stageRevision: number | null
  sourceMemberId: ID
  submittedByManagerId: ID
  taskIds: ID[]
  category: DecisionCategory
  title: string
  summary: string
  reasonForEscalation: string
  impactIfDeferred: string
  options: DecisionOption[]
  recommendedOptionId: string | null
  blockingScope: "none" | "task" | "dependency_group" | "room"
  state: DecisionState
  revision: number
  createdAt: number
  resolvedAt: number | null
}

export interface DecisionResolution {
  id: ID
  requestId: ID
  requestRevision: number
  kind: ResolutionKind
  selectedOptionId: string | null
  instruction: string | null
  resolvedBy: string
  idempotencyKey: string
  createdAt: number
}

export interface Delivery {
  id: ID
  roomId: ID
  messageId: ID | null
  memberId: ID
  targetSessionId: string
  reason: string
  state: DeliveryState
  externalMessageId: string | null
  chainId: ID | null
  createdAt: number
  updatedAt: number
}

export interface RoomPolicy {
  maxWorkers: number
  maxAutoWakes: number
  reservedWakes: number
  maxChainDepth: number
  maxChainWakes: number
  maxConcurrentWakes: number
  maxPendingPerSession: number
  maxReviewRounds: number
  maxActiveTasksPerWorker: number
}

export const DEFAULT_POLICY: RoomPolicy = {
  maxWorkers: 5,
  maxAutoWakes: 30,
  reservedWakes: 1,
  maxChainDepth: 3,
  maxChainWakes: 6,
  maxConcurrentWakes: 12,
  maxPendingPerSession: 12,
  maxReviewRounds: 2,
  maxActiveTasksPerWorker: 1,
}

export interface WakeRequest {
  roomId: ID
  member: RoomMember
  message: RoomMessage
  reason: string
  text: string
}
