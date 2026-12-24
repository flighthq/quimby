import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { addAll, commit, init, tag } from '@quimbyhq/git'
import { getAgentDir, getAgentRepoDir, getStagingHandoffDir } from '@quimbyhq/paths'
import { getSSHTransport } from '@quimbyhq/transport'
import { exists } from '@quimbyhq/utils'
import { ensureWorkspace } from '@quimbyhq/workspace'
import { execa } from 'execa'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  assembleHandoff,
  assembleHostHandoff,
  assembleRemoteHandoff,
  getWorkingParcelName,
} from './assemble'

vi.mock('@quimbyhq/transport', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...(actual as object),
    getSSHTransport: vi.fn(() => ({
      exec: vi.fn(async () => ''),
      readFile: vi.fn(async () => ''),
      writeFile: vi.fn(),
      ...streamingVia(),
      fileExists: vi.fn(async () => false),
      ensureDir: vi.fn(),
      rsyncFrom: vi.fn(),
      rsyncTo: vi.fn(),
    })),
  }
})

let dir: string

// The SSH diff capture streams through `execStream`; route it through the mock's own `exec` so a
// test scripts one command table and records one call list for both.
function streamingVia() {
  return {
    async execStream(
      this: { exec: (cmd: string, opts?: unknown) => Promise<string> },
      cmd: string,
      onChunk: (text: string) => void,
      opts?: unknown,
    ) {
      const out = await this.exec(cmd, opts)
      if (out) onChunk(out)
    },
  }
}

async function configureGit(cwd: string) {
  await execa('git', ['config', 'user.email', 'test@test.com'], { cwd })
  await execa('git', ['config', 'user.name', 'Test User'], { cwd })
}

async function setupRepoRoot(): Promise<string> {
  const repoRoot = join(tmpdir(), `quimby-assemble-${crypto.randomUUID()}`)
  await mkdir(repoRoot, { recursive: true })
  await execa('git', ['init'], { cwd: repoRoot })
  await configureGit(repoRoot)
  await writeFile(join(repoRoot, 'README.md'), '# Project')
  await execa('git', ['add', '-A'], { cwd: repoRoot })
  await execa('git', ['commit', '-m', 'initial'], { cwd: repoRoot })
  await ensureWorkspace(repoRoot)
  await execa('git', ['add', '.gitignore'], { cwd: repoRoot })
  await execa('git', ['commit', '-m', 'gitignore .quimby'], { cwd: repoRoot })
  return repoRoot
}

async function setupAgentRepo(repoRoot: string, agentName: string): Promise<string> {
  const agentRepoDir = getAgentRepoDir(repoRoot, agentName)
  const agentDir = getAgentDir(repoRoot, agentName)
  await mkdir(join(agentDir, 'inbox', 'status'), { recursive: true })
  await mkdir(join(agentDir, 'outbox'), { recursive: true })
  await mkdir(agentRepoDir, { recursive: true })
  await init(agentRepoDir)
  await configureGit(agentRepoDir)
  await writeFile(join(agentRepoDir, 'base.txt'), 'base content\n')
  await addAll(agentRepoDir)
  await commit(agentRepoDir, 'base commit')
  await tag(agentRepoDir, 'quimby/seed')
  return agentRepoDir
}

async function withFeatureCommit(agentRepoDir: string): Promise<void> {
  await writeFile(join(agentRepoDir, 'feature.txt'), 'new feature\n')
  await addAll(agentRepoDir)
  await commit(agentRepoDir, 'add feature')
}

beforeEach(async () => {
  dir = await setupRepoRoot()
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
  vi.clearAllMocks()
})

