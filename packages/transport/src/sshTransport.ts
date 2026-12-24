import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'

import type { SSHLocation } from '@quimbyhq/types'
import { execa } from 'execa'
import { dirname, join } from 'pathe'

import type { Transport } from './localTransport'

/** POSIX single-quote escaping — safe for any string content in SSH commands. */
export function sq(s: string): string {
  return `'${s.replace(/'/g, `'"'"'`)}'`
}

/**
 * Quote a remote shell path while preserving leading ~/ expansion on the remote host.
 * Only the leading `~` must stay unquoted for the remote shell to expand it; the rest is
 * quoted as one unit (single quotes span slashes), which keeps the emitted command legible
 * (`~/'.quimby/workspaces/<id>/repo'`) rather than quoting every segment separately.
 */
export function sp(path: string): string {
  if (path === '~') return '~'
  if (path.startsWith('~/')) return `~/${sq(path.slice(2))}`
  return sq(path)
}

function rsyncRemoteSpec(host: string, remotePath: string): string {
  const trimmed = remotePath.replace(/\/+$/, '')
  const path =
    trimmed === '' || trimmed === '/'
      ? '/'
      : trimmed === '~'
        ? '.'
        : trimmed.startsWith('~/')
          ? trimmed.slice(2)
          : trimmed
  return `${host}:${path}/`
}

/**
 * Convert `git ls-files -z --others --ignored` output into an anchored,
 * NUL-separated rsync exclude list. Each path is prefixed with `/` so it
 * anchors to the rsync transfer root (the project root) rather than matching
 * a same-named file at any depth; directory entries keep their trailing slash,
 * which limits the rsync rule to a directory. Empty input yields an empty
 * string (no exclusions).
 */
export function toRsyncExcludeList(gitLsFilesZ: string): string {
  return gitLsFilesZ
    .split('\0')
    .filter(Boolean)
    .map((p) => `/${p}`)
    .join('\0')
}

const SSH_CONNECTIVITY_FAILURE =
  /connect timed out|connection timed out|connection refused|could not resolve hostname|no route to host|network is unreachable|permission denied|connection closed/i

function sshFailureMessage(
  tool: 'ssh' | 'scp' | 'rsync',
  host: string,
  err: unknown,
  remoteCommand?: string,
): string {
  const e = err as {
    code?: string
    exitCode?: number
    all?: string
    stderr?: string
    stdout?: string
    shortMessage?: string
    message?: string
  }
  // Prefer the remote command's captured output — `all` (interleaved stdout+stderr, present
  // when exec sets `all: true`), then either stream — so git's actual complaint surfaces even
  // when it wrote to stdout. Test each for content: an empty `all` must not hide a populated
  // stderr or stdout stream.
  const captured = [e.all, e.stderr, e.stdout]
    .map((output) => output?.trim())
    .find((output) => output)
  const genericDetail = e.shortMessage || e.message || String(err)
  const detail =
    captured ??
    (remoteCommand
      ? `Remote command exited${e.exitCode === undefined ? '' : ` with code ${e.exitCode}`} without output:\n${remoteCommand}`
      : genericDetail)
  if (e.code === 'ENOENT') {
    const noun = tool === 'ssh' ? 'SSH client' : tool === 'scp' ? 'scp client' : 'rsync'
    return `${noun} not found locally. Install ${tool === 'rsync' ? 'rsync' : 'OpenSSH'} before using SSH agents.`
  }
  if (SSH_CONNECTIVITY_FAILURE.test(captured ?? genericDetail)) {
    return withDetail(`Could not reach SSH host ${host}`, captured ?? genericDetail)
  }
  if (tool === 'rsync') {
    return withDetail(`rsync failed while communicating with SSH host ${host}`, detail)
  }
  return withDetail(`SSH command failed for ${host}`, detail)
}

/**
 * Join a summary with a command's captured output. Single-line output stays inline
 * (`<summary>: <detail>`); multi-line output (e.g. git's per-file `needs merge` list) drops
 * onto its own indented block below the summary, so the reporter's badge/tag share a clean
 * first line instead of colliding with the first line of remote output.
 */
function withDetail(summary: string, detail: string): string {
  const d = detail.trim()
  if (!d.includes('\n')) return `${summary}: ${d}`
  const indented = d
    .split('\n')
    .map((line) => `  ${line}`)
    .join('\n')
  return `${summary}:\n${indented}`
}

