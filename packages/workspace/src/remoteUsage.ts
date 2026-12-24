import { tmuxSessionName } from '@quimbyhq/paths'
import type { QuimbySandbox, SandboxShellRunner } from '@quimbyhq/runtimes'
import { getSandboxAgentPrefix } from '@quimbyhq/runtimes'
import { getSSHTransport, sq } from '@quimbyhq/transport'
import type { QuimbyConfig, SSHLocation } from '@quimbyhq/types'
import { formatByteSizeKb, formatDuration, parseByteSizeKb } from '@quimbyhq/utils'

import { getMailboxRetentionMs } from './config'

/** One git-ignored directory in an agent's clone — build output that a rebuild regenerates. */
export interface RemoteReclaimableDir {
  /** Relative to the agent's `repo/`, no trailing slash. */
  path: string
  sizeKb: number
}

/**
 * A build cache an agent keeps in its directory but OUTSIDE `repo/`, where no `.gitignore` can
 * describe it. Either an entry of `build-cache/`, which the agent's instructions declare disposable,
 * or recognized anywhere else by what the build tool wrote into it.
 */
export interface RemoteStrayCache {
  /** Relative to the agent directory, no trailing slash. */
  path: string
  sizeKb: number
  /** Nothing in it was written within the scan's idle window, so it is safe even on a live agent. */
  idle: boolean
}

/** What one remote agent is costing and whether anything in it is unlanded work. */
export interface RemoteAgentUsage {
  id: string
  /** The name its generated CLAUDE.md/AGENTS.md was rendered with — the host's own record of it. */
  name?: string
  /** Newest of its status/assignment/transcript writes and its last commit (epoch ms). */
  lastActiveAt?: number
  /** Commits since `quimby/seed`; undefined when it could not be read (treated as unsafe). */
  commitsSinceSeed?: number
  /** Uncommitted + untracked (non-ignored) paths; undefined when it could not be read. */
  dirtyFiles?: number
  live: boolean
  /** Only populated by a sized scan; already filtered through `isReclaimableIgnoredPath`. */
  reclaimable: RemoteReclaimableDir[]
  /** Caches beside `repo/`; only set by a sized scan that found some. */
  strayCaches?: RemoteStrayCache[]
  /** The whole `handoff/` mailbox, in KB; only set by a sized scan. */
  mailboxKb?: number
  /**
   * Processed parcels past the mailbox retention window that the agent opened — exactly what the
   * next `quimby sync` would sweep. Only set by a sized scan that found some.
   */
  expiredParcels?: RemoteExpiredParcel[]
}

/** A processed parcel `quimby sync` would sweep: opened by the agent and done past retention. */
export interface RemoteExpiredParcel {
  /** The parcel's directory name under `handoff/in/processed/`. */
  name: string
  sizeKb: number
}

/** One remote workspace's usage, activity and unlanded work, from `scanRemoteWorkspaceUsage`. */
export interface RemoteWorkspaceUsage {
  id: string
  /** False when the directory vanished between listing and scanning. */
  present: boolean
  agents: RemoteAgentUsage[]
  /** Whole-workspace `du`; only set by a sized scan. */
  sizeKb?: number
}

/** A remote filesystem's capacity, in KB, as `df -Pk` reports it. */
export interface RemoteDiskUsage {
  totalKb: number
  usedKb: number
  availKb: number
  mount: string
}

/** What this machine knows about who owns each remote workspace. */
export interface RemoteWorkspaceOwnership {
  /** The workspace the current repo uses — never a prune candidate. */
  activeId?: string
  /** Registered on this machine; `projectPresent` is whether its local checkout still exists. */
  claimed: ReadonlyMap<string, { repoRoot?: string; projectPresent: boolean }>
}

export interface RemotePruneCriteria {
  now: number
  /** Qualify a workspace whose newest agent activity is at least this old. */
  idleMs?: number
  /** Qualify a workspace whose registered local checkout no longer exists. */
  gone?: boolean
  /** Qualify a workspace no project on this machine has registered. */
  unclaimed?: boolean
  /** Qualify other workspaces of this repo (the original `prune-remote` duplicate sweep). */
  duplicatesOf?: { sourceRepo: string }
}

export interface RemotePruneCandidate {
  id: string
  sourceRepo?: string
  /** Why it qualified, human-readable (`idle 4mo`, `project gone`, …). */
  reasons: string[]
  /** Why it is refused anyway; a blocked candidate is listed but never removed by a sweep. */
  blocked?: string
  sizeKb?: number
}

/** Newest activity across a workspace's agents, or undefined when none has ever recorded any. */
export function getRemoteWorkspaceLastActiveAt(
  usage: Readonly<RemoteWorkspaceUsage>,
): number | undefined {
  const times = usage.agents.map((a) => a.lastActiveAt).filter((t): t is number => t !== undefined)
  return times.length > 0 ? Math.max(...times) : undefined
}

export function getRemoteWorkspaceLiveCount(usage: Readonly<RemoteWorkspaceUsage>): number {
  return usage.agents.filter((a) => a.live).length
}

