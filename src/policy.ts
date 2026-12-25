import type { DecisionCategory, MemberRole } from "./types.ts"

export type PolicyResult = "allow" | "require_manager" | "require_human" | "deny"

export interface ActionContext {
  actorRole: MemberRole | "human"
  action: string
  scopeChange?: boolean
  budgetIncrease?: boolean
  crossProject?: boolean
  irreversible?: boolean
  externalWrite?: boolean
  destructive?: boolean
  bypassPermissions?: boolean
  impersonateHuman?: boolean
  mentionAll?: boolean
  manageMembers?: boolean
  raiseBudget?: boolean
  unknownRisk?: boolean
}

export const HUMAN_ONLY_ACTIONS = new Set([
  "management.setManager",
  "management.setWorker",
  "management.removeMember",
  "management.addMember",
  "runs.addBudget",
  "run.addBudget",
  "runs.start",
  "runs.cancel",
  "decisions.resolve",
])

export const NEVER_FOR_AGENT_ACTIONS = new Set([
  "management.selfPromote",
  "budget.increase",
  "permissions.grant",
  "manager.replace",
  "human.impersonate",
])

export function evaluateAction(ctx: ActionContext): PolicyResult {
  if (NEVER_FOR_AGENT_ACTIONS.has(ctx.action)) return "deny"
  if (ctx.bypassPermissions || ctx.impersonateHuman || ctx.destructive) return "deny"
  if (ctx.crossProject) return "require_human"
  if (ctx.budgetIncrease || ctx.raiseBudget) return "require_human"
  if (ctx.scopeChange) return "require_human"
  if (ctx.externalWrite || ctx.irreversible) return "require_human"
  if (ctx.mentionAll) return ctx.actorRole === "human" ? "allow" : "require_human"
  if (ctx.manageMembers) return ctx.actorRole === "human" ? "allow" : "deny"
  if (ctx.unknownRisk) return "require_human"
  if (HUMAN_ONLY_ACTIONS.has(ctx.action)) return ctx.actorRole === "human" ? "allow" : "deny"
  if (ctx.action.startsWith("task.review") || ctx.action.startsWith("task.reassign")) return "require_manager"
  return "allow"
}

export function categoryRequiresHuman(category: DecisionCategory): boolean {
  switch (category) {
    case "direction":
    case "scope_change":
    case "budget":
    case "permission":
    case "cross_project":
    case "quality_tradeoff":
    case "incident":
    case "player_test":
    case "stage_acceptance":
      return true
    case "plan_review":
    case "conflict":
      return false
  }
}

export const HUMAN_DECIDABLE_CATEGORIES: DecisionCategory[] = [
  "direction",
  "scope_change",
  "budget",
  "permission",
  "plan_review",
  "quality_tradeoff",
  "cross_project",
  "conflict",
  "incident",
  "player_test",
  "stage_acceptance",
]
