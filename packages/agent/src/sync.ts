import { appendFile, readdir, readFile, rm, stat } from 'node:fs/promises'

import { QuimbyError } from '@quimbyhq/errors'
import * as git from '@quimbyhq/git'
import {
  getAgentDir,
  getAgentHandoffInOpenedLedgerPath,
  getAgentHandoffInProcessedDir,
  getAgentHandoffInProcessedLedgerPath,
  getAgentHandoffOutSentDir,
  getAgentRepoDir,
  getAgentSyncLockDir,
  getProjectPushLockDir,
  QUIMBY_DIRNAME,
  remoteAgentDir,
  remoteAgentHandoffInOpenedLedgerPath,
  remoteAgentHandoffInProcessedDir,
  remoteAgentHandoffInProcessedLedgerPath,
  remoteAgentHandoffOutSentDir,
  remoteAgentRepoDir,
  remoteProjectRoot,
} from '@quimbyhq/paths'
import type { Reporter } from '@quimbyhq/reporter'
import { silentReporter } from '@quimbyhq/reporter'
import type { SSHTransport } from '@quimbyhq/transport'
import { getSSHTransport } from '@quimbyhq/transport'
import type { AgentCoordinationEdges, AgentState, QuimbyState } from '@quimbyhq/types'
import { isSSH } from '@quimbyhq/types'
import { withDirLock } from '@quimbyhq/utils'
import {
  getMailboxRetentionMs,
  loadQuimbyConfig,
  loadState,
  resolveAgentInstructions,
  resolveConfiguredAgentEdges,
  resolveConfiguredAgentRole,
  saveState,
} from '@quimbyhq/workspace'
import { join } from 'pathe'

import {
  resolveAgentGraph,
  writeAgentInstructions,
  writeRemoteAgentInstructions,
} from './lifecycle'
import type { RepoSyncOps, SyncDeferReason } from './syncAlgorithm'
import { runSyncAlgorithm } from './syncAlgorithm'

export async function getAgentPendingWork(
  repoRoot: string,
  stateId: string,
  agent: Readonly<AgentState>,
): Promise<{ commits: number; dirty: boolean } | null> {
  try {
    if (isSSH(agent.location)) {
      const transport = getSSHTransport(agent.location)
      const rRepoDir = remoteAgentRepoDir(stateId, agent.id, agent.location.base)
      const [countOut, statusOut] = await Promise.all([
        transport.exec(`git rev-list --count quimby/seed..HEAD`, { cwd: rRepoDir }),
        transport.exec(`git status --porcelain`, { cwd: rRepoDir }),
      ])
      return {
        commits: parseInt(countOut.trim(), 10) || 0,
        dirty: statusOut.trim().length > 0,
      }
    }

    const repoDir = getAgentRepoDir(repoRoot, agent.id)
    const [commits, clean] = await Promise.all([
      git.countCommits(repoDir, 'quimby/seed..HEAD'),
      git.isClean(repoDir),
    ])
    return { commits, dirty: !clean }
  } catch {
    return null
  }
}

export async function getAgentSyncStatus(
  repoRoot: string,
  agent: Readonly<AgentState>,
  fallback: string,
): Promise<{ behind: number; syncRef: string; targetCommit: string }> {
  const syncRef = agent.syncRef ?? fallback
  const targetCommit = await resolveSyncTarget(repoRoot, agent, fallback)
  if (!agent.seedCommit || agent.seedCommit === targetCommit) {
    return { behind: 0, syncRef, targetCommit }
  }
  const behind = await git.countCommits(repoRoot, `${agent.seedCommit}..${targetCommit}`)
  return { behind, syncRef, targetCommit }
}

/** The cheap merge-state signal: how much unmerged work sits on an agent's seed. */
export interface AgentWorkSummary {
  /** Changed files vs `quimby/seed` (committed + uncommitted + untracked). */
  files: number
  insertions: number
  deletions: number
  /** Commits on the agent's branch since its seed (`quimby/seed..HEAD`). */
  commits: number
}

/**
 * Compute an agent's {@link AgentWorkSummary} — changed files, ±lines, and commit count of
 * its working tree against `quimby/seed`. `files === 0 && commits === 0` means "synced"
 * (nothing unmerged). Shares the working-tree capture with `diff`/handoff so the numbers
 * match what an apply would carry. Returns null when the repo can't be read (agent never
 * provisioned, or an unreachable SSH host).
 */