export function getRemoteWorkspaceReclaimableKb(usage: Readonly<RemoteWorkspaceUsage>): number {
  return usage.agents.reduce(
    (sum, agent) =>
      sum +
      [...agent.reclaimable, ...(agent.strayCaches ?? [])].reduce((s, dir) => s + dir.sizeKb, 0),
    0,
  )
}

/** Expired processed parcels across a workspace's agents — what `clean-remote` would free there. */
export function getRemoteWorkspaceExpiredParcelKb(usage: Readonly<RemoteWorkspaceUsage>): number {
  return usage.agents.reduce(
    (sum, agent) => sum + (agent.expiredParcels ?? []).reduce((s, p) => s + p.sizeKb, 0),
    0,
  )
}

/** Every agent's `handoff/` mailbox in a workspace, in KB (0 when the scan was not sized). */
export function getRemoteWorkspaceMailboxKb(usage: Readonly<RemoteWorkspaceUsage>): number {
  return usage.agents.reduce((sum, agent) => sum + (agent.mailboxKb ?? 0), 0)
}

/** Whether `name` is a single parcel directory name, safe to join under `processed/`. */
export function isRemoteParcelName(name: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(name) && name !== '.' && name !== '..'
}

/**
 * Work in a workspace that exists nowhere else: commits since each agent's seed plus its dirty
 * paths. `unknown` is set when any agent could not be read — callers must treat that as "may
 * hold work", since an unreadable repo is not evidence of an empty one.
 */
export function getRemoteWorkspaceUnlandedWork(usage: Readonly<RemoteWorkspaceUsage>): {
  commits: number
  dirtyFiles: number
  unknown: boolean
} {
  let commits = 0
  let dirtyFiles = 0
  let unknown = false
  for (const agent of usage.agents) {
    if (agent.commitsSinceSeed === undefined || agent.dirtyFiles === undefined) unknown = true
    commits += agent.commitsSinceSeed ?? 0
    dirtyFiles += agent.dirtyFiles ?? 0
  }
  return { commits, dirtyFiles, unknown }
}

/** Disk usage of the filesystem holding `~/.quimby` on the host, or null when unreadable. */
export async function getRemoteDiskUsage(
  location: Readonly<SSHLocation & { host: string }>,
): Promise<RemoteDiskUsage | null> {
  const out = await getSSHTransport(location).exec(
    'df -Pk "$HOME/.quimby" 2>/dev/null || df -Pk "$HOME" 2>/dev/null || true',
  )
  return parseRemoteDiskUsage(out)
}

/**
 * Whether a git-ignored directory is safe to delete as regenerable build output.
 *
 * Ignored is not the same as disposable: `.env`, keys, and local credentials are ignored precisely
 * BECAUSE they matter. Those are almost always single files, which the scan never offers, but a
 * directory can carry the same weight (`secrets/`, `.env.d/`), so any segment that names one is
 * refused. Anything that could escape the repo is refused outright.
 */
export function isReclaimableIgnoredPath(path: string): boolean {
  if (!path || path.startsWith('/') || path.includes('\n')) return false
  const segments = path.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return false
    if (PROTECTED_SEGMENTS.some((pattern) => pattern.test(segment))) return false
  }
  return true
}

/**
 * Whether a cache found beside `repo/` may be deleted. On top of the ignored-path rules, anything
 * filed under an evidence or archive directory was kept deliberately, and quimby's own trees and
 * the clone itself (which has its own, git-based rule) are never in scope.
 */
export function isReclaimableStrayCachePath(path: string): boolean {
  if (!isReclaimableIgnoredPath(path)) return false
  const segments = path.split('/')
  if (['repo', 'handoff', 'status'].includes(segments[0])) return false
  return !segments.some((segment) => /^evidence$|archive/i.test(segment))
}

/** Every agent id with a directory in any workspace on the host. */
export async function listRemoteAgentIds(
  location: Readonly<SSHLocation & { host: string }>,
): Promise<Set<string>> {
  const out = await getSSHTransport(location).exec(
    `for d in "$HOME"/.quimby/workspaces/*/.quimby/agents/*; do [ -d "$d" ] && printf '%s\\n' "\${d##*/}"; done; true`,
  )
  return new Set(
    out
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean),
  )
}

/** Session names on the host's quimby tmux socket — an agent with one is live. */
export async function listRemoteLiveSessions(
  location: Readonly<SSHLocation & { host: string }>,
): Promise<Set<string>> {
  const out = await getSSHTransport(location).exec(
    "tmux -L quimby list-sessions -F '#{session_name}' 2>/dev/null || true",
  )
  return new Set(
    out
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean),
  )
}

export function parseRemoteDiskUsage(stdout: string): RemoteDiskUsage | null {
  // POSIX `-P` keeps each filesystem on one line; the last line is the one asked about.
  const lines = stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^\S+\s+\d+\s+\d+\s+\d+\s+\d+%/.test(l))
  const line = lines.at(-1)
  if (!line) return null
  const parts = line.split(/\s+/)
  const [totalKb, usedKb, availKb] = parts.slice(1, 4).map(Number)
  if (![totalKb, usedKb, availKb].every(Number.isFinite)) return null
  return { totalKb, usedKb, availKb, mount: parts.slice(5).join(' ') }
}