/**
 * How many SSH operations quimby may have in flight against one host at a time.
 *
 * Every transport call for a host shares ONE ControlMaster connection (see the constructor), and
 * sshd caps the channels a single connection may carry — `MaxSessions`, 10 by default. Nothing in
 * quimby bounded the fan-out, so an unbounded `Promise.all` over the fleet (the poller's status
 * pass opens a read plus three work-summary execs per agent) sailed past that ceiling and the
 * surplus channels were refused by the server, surfacing as assorted one-off SSH failures rather
 * than as the one cause they share.
 *
 * Five leaves headroom under the default ceiling for anything else on the socket. Raise it with
 * `QUIMBY_SSH_MAX_CONCURRENCY` when the remote's `MaxSessions` is raised to match.
 */
function sshConcurrencyLimit(): number {
  const raw = Number(process.env.QUIMBY_SSH_MAX_CONCURRENCY)
  return Number.isInteger(raw) && raw > 0 ? raw : 5
}

/**
 * A FIFO admission gate, one per ControlMaster socket. `getSSHTransport` mints a fresh transport
 * per call, so the gates are held here — keyed by the control path, which is what the limit is
 * really a property of — rather than on the instance.
 *
 * `runInteractive` is deliberately NOT gated: it holds its channel for the life of an attached
 * session, so a slot spent there would never come back.
 */
class SshGate {
  private active = 0
  private readonly waiting: (() => void)[] = []

  constructor(private readonly limit: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    // A loop, not an `if`: a caller arriving between the release below and this waiter resuming
    // can take the freed slot, and re-checking is what keeps that from over-admitting.
    while (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.waiting.push(resolve))
    }
    this.active++
    try {
      return await fn()
    } finally {
      this.active--
      this.waiting.shift()?.()
    }
  }
}

const sshGates = new Map<string, SshGate>()

function getSshGate(controlPath: string): SshGate {
  let gate = sshGates.get(controlPath)
  if (!gate) {
    gate = new SshGate(sshConcurrencyLimit())
    sshGates.set(controlPath, gate)
  }
  return gate
}

async function remoteCall<T>(
  tool: 'ssh' | 'scp' | 'rsync',
  host: string,
  run: () => Promise<T>,
  remoteCommand?: string,
): Promise<T> {
  try {
    return await run()
  } catch (err) {
    throw new Error(sshFailureMessage(tool, host, err, remoteCommand))
  }
}

export class SSHTransport implements Transport {
  private readonly sshFlags: string[]
  private readonly scpFlags: string[]
  private readonly sshRsyncCmd: string
  private readonly loc: SSHLocation & { host: string }
  private readonly controlPath: string

  constructor(loc: Readonly<SSHLocation>) {
    // A transport only ever operates on a resolved location — an unbound alias
    // must be resolved (and possibly bound) before we reach the wire. This is a
    // programmer-error guard, not a user-facing failure: the CLI resolves first.
    if (!loc.host) {
      throw new Error(
        `SSH location for alias "${loc.alias ?? '?'}" is unresolved (no host). Resolve it before opening a transport.`,
      )
    }
    this.loc = loc as SSHLocation & { host: string }
    // Derive a short socket path from the host spec. Used by ControlMaster to
    // multiplex all SSH connections for this agent through a single TCP session
    // — the user only authenticates once per 60-second window.
    const safeHost = loc.host.replace(/[^a-zA-Z0-9._@-]/g, '_').slice(0, 50)
    const portSuffix = loc.port ? `_${loc.port}` : ''
    const controlPath = `/tmp/qb_${safeHost}${portSuffix}`
    this.controlPath = controlPath

    const ctrlFlags = [
      '-o',
      'ControlMaster=auto',
      '-o',
      `ControlPath=${controlPath}`,
      '-o',
      'ControlPersist=60s',
      '-o',
      'ConnectTimeout=5',
    ]
    this.sshFlags = [...ctrlFlags, ...(loc.port ? ['-p', String(loc.port)] : [])]
    this.scpFlags = [...ctrlFlags, ...(loc.port ? ['-P', String(loc.port)] : [])]
    // Shell string passed to rsync -e. ControlPath has no special chars, so no quoting needed.
    this.sshRsyncCmd = ['ssh', ...ctrlFlags, ...(loc.port ? ['-p', String(loc.port)] : [])].join(
      ' ',
    )
  }

  /**
   * Run one SSH/scp/rsync invocation under this host's admission gate, so the fleet-wide fan-out
   * cannot exceed the channels the shared ControlMaster connection is allowed to carry.
   *
   * Applied per invocation rather than per method, so a method that opens two channels (say
   * `syncProjectTo`'s mkdir then rsync) takes and releases a slot for each instead of nesting —
   * a gate that could be re-entered would deadlock the moment it filled.
   */
  private gated<T>(run: () => Promise<T>): Promise<T> {
    return getSshGate(this.controlPath).run(run)
  }