export async function getAgentWorkSummary(
  repoRoot: string,
  stateId: string,
  agent: Readonly<AgentState>,
): Promise<AgentWorkSummary | null> {
  try {
    if (isSSH(agent.location)) {
      const transport = getSSHTransport(agent.location)
      const rRepoDir = remoteAgentRepoDir(stateId, agent.id, agent.location.base)
      const [numstatOut, othersOut, countOut] = await Promise.all([
        transport.exec(`git diff --numstat quimby/seed`, { cwd: rRepoDir }),
        // Counted on the host, not listed back: an agent with a large non-ignored build tree has
        // hundreds of thousands of untracked paths, and shipping that list to the poller for every
        // agent at once (every agent is "changed" on server start) exhausted `quimby serve`'s heap.
        transport.exec(`git ls-files --others --exclude-standard | wc -l`, { cwd: rRepoDir }),
        transport.exec(`git rev-list --count quimby/seed..HEAD`, { cwd: rRepoDir }),
      ])
      const tracked = parseNumstat(numstatOut)
      const untracked = parseInt(othersOut.trim(), 10) || 0
      return {
        files: tracked.files + untracked,
        insertions: tracked.insertions,
        deletions: tracked.deletions,
        commits: parseInt(countOut.trim(), 10) || 0,
      }
    }

    const repoDir = getAgentRepoDir(repoRoot, agent.id)
    const [stat, commits] = await Promise.all([
      git.diffWorkingTreeNumstat(repoDir, 'quimby/seed', { exclude: [QUIMBY_DIRNAME] }),
      git.countCommits(repoDir, 'quimby/seed..HEAD'),
    ])
    return { files: stat.files, insertions: stat.insertions, deletions: stat.deletions, commits }
  } catch {
    return null
  }
}

/**
 * The agent's commit subjects since its seed (`quimby/seed..HEAD`), newest first — the one-line
 * `<sha> <subject>` log that `diff` and `merge --preview` show above the diff. Empty when there are
 * none (uncommitted-only work) or the repo can't be read (unprovisioned / unreachable SSH host).
 */
export async function getAgentCommitSubjects(
  repoRoot: string,
  stateId: string,
  agent: Readonly<AgentState>,
): Promise<string[]> {
  try {
    if (isSSH(agent.location)) {
      const transport = getSSHTransport(agent.location)
      const rRepoDir = remoteAgentRepoDir(stateId, agent.id, agent.location.base)
      const out = await transport.exec(`git log quimby/seed..HEAD --format=%h %s`, {
        cwd: rRepoDir,
      })
      return out.split('\n').filter(Boolean)
    }
    const repoDir = getAgentRepoDir(repoRoot, agent.id)
    return (await git.log(repoDir, 'quimby/seed..HEAD', '%h %s')).split('\n').filter(Boolean)
  } catch {
    return []
  }
}

/**
 * Sync an agent onto its base as a pre-packaging step (a `--rebase` before handoff,
 * dispatch, or merge), narrating the outcome. Thin wrapper over {@link syncAgent} that
 * exists so callers in other packages get the friendly progress + result without
 * re-implementing the log lines; supplied as the `beforeStage` callback by the CLI.
 */
export async function rebaseAgentOntoBase(
  repoRoot: string,
  name: string,
  reporter: Reporter = silentReporter,
): Promise<{ newSeed: string; rebased: boolean; commitsReplayed: number }> {
  reporter.start(`Syncing "${name}" onto its base`)
  // `apply: true` — this is the one sync a routine one is not: the user is present, invoked it
  // deliberately, and is harvesting this agent's work right now, so rebasing it onto the target
  // (rather than deferring) is what keeps base-drift conflicts on the agent instead of in their
  // repo. A routine `quimby sync` / `assign` sync delivers and defers.
  const result = await syncAgent(repoRoot, name, { apply: true, reporter })
  if (result.rebased) {
    reporter.success(
      `Rebased ${result.commitsReplayed} commit(s) onto ${result.newSeed.slice(0, 8)}`,
    )
  } else if (!result.applied) {
    // Even in apply mode the advance can be declined — git refuses a fast-forward that would
    // overwrite the working tree, which is how a concurrent edit is protected. Reporting that as
    // "already based on host HEAD" would be a plain lie, and the caller (`merge`) would carry on
    // believing the base moved when it did not.
    reporter.warn(
      result.deferred === 'diverged'
        ? `"${name}" could not fast-forward onto ${result.baseCommit.slice(0, 8)} — its base has ` +
            `diverged. Merging from its current seed; "quimby sync ${name} --current -f" retargets it.`
        : `"${name}" was not advanced — it has uncommitted work, so the base was delivered ` +
            `(${result.baseCommit.slice(0, 8)}) and left for it to apply. Merging from its current seed.`,
    )
  } else {
    reporter.info(`Already based on host HEAD (${result.newSeed.slice(0, 8)})`)
  }
  return result
}