export function parseRemoteWorkspaceUsage(
  id: string,
  stdout: string,
  liveSessions: ReadonlySet<string>,
): RemoteWorkspaceUsage {
  const agents = new Map<string, RemoteAgentUsage>()
  const candidates = new Map<string, string[]>()
  const strays = new Map<string, { path: string; idle: boolean }[]>()
  const expired = new Map<string, string[]>()
  const duLines: { kb: number; path: string }[] = []
  let root: string | undefined
  let dedupes = false
  let present = true
  for (const line of stdout.split('\n')) {
    const parts = line.split('\t')
    switch (parts[0]) {
      case 'QBGONE':
        present = false
        break
      case 'QBROOT':
        root = parts.slice(1).join('\t')
        break
      case 'QBDEDUP':
        dedupes = true
        break
      case 'QBDU': {
        // `du` prints "<kb>\t<path>"; the path is last and rejoined so a tab in a name cannot shift it.
        const kb = Number(parts[1])
        const path = parts.slice(2).join('\t')
        if (parts[1] && Number.isFinite(kb) && path) duLines.push({ kb, path })
        break
      }
      case 'QBAG': {
        const [, agentId, activity, commits, dirty, name] = parts
        if (!agentId) break
        const seconds = Number(activity)
        agents.set(agentId, {
          id: agentId,
          ...(name ? { name } : {}),
          ...(seconds > 0 ? { lastActiveAt: seconds * 1000 } : {}),
          ...(isCount(commits) ? { commitsSinceSeed: Number(commits) } : {}),
          ...(isCount(dirty) ? { dirtyFiles: Number(dirty) } : {}),
          live: liveSessions.has(tmuxSessionName(agentId)),
          reclaimable: [],
        })
        break
      }
      case 'QBIG': {
        const [, agentId, nestedRepo, ...rest] = parts
        const path = rest.join('\t')
        // A nested repository is someone's checkout, not build output, whatever .gitignore says.
        if (!agentId || nestedRepo === '1' || !isReclaimableIgnoredPath(path)) break
        candidates.set(agentId, [...(candidates.get(agentId) ?? []), path])
        break
      }
      case 'QBEX': {
        const [, agentId, name] = parts
        if (!agentId || !name || !isRemoteParcelName(name)) break
        expired.set(agentId, [...(expired.get(agentId) ?? []), name])
        break
      }
      case 'QBSC': {
        const [, agentId, idle, ...rest] = parts
        const path = rest.join('\t')
        if (!agentId || !isReclaimableStrayCachePath(path)) break
        strays.set(agentId, [...(strays.get(agentId) ?? []), { path, idle: idle === '1' }])
        break
      }
    }
  }
  const sizeOf = new Map(duLines.map((line) => [line.path, line.kb]))
  for (const [agentId, paths] of candidates) {
    const agent = agents.get(agentId)
    if (!agent || root === undefined) continue
    agent.reclaimable = paths
      .map((path) => ({
        path,
        sizeKb: sizeOf.get(`${root}/.quimby/agents/${agentId}/repo/${path}`),
      }))
      .filter((dir): dir is RemoteReclaimableDir => dir.sizeKb !== undefined)
      .sort((a, b) => b.sizeKb - a.sizeKb)
  }
  for (const [agentId, caches] of strays) {
    const agent = agents.get(agentId)
    if (!agent || root === undefined) continue
    agent.strayCaches = caches
      .map((cache) => ({
        ...cache,
        sizeKb: sizeOf.get(`${root}/.quimby/agents/${agentId}/${cache.path}`),
      }))
      .filter((cache): cache is RemoteStrayCache => cache.sizeKb !== undefined)
      .sort((a, b) => b.sizeKb - a.sizeKb)
  }
  for (const agent of agents.values()) {
    if (root === undefined) break
    const base = `${root}/.quimby/agents/${agent.id}/handoff`
    const parcels = (expired.get(agent.id) ?? [])
      .map((name) => ({ name, sizeKb: sizeOf.get(`${base}/in/processed/${name}`) }))
      .filter((parcel): parcel is RemoteExpiredParcel => parcel.sizeKb !== undefined)
      .sort((a, b) => b.sizeKb - a.sizeKb)
    if (parcels.length > 0) agent.expiredParcels = parcels
    // The expired parcels are listed to `du` before their mailbox, so a deduping `du` leaves the
    // mailbox line as the remainder — the same accounting as the workspace total below.
    const handoffKb = sizeOf.get(base)
    if (handoffKb !== undefined) {
      agent.mailboxKb = dedupes ? handoffKb + parcels.reduce((s, p) => s + p.sizeKb, 0) : handoffKb
    }
  }
  // With a deduping `du` the workspace line is only the remainder, so the total is every line; with
  // one that does not, the workspace line already counts everything on its own.
  const rootKb = root === undefined ? undefined : sizeOf.get(root)
  const sizeKb =
    rootKb === undefined
      ? undefined
      : dedupes
        ? duLines.reduce((sum, line) => sum + line.kb, 0)
        : rootKb
  return {
    id,
    present,
    agents: [...agents.values()].sort((a, b) => a.id.localeCompare(b.id)),
    ...(sizeKb === undefined ? {} : { sizeKb }),
  }
}