  async readFile(path: string): Promise<string> {
    const { stdout } = await remoteCall('ssh', this.loc.host, () =>
      this.gated(() => execa('ssh', [...this.sshFlags, this.loc.host, `cat ${sp(path)}`])),
    )
    return stdout
  }

  async writeFile(path: string, content: string): Promise<void> {
    // Ensure parent dir exists, then pipe content via stdin to avoid escaping issues.
    const dir = dirname(path)
    await remoteCall('ssh', this.loc.host, () =>
      this.gated(() =>
        execa(
          'ssh',
          [...this.sshFlags, this.loc.host, `mkdir -p ${sp(dir)} && cat > ${sp(path)}`],
          { input: content },
        ),
      ),
    )
  }

  async fileExists(path: string): Promise<boolean> {
    try {
      await this.gated(() => execa('ssh', [...this.sshFlags, this.loc.host, `test -e ${sp(path)}`]))
      return true
    } catch {
      return false
    }
  }

  async ensureDir(path: string): Promise<void> {
    await remoteCall('ssh', this.loc.host, () =>
      this.gated(() => execa('ssh', [...this.sshFlags, this.loc.host, `mkdir -p ${sp(path)}`])),
    )
  }

  async exec(cmd: string, opts?: { cwd?: string; input?: string }): Promise<string> {
    const remoteCmd = opts?.cwd ? `cd ${sp(opts.cwd)} && ${cmd}` : cmd
    const { stdout } = await remoteCall(
      'ssh',
      this.loc.host,
      () =>
        this.gated(() =>
          execa('ssh', [...this.sshFlags, this.loc.host, remoteCmd], {
            maxBuffer: 256 * 1024 * 1024,
            stripFinalNewline: false,
            ...(opts?.input === undefined ? {} : { input: opts.input }),
            // Interleave stdout+stderr so a failing remote command's real error (which git often
            // writes to stdout) is captured on the thrown error, not swallowed. See sshFailureMessage.
            all: true,
          }),
        ),
      remoteCmd,
    )
    return stdout
  }

  /**
   * Run a command and hand its stdout to `onChunk` as UTF-8 text as it arrives, holding none of
   * it. For output whose size is the agent's to decide — a whole working-tree diff — where
   * {@link exec}'s buffering (stdout plus the interleaved `all` copy) is what took `quimby serve`
   * past its heap limit. The text is decoded with a streaming decoder, so concatenating the chunks
   * yields exactly what `exec` would have returned.
   */
  async execStream(
    cmd: string,
    onChunk: (text: string) => void,
    opts?: { cwd?: string },
  ): Promise<void> {
    const remoteCmd = opts?.cwd ? `cd ${sp(opts.cwd)} && ${cmd}` : cmd
    await remoteCall(
      'ssh',
      this.loc.host,
      () =>
        this.gated(async () => {
          const decoder = new TextDecoder()
          const sub = execa('ssh', [...this.sshFlags, this.loc.host, remoteCmd], {
            buffer: { stdout: false, stderr: true },
          })
          sub.stdout.on('data', (chunk: Buffer) => onChunk(decoder.decode(chunk, { stream: true })))
          await sub
          const tail = decoder.decode()
          if (tail) onChunk(tail)
        }),
      remoteCmd,
    )
  }

  async runInteractive(cmd: string, args: string[], cwd?: string): Promise<void> {
    const parts = [cmd, ...args].join(' ')
    const remoteCmd = cwd ? `cd ${sp(cwd)} && ${parts}` : parts
    await remoteCall('ssh', this.loc.host, () =>
      execa('ssh', ['-t', ...this.sshFlags, this.loc.host, remoteCmd], { stdio: 'inherit' }),
    )
  }

  async checkCapabilities(required: string[]): Promise<void> {
    const missing: string[] = []
    for (const cmd of required) {
      try {
        await this.gated(() => execa('ssh', [...this.sshFlags, this.loc.host, `command -v ${cmd}`]))
      } catch (err) {
        const e = err as { code?: string; stderr?: string; shortMessage?: string; message?: string }
        const detail = e.stderr || e.shortMessage || e.message || String(err)
        if (e.code === 'ENOENT' || SSH_CONNECTIVITY_FAILURE.test(detail)) {
          throw new Error(sshFailureMessage('ssh', this.loc.host, err))
        }
        missing.push(cmd)
      }
    }
    if (missing.length > 0) {
      throw new Error(
        `Remote host ${this.loc.host} is missing required tools: ${missing.join(', ')}. Install them before running an SSH agent.`,
      )
    }
  }

  /** Copy a file from local to remote using scp. */
  async scpTo(localPath: string, remotePath: string): Promise<void> {
    await remoteCall('scp', this.loc.host, () =>
      this.gated(() =>
        execa('scp', [...this.scpFlags, localPath, `${this.loc.host}:${sp(remotePath)}`]),
      ),
    )
  }