/**
 * Sync one agent, holding an exclusive cross-process lock on it for the whole operation.
 *
 * Two quimby processes routinely drive the same agent clone: `quimby serve`'s base watcher runs
 * this exact sweep whenever the host tip moves, and that is the moment a user is most likely to
 * type `quimby sync` themselves. Both then run git in one repo, and git's ref updates are
 * compare-and-swap — so the loser dies with `cannot lock ref 'refs/tags/quimby/seed': is at <new>
 * but expected <old>` and the agent is recorded as `skipped`, having in fact been synced perfectly
 * well by the winner. The lock is keyed by agent NAME, which is unique within a workspace and is
 * what the parcel lock beside it already keys on.
 *
 * It WAITS rather than yielding, unlike {@link withParcelLock}. That lock's reason for yielding is
 * specific to parcels — waiting would hand the loser a draft the winner had already drained — and
 * has no counterpart here: the algorithm re-reads the agent's own seed and HEAD as ground truth, so
 * a sync that waits its turn correctly reports `reconciled` instead of redoing anything. Yielding
 * would instead leave a command the user explicitly typed having silently done nothing.
 */
export async function syncAgent(
  repoRoot: string,
  name: string,
  opts?: Parameters<typeof syncAgentUnlocked>[2],
): Promise<Awaited<ReturnType<typeof syncAgentUnlocked>>> {
  const waitMs = opts?.lockWaitMs ?? LOCK_WAIT_MS
  const held = await withDirLock(
    getAgentSyncLockDir(repoRoot, sanitizeLockKey(name)),
    () => syncAgentUnlocked(repoRoot, name, opts),
    { waitMs },
  )
  if (held === null) {
    throw new QuimbyError(
      `Agent "${name}" is being synced by another quimby process (a running "quimby serve" ` +
        `delivers the base whenever the host tip moves) and it did not finish within ` +
        `${Math.round(waitMs / 1000)}s. Nothing was changed — re-run once it settles.`,
    )
  }
  return held
}

async function syncAgentUnlocked(
  repoRoot: string,
  name: string,
  opts?: {
    force?: boolean
    base?: string
    apply?: boolean
    /**
     * A per-run memo of remote project roots already rsynced, so a sweep over several agents does
     * not re-push the identical tree once per agent.
     *
     * The remote project root is keyed by PROJECT, not by agent, so every SSH agent sharing a host
     * resolves to the same destination — an 8-agent fleet was rsyncing the whole project 8 times
     * per `sync --all`, each with `--delete` and its own `git ls-files --ignored` scan. That is 8x
     * the wall time and 8x the exposure to a transient ssh/rsync failure, which is the mechanical
     * reason `--all` can fail where syncing the same agent alone succeeds.
     *
     * Entries are `<destination>\0<hostHead>`: memoizing the destination ALONE is only sound while
     * the host tip holds still, and it does not have to — see the keying note at the call site.
     *
     * Omitted (a single-agent sync) means always push, so one-agent behaviour is unchanged.
     */
    syncedProjects?: Set<string>
    /**
     * How long to wait for another quimby process to finish with this agent before giving up.
     * Defaults to {@link LOCK_WAIT_MS}; a caller that must not block passes something shorter.
     */
    lockWaitMs?: number
    /**
     * Where a best-effort step narrates a failure it will not throw for (the scaffold refresh).
     * Silent by default so existing callers are unchanged; `syncAgents` passes the command's.
     */
    reporter?: Reporter
  },
): Promise<{
  newSeed: string
  rebased: boolean
  commitsReplayed: number
  baseCommit: string
  /** False when the base was delivered but the agent was left to apply it (see `deferred`). */
  applied: boolean
  /** True when the agent had already applied this base itself and only host state moved. */
  reconciled?: boolean
  deferred?: SyncDeferReason
  /** Whether the sync brought the agent's coordination edges back in line with current config. */
  edgesUpdated: boolean
}> {
  const reporter = opts?.reporter ?? silentReporter
  const state = await loadState(repoRoot)

  if (!Object.hasOwn(state.agents, name)) {
    throw new QuimbyError(`Agent "${name}" not found`)
  }

  // --base retargets the agent's recorded sync ref (persisted), then syncs onto it.
  if (opts?.base) {
    state.agents[name].syncRef = opts.base
    await saveState(repoRoot, state)
  }

  const agent = state.agents[name]
  const hostHead = await resolveSyncTarget(repoRoot, agent, state.sourceRef)

  let ops: RepoSyncOps
  if (isSSH(agent.location)) {
    const transport = getSSHTransport(agent.location)
    // Push the latest project to the remote before advancing the agent onto it — once per
    // destination, not once per agent (see `syncedProjects`). Keyed by host too, since the same
    // project root path on two different boxes is two different destinations.
    const projectRoot = remoteProjectRoot(state.id, agent.location.base)
    const destination = `${agent.location.alias ?? agent.location.host ?? ''}:${projectRoot}`
    // Keyed by destination AND target commit, not destination alone. `hostHead` is resolved from
    // the host repo once per agent, so a tip that moves mid-sweep — you commit, a `merge` lands, or
    // the server's `integrate:` lands one — leaves every later agent asking for a commit the one
    // memoized push never carried. Its `git fetch origin` cannot see it, the fast-forward is
    // refused, and the agent falls out as `diverged` with its seed unadvanced, which reads as
    // "--all left it behind but syncing it alone fixed it" (a lone sync passes no memo, so it
    // always pushes). A fleet on one unmoving tip still pushes exactly once.
    const pushed = `${destination}\u0000${hostHead}`
    if (!opts?.syncedProjects?.has(pushed)) {
      // The memo is per-process; the destination is shared by every agent on the host AND by any
      // other quimby process. Two concurrent `rsync --delete` runs into one project root is the
      // worst of the overlaps available here, since it is the `origin` every agent clone fetches
      // from. Locked by destination, always inside the agent lock and never the other way round,
      // so the two can't deadlock.
      await withDirLock(
        getProjectPushLockDir(repoRoot, sanitizeLockKey(destination)),
        () => transport.syncProjectTo(repoRoot, projectRoot),
        { waitMs: LOCK_WAIT_MS },
      )
      opts?.syncedProjects?.add(pushed)
    }
    ops = remoteSyncOps(
      transport,
      remoteAgentRepoDir(state.id, agent.id, agent.location.base),
      hostHead,
    )
  } else {
    ops = localSyncOps(getAgentRepoDir(repoRoot, agent.id), hostHead)
  }

  let result
  try {
    result = await runSyncAlgorithm(ops, {
      hostHead,
      seedCommit: agent.seedCommit,
      force: opts?.force,
      apply: opts?.apply,
      name,
    })
  } catch (err) {
    // Reconcile config onto the agent even though the advance failed. The scaffold refresh is not
    // downstream of moving the base — it only ever depended on the algorithm having run because it
    // was written after it. An agent whose sync fails is precisely the one most likely to be stale
    // (a wedged repo is skipped by `--all` and simply never revisited), so freezing its roster and
    // docs because the base could not move compounds one problem with a second, invisible one.
    // This mirrors the rule the base delivery already follows: deliver, THEN report the error.
    await reconcileAgentFromConfig(repoRoot, state, name, reporter, undefined, opts?.base)
    throw err
  }

  const reconciled = await reconcileAgentFromConfig(
    repoRoot,
    state,
    name,
    reporter,
    result.newSeed,
    opts?.base,
  )

  // GC the delivery/processing caches now that the agent has advanced — folded into sync per
  // the courier-not-post-office model. Best-effort: a prune failure never fails the sync.
  const retainMs = getMailboxRetentionMs(await loadQuimbyConfig(repoRoot).catch(() => undefined))
  await pruneAgentMailboxCaches(repoRoot, agent, state.id, retainMs).catch(() => {})

  return { ...result, edgesUpdated: reconciled }
}