/**
 * Delete build-output directories from one remote agent's clone, recording each in the agent's
 * `build-cache.log` so its tool can say the host did it. TypeScript's ignored `*.tsbuildinfo` files go
 * too: they describe output that is now gone, and a typecheck trusting one reports phantom errors.
 * Every path is re-validated here,
 * not just at scan time, because this is the one call that cannot be undone; the list travels on
 * stdin so an unbounded set of paths never lands on a command line (or in an error message).
 *
 * Unless `includeLive`, the agent's session is re-checked IN the same invocation, immediately
 * before anything is removed: the scan that judged it idle may be minutes old on a large host,
 * and an agent started in between is exactly the one whose build tree must not vanish under it.
 * A live agent comes back as `live: true` with nothing removed.
 */
export async function removeRemoteReclaimableDirs(
  location: Readonly<SSHLocation & { host: string }>,
  workspaceId: string,
  agentId: string,
  paths: readonly string[],
  opts: Readonly<{ includeLive?: boolean }> = {},
): Promise<{ removed: string[]; live: boolean }> {
  const safe = paths.filter(isReclaimableIgnoredPath)
  if (safe.length === 0) return { removed: [], live: false }
  const dir = `"$HOME/.quimby/workspaces/"${sq(workspaceId)}"/.quimby/agents/"${sq(agentId)}`
  // `=` makes tmux match the session name exactly; a bare target also accepts a prefix.
  const liveGuard = opts.includeLive
    ? ''
    : `tmux -L quimby has-session -t ${sq(`=${tmuxSessionName(agentId)}`)} 2>/dev/null && { printf 'QBLIVE\\n'; exit 0; }; `
  const out = await getSSHTransport(location).exec(
    `${liveGuard}${REMOVAL_LOG_FUNCTIONS} cd ${dir} || exit 1; b=$(pwd -P); cd repo || exit 1; ` +
      'while IFS= read -r p; do [ -n "$p" ] || continue; rm -rf -- "./${p:?}" </dev/null; ' +
      '[ -e "./$p" ] || qblog "$b" "repo/$p"; done; qbtrim "$b"; ' +
      "git ls-files -z --others --ignored --exclude-standard -- '*.tsbuildinfo' 2>/dev/null | " +
      'xargs -0 rm -f -- 2>/dev/null; true',
    { input: `${safe.join('\n')}\n` },
  )
  if (out.includes('QBLIVE')) return { removed: [], live: true }
  return { removed: safe, live: false }
}

/**
 * Delete build caches an agent keeps beside its clone, returning the ones actually removed.
 *
 * Everything the scan concluded is re-established on the host immediately before each `rm`: that
 * the path is a real directory reached through no symlink, that it still carries a build tool's own
 * marker, and that it holds no repository or tracked file. With `idleMinutes` it must also have had
 * no write in that long — that is what makes this safe beside a live session, where a whole-agent
 * check would either block everything or protect nothing.
 */
export async function removeRemoteStrayCaches(
  location: Readonly<SSHLocation & { host: string }>,
  workspaceId: string,
  agentId: string,
  paths: readonly string[],
  opts: Readonly<{ idleMinutes?: number }> = {},
): Promise<{ removed: string[] }> {
  const safe = paths.filter(isReclaimableStrayCachePath)
  if (safe.length === 0) return { removed: [] }
  const dir = `"$HOME/.quimby/workspaces/"${sq(workspaceId)}"/.quimby/agents/"${sq(agentId)}`
  const idleGuard =
    opts.idleMinutes === undefined
      ? ''
      : `qbidle "$b/$p" ${minutes(opts.idleMinutes)} || continue; `
  const out = await getSSHTransport(location).exec(
    `${STRAY_CACHE_FUNCTIONS} ${REMOVAL_LOG_FUNCTIONS} cd ${dir} || exit 1; b=$(pwd -P); while IFS= read -r p; do ` +
      '[ -n "$p" ] && [ "$(cd -- "$b/$p" 2>/dev/null && pwd -P)" = "$b/$p" ] || continue; ' +
      `{ qbdeclared "$p" || qbcache "$b/$p"; } && qbunowned "$b/$p" || continue; ${idleGuard}` +
      `rm -rf -- "\${b:?}/\${p:?}" </dev/null; [ -e "$b/$p" ] || { printf 'QBRM\\t%s\\n' "$p"; qblog "$b" "$p"; }; done; qbtrim "$b"; true`,
    { input: `${safe.join('\n')}\n` },
  )
  const gone = new Set(
    out
      .split('\n')
      .filter((line) => line.startsWith('QBRM\t'))
      .map((line) => line.slice('QBRM\t'.length)),
  )
  return { removed: safe.filter((path) => gone.has(path)) }
}

/**
 * Delete processed parcels from one remote agent's mailbox that `quimby sync` would sweep — the
 * same rules, applied for workspaces nothing syncs any more. Each name is re-checked on the host
 * immediately before its `rm`: still a real directory in `processed/`, opened by the agent (a parcel
 * nobody read is unread work, never cache), and done for longer than `retentionMinutes`. Each removed
 * name is appended to `processed.ledger` first, so a reply to that parcel still wakes its sender.
 * Names travel on stdin, never the command line.
 */
