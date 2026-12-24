import { readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'

import {
  getAgentHandoffInProcessedDir,
  getAgentHandoffInProcessedLedgerPath,
  getAgentHandoffInReceivedParcelDir,
  getAgentHandoffOutBouncedDir,
  getAgentHandoffOutBouncedRecipientDir,
  getAgentHandoffOutQueuedDir,
  getAgentHandoffOutQueuedRecipientDir,
  getAgentHandoffOutSentDir,
  getAgentHandoffOutSentRecipientDir,
  remoteAgentHandoffInProcessedDir,
  remoteAgentHandoffInProcessedLedgerPath,
  remoteAgentHandoffInReceivedDir,
  remoteAgentHandoffOutBouncedDir,
  remoteAgentHandoffOutQueuedDir,
  remoteAgentHandoffOutSentDir,
} from '@quimbyhq/paths'
import { getSSHTransport, sp, sq } from '@quimbyhq/transport'
import type { AgentState } from '@quimbyhq/types'
import { isSSH } from '@quimbyhq/types'
import { cp, ensureDir, exists } from '@quimbyhq/utils'
import { join } from 'pathe'

import { RESERVED_PARCEL_FILES } from './parcel'

/**
 * Move an SSH sender's delivered parcel from the *remote* `out/queued/` into `out/sent/`,
 * mirroring {@link markHandoffSent} on the host side. Without this the remote queued parcel
 * lingers and is re-picked-up by {@link pickupRemoteOutbox} on the next cycle, re-presenting as
 * queued. A no-op for local agents (their outbox is already the local filesystem).
 */
export async function clearRemoteOutboxDraft(
  agent: Readonly<AgentState>,
  projectId: string,
  recipient: string,
): Promise<void> {
  if (!isSSH(agent.location)) return
  const transport = getSSHTransport(agent.location)
  const queuedDir = remoteAgentHandoffOutQueuedDir(projectId, agent.id, agent.location.base)
  const sentDir = remoteAgentHandoffOutSentDir(projectId, agent.id, agent.location.base)
  const queued = `${queuedDir}/${sq(recipient)}`
  const sent = `${sentDir}/${sq(recipient)}`
  await transport.exec(`mkdir -p ${sentDir} && rm -rf ${sent} && mv ${queued} ${sent}`)
}

/**
 * Move a queued parcel addressed to a recipient that does not exist out of the queue, into
 * `out/bounced/<recipient>/` with a `BOUNCED.md` saying why and what to do. For an SSH sender the
 * remote original is moved too — otherwise the next pickup would re-present it as queued.
 *
 * It used to stay in `out/queued` "to fix". Nothing told the sender, so nothing ever fixed it, and
 * because the server's attempt-once tracker lives in memory, every `quimby serve` start re-attempted
 * and re-warned about the same parcels — some addressed to agents removed long ago. Moving it makes
 * the bounce a single event, and the sender's `agent.sh` reports `out/bounced/` once.
 * Returns whether a queued parcel was there to move.
 */
export async function markHandoffBounced(
  repoRoot: string,
  agent: Readonly<AgentState>,
  projectId: string,
  recipient: string,
): Promise<boolean> {
  const note = renderBounceNote(recipient)
  if (isSSH(agent.location)) {
    const base = agent.location.base
    const queued = `${remoteAgentHandoffOutQueuedDir(projectId, agent.id, base)}/${sq(recipient)}`
    const bouncedDir = remoteAgentHandoffOutBouncedDir(projectId, agent.id, base)
    const bounced = `${bouncedDir}/${sq(recipient)}`
    await getSSHTransport(agent.location).exec(
      `[ -d ${queued} ] || exit 0; mkdir -p ${bouncedDir} && rm -rf ${bounced} && ` +
        `mv ${queued} ${bounced} && cat > ${bounced}/BOUNCED.md`,
      { input: note },
    )
  }
  const queued = getAgentHandoffOutQueuedRecipientDir(repoRoot, agent.id, recipient)
  if (!(await exists(queued))) return isSSH(agent.location)
  await ensureDir(getAgentHandoffOutBouncedDir(repoRoot, agent.id))
  const bounced = getAgentHandoffOutBouncedRecipientDir(repoRoot, agent.id, recipient)
  await rm(bounced, { recursive: true, force: true })
  await rename(queued, bounced)
  await writeFile(join(bounced, 'BOUNCED.md'), note)
  return true
}

/**
 * Copy a queued parcel's extra files — everything the sender attached alongside the note via
 * `agent.sh handoff --file` — into `destDir` (the assembled staging parcel), returning the copied
 * basenames. The note (`README.md`) and the code source's diff are assembled separately; the
 * reserved parcel filenames are skipped so an attachment can never clobber the diff/manifest.
 * Without this, arbitrary files a sender staged are silently dropped on carry — the parcel shows
 * them in `out/queued`/`out/sent`, but they never reach the recipient's inbox. Directories are
 * ignored (`--file` only stages plain files). A no-op when the queue dir or extras are absent.
 */
export async function copyOutboxExtraFiles(
  repoRoot: string,
  fromId: string,
  recipient: string,
  destDir: string,
  onSkipped?: (names: readonly string[]) => void,
): Promise<string[]> {
  const queuedDir = getAgentHandoffOutQueuedRecipientDir(repoRoot, fromId, recipient)
  if (!(await exists(queuedDir))) return []
  const entries = await readdir(queuedDir, { withFileTypes: true })
  // A `--file` whose name collides with a parcel filename the assembler owns, or that is a
  // directory, cannot be carried — it would overwrite the note/diff/manifest. Skipping is right;
  // skipping SILENTLY is not, because the sender is told nothing and the recipient reports the
  // attachment simply never arrived.
  const skipped = entries
    .filter((e) => !e.isFile() || RESERVED_PARCEL_FILES.has(e.name))
    .map((e) => e.name)
    .filter((name) => name !== 'commits' && !RESERVED_PARCEL_FILES.has(name))
  const extras = entries
    .filter((e) => e.isFile() && !RESERVED_PARCEL_FILES.has(e.name))
    .map((e) => e.name)
    .sort()
  if (skipped.length > 0) {
    onSkipped?.(skipped.sort())
  }
  if (extras.length === 0) return []
  await ensureDir(destDir)
  for (const name of extras) {
    await cp(join(queuedDir, name), join(destDir, name))
  }
  return extras
}

/** Move a delivered parcel from `out/queued/` into the `out/sent/` ledger (the progress record). */
export async function markHandoffSent(
  repoRoot: string,
  fromId: string,
  recipient: string,
): Promise<void> {
  const queued = getAgentHandoffOutQueuedRecipientDir(repoRoot, fromId, recipient)
  if (!(await exists(queued))) return
  await ensureDir(getAgentHandoffOutSentDir(repoRoot, fromId))
  const sent = getAgentHandoffOutSentRecipientDir(repoRoot, fromId, recipient)
  await rm(sent, { recursive: true, force: true })
  await rename(queued, sent)
}

/**
 * Pick up an SSH agent's remote `out/queued/` into its local queued dir, so the rest of the
 * dispatch path (recipient listing, settle-debounce, note reading) can operate on the
 * local filesystem exactly as it does for a local agent. rsync's `-a` preserves the
 * remote mtimes, so the server's settle-debounce observes real stability across cycles.
 * A no-op for local agents, and for an SSH agent whose remote queue does not yet exist.
 */
export async function pickupRemoteOutbox(
  repoRoot: string,
  agent: Readonly<AgentState>,
  projectId: string,
): Promise<void> {
  if (!isSSH(agent.location)) return
  const transport = getSSHTransport(agent.location)
  const remoteQueued = remoteAgentHandoffOutQueuedDir(projectId, agent.id, agent.location.base)
  if (!(await transport.fileExists(remoteQueued))) return
  const localQueued = getAgentHandoffOutQueuedDir(repoRoot, agent.id)
  await ensureDir(localQueued)
  await transport.rsyncFrom(remoteQueued, localQueued)
}

/**
 * A parsed outbox draft: its note plus the frontmatter tags that govern the parcel's interrupt
 * kind (coordination-proposals §6). `delegated`/`escalate` are sender intent the host then
 * validates against the `directs` graph; `expectsReply`/`replyTo` drive the request/reply round-trip.
 */
export interface OutboxDraft {
  note: string
  attach?: string
  delegated?: boolean
  escalate?: boolean
  expectsReply?: boolean
  replyTo?: string
}

/** Read a recipient's queued parcel: its note and the frontmatter interrupt tags. */
export async function readOutboxDraft(
  repoRoot: string,
  fromId: string,
  recipient: string,
): Promise<OutboxDraft> {
  const readmePath = join(
    getAgentHandoffOutQueuedRecipientDir(repoRoot, fromId, recipient),
    'README.md',
  )
  if (!(await exists(readmePath))) return { note: '' }
  return parseDraft(await readFile(readmePath, 'utf-8'))
}

/**
 * Whether a parcel named `parcelName` is in `agent`'s inbox (received or processed). Backs the
 * reply-correlation check (coordination-proposals §6c): a `reply --to <parcel>` is honored as an
 * interrupt only if that parcel is really something the replier received — otherwise it is
 * normalized to an ordinary advisory, so a stray `replyTo` can't wake someone who never asked.
 * Best-effort: any lookup failure (unreachable SSH host, etc.) reads as absent.
 */
export async function hasInboxParcel(
  repoRoot: string,
  agent: Readonly<AgentState>,
  projectId: string,
  parcelName: string,
): Promise<boolean> {
  if (isSSH(agent.location)) {
    const received = remoteAgentHandoffInReceivedDir(projectId, agent.id, agent.location.base)
    const processed = remoteAgentHandoffInProcessedDir(projectId, agent.id, agent.location.base)
    const ledger = remoteAgentHandoffInProcessedLedgerPath(projectId, agent.id, agent.location.base)
    try {
      // `sp`, never `sq`: a remote path is `~/.quimby/...`, and single-quoting the leading `~`
      // stops the remote shell expanding it — `test -d '~/…'` is then false for a parcel that is
      // right there, so EVERY reply from an SSH agent was downgraded to an advisory and the asker
      // was never woken. The failure is silent in the direction that looks like a real answer
      // ("not in its inbox"), which is why it read as a swept parcel rather than a quoting bug.
      await getSSHTransport(agent.location).exec(
        `test -d ${sp(join(received, parcelName))} || test -d ${sp(join(processed, parcelName))} || ` +
          `grep -qxF ${sq(parcelName)} ${sp(ledger)} 2>/dev/null`,
      )
      return true
    } catch {
      return false
    }
  }
  const received = getAgentHandoffInReceivedParcelDir(repoRoot, agent.id, parcelName)
  const processed = join(getAgentHandoffInProcessedDir(repoRoot, agent.id), parcelName)
  if ((await exists(received)) || (await exists(processed))) return true
  // …and the ledger, so a `quimby sync` that swept the processed parcel doesn't silently revoke
  // the agent's right to answer it.
  const ledger = await readFile(
    getAgentHandoffInProcessedLedgerPath(repoRoot, agent.id),
    'utf-8',
  ).catch(() => '')
  return ledger.split('\n').includes(parcelName)
}

/** List recipients with a queued parcel in `out/queued/` (local agents). */
export async function readOutboxRecipients(repoRoot: string, fromId: string): Promise<string[]> {
  const queuedDir = getAgentHandoffOutQueuedDir(repoRoot, fromId)
  if (!(await exists(queuedDir))) return []
  const entries = await readdir(queuedDir, { withFileTypes: true })
  return entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort()
}

function parseDraft(content: string): OutboxDraft {
  if (!content.startsWith('---')) return { note: content }
  const end = content.indexOf('\n---', 3)
  if (end === -1) return { note: content }
  const frontmatter = content.slice(3, end)
  const note = content.slice(end + 4).replace(/^\r?\n/, '')
  const attach = frontmatter.match(/^\s*attach:\s*(\S+)\s*$/m)?.[1]
  const delegated = /^\s*delegated:\s*true\s*$/im.test(frontmatter) || undefined
  // Interrupt-intent tags (§6b/§6c). Key spellings are tolerated (expectsReply / expect-reply,
  // replyTo / reply-to) since the host is the canonical parser of what `agent.sh` produces.
  const escalate = /^\s*escalate:\s*true\s*$/im.test(frontmatter) || undefined
  const expectsReply = /^\s*expects?[-_]?reply:\s*true\s*$/im.test(frontmatter) || undefined
  const replyTo = frontmatter.match(/^\s*reply[-_]?to:\s*(\S+)\s*$/im)?.[1]
  return { note, attach, delegated, escalate, expectsReply, replyTo }
}

function renderBounceNote(recipient: string): string {
  return (
    `# Not delivered: there is no agent named "${recipient}"\n\n` +
    `Quimby could not deliver this parcel because "${recipient}" is not an agent in this ` +
    'workspace. It may have been renamed or removed, or never existed. The parcel was moved here ' +
    'from `out/queued/` so it is not retried.\n\n' +
    'To deliver it, send it again to an agent `./agent.sh peers` lists. If it is no longer ' +
    'needed, delete this directory.\n'
  )
}