/**
 * Re-resolve what config declares about an agent onto its state, then re-render its Quimby-tier
 * scaffold. Returns whether anything config-declared actually changed.
 *
 * Run on BOTH the success and failure paths of the sync algorithm, because neither half depends on
 * the base having moved: the edges/role are a config-to-state reconciliation, and the scaffold is
 * how a quimby upgrade — and, critically, a roster that gained an agent since this one was last
 * rendered — reaches an in-flight agent without a rebuild or a session kill.
 *
 * The scaffold write stays best-effort (it must never fail a sync) but is no longer SILENT. A bare
 * swallow here meant a failed refresh left `sync` printing its success line regardless, so "sync
 * said it worked" was not evidence the agent's `agent.sh` had been rewritten — which is exactly the
 * position someone is in when a stale roster refuses a recipient that `peers` lists.
 */
async function reconcileAgentFromConfig(
  repoRoot: string,
  state: QuimbyState,
  name: string,
  reporter: Reporter,
  seedCommit?: string,
  syncRef?: string,
): Promise<boolean> {
  // The `directs` graph is otherwise snapshotted at creation, so editing it in `quimby.yaml` would
  // only reach an agent through a rebuild; refreshing it here makes `sync` the non-destructive path
  // for a graph edit. Best-effort: unreadable config never fails a sync.
  const edges = await resolveConfiguredEdgesFor(repoRoot, state.agents[name])
  // `role` drifts the same way and is worse when it does: a stale role drops the agent out of its
  // `@role` layout slot and resolves its launch config through the wrong profile — both silently.
  const configuredRole = await resolveConfiguredRoleFor(repoRoot, name)

  // Re-read state HERE rather than writing back the copy `syncAgent` loaded, because between that
  // load and this line sit every SSH round trip the sync just made — seconds, for a remote agent.
  // `saveState` rewrites the WHOLE file, so a concurrent writer in that window (the server's base
  // watcher runs this same sweep, and nothing locks state.yaml) had its advances for OTHER agents
  // silently reverted: `quimby list` then showed a fleet behind that had just been synced, and
  // syncing one agent alone — a short enough window to win the race — appeared to fix it.
  const fresh = await loadState(repoRoot)
  // Removed mid-sync. Writing it back would resurrect it, so leave state alone and report no change.
  if (!Object.hasOwn(fresh.agents, name)) return false
  const agent = fresh.agents[name]
  // Re-applied under the fresh read for the same reason the seed is: `--base` wrote the retarget
  // before the sync's SSH work, so a concurrent whole-file write during it would drop the retarget
  // the user just asked for while the agent stayed synced onto the new ref.
  if (syncRef) agent.syncRef = syncRef
  if (seedCommit) agent.seedCommit = seedCommit
  const edgesUpdated = applyAgentCoordinationEdges(agent, edges)
  const roleUpdated = Boolean(configuredRole) && agent.role !== configuredRole
  if (roleUpdated) agent.role = configuredRole
  await saveState(repoRoot, fresh)

  try {
    // Rendered from the FRESH roster too, so a peer added during this sync is in the scaffold the
    // agent gets rather than being refused as "not an agent" until the next one.
    await refreshAgentScaffold(repoRoot, fresh.id, agent, {
      ...resolveAgentGraph(fresh, name),
      instructions: await resolveInstructionsFor(repoRoot, agent),
    })
  } catch (err) {
    reporter.warn(
      `${name}: could not refresh its scaffold (agent.sh / instructions) — ` +
        `${err instanceof Error ? err.message : err}. Its peer roster and docs stay as they were, ` +
        `so a recently-added agent may be refused as "not an agent" until this succeeds.`,
    )
  }
  return edgesUpdated || roleUpdated
}

