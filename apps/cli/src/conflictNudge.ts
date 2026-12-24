import { confirm, isCancel } from '@clack/prompts'
import type { SyncDeferReason } from '@quimbyhq/agent'
import { hasAgentSession, nudgeAgentSession } from '@quimbyhq/session'
import {
  remoteTrackingRef,
  renderApplyBaseRequest,
  renderResolveConflictRequest,
} from '@quimbyhq/template'
import type { AgentState } from '@quimbyhq/types'
import { logger } from '@quimbyhq/utils'

import { consolaReporter } from './reporter'

export interface ConflictNudgeOptions {
  agent: Readonly<AgentState>
  displayName: string
  /** The ref the agent must rebase onto — what the courier message names. */
  syncRef: string
  /**
   * What to do with no TTY to ask. `print` (sync's rule) only shows the command: a conflicted
   * agent should not be woken behind the user's back, mirroring `assign`'s refusal to nudge onto a
   * broken baseline. `nudge` (merge's rule) fires it, since `merge` has always auto-nudged and a
   * script that merges expects the agent to be told.
   */
  whenNonInteractive: 'nudge' | 'print'
  /**
   * Already decided by the caller (`sync --nudge` / `--no-nudge`, or a sweep's quiet default): skip
   * the prompt and do this, TTY or not. Unset means ask when there is a terminal to ask on.
   */
  decided?: 'nudge' | 'print'
}

/**
 * Offer to wake a conflicted agent with the "rebase and resolve" courier request, so a failed sync
 * or merge ends with the agent actually told what to do rather than the user guessing.
 *
 * The nudge is **forced**: this is the direct product of a command the user just ran, and the whole
 * point is to hand over resolution instructions — the §7 focus hold exists to protect keystrokes
 * from *background* couriers, not to swallow the answer to a question you just asked. Before the
 * hold became focus-aware this was exactly the message that vanished into "Held nudge for …".
 *
 * A stopped agent has no session to type into, so it reports how to start one instead.
 */
export async function offerConflictNudge(opts: Readonly<ConflictNudgeOptions>): Promise<boolean> {
  const { agent, displayName, syncRef } = opts
  return offerNudge({
    agent,
    displayName,
    question: `Nudge "${displayName}" to rebase onto ${remoteTrackingRef(syncRef)} and resolve?`,
    courier: renderResolveConflictRequest(syncRef),
    fallback: conflictNudgeCommand(displayName, syncRef),
    notRunning:
      `"${displayName}" isn't running — start it with \`quimby start ${displayName}\`, ` +
      `then have it rebase onto ${remoteTrackingRef(syncRef)}.`,
    whenNonInteractive: opts.whenNonInteractive,
    decided: opts.decided,
  })
}

/**
 * Offer to wake an agent whose base was DELIVERED but not applied — the deferral case, where the
 * agent has commits or a dirty tree and quimby deliberately left its history alone.
 *
 * This exists because the deliver-vs-apply split made the conflict offer unreachable for the common
 * case: a routine sync no longer attempts the rebase, so it can no longer fail, so the "rebase and
 * resolve" prompt never appears. Without this, `quimby sync <agent>` on a busy agent ends with the
 * base delivered and nothing able to tell the agent to take it — it finds out on its next `agent.sh`
 * invocation, which for an idle agent may be a long time and for a stopped one is never.
 *
 * Same contract as the conflict offer, for the same reason: it is the direct product of a command
 * the user just ran, so it is forced past the focus hold, and `sync` only ever PRINTS when there is
 * no TTY — waking an agent is the user's call.
 */
export async function offerApplyBaseNudge(
  opts: Readonly<Omit<ConflictNudgeOptions, 'syncRef'> & { deferred?: SyncDeferReason }>,
): Promise<boolean> {
  const { agent, displayName } = opts
  return offerNudge({
    agent,
    displayName,
    question: `Nudge "${displayName}" to apply the delivered base${deferralNote(opts.deferred, displayName)}?`,
    courier: renderApplyBaseRequest(),
    fallback: applyBaseNudgeCommand(displayName),
    notRunning:
      `"${displayName}" isn't running — it applies the base itself on its next run ` +
      `(\`./agent.sh rebase\`), or \`quimby sync ${displayName} -f\` forces it, discarding its work.`,
    whenNonInteractive: opts.whenNonInteractive,
    decided: opts.decided,
  })
}

/**
 * Why the base was left unapplied, in the offer itself.
 *
 * This used to print `(N commit(s) behind)` from the sync outcome's `commitsReplayed` — which is
 * the agent's OWN commits since its seed, the thing that TRIGGERED the deferral, not a measure of
 * how far behind the base it is. Two different quantities pointing opposite directions, and the
 * dirty-tree deferral (where that count is zero) rendered as `(0 commit(s) behind)`: a number that
 * was neither true nor the reason, attached to a prompt asking you to fix it.
 *
 * The dirty case earns its extra clause, because the obvious action does not work there:
 * `./agent.sh rebase` refuses on a dirty tree by design, so a nudge alone can only tell the agent
 * to commit first. `--apply` is the host-side way through.
 */