export async function removeRemoteExpiredParcels(
  location: Readonly<SSHLocation & { host: string }>,
  workspaceId: string,
  agentId: string,
  names: readonly string[],
  opts: Readonly<{ retentionMinutes: number }>,
): Promise<{ removed: string[] }> {
  const safe = names.filter(isRemoteParcelName)
  if (safe.length === 0) return { removed: [] }
  const dir = `"$HOME/.quimby/workspaces/"${sq(workspaceId)}"/.quimby/agents/"${sq(agentId)}`
  const ageGuard =
    opts.retentionMinutes > 0
      ? `[ -n "$(find "$p" -maxdepth 0 -mmin +${minutes(opts.retentionMinutes)} 2>/dev/null </dev/null)" ] || continue; `
      : ''
  const out = await getSSHTransport(location).exec(
    `cd ${dir} || exit 1; while IFS= read -r n; do [ -n "$n" ] || continue; ` +
      'p="handoff/in/processed/$n"; [ -d "$p" ] && [ ! -L "$p" ] || continue; ' +
      'grep -qxF "$n" handoff/in/.opened 2>/dev/null </dev/null || continue; ' +
      ageGuard +
      'printf \'%s\\n\' "$n" >> handoff/in/processed.ledger; rm -rf -- "./${p:?}" </dev/null; ' +
      '[ -e "$p" ] || printf \'QBRM\\t%s\\n\' "$n"; done; true',
    { input: `${safe.join('\n')}\n` },
  )
  const gone = new Set(
    out
      .split('\n')
      .filter((line) => line.startsWith('QBRM\t'))
      .map((line) => line.slice('QBRM\t'.length)),
  )
  return { removed: safe.filter((name) => gone.has(name)) }
}

/**
 * The warning a low-disk host earns, or null when it has room. Shared by the launch path and the
 * server so the threshold and the remedy read identically wherever the user meets them.
 */
export function remoteDiskWarning(
  disk: Readonly<RemoteDiskUsage> | null,
  config: Readonly<QuimbyConfig> | undefined,
  hostLabel: string,
): string | null {
  if (!disk || disk.totalKb <= 0) return null
  const minFreeKb = resolveStorageMinFreeKb(config, disk.totalKb)
  if (disk.availKb >= minFreeKb) return null
  const usedPct = Math.round((disk.usedKb / disk.totalKb) * 100)
  return (
    `Remote host "${hostLabel}" is low on disk: ${formatByteSizeKb(disk.availKb)} free of ` +
    `${formatByteSizeKb(disk.totalKb)} (${usedPct}% used; storage.minFree ${describeMinFree(config)}). ` +
    `See what is reclaimable with \`quimby storage list-remote --host ${hostLabel}\`, then clear ` +
    `build output with \`quimby storage clean-remote --host ${hostLabel}\`.`
  )
}

/**
 * `storage.minFree` in KB against a filesystem of `totalKb`: a percentage or an absolute size,
 * falling back to the default on a missing or unparseable value (reported by config warnings).
 */
export function resolveStorageMinFreeKb(
  config: Readonly<QuimbyConfig> | undefined,
  totalKb: number,
): number {
  const raw = config?.storage?.minFree
  const pct = parseMinFreePercent(raw)
  if (pct !== null) return (totalKb * pct) / 100
  const kb = parseByteSizeKb(raw)
  if (kb !== null) return kb
  return (totalKb * DEFAULT_MIN_FREE_PERCENT) / 100
}

/** Whether `storage.minFree` is a value `resolveStorageMinFreeKb` understands. */
export function isValidStorageMinFree(value: string | number | undefined): boolean {
  return (
    value === undefined || parseMinFreePercent(value) !== null || parseByteSizeKb(value) !== null
  )
}

/** Run sandbox sweep scripts on an SSH host (the sandboxes of a remote agent live there). */
export function remoteSandboxShellRunner(
  location: Readonly<SSHLocation & { host: string }>,
): SandboxShellRunner {
  const transport = getSSHTransport(location)
  return (script, input) => transport.exec(script, input === undefined ? {} : { input })
}

/**
 * Measure one remote workspace: per agent, its last activity, its unlanded work and whether it is
 * live; with `sizes`, also the workspace total and each agent's reclaimable ignored directories.
 *
 * One SSH invocation per workspace, so a caller listing a host can report each as it lands rather
 * than going silent until the slowest `du` on the box finishes.
 */
export async function scanRemoteWorkspaceUsage(
  location: Readonly<SSHLocation & { host: string }>,
  id: string,
  opts: Readonly<{
    sizes?: boolean
    /** With `sizes`, also total the whole workspace (default true). Cleaning needs only the build dirs. */
    total?: boolean
    liveSessions?: ReadonlySet<string>
    /** How long a cache beside `repo/` must go unwritten to count as idle (default 24h). */
    cacheIdleMinutes?: number
    /** How long a processed parcel is kept after being closed (default: the 7-day retention). */
    mailboxRetentionMinutes?: number
  }> = {},
): Promise<RemoteWorkspaceUsage> {
  const live = opts.liveSessions ?? (await listRemoteLiveSessions(location))
  const sizes = opts.sizes ?? false
  const out = await getSSHTransport(location).exec(
    remoteUsageScanScript(
      id,
      sizes,
      sizes && (opts.total ?? true),
      opts.cacheIdleMinutes ?? DEFAULT_CACHE_IDLE_MINUTES,
      opts.mailboxRetentionMinutes ?? Math.ceil(getMailboxRetentionMs(undefined) / 60_000),
    ),
  )
  return parseRemoteWorkspaceUsage(id, out, live)
}