/**
 * Apply the coordination edges config declares onto an agent's state, returning whether anything
 * changed. `null` edges mean config says nothing about this agent, so its stored edges are left
 * alone; a declared-but-omitted edge is CLEARED, so removing a line from `quimby.yaml` actually
 * revokes the authority rather than only ever adding to it.
 */
export function applyAgentCoordinationEdges(
  agent: AgentState,
  edges: Readonly<AgentCoordinationEdges> | null,
): boolean {
  if (!edges) return false
  let changed = false

  const directs = edges.directs?.length ? [...edges.directs] : undefined
  if ((agent.directs ?? []).join('\u0000') !== (directs ?? []).join('\u0000')) {
    if (directs) agent.directs = directs
    else delete agent.directs
    changed = true
  }

  // `escalatesTo` may be a bare string or an allow-list, so compare by normalized value rather
  // than identity — an array would otherwise always read as changed.
  if (escalationKey(agent.escalatesTo) !== escalationKey(edges.escalatesTo)) {
    if (edges.escalatesTo) agent.escalatesTo = edges.escalatesTo
    else delete agent.escalatesTo
    changed = true
  }

  if (agent.nudge !== edges.nudge) {
    if (edges.nudge) agent.nudge = edges.nudge
    else delete agent.nudge
    changed = true
  }

  if (agent.whenFocused !== edges.whenFocused) {
    if (edges.whenFocused) agent.whenFocused = edges.whenFocused
    else delete agent.whenFocused
    changed = true
  }

  return changed
}

/**
 * Prune an agent's mailbox caches — the `handoff/out/sent/` delivery ledger and the
 * `handoff/in/processed/` archive. These are caches bounded by agent lifetime, not the hot path,
 * so GC is folded into `sync` (and covered by `rebuild`'s full mailbox wipe). Active queued/
 * received parcels, `assignment.md`, and `status.md` are left untouched — this only sweeps the
 * archives.
 *
 * A processed parcel the agent never ENGAGED with is exempt. "Processed" covers two different
 * things once bulk-close exists: a parcel read and finished with (genuine cache), and one closed
 * without ever being opened (unread work that only looks archived). Sweeping the second destroys
 * the parcel — note, diff and all — and the agent has no way to notice, because the reminder sweep
 * watches only `in/received`. The agent's `.opened` ledger is what distinguishes them.
 *
 * A processed parcel is also kept until it has been done for `retainMs` (the `mailboxRetention`
 * config, measured from the parcel dir's mtime, which `agent.sh inbox done` touches). Sync runs
 * whenever the base moves, so without the window a parcel vanished minutes after being closed and
 * agents left parcels open to keep them. `0` sweeps everything engaged; an agent that wants one gone
 * at once deletes it itself with `inbox done --delete`.
 */