describe('assembleHandoff', () => {
  it('carries a different code source than the sender (attach)', async () => {
    await setupAgentRepo(dir, 'review')
    const builderRepo = await setupAgentRepo(dir, 'builder')
    await withFeatureCommit(builderRepo)
    const meta = await assembleHandoff({
      repoRoot: dir,
      from: 'review',
      codeSource: 'builder',
      codeSourceId: 'builder',
      note: 'promote this',
    })
    expect(meta.from).toBe('review')
    expect(meta.codeSource).toBe('builder')
    expect(meta.commits).toHaveLength(1)
    const parcel = getStagingHandoffDir(dir, meta.name)
    expect(await exists(join(parcel, 'squashed.diff'))).toBe(true)
    expect(await exists(join(parcel, 'README.md'))).toBe(true)
  })

  it('names the parcel <from>-<short-sha> of the packed tip', async () => {
    const agentRepoDir = await setupAgentRepo(dir, 'alice')
    await withFeatureCommit(agentRepoDir)
    const meta = await assembleHandoff({ repoRoot: dir, from: 'alice', codeSourceId: 'alice' })
    expect(meta.name).toMatch(/^alice-[0-9a-f]{8}$/)
  })

  it('stages a code parcel with squashed.diff and meta.yaml', async () => {
    const agentRepoDir = await setupAgentRepo(dir, 'alice')
    await withFeatureCommit(agentRepoDir)
    const meta = await assembleHandoff({ repoRoot: dir, from: 'alice', codeSourceId: 'alice' })
    const parcel = getStagingHandoffDir(dir, meta.name)
    expect(await exists(join(parcel, 'squashed.diff'))).toBe(true)
    expect(await exists(join(parcel, 'meta.yaml'))).toBe(true)
    expect(meta.commits).toHaveLength(1)
  })

  it('never carries the agent repo .quimby dir, even without a .gitignore', async () => {
    const agentRepoDir = await setupAgentRepo(dir, 'alice')
    await mkdir(join(agentRepoDir, '.quimby', 'agents'), { recursive: true })
    await writeFile(join(agentRepoDir, '.quimby', 'state.yaml'), 'id: leaked\n')
    await writeFile(join(agentRepoDir, 'feature.txt'), 'real work\n')
    const meta = await assembleHandoff({ repoRoot: dir, from: 'alice', codeSourceId: 'alice' })
    const squashed = await readFile(
      join(getStagingHandoffDir(dir, meta.name), 'squashed.diff'),
      'utf-8',
    )
    expect(squashed).toContain('feature.txt')
    expect(squashed).not.toContain('.quimby')
    expect(squashed).not.toContain('state.yaml')
  })

  it('stages a note-only parcel when there is no code', async () => {
    await setupAgentRepo(dir, 'review')
    const meta = await assembleHandoff({
      repoRoot: dir,
      from: 'review',
      codeSourceId: 'review',
      note: 'fix the null case',
    })
    const parcel = getStagingHandoffDir(dir, meta.name)
    expect(await exists(join(parcel, 'README.md'))).toBe(true)
    expect(await exists(join(parcel, 'squashed.diff'))).toBe(false)
    expect(meta.note).toBe('fix the null case')
    expect(meta.commits).toHaveLength(0)
  })

  it('sets suggestedMessage to the last commit subject when there are multiple commits', async () => {
    const agentRepoDir = await setupAgentRepo(dir, 'alice')
    await writeFile(join(agentRepoDir, 'first.txt'), 'first\n')
    await addAll(agentRepoDir)
    await commit(agentRepoDir, 'first commit')
    await writeFile(join(agentRepoDir, 'second.txt'), 'second\n')
    await addAll(agentRepoDir)
    await commit(agentRepoDir, 'second commit')
    const meta = await assembleHandoff({ repoRoot: dir, from: 'alice', codeSourceId: 'alice' })
    expect(meta.suggestedMessage).toBe('first commit')
    expect(meta.commits).toHaveLength(2)
  })

  it('throws when there is neither code nor a note', async () => {
    await setupAgentRepo(dir, 'alice')
    await expect(
      assembleHandoff({ repoRoot: dir, from: 'alice', codeSourceId: 'alice' }),
    ).rejects.toThrow('Nothing to hand off')
  })
})