  /** Copy a directory from remote to local using rsync. */
  async rsyncFrom(remotePath: string, localPath: string): Promise<void> {
    await remoteCall('rsync', this.loc.host, () =>
      this.gated(() =>
        execa(
          'rsync',
          [
            '-a',
            '--protect-args',
            '-e',
            this.sshRsyncCmd,
            rsyncRemoteSpec(this.loc.host, remotePath),
            `${localPath}/`,
          ],
          {
            stdio: 'inherit',
          },
        ),
      ),
    )
  }

  /** Copy a local directory to a remote path using rsync. */
  async rsyncTo(localPath: string, remotePath: string): Promise<void> {
    await remoteCall('rsync', this.loc.host, () =>
      this.gated(() =>
        execa(
          'rsync',
          [
            '-a',
            '--protect-args',
            '-e',
            this.sshRsyncCmd,
            `${localPath}/`,
            rsyncRemoteSpec(this.loc.host, remotePath),
          ],
          {
            stdio: 'inherit',
          },
        ),
      ),
    )
  }

  /**
   * Rsync the local project root to the remote workspace, excluding runtime
   * artifacts and everything git ignores. The remote reconstructs tracked
   * source by cloning the rsynced `.git`, so git-ignored build output (compiled
   * binaries, caches) is never needed there — shipping it wastes bandwidth and
   * disk on every sync. We derive the exclude set from git itself
   * (`git ls-files --others --ignored --exclude-standard`) rather than a fixed
   * denylist, so nested `.gitignore`, `.git/info/exclude`, and the global
   * gitignore are all honored exactly as git sees them. The explicit excludes
   * below remain as a fast path and cover `.git/hooks/` (git never lists its
   * own dir) and `flight/` (a sibling repo that may not be ignored).
   */
  async syncProjectTo(localRoot: string, remotePath: string): Promise<void> {
    await remoteCall('ssh', this.loc.host, () =>
      this.gated(() =>
        execa('ssh', [...this.sshFlags, this.loc.host, `mkdir -p ${sp(remotePath)}`]),
      ),
    )
    const excludeFile = await this.writeGitignoreExcludeFile(localRoot)
    try {
      await remoteCall('rsync', this.loc.host, () =>
        this.gated(() =>
          execa(
            'rsync',
            [
              '-av',
              '--delete',
              // No trailing slash on `.quimby`: it is frequently a symlink to the
              // durable data dir (`~/.local/share/quimby/...`), and a `dir/` rsync
              // pattern matches real directories only — a symlink slips past it, so
              // `--delete` would prune the remote agent state. Slash-less matches a
              // directory, symlink, or file, however `.quimby` is materialized.
              '--exclude=.quimby',
              '--exclude=node_modules/',
              '--exclude=dist/',
              '--exclude=.git/hooks/',
              '--exclude=flight/',
              // `--from0` MUST precede `--exclude-from`: rsync only reads a
              // `-from` file as NUL-delimited when `--from0` is already set at the
              // moment that file is parsed. Placed after, the NUL-separated file is
              // read as one newline-delimited line — the whole blob becomes a single
              // filter rule, which exceeds MAXPATHLEN and is discarded ("overlong
              // filter"), so nothing is excluded and ignored files sync anyway.
              ...(excludeFile ? ['--from0', `--exclude-from=${excludeFile}`] : []),
              '--protect-args',
              '-e',
              this.sshRsyncCmd,
              `${localRoot}/`,
              rsyncRemoteSpec(this.loc.host, remotePath),
            ],
            { stdio: 'inherit' },
          ),
        ),
      )
    } finally {
      if (excludeFile) await rm(dirname(excludeFile), { recursive: true, force: true })
    }
  }

  /**
   * Write git's ignored-file list to a temp file for rsync's `--exclude-from`,
   * returning its path (or null when nothing is ignored or git is unavailable —
   * the sync then falls back to just the explicit excludes). `--directory`
   * collapses a wholly-ignored directory to a single entry instead of listing
   * every file inside it; `-z` keeps paths with spaces or newlines intact.
   */
  private async writeGitignoreExcludeFile(localRoot: string): Promise<string | null> {
    let list: string
    try {
      const { stdout } = await execa(
        'git',
        ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'],
        { cwd: localRoot, stripFinalNewline: false },
      )
      list = toRsyncExcludeList(stdout)
    } catch {
      return null
    }
    if (!list) return null
    const dir = await mkdtemp(join(tmpdir(), 'qb-rsync-'))
    const file = join(dir, 'exclude')
    await writeFile(file, list)
    return file
  }
}

export function getSSHTransport(location: SSHLocation): SSHTransport {
  return new SSHTransport(location)
}