export async function pruneAgentMailboxCaches(
  repoRoot: string,
  agent: Readonly<AgentState>,
  stateId: string,
  retainMs = 0,
): Promise<void> {
  // Record the processed parcel NAMES before sweeping them. The parcels carry diffs and are pure
  // cache, but the reply-interrupt correlation asks "did I ever receive this?" — so wiping them
  // silently broke every reply to an already-processed parcel (delivered as advisory, nobody woken).
  // The ledger is a few bytes per name and survives the GC.
  if (isSSH(agent.location)) {
    const base = agent.location.base
    const processed = remoteAgentHandoffInProcessedDir(stateId, agent.id, base)
    const ledger = remoteAgentHandoffInProcessedLedgerPath(stateId, agent.id, base)
    const opened = remoteAgentHandoffInOpenedLedgerPath(stateId, agent.id, base)
    // Remove each processed parcel individually, skipping any name absent from `.opened` and any
    // done more recently than the retention window. A blanket `rm -rf` on the directory cannot
    // express either exemption, and the loop stays one round trip. `find -mmin` is the portable age
    // test (GNU and BSD both have it); the window is rounded UP to whole minutes, so a parcel is
    // never swept early.
    const retainMinutes = Math.ceil(retainMs / 60_000)
    const ageCheck =
      retainMinutes > 0
        ? `[ -n "$(find "$d" -maxdepth 0 -mmin +${retainMinutes} 2>/dev/null)" ] || continue; `
        : ''
    await getSSHTransport(agent.location).exec(
      `rm -rf ${remoteAgentHandoffOutSentDir(stateId, agent.id, base)}; ` +
        `if [ -d ${processed} ]; then ` +
        `for d in ${processed}/*/; do [ -d "$d" ] || continue; n=$(basename "$d"); ` +
        `grep -qxF "$n" ${opened} 2>/dev/null || continue; ` +
        ageCheck +
        `printf '%s\\n' "$n" >> ${ledger}; rm -rf "$d"; done; fi`,
    )
    return
  }
  const processedDir = getAgentHandoffInProcessedDir(repoRoot, agent.id)
  const names = await readdir(processedDir).catch(() => [] as string[])
  const engaged = await readOpenedLedger(getAgentHandoffInOpenedLedgerPath(repoRoot, agent.id))
  const cutoff = Date.now() - retainMs
  const sweepable: string[] = []
  for (const name of names) {
    if (!engaged.has(name)) continue
    const doneAt = await stat(join(processedDir, name)).then(
      (s) => s.mtimeMs,
      () => Number.POSITIVE_INFINITY,
    )
    if (retainMs === 0 || doneAt <= cutoff) sweepable.push(name)
  }
  if (sweepable.length > 0) {
    await appendFile(
      getAgentHandoffInProcessedLedgerPath(repoRoot, agent.id),
      `${sweepable.join('\n')}\n`,
    )
  }
  await rm(getAgentHandoffOutSentDir(repoRoot, agent.id), { recursive: true, force: true })
  for (const name of sweepable) {
    await rm(join(processedDir, name), { recursive: true, force: true })
  }
}

/**
 * Re-render an agent's Quimby-tier scaffold — `CLAUDE.md`/`AGENTS.md` and the `agent.sh`/`.cmd`
 * coordination tool — onto its current on-disk agent dir (host, or remote over transport). Folded
 * into `sync` so a `quimby` upgrade reaches an in-flight agent without a rebuild or a session kill:
 * it rewrites only the generated instruction/tool files — never `assignment.md`, `status.md`, or the
 * mailbox — and never touches the tmux session or sandbox, so the running agent keeps working and
 * ingests the new docs at its next context reset. The runtime hint is the agent's stored default; a
 * later launch re-renders with the fully-resolved runtime.
 */
async function refreshAgentScaffold(
  repoRoot: string,
  stateId: string,
  agent: Readonly<AgentState>,
  graph: Readonly<{ directs: string[]; escalatesTo: string[]; instructions?: string }>,
): Promise<void> {
  const opts = {
    agentName: agent.name,
    agentId: agent.id,
    runtime: agent.defaults?.runtime,
    ...graph,
  }
  if (isSSH(agent.location)) {
    await writeRemoteAgentInstructions(
      getSSHTransport(agent.location),
      remoteAgentDir(stateId, agent.id, agent.location.base),
      opts,
    )
    return
  }
  await writeAgentInstructions(getAgentDir(repoRoot, agent.id), opts)
}

function escalationKey(refs: string | readonly string[] | undefined): string {
  if (refs === undefined) return ''
  return typeof refs === 'string' ? refs : refs.join(' ')
}

// The edges current config declares for an agent, or null when config is unreadable — a malformed
// or missing `quimby.yaml` leaves the stored edges untouched instead of failing the sync.
async function resolveConfiguredEdgesFor(
  repoRoot: string,
  agent: Readonly<AgentState>,
): Promise<AgentCoordinationEdges | null> {
  try {
    return resolveConfiguredAgentEdges(await loadQuimbyConfig(repoRoot), agent)
  } catch {
    return null
  }
}

// The role config declares for this agent, for the state refresh. Best-effort: unreadable config
// leaves the stored role alone.
async function resolveConfiguredRoleFor(
  repoRoot: string,
  name: string,
): Promise<string | undefined> {
  try {
    return resolveConfiguredAgentRole(await loadQuimbyConfig(repoRoot), name)
  } catch {
    return undefined
  }
}

// The agent's standing charter from config, for the scaffold refresh. Best-effort like the rest of
// the refresh: unreadable config leaves the existing instructions in place.
async function resolveInstructionsFor(
  repoRoot: string,
  agent: Readonly<AgentState>,
): Promise<string | undefined> {
  try {
    return resolveAgentInstructions(await loadQuimbyConfig(repoRoot), agent)
  } catch {
    return undefined
  }
}