function deferralNote(deferred: SyncDeferReason | undefined, displayName: string): string {
  if (deferred === 'dirty') {
    return (
      ` (its tree is dirty, so \`./agent.sh rebase\` will refuse until it commits — ` +
      `\`quimby sync ${displayName} --apply\` applies it from here instead)`
    )
  }
  if (deferred === 'commits') return ' (it has commits of its own to replay)'
  if (deferred === 'diverged') {
    // Nothing the agent can do from its own tree: the target is not a descendant of where it sits,
    // so neither the nudge's `./agent.sh rebase` nor `--apply` has anything to replay onto.
    return (
      ` (its base has diverged, so there is nothing for it to replay — ` +
      `\`quimby sync ${displayName} --current -f\` retargets and resets it)`
    )
  }
  return ''
}

/**
 * The sweep counterpart: ONE offer covering every agent a multi-agent sync deferred.
 *
 * `sync --all` used to report the deferred count and point at `quimby sync <agent>`, on the
 * reasoning that a prompt per agent would be unbearable on a busy fleet. That reasoning is right
 * and the conclusion was wrong: it left the sweep unable to do the one thing that makes the
 * per-agent command work. Running `quimby sync --all` and then `quimby sync foreman` produces the
 * SAME deferral twice — the second only looks like it succeeded because it offers this nudge. So
 * the sweep reads as broken and the single sync as the fix, when the difference is entirely the
 * prompt.
 *
 * One prompt for the whole set keeps the original concern satisfied: a fleet of ten deferred agents
 * asks once, not ten times, and the names are listed so it is clear what is being woken.
 */
export async function offerApplyBaseNudgeAll(
  opts: Readonly<{
    agents: ReadonlyArray<{
      agent: Readonly<AgentState>
      displayName: string
      deferred?: SyncDeferReason
    }>
    whenNonInteractive: 'nudge' | 'print'
    /** As on {@link ConflictNudgeOptions.decided}. */
    decided?: 'nudge' | 'print'
  }>,
): Promise<number> {
  // Only agents with a live session can be typed into. A stopped one applies the base on its next
  // run, so it is reported rather than counted as something the prompt could act on.
  const live: {
    agent: Readonly<AgentState>
    displayName: string
    deferred?: SyncDeferReason
  }[] = []
  const stopped: string[] = []
  for (const entry of opts.agents) {
    if (await hasAgentSession(entry.agent)) live.push(entry)
    else stopped.push(entry.displayName)
  }
  if (stopped.length > 0) {
    logger.info(
      `${stopped.join(', ')} — not running; each applies the base itself on its next run ` +
        '(`./agent.sh rebase`).',
    )
  }
  if (live.length === 0) return 0

  const names = live.map((e) => e.displayName).join(', ')
  // `--nudge` re-runs the sync (a no-op for an agent already holding the base) and wakes them —
  // one command, rather than one per agent.
  const fallback = `To wake them to apply it: quimby sync ${live.map((e) => e.displayName).join(' ')} --nudge`
  const interactive = Boolean(process.stdout.isTTY && process.stdin.isTTY)
  const decision = opts.decided ?? (interactive ? undefined : opts.whenNonInteractive)
  if (decision === 'print') {
    logger.info(fallback)
    return 0
  }
  if (decision === undefined) {
    const answer = await confirm({
      message: `Nudge ${live.length} agent(s) to apply the delivered base? (${names})`,
      initialValue: true,
    })
    if (isCancel(answer) || !answer) {
      logger.info(fallback)
      return 0
    }
  }

  for (const entry of live) {
    await nudgeAgentSession({
      agent: entry.agent,
      displayName: entry.displayName,
      courier: renderApplyBaseRequest(),
      force: true,
      reporter: consolaReporter,
    })
  }
  return live.length
}

/** The ready-to-paste equivalent for the deferral case. */
export function applyBaseNudgeCommand(displayName: string): string {
  return `To wake it to apply it: quimby sync ${displayName} --nudge`
}

async function offerNudge(opts: {
  agent: Readonly<AgentState>
  displayName: string
  question: string
  courier: string
  fallback: string
  notRunning: string
  whenNonInteractive: 'nudge' | 'print'
  decided?: 'nudge' | 'print'
}): Promise<boolean> {
  if (!(await hasAgentSession(opts.agent))) {
    logger.info(opts.notRunning)
    return false
  }

  const interactive = Boolean(process.stdout.isTTY && process.stdin.isTTY)
  const decision = opts.decided ?? (interactive ? undefined : opts.whenNonInteractive)
  if (decision === 'print') {
    logger.info(opts.fallback)
    return false
  }
  if (decision === undefined) {
    const answer = await confirm({ message: opts.question, initialValue: true })
    if (isCancel(answer) || !answer) {
      logger.info(opts.fallback)
      return false
    }
  }

  await nudgeAgentSession({
    agent: opts.agent,
    displayName: opts.displayName,
    courier: opts.courier,
    force: true,
    reporter: consolaReporter,
  })
  return true
}

/** The ready-to-paste equivalent, shown whenever the offer is declined or cannot be made. */
export function conflictNudgeCommand(displayName: string, syncRef: string): string {
  return `To ask it yourself: quimby nudge ${displayName} -m "${renderResolveConflictRequest(syncRef)}"`
}