/**
 * Choose remote workspaces a sweep may delete. A workspace qualifies when ANY requested criterion
 * matches; it is then BLOCKED (listed, never removed) when an agent in it is live or it holds work
 * that exists nowhere else. The active workspace never qualifies. Deleting a workspace with work in
 * it is possible only by naming it to `remove-remote` — a sweep picks by pattern, and a pattern is
 * exactly what should not be trusted to decide that something nobody looked at is disposable.
 */
export function selectRemoteWorkspacePruneCandidates(
  entries: ReadonlyArray<{
    id: string
    sourceRepo?: string
    usage: Readonly<RemoteWorkspaceUsage>
  }>,
  ownership: Readonly<RemoteWorkspaceOwnership>,
  criteria: Readonly<RemotePruneCriteria>,
): RemotePruneCandidate[] {
  const out: RemotePruneCandidate[] = []
  for (const entry of entries) {
    if (entry.id === ownership.activeId || !entry.usage.present) continue
    const owner = ownership.claimed.get(entry.id)
    const reasons: string[] = []
    if (criteria.idleMs !== undefined) {
      const last = getRemoteWorkspaceLastActiveAt(entry.usage)
      if (last === undefined) reasons.push('no recorded activity')
      else if (criteria.now - last >= criteria.idleMs) {
        reasons.push(`idle ${formatDuration(criteria.now - last)}`)
      }
    }
    if (criteria.gone && owner && !owner.projectPresent) {
      reasons.push(`project gone: ${owner.repoRoot ?? '?'}`)
    }
    if (criteria.unclaimed && !owner) reasons.push('unclaimed on this machine')
    if (criteria.duplicatesOf && entry.sourceRepo === criteria.duplicatesOf.sourceRepo) {
      reasons.push("duplicate of this repo's workspace")
    }
    if (reasons.length === 0) continue
    out.push({
      id: entry.id,
      ...(entry.sourceRepo ? { sourceRepo: entry.sourceRepo } : {}),
      reasons,
      ...(entry.usage.sizeKb === undefined ? {} : { sizeKb: entry.usage.sizeKb }),
      ...blockReason(entry.usage),
    })
  }
  return out
}

/**
 * Sandboxes on a host that no agent there owns: no workspace holds an agent dir with their id
 * prefix, and no live session carries it. That is the residue of a teardown that missed — the old
 * one recomputed the wrong name, skipped role-backed agents, and never ran for a deleted workspace.
 *
 * Evidence, not proof: an agent provisioned under a custom `--host user@box:/path` base lives
 * outside `~/.quimby/workspaces` and would read as an orphan here, which is why removal is opt-in
 * and a live session always protects.
 */
export function selectOrphanSandboxes(
  sandboxes: readonly QuimbySandbox[],
  knownAgentIds: ReadonlySet<string>,
  liveSessions: ReadonlySet<string>,
): QuimbySandbox[] {
  const known = new Set([...knownAgentIds].map((id) => id.slice(0, 8).toLowerCase()))
  return sandboxes.filter((sandbox) => {
    const prefix = getSandboxAgentPrefix(sandbox.name)
    return prefix !== null && !known.has(prefix) && !liveSessions.has(`qb-${prefix}`)
  })
}

function blockReason(usage: Readonly<RemoteWorkspaceUsage>): { blocked?: string } {
  const live = getRemoteWorkspaceLiveCount(usage)
  if (live > 0) return { blocked: `${live} live session(s)` }
  const work = getRemoteWorkspaceUnlandedWork(usage)
  if (work.unknown) return { blocked: 'an agent repo could not be read — it may hold work' }
  if (work.commits > 0 || work.dirtyFiles > 0) {
    return {
      blocked: `holds unlanded work (${work.commits} commit(s), ${work.dirtyFiles} dirty file(s))`,
    }
  }
  return {}
}

function describeMinFree(config: Readonly<QuimbyConfig> | undefined): string {
  const raw = config?.storage?.minFree
  return raw !== undefined && isValidStorageMinFree(raw)
    ? String(raw)
    : `${DEFAULT_MIN_FREE_PERCENT}%`
}

function isCount(value: string | undefined): boolean {
  return value !== undefined && /^\d+$/.test(value)
}

function minutes(value: number): number {
  return Math.max(0, Math.ceil(value))
}

function parseMinFreePercent(value: string | number | undefined): number | null {
  if (typeof value !== 'string') return null
  const match = /^\s*(\d+(?:\.\d+)?)\s*%\s*$/.exec(value)
  if (!match) return null
  const pct = Number(match[1])
  return pct >= 0 && pct <= 100 ? pct : null
}