/** Drive the sync algorithm against a local agent clone via the git CLI. */
function localSyncOps(repoDir: string, hostHead: string): RepoSyncOps {
  return {
    fetch: async () => {
      try {
        await git.fetch(repoDir, 'origin')
      } catch (err) {
        // A fetch that could not update `refs/remotes/origin/<ref>` because it is ALREADY at the
        // commit we came for has done its job; only the bookkeeping raced. Decided by asking git
        // what it holds, never by reading the error text — the same rule the sync's conflict
        // handling follows.
        if (!(await hasCommitLocally(repoDir, hostHead))) throw err
      }
    },
    countCommitsSinceSeed: async () =>
      (await git.log(repoDir, 'quimby/seed..HEAD', '%H')).split('\n').filter(Boolean).length,
    resolveSeedCommit: () => git.revParse(repoDir, 'quimby/seed').catch(() => null),
    containsCommit: async (commit) =>
      await git.isAncestor(repoDir, commit, 'HEAD').catch(() => false),
    pendingConflictState: async () => {
      if (await git.isRebaseOrAmInProgress(repoDir)) return 'rebase'
      if (await git.isMergeInProgress(repoDir)) return 'merge'
      if (await git.hasUnmergedPaths(repoDir)) return 'unmerged'
      return null
    },
    isDirty: async () => !(await git.isClean(repoDir)),
    stash: async () => {
      await git.stash(repoDir)
    },
    resetHardTo: (commit) => git.resetHard(repoDir, commit),
    fastForwardTo: (commit) => git.fastForward(repoDir, commit),
    rebaseOnto: (commit) => git.rebase(repoDir, commit),
    rebaseAbort: async () => {
      await git.rebaseAbort(repoDir)
      return !(await git.isRebaseOrAmInProgress(repoDir))
    },
    tagSeed: (commit) => tolerateSettledTag(repoDir, 'quimby/seed', commit),
    tagBase: (commit) => tolerateSettledTag(repoDir, 'quimby/base', commit),
    stashPop: () => git.stashPop(repoDir),
  }
}

/** Drive the sync algorithm against an SSH agent's remote clone via `git` over transport. */
function remoteSyncOps(transport: SSHTransport, rRepoDir: string, hostHead: string): RepoSyncOps {
  const cwd = { cwd: rRepoDir }
  // Mirrors git.isRebaseOrAmInProgress: a rebase marks progress with a rebase-merge/rebase-apply
  // dir (resolved via --git-path so it holds for worktrees), neither being a single ref to verify.
  const rebaseInProgress =
    '[ -d "$(git rev-parse --git-path rebase-merge)" ] || [ -d "$(git rev-parse --git-path rebase-apply)" ]'
  return {
    fetch: async () => {
      // `|| git cat-file -e <head>^{commit}` keeps this one round trip: the fetch is allowed to
      // fail so long as the commit it was fetching is already present, which is exactly what a
      // lost ref-update race leaves behind.
      await transport.exec(`git fetch origin || git cat-file -e ${hostHead}^{commit}`, cwd)
    },
    countCommitsSinceSeed: async () =>
      (await transport.exec(`git log quimby/seed..HEAD --format=%H`, cwd))
        .split('\n')
        .filter(Boolean).length,
    resolveSeedCommit: async () =>
      (await transport.exec(`git rev-parse quimby/seed`, cwd).catch(() => '')).trim() || null,
    containsCommit: async (commit) =>
      (
        await transport
          .exec(`git merge-base --is-ancestor ${commit} HEAD && echo yes || echo no`, cwd)
          .catch(() => 'no')
      ).trim() === 'yes',
    pendingConflictState: async () => {
      const out = await transport.exec(
        `if ${rebaseInProgress}; then echo rebase; ` +
          `elif git rev-parse -q --verify MERGE_HEAD >/dev/null 2>&1; then echo merge; ` +
          `elif [ -n "$(git ls-files --unmerged)" ]; then echo unmerged; ` +
          `else echo clean; fi`,
        cwd,
      )
      const s = out.trim()
      return s === 'rebase' || s === 'merge' || s === 'unmerged' ? s : null
    },
    isDirty: async () => (await transport.exec(`git status --porcelain`, cwd)).trim().length > 0,
    stash: async () => {
      await transport.exec(`git stash push --include-untracked -m quimby-sync`, cwd)
    },
    resetHardTo: async (commit) => {
      await transport.exec(`git reset --hard ${commit}`, cwd)
    },
    fastForwardTo: async (commit) =>
      (
        await transport.exec(
          `git merge --ff-only ${commit} >/dev/null 2>&1 && echo ok || echo no`,
          cwd,
        )
      ).trim() === 'ok',
    rebaseOnto: async (commit) => {
      await transport.exec(`git rebase ${commit}`, cwd)
    },
    rebaseAbort: async () => {
      await transport.exec(`git rebase --abort`, cwd).catch(() => {})
      const out = await transport
        .exec(`if ${rebaseInProgress}; then echo yes; else echo no; fi`, cwd)
        .catch(() => 'yes')
      return out.trim() === 'no'
    },
    tagSeed: async (commit) => {
      await transport.exec(remoteTolerantTag('quimby/seed', commit), cwd)
    },
    tagBase: async (commit) => {
      await transport.exec(remoteTolerantTag('quimby/base', commit), cwd)
    },
    stashPop: async () => {
      await transport.exec(`git stash pop`, cwd)
    },
  }
}