describe('assembleHostHandoff', () => {
  it('stages a parcel from the host working tree against a base', async () => {
    const base = (await execa('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim()
    await writeFile(join(dir, 'README.md'), '# Project changed by host')
    const meta = await assembleHostHandoff({
      repoRoot: dir,
      to: 'review',
      base,
      note: 'please look',
    })
    expect(meta.from).toBe('host')
    expect(meta.to).toBe('review')
    expect(meta.userDirected).toBe(true)
    const parcel = getStagingHandoffDir(dir, meta.name)
    expect(await exists(join(parcel, 'squashed.diff'))).toBe(true)
    expect(await exists(join(parcel, 'README.md'))).toBe(true)
  })

  // The point of `--file`: an agent blocked from the network gets files from its operator, and they
  // land in the inbox — outside `repo/` — so nothing can commit them or carry them back in a diff.
  it('carries host files into the parcel', async () => {
    const base = (await execa('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim()
    const payload = join(dir, 'dataset.bin')
    await writeFile(payload, 'binary-ish payload')

    const meta = await assembleHostHandoff({
      repoRoot: dir,
      to: 'review',
      base,
      note: 'the dataset you could not fetch',
      noteOnly: true,
      files: [payload],
    })

    const parcel = getStagingHandoffDir(dir, meta.name)
    expect(await readFile(join(parcel, 'dataset.bin'), 'utf-8')).toBe('binary-ish payload')
  })

  it('stages a files-only parcel — an attachment is content, so it is something to hand off', async () => {
    const base = (await execa('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim()
    const payload = join(dir, 'creds.json')
    await writeFile(payload, '{}')
    const meta = await assembleHostHandoff({
      repoRoot: dir,
      to: 'review',
      base,
      noteOnly: true,
      files: [payload],
    })
    expect(await exists(join(getStagingHandoffDir(dir, meta.name), 'creds.json'))).toBe(true)
  })

  // Identity is content-derived, so attachments have to be IN the content: otherwise two sends
  // differing only by attachment collide on one name, and the second silently overwrites the first.
  it('gives parcels with different attachments different names, and dedupes identical ones', async () => {
    const base = (await execa('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim()
    const a = join(dir, 'a.txt')
    const b = join(dir, 'b.txt')
    await writeFile(a, 'alpha')
    await writeFile(b, 'beta')

    const first = await assembleHostHandoff({
      repoRoot: dir,
      to: 'review',
      base,
      note: 'n',
      noteOnly: true,
      files: [a],
    })
    const second = await assembleHostHandoff({
      repoRoot: dir,
      to: 'review',
      base,
      note: 'n',
      noteOnly: true,
      files: [b],
    })
    const again = await assembleHostHandoff({
      repoRoot: dir,
      to: 'review',
      base,
      note: 'n',
      noteOnly: true,
      files: [a],
    })

    expect(first.name).not.toBe(second.name)
    expect(again.name).toBe(first.name)
  })

  // Every one of these is a HARD error rather than a skip: the operator typed the path and is
  // standing right there, so refusing before anything is carried beats delivering a parcel that
  // quietly lacks the one thing it was sent for.
  it('refuses an attachment that would overwrite a parcel file quimby owns', async () => {
    const base = (await execa('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim()
    await expect(
      assembleHostHandoff({
        repoRoot: dir,
        to: 'review',
        base,
        note: 'n',
        files: [join(dir, 'README.md')],
      }),
    ).rejects.toThrow(/already uses the name "README.md" for its own note/)
  })

  it('refuses a missing attachment', async () => {
    const base = (await execa('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim()
    await expect(
      assembleHostHandoff({
        repoRoot: dir,
        to: 'review',
        base,
        note: 'n',
        files: [join(dir, 'nope.txt')],
      }),
    ).rejects.toThrow(/no such file/)
  })

  it('refuses a directory — a parcel is flat', async () => {
    const base = (await execa('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim()
    await mkdir(join(dir, 'a-folder'), { recursive: true })
    await expect(
      assembleHostHandoff({
        repoRoot: dir,
        to: 'review',
        base,
        note: 'n',
        files: [join(dir, 'a-folder')],
      }),
    ).rejects.toThrow(/files, not directories/)
  })

  it('refuses two attachments with the same basename, which would silently overwrite', async () => {
    const base = (await execa('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim()
    await mkdir(join(dir, 'one'), { recursive: true })
    await mkdir(join(dir, 'two'), { recursive: true })
    await writeFile(join(dir, 'one', 'same.txt'), '1')
    await writeFile(join(dir, 'two', 'same.txt'), '2')
    await expect(
      assembleHostHandoff({
        repoRoot: dir,
        to: 'review',
        base,
        note: 'n',
        files: [join(dir, 'one', 'same.txt'), join(dir, 'two', 'same.txt')],
      }),
    ).rejects.toThrow(/two files named "same.txt"/)
  })

  it('can stage a note-only delegated task without carrying unrelated host changes', async () => {
    const base = (await execa('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim()
    await writeFile(join(dir, 'README.md'), '# unrelated host change')
    const meta = await assembleHostHandoff({
      repoRoot: dir,
      to: 'review',
      base,
      note: 'review the API',
      noteOnly: true,
    })
    const parcel = getStagingHandoffDir(dir, meta.name)
    expect(meta.userDirected).toBe(true)
    expect(await exists(join(parcel, 'squashed.diff'))).toBe(false)
  })

  it('throws when the host has no changes and no note', async () => {
    const base = (await execa('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim()
    await expect(assembleHostHandoff({ repoRoot: dir, to: 'review', base })).rejects.toThrow(
      'Nothing to hand off',
    )
  })
})

describe('assembleRemoteHandoff', () => {
  function recordingTransport(): {
    transport: ReturnType<typeof getSSHTransport>
    calls: string[]
  } {
    const calls: string[] = []
    const transport = {
      exec: vi.fn(async (cmd: string) => {
        calls.push(cmd)
        return ''
      }),
      readFile: vi.fn(async () => ''),
      writeFile: vi.fn(),
      ...streamingVia(),
      fileExists: vi.fn(async () => false),
      ensureDir: vi.fn(),
      rsyncFrom: vi.fn(),
      rsyncTo: vi.fn(),
    } as unknown as ReturnType<typeof getSSHTransport>
    return { transport, calls }
  }

  const sshLocation = { type: 'ssh', host: 'user@box', base: '~' } as const

  it('assembles a note-only parcel over transport when the remote has no diff', async () => {
    const repoRoot = await setupRepoRoot()
    const { transport } = recordingTransport()
    vi.mocked(getSSHTransport).mockReturnValue(transport)

    const meta = await assembleRemoteHandoff({
      repoRoot,
      from: 'remote',
      codeSourceId: 'remote-id',
      codeSourceLocation: sshLocation,
      projectId: 'proj',
      note: 'take a look',
    })

    expect(meta.name).toMatch(/^remote-[0-9a-f]{8}$/)
    expect(meta.note).toBe('take a look')
    expect(await exists(join(getStagingHandoffDir(repoRoot, meta.name), 'README.md'))).toBe(true)
    await rm(repoRoot, { recursive: true, force: true })
  })

  it('embeds the resolved attestation into the remote (SSH) parcel meta', async () => {
    const repoRoot = await setupRepoRoot()
    const { transport } = recordingTransport()
    vi.mocked(getSSHTransport).mockReturnValue(transport)

    const meta = await assembleRemoteHandoff({
      repoRoot,
      from: 'remote',
      codeSourceId: 'remote-id',
      codeSourceLocation: sshLocation,
      projectId: 'proj',
      note: 'take a look',
      resolveAttestation: async () => ({ command: 'npm run ci', result: 'pass' }),
    })

    expect(meta.attestation).toEqual({ command: 'npm run ci', result: 'pass' })
    await rm(repoRoot, { recursive: true, force: true })
  })

  it('issues the expected remote git reads and captures only non-ignored untracked files', async () => {
    const repoRoot = await setupRepoRoot()
    const { transport, calls } = recordingTransport()
    vi.mocked(getSSHTransport).mockReturnValue(transport)

    await assembleRemoteHandoff({
      repoRoot,
      from: 'remote',
      codeSourceId: 'remote-id',
      codeSourceLocation: sshLocation,
      projectId: 'proj',
      note: 'n',
    })

    expect(calls).toContain('git rev-parse quimby/seed')
    expect(calls).toContain('git log quimby/seed..HEAD --format=%s')
    const capture = calls.find((c) => c.includes('git read-tree') && c.includes('GIT_INDEX_FILE'))
    expect(capture).toBeDefined()
    expect(capture).toContain('git read-tree HEAD')
    expect(capture).toContain('git add -A &&')
    expect(capture).toContain('git check-ignore --no-index -z --stdin')
    expect(capture).toContain('git reset -q --pathspec-from-file=')
    expect(capture).not.toContain('git add -A --')
    await rm(repoRoot, { recursive: true, force: true })
  })

  it('pulls commits plus not-ignored loose files, excluding ignored loose changes', async () => {
    const repoRoot = await setupRepoRoot()
    const calls: string[] = []
    const transport = {
      exec: vi.fn(async (cmd: string) => {
        calls.push(cmd)
        if (cmd === 'git rev-parse quimby/seed') return 'seed123\n'
        if (cmd === 'git log quimby/seed..HEAD --format=%s') return 'real commit\n'
        if (cmd.includes('git read-tree HEAD')) return 'tree\n'
        if (cmd === 'git diff --binary quimby/seed tree')
          return 'diff --git a/src/lib.rs b/src/lib.rs\n'
        if (cmd === 'git diff --binary HEAD tree') return ''
        if (cmd.includes("git log quimby/seed..HEAD --format='%H|%s|%an|%aI'")) {
          return 'abc|real commit|A|2026-01-01T00:00:00Z\n'
        }
        return ''
      }),
      readFile: vi.fn(async () => ''),
      writeFile: vi.fn(),
      ...streamingVia(),
      fileExists: vi.fn(async () => false),
      ensureDir: vi.fn(),
      rsyncFrom: vi.fn(async (_remote: string, local: string) => {
        await mkdir(local, { recursive: true })
        await writeFile(join(local, '0001-real-commit.patch'), 'patch')
      }),
      rsyncTo: vi.fn(),
    } as unknown as ReturnType<typeof getSSHTransport>
    vi.mocked(getSSHTransport).mockReturnValue(transport)

    await assembleRemoteHandoff({
      repoRoot,
      from: 'remote',
      codeSourceId: 'remote-id',
      codeSourceLocation: sshLocation,
      projectId: 'proj',
      note: 'n',
    })

    const format = calls.find((c) => c.includes('git format-patch'))
    expect(format).toBeDefined()
    expect(format).not.toContain("':(exclude)target/'")
    expect(format).toContain("':(exclude).quimby'")
    const capture = calls.find((c) => c.includes('git read-tree HEAD') && c.includes('git add -A'))
    expect(capture).toContain('git add -A &&')
    expect(capture).toContain('git check-ignore --no-index -z --stdin')
    expect(capture).toContain('git reset -q --pathspec-from-file=')
    expect(capture).not.toContain("':(exclude)target/'")
    await rm(repoRoot, { recursive: true, force: true })
  })
})

describe('getWorkingParcelName', () => {
  it('matches the name assembleHandoff assigns the same code-only tree', async () => {
    const agentRepoDir = await setupAgentRepo(dir, 'alice')
    await withFeatureCommit(agentRepoDir)
    const meta = await assembleHandoff({ repoRoot: dir, from: 'alice', codeSourceId: 'alice' })
    const live = await getWorkingParcelName({
      repoRoot: dir,
      from: 'alice',
      codeSourceId: 'alice',
      location: { type: 'local' },
      projectId: 'p',
    })
    expect(live).toBe(meta.name)
  })

  it('changes once the working tree drifts from the parcel', async () => {
    const agentRepoDir = await setupAgentRepo(dir, 'alice')
    await withFeatureCommit(agentRepoDir)
    const meta = await assembleHandoff({ repoRoot: dir, from: 'alice', codeSourceId: 'alice' })
    await writeFile(join(agentRepoDir, 'feature.txt'), 'edited after the parcel\n')
    const live = await getWorkingParcelName({
      repoRoot: dir,
      from: 'alice',
      codeSourceId: 'alice',
      location: { type: 'local' },
      projectId: 'p',
    })
    expect(live).not.toBe(meta.name)
  })
})