// Rows are tab-delimited and tag-prefixed so shell noise (a login banner, a `du` warning) can
// never parse as data. Every git read is guarded so a failure leaves `-` (unknown) rather than a
// `0` that would read as "nothing here" — the unsafe direction for anything deciding deletions.
//
// Sizing is ONE `du` invocation per workspace, over every build directory and then (for a total)
// the workspace itself. `du` counts each file once across its arguments, so the workspace's line is
// just the remainder and the build trees — almost all of the bytes — are walked once. Sizing each
// directory and then the whole workspace separately walked them twice, on exactly the hosts where
// that walk is the entire cost. A tiny probe confirms this `du` dedupes; if one ever does not, its
// workspace line is a full total on its own, and the parser reads it that way instead.
function remoteUsageScanScript(
  id: string,
  sizes: boolean,
  total: boolean,
  cacheIdleMinutes: number,
  mailboxRetentionMinutes: number,
): string {
  const ignoredDirs = sizes
    ? [
        'git -C "$r" -c core.quotePath=false ls-files --others --ignored --exclude-standard --directory 2>/dev/null |',
        'while IFS= read -r p; do case "$p" in */)',
        'p=${p%/}; n=0; [ -e "$r/$p/.git" ] && n=1;',
        `printf 'QBIG\\t%s\\t%s\\t%s\\n' "$aid" "$n" "$p";`,
        // A nested repository is never offered, so it is not measured apart either — its bytes
        // stay in the workspace remainder.
        '[ "$n" = 0 ] && printf "%s\\n" "$r/$p" >> "$tf";;',
        'esac; done;',
      ]
    : []
  // `find` reports both markers; a marker's parent is only a candidate until `qbcache` confirms it.
  // Sorted, so a cache nested in one already taken is dropped and its bytes are counted once.
  const strayCaches = sizes
    ? [
        'last=;',
        'find "$a" \\( -path "$a/repo" -o -path "$a/handoff" -o -path "$a/status" -o -path "$a/build-cache" -o -name .git -o -name node_modules -o -name .fingerprint -o -name incremental \\) -prune',
        '-o \\( -type f -name .rustc_info.json -o -type d -name o \\) -print 2>/dev/null |',
        "sed 's,/[^/]*$,,' | LC_ALL=C sort -u | while IFS= read -r p; do",
        '[ "$p" = "$a" ] && continue; [ -n "$last" ] && case "$p" in "$last"/*) continue;; esac;',
        'qbcache "$p" && qbunowned "$p" || continue; last=$p;',
        `i=0; qbidle "$p" ${minutes(cacheIdleMinutes)} && i=1;`,
        `printf 'QBSC\\t%s\\t%s\\t%s\\n' "$aid" "$i" "\${p#"$a"/}"; printf '%s\\n' "$p" >> "$tf";`,
        'done;',
        // Everything directly under build-cache/ is disposable by declaration, so it needs no
        // signature — this is what reaches output no tool marks (hxcpp, a generated test tree).
        'for p in "$a"/build-cache/* "$a"/build-cache/.[!.]*; do',
        '[ -d "$p" ] && [ ! -L "$p" ] && qbunowned "$p" || continue;',
        `i=0; qbidle "$p" ${minutes(cacheIdleMinutes)} && i=1;`,
        `printf 'QBSC\\t%s\\t%s\\t%s\\n' "$aid" "$i" "\${p#"$a"/}"; printf '%s\\n' "$p" >> "$tf";`,
        'done;',
      ]
    : []
  // Expired parcels first, then the whole mailbox, so a deduping `du` counts each parcel once and
  // leaves the mailbox line as the remainder. Same rules as the sync sweep: opened, and past retention.
  const retained =
    mailboxRetentionMinutes > 0
      ? `[ -n "$(find "$p" -maxdepth 0 -mmin +${minutes(mailboxRetentionMinutes)} 2>/dev/null)" ] || continue;`
      : ''
  const mailbox = sizes
    ? [
        'for p in "$a"/handoff/in/processed/*/; do [ -d "$p" ] || continue; p=${p%/}; n=${p##*/};',
        'grep -qxF "$n" "$a/handoff/in/.opened" 2>/dev/null || continue;',
        ...(retained ? [retained] : []),
        `printf 'QBEX\\t%s\\t%s\\n' "$aid" "$n"; printf '%s\\n' "$p" >> "$tf";`,
        'done;',
        '[ -d "$a/handoff" ] && printf \'%s\\n\' "$a/handoff" >> "$tf";',
      ]
    : []
  const measure = sizes
    ? [
        `printf 'QBROOT\\t%s\\n' "$ws";`,
        'q=$(mktemp -d 2>/dev/null) && { mkdir "$q/s" && head -c 65536 /dev/zero > "$q/s/f";',
        `[ "$(du -sk "$q/s" "$q" 2>/dev/null | sed -n '2s/\\t.*//p')" -lt "$(du -sk "$q/s" 2>/dev/null | cut -f1)" ] && printf 'QBDEDUP\\n';`,
        'rm -rf "$q"; };',
        'set --; while IFS= read -r x; do set -- "$@" "$x"; done < "$tf"; rm -f "$tf";',
        ...(total ? ['set -- "$@" "$ws";'] : []),
        `[ $# -gt 0 ] && du -sk -- "$@" 2>/dev/null | while IFS= read -r line; do printf 'QBDU\\t%s\\n' "$line"; done;`,
      ]
    : []
  return [
    `ws="$HOME/.quimby/workspaces/"${sq(id)};`,
    `[ -d "$ws" ] || { printf 'QBGONE\\n'; exit 0; };`,
    ...(sizes ? ['tf=$(mktemp 2>/dev/null || echo "/tmp/qbdu.$$"); : > "$tf";'] : []),
    ...(sizes ? [STRAY_CACHE_FUNCTIONS] : []),
    'mt() { stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null || echo 0; };',
    'for a in "$ws"/.quimby/agents/*; do',
    '[ -d "$a" ] || continue; aid=${a##*/}; r="$a/repo"; t=0;',
    'for f in "$a/status.md" "$a/assignment.md" "$a/session.log"; do',
    'if [ -e "$f" ]; then m=$(mt "$f"); [ "${m:-0}" -gt "$t" ] 2>/dev/null && t=$m; fi;',
    'done;',
    'c=-; d=-;',
    'if [ -d "$r/.git" ]; then',
    'h=$(git -C "$r" log -1 --format=%ct 2>/dev/null); [ "${h:-0}" -gt "$t" ] 2>/dev/null && t=$h;',
    'if x=$(git -C "$r" rev-list --count quimby/seed..HEAD 2>/dev/null); then c=$x; fi;',
    'if s=$(git -C "$r" status --porcelain 2>/dev/null); then d=$(printf "%s\\n" "$s" | grep -c . || true); fi;',
    ...ignoredDirs,
    'fi;',
    ...strayCaches,
    ...mailbox,
    // The agent's name lives in host state on the machine that owns it; the copy rendered into its
    // instructions is the host's only record, and lets an unclaimed workspace still read as names.
    `nm=$(sed -n '1s/^You are \\*\\*\\([^*]*\\)\\*\\*.*/\\1/p' "$a/CLAUDE.md" "$a/AGENTS.md" 2>/dev/null | head -n 1);`,
    `printf 'QBAG\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$aid" "$t" "$c" "$d" "$nm";`,
    'done;',
    ...measure,
    'true',
  ].join(' ')
}