/**
 * Resolve the commit an agent should advance onto: the tip of its recorded
 * `syncRef` (falling back to the workspace `sourceRef` for agents created
 * before sync targets existed). Resolution happens in the host repo, so the
 * result is deterministic regardless of what the host is checked out to.
 */
async function resolveSyncTarget(
  repoRoot: string,
  agent: AgentState,
  fallback: string,
): Promise<string> {
  const ref = agent.syncRef ?? fallback
  try {
    return await git.revParse(repoRoot, ref)
  } catch {
    throw new QuimbyError(
      `Agent "${agent.name}" syncs against "${ref}", which doesn't resolve in the host repo. ` +
        `Retarget it with "quimby set ${agent.name} --sync <ref>".`,
    )
  }
}

// The parcel names an agent has opened or deliberately closed. Absent (an agent scaffolded before
// the ledger existed, or one that has never opened anything) reads as an empty set, so the GC keeps
// its whole processed archive rather than sweeping work that was never read.
//
// That deliberately errs toward keeping: an agent predating the ledger holds parcels it really did
// read, and those now survive the sweep permanently — nothing will ever add their names, since
// reading one out of the archive is not recorded as engagement. The cost is disk bounded by agent
// lifetime (the backlog cannot grow, and `rebuild` clears it); the cost of guessing the other way
// is destroying a parcel nobody has ever seen. Parcels handled from here on are recorded normally,
// so the archive resumes draining.
async function readOpenedLedger(path: string): Promise<Set<string>> {
  const raw = await readFile(path, 'utf8').catch(() => '')
  return new Set(
    raw
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean),
  )
}

/**
 * Move a tag, treating "it is already exactly there" as success.
 *
 * The agent is a live process in this repo and it moves `quimby/seed` itself when it applies a
 * delivered base (`./agent.sh rebase`) — which is the design's intent, not a misbehaviour. Git's
 * ref update is compare-and-swap, so a host sync landing in that window dies with `cannot lock ref
 * 'refs/tags/quimby/seed': is at <new> but expected <old>` and the agent is reported as skipped,
 * when in truth both parties wanted the tag in the same place and one of them got there first. No
 * lock can close this one: the racer is inside the sandbox.
 */
async function tolerateSettledTag(repoDir: string, tag: string, commit: string): Promise<void> {
  try {
    await git.tagForce(repoDir, tag, commit)
  } catch (err) {
    const at = await git.revParse(repoDir, tag).catch(() => null)
    if (at !== commit) throw err
  }
}

/** The remote twin of {@link tolerateSettledTag}, as one round trip. */
function remoteTolerantTag(tag: string, commit: string): string {
  return (
    `git tag -f ${tag} ${commit} || ` + `[ "$(git rev-parse ${tag} 2>/dev/null)" = "${commit}" ]`
  )
}

/** Whether `commit` is an object this clone already holds, however it got there. */
async function hasCommitLocally(repoDir: string, commit: string): Promise<boolean> {
  return git
    .revParse(repoDir, `${commit}^{commit}`)
    .then(() => true)
    .catch(() => false)
}

/** Sum a `git diff --numstat` block (remote SSH path) into file/insertion/deletion counts. */
function parseNumstat(numstat: string): { files: number; insertions: number; deletions: number } {
  let files = 0
  let insertions = 0
  let deletions = 0
  for (const line of numstat.split('\n')) {
    if (!line.trim()) continue
    files++
    const [ins, del] = line.split('\t')
    // Binary files report "-\t-": counted as a changed file, no line deltas.
    if (ins !== '-') insertions += parseInt(ins, 10) || 0
    if (del !== '-') deletions += parseInt(del, 10) || 0
  }
  return { files, insertions, deletions }
}

/** A lock key safe as a single path segment, so a name can never escape the locks dir. */
function sanitizeLockKey(key: string): string {
  return key.replace(/[^A-Za-z0-9_-]/g, '_')
}

/**
 * How long a sync waits for another quimby process to finish with the same agent. Generous enough
 * to cover a full remote sync (project rsync included) and still bounded, so a wedged holder
 * reports rather than hanging the command.
 */
const LOCK_WAIT_MS = 90_000