// Generous on purpose: when a build tool and a secret share a name, the cost of keeping a few
// gigabytes is nothing next to deleting someone's only copy of a credential.
const PROTECTED_SEGMENTS = [
  /^\.git$/,
  /^\.quimby$/,
  /^\.env/i,
  /secret/i,
  /credential/i,
  /\.(key|pem|p12|pfx)$/i,
]

const DEFAULT_MIN_FREE_PERCENT = 10

const DEFAULT_CACHE_IDLE_MINUTES = 24 * 60

// Shared by the scan and the delete so the two cannot disagree about what a cache is.
//
// qbcache: the directory carries a build tool's own signature — cargo's tag plus its toolchain
// record, or a zig cache, whose `o/` holds nothing but 32-hex-digit entries. An agent picks the name
// and the place; it does not pick these.
// qbdeclared: a direct child of build-cache/, the directory agents are told holds only such things.
// qbunowned: no repository inside, and nothing in it tracked by an enclosing one.
// qbidle: no file written within N minutes. Reads are invisible to it: a binary still being run from
// an old cache has to be rebuilt.
const STRAY_CACHE_FUNCTIONS = [
  'qbcache() { if [ -f "$1/CACHEDIR.TAG" ] && [ -f "$1/.rustc_info.json" ]; then return 0; fi;',
  '[ -d "$1/o" ] && [ -d "$1/h" ] && { [ -d "$1/z" ] || [ -d "$1/tmp" ]; } || return 1;',
  '[ -n "$(ls -A "$1/o" 2>/dev/null | head -n 1)" ] && ! ls -A "$1/o" | grep -qvE "^[0-9a-f]{32}$"; };',
  'qbdeclared() { case "$1" in build-cache/*/*) return 1;; build-cache/?*) return 0;; esac; return 1; };',
  'qbunowned() { [ -z "$(find "$1" -name .git -print 2>/dev/null </dev/null | head -n 1)" ] &&',
  '[ -z "$(git -C "$1" ls-files 2>/dev/null </dev/null | head -n 1)" ]; };',
  'qbidle() { [ "$2" -eq 0 ] || [ -z "$(find "$1" -type f -mmin "-$2" -print 2>/dev/null </dev/null | head -n 1)" ]; };',
].join(' ')

// The agent-side reader is `qa_cache_removed` in @quimbyhq/template's agent.sh. Written after each
// removal rather than before the sweep, because a full disk may refuse the write until then. Trimmed
// by rewriting in place: a rename would swap the inode under a sandbox's mount of this directory.
const REMOVAL_LOG_FUNCTIONS = [
  'qblog() { printf "%s\\t%s\\n" "$(date -u +%Y-%m-%dT%H:%MZ)" "$2" >> "$1/build-cache.log"; };',
  'qbtrim() { [ -f "$1/build-cache.log" ] || return 0; t=$(tail -n 200 "$1/build-cache.log"); printf "%s\\n" "$t" > "$1/build-cache.log"; };',
].join(' ')
