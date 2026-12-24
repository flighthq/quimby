import { mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  getAgentDir,
  getAgentHandoffInProcessedDir,
  getAgentHandoffOutSentDir,
  getAgentRepoDir,
  getAgentSyncLockDir,
} from '@quimbyhq/paths'
import { silentReporter } from '@quimbyhq/reporter'
import type { SSHTransport } from '@quimbyhq/transport'
import { getSSHTransport } from '@quimbyhq/transport'
import type { AgentState } from '@quimbyhq/types'
import { exists } from '@quimbyhq/utils'
import { ensureWorkspace, loadState, saveState } from '@quimbyhq/workspace'
import { execa } from 'execa'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setAgentSyncRef } from './config'
import { addAgent } from './lifecycle'
import {
  applyAgentCoordinationEdges,
  getAgentPendingWork,
  getAgentSyncStatus,
  getAgentWorkSummary,
  pruneAgentMailboxCaches,
  syncAgent,
} from './sync'

vi.mock('@quimbyhq/transport', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  getSSHTransport: vi.fn(),
}))

const mockedGetSSH = vi.mocked(getSSHTransport)

function fakeSSHTransport(logOut = ''): {
  transport: SSHTransport
  calls: string[]
  files: Record<string, string>
} {
  const calls: string[] = []
  const files: Record<string, string> = {}
  const transport = {
    syncProjectTo: vi.fn(async () => {}),
    exec: vi.fn(async (cmd: string) => {
      calls.push(cmd)
      if (cmd.includes('log quimby/seed..HEAD')) return logOut
      if (cmd.includes('status --porcelain')) return ''
      // The remote fast-forward probe echoes ok/no; a real transport returns 'ok' on success.
      if (cmd.includes('merge --ff-only')) return 'ok'
      return ''
    }),
    writeFile: vi.fn(async (path: string, content: string) => {
      files[path] = content
    }),
  } as unknown as SSHTransport
  return { transport, calls, files }
}

async function registerSSHAgent(name: string, id: string, seedCommit: string): Promise<void> {
  const state = await loadState(dir)
  state.agents[name] = {
    id,
    name,
    seedCommit,
    syncRef: state.sourceRef,
    createdAt: '2024-01-01T00:00:00.000Z',
    location: { type: 'ssh', host: 'user@box', base: '~' },
  } as AgentState
  await saveState(dir, state)
}

// Lets one test make `git tag -f` fail the way a lost compare-and-swap does, while every other
// test keeps the real implementation.
const tagForceFailure = vi.hoisted(() => ({ error: null as Error | null }))

vi.mock('@quimbyhq/git', async (importOriginal) => {
  const actual = (await importOriginal()) as { tagForce: (...a: unknown[]) => Promise<void> }
  return {
    ...(actual as object),
    tagForce: vi.fn(async (...args: unknown[]) => {
      if (tagForceFailure.error) throw tagForceFailure.error
      return actual.tagForce(...args)
    }),
    clone: vi.fn(async (_url: string, dest: string) => {
      await mkdir(dest, { recursive: true })
      await execa('git', ['init'], { cwd: dest })
      await execa('git', ['config', 'user.email', 'test@test.com'], { cwd: dest })
      await execa('git', ['config', 'user.name', 'Test User'], { cwd: dest })
      await writeFile(join(dest, '.gitkeep'), '')
      await execa('git', ['add', '-A'], { cwd: dest })
      await execa('git', ['commit', '-m', 'initial'], { cwd: dest })
    }),
  }
})

let dir: string

async function setupGitRepo(repoDir: string) {
  await mkdir(repoDir, { recursive: true })
  await execa('git', ['init'], { cwd: repoDir })
  await execa('git', ['config', 'user.email', 'test@test.com'], { cwd: repoDir })
  await execa('git', ['config', 'user.name', 'Test User'], { cwd: repoDir })
  await writeFile(join(repoDir, 'README.md'), '# Test')
  await execa('git', ['add', '-A'], { cwd: repoDir })
  await execa('git', ['commit', '-m', 'initial'], { cwd: repoDir })
}

// A real local clone of the host repo (bypassing the mocked git.clone), tagged
// quimby/seed and registered in state — the setup syncAgent expects, so its adapter
// wiring (fetch/reset/rebase/tag over a real origin) is exercised end to end.
async function registerLocalAgentClone(name: string, id: string): Promise<void> {
  const agentRepoDir = getAgentRepoDir(dir, id)
  await execa('git', ['clone', dir, agentRepoDir])
  await execa('git', ['config', 'user.email', 'test@test.com'], { cwd: agentRepoDir })
  await execa('git', ['config', 'user.name', 'Test User'], { cwd: agentRepoDir })
  await execa('git', ['tag', 'quimby/seed'], { cwd: agentRepoDir })
  const seed = (await execa('git', ['rev-parse', 'HEAD'], { cwd: agentRepoDir })).stdout.trim()
  const state = await loadState(dir)
  state.agents[name] = {
    id,
    name,
    seedCommit: seed,
    syncRef: state.sourceRef,
    createdAt: '2024-01-01T00:00:00.000Z',
    location: { type: 'local' },
  } as AgentState
  await saveState(dir, state)
}

async function advanceHost(label: string): Promise<string> {
  await writeFile(join(dir, `${label}.txt`), `${label}\n`)
  await execa('git', ['add', '-A'], { cwd: dir })
  await execa('git', ['commit', '-m', label], { cwd: dir })
  return (await execa('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim()
}

beforeEach(async () => {
  tagForceFailure.error = null
  dir = join(tmpdir(), `quimby-sync-${crypto.randomUUID()}`)
  await setupGitRepo(dir)
  await ensureWorkspace(dir)
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
  vi.clearAllMocks()
})

describe('applyAgentCoordinationEdges', () => {
  function agentWith(edges: Partial<AgentState>): AgentState {
    return { id: 'a', name: 'a', seedCommit: 's', createdAt: 't', ...edges } as AgentState
  }

  it('leaves stored edges alone when config declares nothing (null)', () => {
    const agent = agentWith({ directs: ['builder'] })
    expect(applyAgentCoordinationEdges(agent, null)).toBe(false)
    expect(agent.directs).toEqual(['builder'])
  })

  it('applies added edges and reports the change', () => {
    const agent = agentWith({})
    expect(applyAgentCoordinationEdges(agent, { directs: ['@builder'] })).toBe(true)
    expect(agent.directs).toEqual(['@builder'])
  })

  it('clears an edge config no longer declares', () => {
    const agent = agentWith({ directs: ['builder'], escalatesTo: 'critic' })
    expect(applyAgentCoordinationEdges(agent, {})).toBe(true)
    expect(agent.directs).toBeUndefined()
    expect(agent.escalatesTo).toBeUndefined()
  })

  it('reports no change when the stored edges already match', () => {
    const agent = agentWith({ directs: ['builder'], escalatesTo: 'critic' })
    expect(
      applyAgentCoordinationEdges(agent, { directs: ['builder'], escalatesTo: 'critic' }),
    ).toBe(false)
  })

  it('compares an escalatesTo allow-list by value, not identity', () => {
    const agent = agentWith({ escalatesTo: ['review1', 'review2'] })
    expect(applyAgentCoordinationEdges(agent, { escalatesTo: ['review1', 'review2'] })).toBe(false)
    expect(applyAgentCoordinationEdges(agent, { escalatesTo: ['review1'] })).toBe(true)
    expect(agent.escalatesTo).toEqual(['review1'])
  })

  it('refreshes whenFocused, so a config edit reaches a live agent without a rebuild', () => {
    const agent = agentWith({})
    expect(applyAgentCoordinationEdges(agent, { whenFocused: 'nudge' })).toBe(true)
    expect(agent.whenFocused).toBe('nudge')
    expect(applyAgentCoordinationEdges(agent, { whenFocused: 'nudge' })).toBe(false)
  })

  it('clears whenFocused config no longer declares, so revoking it works too', () => {
    const agent = agentWith({ whenFocused: 'nudge' })
    expect(applyAgentCoordinationEdges(agent, {})).toBe(true)
    expect(agent.whenFocused).toBeUndefined()
  })
})

describe('getAgentPendingWork', () => {
  it('reports commits ahead and dirtiness for a local agent', async () => {
    await registerLocalAgentClone('carol', 'carol-id')
    const state = await loadState(dir)
    const agent = state.agents.carol

    expect(await getAgentPendingWork(dir, state.id, agent)).toEqual({ commits: 0, dirty: false })

    const repoDir = getAgentRepoDir(dir, 'carol-id')
    await writeFile(join(repoDir, 'work.txt'), 'work\n')
    await execa('git', ['add', '-A'], { cwd: repoDir })
    await execa('git', ['commit', '-m', 'agent work'], { cwd: repoDir })
    await writeFile(join(repoDir, 'scratch.txt'), 'uncommitted\n')

    expect(await getAgentPendingWork(dir, state.id, agent)).toEqual({ commits: 1, dirty: true })
  })

  it('returns null when the agent repo is unreadable', async () => {
    const agent = { id: 'missing-id', name: 'ghost', location: { type: 'local' } } as AgentState
    expect(await getAgentPendingWork(dir, 'proj', agent)).toBeNull()
  })
})

describe('getAgentSyncStatus', () => {
  function agentAt(seedCommit: string, syncRef: string): AgentState {
    return {
      id: 'agent-uuid',
      name: 'alice',
      seedCommit,
      syncRef,
      createdAt: '2024-01-01T00:00:00.000Z',
    } as AgentState
  }

  it('reports 0 behind when the agent seed is the syncRef tip', async () => {
    const state = await loadState(dir)
    const head = (await execa('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim()
    const { behind } = await getAgentSyncStatus(
      dir,
      agentAt(head, state.sourceRef),
      state.sourceRef,
    )
    expect(behind).toBe(0)
  })

  it('reports the commit count when the host has advanced past the agent seed', async () => {
    const state = await loadState(dir)
    const seed = (await execa('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim()
    await writeFile(join(dir, 'next.txt'), 'next\n')
    await execa('git', ['add', '-A'], { cwd: dir })
    await execa('git', ['commit', '-m', 'advance host'], { cwd: dir })
    const { behind } = await getAgentSyncStatus(
      dir,
      agentAt(seed, state.sourceRef),
      state.sourceRef,
    )
    expect(behind).toBe(1)
  })

  it('uses the fallback ref when agent has no syncRef', async () => {
    const state = await loadState(dir)
    const head = (await execa('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim()
    const agent = { ...agentAt(head, state.sourceRef), syncRef: undefined } as unknown as AgentState
    const { syncRef } = await getAgentSyncStatus(dir, agent, state.sourceRef)
    expect(syncRef).toBe(state.sourceRef)
  })
})

describe('getAgentWorkSummary', () => {
  it('summarizes committed + uncommitted work against the seed for a local agent', async () => {
    await registerLocalAgentClone('alice', 'a1')
    const repoDir = getAgentRepoDir(dir, 'a1')
    // One commit on top of seed, plus an uncommitted edit to a tracked file.
    await writeFile(join(repoDir, 'feature.txt'), 'x\ny\n')
    await execa('git', ['add', '-A'], { cwd: repoDir })
    await execa('git', ['commit', '-m', 'feat'], { cwd: repoDir })
    await writeFile(join(repoDir, 'README.md'), '# Test\nmore\n')

    const state = await loadState(dir)
    const summary = await getAgentWorkSummary(dir, state.id, state.agents.alice)
    expect(summary).not.toBeNull()
    expect(summary!.commits).toBe(1)
    expect(summary!.files).toBe(2) // feature.txt + README.md
    expect(summary!.insertions).toBeGreaterThanOrEqual(3)
  })

  it('reports zero work for a freshly cloned local agent at its seed', async () => {
    await registerLocalAgentClone('bob', 'b1')
    const state = await loadState(dir)
    expect(await getAgentWorkSummary(dir, state.id, state.agents.bob)).toEqual({
      files: 0,
      insertions: 0,
      deletions: 0,
      commits: 0,
    })
  })

  it('sums remote tracked + untracked work for an SSH agent', async () => {
    const transport = {
      exec: vi.fn(async (cmd: string) => {
        if (cmd.includes('diff --numstat')) return '2\t1\tfile.ts\n-\t-\timg.png\n'
        if (cmd.includes('ls-files --others')) return '2\n'
        if (cmd.includes('rev-list --count')) return '3\n'
        return ''
      }),
    } as unknown as SSHTransport
    mockedGetSSH.mockReturnValue(transport)
    await registerSSHAgent('remote', 'r1', 'seedsha')

    const state = await loadState(dir)
    const summary = await getAgentWorkSummary(dir, state.id, state.agents.remote)
    // 2 tracked (file.ts + binary img.png) + 2 untracked = 4 files; binary adds no line deltas.
    expect(summary).toEqual({ files: 4, insertions: 2, deletions: 1, commits: 3 })
  })

  it('returns null when the agent repo cannot be read', async () => {
    const state = await loadState(dir)
    const ghost = {
      id: 'no-such-id',
      name: 'ghost',
      seedCommit: 'x',
      syncRef: state.sourceRef,
      createdAt: '2024-01-01T00:00:00.000Z',
      location: { type: 'local' },
    } as AgentState
    expect(await getAgentWorkSummary(dir, state.id, ghost)).toBeNull()
  })
})

describe('pruneAgentMailboxCaches', () => {
  // Mark parcels as ones the agent opened or deliberately closed — the ledger `agent.sh` writes,
  // and the signal that separates a genuine archive entry from work closed without being read.
  async function markOpened(agentId: string, ...names: string[]): Promise<void> {
    const { getAgentHandoffInOpenedLedgerPath } = await import('@quimbyhq/paths')
    const path = getAgentHandoffInOpenedLedgerPath(dir, agentId)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, `${names.join('\n')}\n`)
  }

  it('keeps a processed parcel the agent never opened, so the sweep cannot destroy unread work', async () => {
    const processed = getAgentHandoffInProcessedDir(dir, 'gc-id')
    await mkdir(join(processed, 'review-read'), { recursive: true })
    await mkdir(join(processed, 'review-buried'), { recursive: true })
    await markOpened('gc-id', 'review-read')
    const state = await loadState(dir)
    state.agents.led = { id: 'gc-id', name: 'led', location: { type: 'local' } } as AgentState

    await pruneAgentMailboxCaches(dir, state.agents.led, state.id)

    expect(await exists(join(processed, 'review-read'))).toBe(false)
    // Closed without ever being read — it is unread work, not cache, so the GC leaves it alone.
    expect(await exists(join(processed, 'review-buried'))).toBe(true)
  })

  it('records processed parcel names in the ledger before sweeping them', async () => {
    const { getAgentHandoffInProcessedLedgerPath } = await import('@quimbyhq/paths')
    await mkdir(join(getAgentHandoffInProcessedDir(dir, 'gc-id'), 'review-abc123'), {
      recursive: true,
    })
    await markOpened('gc-id', 'review-abc123')
    const state = await loadState(dir)
    state.agents.led = { id: 'gc-id', name: 'led', location: { type: 'local' } } as AgentState

    await pruneAgentMailboxCaches(dir, state.agents.led, state.id)

    // the parcel is gone, but its NAME survives — the reply-interrupt correlation still resolves
    expect(await exists(join(getAgentHandoffInProcessedDir(dir, 'gc-id'), 'review-abc123'))).toBe(
      false,
    )
    expect(await readFile(getAgentHandoffInProcessedLedgerPath(dir, 'gc-id'), 'utf-8')).toContain(
      'review-abc123',
    )
  })

  it('sweeps out/sent and in/processed but leaves active parcels, assignment, and status', async () => {
    await registerLocalAgentClone('carol', 'carol-id')
    const agentDir = getAgentDir(dir, 'carol-id')
    // Archives to sweep:
    await mkdir(join(getAgentHandoffOutSentDir(dir, 'carol-id'), 'reviewer'), { recursive: true })
    await mkdir(join(getAgentHandoffInProcessedDir(dir, 'carol-id'), 'builder-abc'), {
      recursive: true,
    })
    await markOpened('carol-id', 'builder-abc')
    // Active mailbox that must survive:
    await mkdir(join(agentDir, 'handoff', 'out', 'queued', 'reviewer'), { recursive: true })
    await mkdir(join(agentDir, 'handoff', 'in', 'received', 'builder-xyz'), { recursive: true })
    await writeFile(join(agentDir, 'assignment.md'), 'do the thing')

    const agent = (await loadState(dir)).agents.carol
    await pruneAgentMailboxCaches(dir, agent, 'proj-id')

    expect(await exists(getAgentHandoffOutSentDir(dir, 'carol-id'))).toBe(false)
    expect(await exists(join(getAgentHandoffInProcessedDir(dir, 'carol-id'), 'builder-abc'))).toBe(
      false,
    )
    expect(await exists(join(agentDir, 'handoff', 'out', 'queued', 'reviewer'))).toBe(true)
    expect(await exists(join(agentDir, 'handoff', 'in', 'received', 'builder-xyz'))).toBe(true)
    expect(await exists(join(agentDir, 'assignment.md'))).toBe(true)
  })

  it('keeps a processed parcel until it has been done for the retention window', async () => {
    const processed = getAgentHandoffInProcessedDir(dir, 'gc-id')
    await mkdir(join(processed, 'closed-long-ago'), { recursive: true })
    await mkdir(join(processed, 'closed-just-now'), { recursive: true })
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000)
    await utimes(join(processed, 'closed-long-ago'), tenDaysAgo, tenDaysAgo)
    await markOpened('gc-id', 'closed-long-ago', 'closed-just-now')
    const state = await loadState(dir)
    state.agents.led = { id: 'gc-id', name: 'led', location: { type: 'local' } } as AgentState

    await pruneAgentMailboxCaches(dir, state.agents.led, state.id, 7 * 24 * 60 * 60 * 1000)

    expect(await exists(join(processed, 'closed-long-ago'))).toBe(false)
    // Closed minutes ago: a sync that runs because the base moved must not take it from the agent.
    expect(await exists(join(processed, 'closed-just-now'))).toBe(true)
  })

  it('applies the retention window to the remote sweep as a find -mmin age test', async () => {
    const { transport, calls } = fakeSSHTransport('')
    mockedGetSSH.mockReturnValue(transport)
    await registerSSHAgent('remo', 'remo-id', 'seed-sha')
    const agent = (await loadState(dir)).agents.remo

    await pruneAgentMailboxCaches(dir, agent, 'proj-id', 7 * 24 * 60 * 60 * 1000)

    expect(calls.some((c) => c.includes('-mmin +10080'))).toBe(true)
  })

  it('rm -rf the remote out/sent and in/processed over transport for an SSH agent', async () => {
    const { transport, calls } = fakeSSHTransport('')
    mockedGetSSH.mockReturnValue(transport)
    await registerSSHAgent('remo', 'remo-id', 'seed-sha')
    const agent = (await loadState(dir)).agents.remo

    await pruneAgentMailboxCaches(dir, agent, 'proj-id')

    expect(calls.some((c) => c.includes('rm -rf') && c.includes('/handoff/out/sent'))).toBe(true)
    expect(calls.some((c) => c.includes('/handoff/in/processed'))).toBe(true)
    // The remote sweep must consult `.opened` per parcel, not blanket-remove the directory —
    // the same unread-work exemption the local path applies.
    expect(calls.some((c) => c.includes('/handoff/in/.opened'))).toBe(true)
  })
})

describe('syncAgent', () => {
  it('refreshes the scaffold even when the sync itself fails, so a skipped agent is not frozen', async () => {
    await registerLocalAgentClone('builder', 'builder-id')
    await registerLocalAgentClone('integration', 'integration-id')
    await advanceHost('feature')
    // `builder`'s baked roster predates `integration` — the state a `quimby add` always leaves,
    // since it rewrites only the NEW agent's scaffold.
    const shPath = join(getAgentDir(dir, 'builder-id'), 'agent.sh')
    await writeFile(shPath, "QA_ROSTER='review'\n")
    // Wedge its repo so runSyncAlgorithm throws: under `--all` this is a `skipped` agent, and the
    // refresh used to sit downstream of the throw, so it never ran for exactly the agents most
    // likely to be stale.
    await mkdir(join(getAgentRepoDir(dir, 'builder-id'), '.git', 'rebase-merge'), {
      recursive: true,
    })

    await expect(syncAgent(dir, 'builder')).rejects.toThrow()

    expect(await readFile(shPath, 'utf-8')).toContain('integration')
  })

  it('warns rather than silently swallowing a scaffold refresh that failed', async () => {
    await registerLocalAgentClone('review', 'review-id')
    await advanceHost('feature')
    // A directory where the tool file belongs makes the write fail — standing in for the real
    // causes (a read-only mount, a stale guest dentry). The sync must still succeed…
    const shPath = join(getAgentDir(dir, 'review-id'), 'agent.sh')
    await rm(shPath, { force: true })
    await mkdir(shPath, { recursive: true })
    const warnings: string[] = []

    const result = await syncAgent(dir, 'review', {
      reporter: { ...silentReporter, warn: (m: string) => warnings.push(m) },
    })

    // …but say so, or "sync said it worked" is not evidence the agent's agent.sh was rewritten.
    expect(result.newSeed).toBeTruthy()
    expect(warnings.join('\n')).toContain('could not refresh its scaffold')
  })

  it('refreshes the coordination edges from quimby.yaml, so a graph edit needs no rebuild', async () => {
    await registerLocalAgentClone('review', 'review-id')
    await writeFile(
      join(dir, 'quimby.yaml'),
      'presets:\n  fleet:\n    agents:\n      review:\n        directs: ["@builder"]\n',
    )
    await advanceHost('feature')

    const result = await syncAgent(dir, 'review')

    expect(result.edgesUpdated).toBe(true)
    expect((await loadState(dir)).agents.review.directs).toEqual(['@builder'])
  })

  it('refreshes a stale role from config, so a @role layout slot stops silently omitting it', async () => {
    await registerLocalAgentClone('builder2', 'builder2-id')
    // Created before its entry named a role (or by a bare `quimby add`) — the drift that makes
    // `@builder` quietly resolve to a subset of the pool.
    await writeFile(
      join(dir, 'quimby.yaml'),
      'presets:\n  fleet:\n    agents:\n      builder2:\n        role: builder\n',
    )
    await advanceHost('feature')

    const result = await syncAgent(dir, 'builder2')

    expect(result.edgesUpdated).toBe(true)
    expect((await loadState(dir)).agents.builder2.role).toBe('builder')
  })

  it('prunes the out/sent and in/processed caches after a successful sync', async () => {
    await registerLocalAgentClone('gc', 'gc-id')
    await mkdir(join(getAgentHandoffOutSentDir(dir, 'gc-id'), 'reviewer'), { recursive: true })
    const processed = getAgentHandoffInProcessedDir(dir, 'gc-id')
    await mkdir(join(processed, 'builder-abc'), { recursive: true })
    await mkdir(join(processed, 'builder-recent'), { recursive: true })
    // Past the default 7-day retention window; `builder-recent` was closed just now.
    const longAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
    await utimes(join(processed, 'builder-abc'), longAgo, longAgo)
    const { getAgentHandoffInOpenedLedgerPath } = await import('@quimbyhq/paths')
    await writeFile(
      getAgentHandoffInOpenedLedgerPath(dir, 'gc-id'),
      'builder-abc\nbuilder-recent\n',
    )
    await advanceHost('feature')

    await syncAgent(dir, 'gc')

    expect(await exists(getAgentHandoffOutSentDir(dir, 'gc-id'))).toBe(false)
    expect(await exists(join(processed, 'builder-abc'))).toBe(false)
    expect(await exists(join(processed, 'builder-recent'))).toBe(true)
  })

  it('throws a clear error when the sync ref does not resolve', async () => {
    await addAgent(dir, 'alice')
    await setAgentSyncRef(dir, 'alice', 'no-such-branch')
    await expect(syncAgent(dir, 'alice')).rejects.toThrow(/doesn't resolve/)
  })

  it('fast-forwards a local agent onto the advanced host and persists the seed', async () => {
    await registerLocalAgentClone('alice', 'alice-id')
    const head = await advanceHost('feature')

    const result = await syncAgent(dir, 'alice')

    expect(result).toEqual({
      newSeed: head,
      rebased: false,
      commitsReplayed: 0,
      baseCommit: head,
      applied: true,
      edgesUpdated: false,
    })
    // the seed is persisted and the tag moved in the agent's clone
    expect((await loadState(dir)).agents.alice.seedCommit).toBe(head)
    const repoDir = getAgentRepoDir(dir, 'alice-id')
    expect((await execa('git', ['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim()).toBe(head)
    expect((await execa('git', ['rev-parse', 'quimby/seed'], { cwd: repoDir })).stdout.trim()).toBe(
      head,
    )
    // and the delivery ref is there for the agent to compare itself against
    expect((await execa('git', ['rev-parse', 'quimby/base'], { cwd: repoDir })).stdout.trim()).toBe(
      head,
    )
  })

  // The routine path must not rewrite a working agent's history. This is the regression test for
  // the silent revert: the old algorithm stashed the agent's pre-sync tree and popped it back over
  // the newly-landed base, so a clean pop reinstated stale copies with no conflict and no signal.
  it('delivers the base but does not touch a dirty agent with commits of its own', async () => {
    await registerLocalAgentClone('carol', 'carol-id')
    const repoDir = getAgentRepoDir(dir, 'carol-id')
    // the agent is mid-arc: one commit of its own, plus an uncommitted edit
    await writeFile(join(repoDir, 'agent-work.ts'), 'export const mine = 1\n')
    await execa('git', ['add', '-A'], { cwd: repoDir })
    await execa('git', ['commit', '-m', 'agent work'], { cwd: repoDir })
    const agentHead = (await execa('git', ['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim()
    await writeFile(join(repoDir, 'in-flight.ts'), 'half a thought\n')

    const head = await advanceHost('feature')
    const result = await syncAgent(dir, 'carol')

    expect(result.applied).toBe(false)
    expect(result.deferred).toBe('commits')
    expect(result.baseCommit).toBe(head)
    // HEAD, the seed, and the uncommitted file are all exactly as the agent left them
    expect((await execa('git', ['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim()).toBe(
      agentHead,
    )
    expect((await loadState(dir)).agents.carol.seedCommit).not.toBe(head)
    expect(await readFile(join(repoDir, 'in-flight.ts'), 'utf8')).toBe('half a thought\n')
    // nothing was stashed, so nothing can be restored stale over the new base
    expect((await execa('git', ['stash', 'list'], { cwd: repoDir })).stdout.trim()).toBe('')
    // but the base IS delivered, so the agent can see what it is behind
    expect((await execa('git', ['rev-parse', 'quimby/base'], { cwd: repoDir })).stdout.trim()).toBe(
      head,
    )
  })

  it('is a no-op when the agent is already at the host tip', async () => {
    await registerLocalAgentClone('bob', 'bob-id')
    const seed = (await loadState(dir)).agents.bob.seedCommit

    const result = await syncAgent(dir, 'bob')

    expect(result).toEqual({
      newSeed: seed,
      rebased: false,
      reconciled: false,
      commitsReplayed: 0,
      baseCommit: seed,
      applied: true,
      edgesUpdated: false,
    })
  })

  // The remote project root is keyed by PROJECT, so every SSH agent on a host resolves to the same
  // destination. Without a shared memo an 8-agent `sync --all` rsyncs the identical tree 8 times.
  it('pushes the project once per remote destination when a sweep shares a memo', async () => {
    const { transport } = fakeSSHTransport('')
    mockedGetSSH.mockReturnValue(transport)
    await registerSSHAgent('remo1', 'remo1-id', 'oldseed0000')
    await registerSSHAgent('remo2', 'remo2-id', 'oldseed0000')
    const syncedProjects = new Set<string>()

    await syncAgent(dir, 'remo1', { syncedProjects })
    await syncAgent(dir, 'remo2', { syncedProjects })

    expect(transport.syncProjectTo).toHaveBeenCalledTimes(1)
  })

  // The memo is only sound while the host tip holds still, and with auto-integration or an
  // ordinary mid-sweep commit it does not. A later agent then resolves a target the one memoized
  // push never carried, its fetch cannot see it, and it falls out as `diverged` with the seed
  // unadvanced — the "--all left it behind but syncing it alone fixed it" report.
  it('pushes again when the host tip moves mid-sweep, so a later agent is not left behind', async () => {
    const { transport } = fakeSSHTransport('')
    mockedGetSSH.mockReturnValue(transport)
    await registerSSHAgent('remo1', 'remo1-id', 'oldseed0000')
    await registerSSHAgent('remo2', 'remo2-id', 'oldseed0000')
    const syncedProjects = new Set<string>()

    await syncAgent(dir, 'remo1', { syncedProjects })
    await advanceHost('landed-mid-sweep')
    await syncAgent(dir, 'remo2', { syncedProjects })

    expect(transport.syncProjectTo).toHaveBeenCalledTimes(2)
  })

  it('pushes the project for every agent when no memo is supplied (single-agent sync)', async () => {
    const { transport } = fakeSSHTransport('')
    mockedGetSSH.mockReturnValue(transport)
    await registerSSHAgent('remo1', 'remo1-id', 'oldseed0000')
    await registerSSHAgent('remo2', 'remo2-id', 'oldseed0000')

    await syncAgent(dir, 'remo1')
    await syncAgent(dir, 'remo2')

    expect(transport.syncProjectTo).toHaveBeenCalledTimes(2)
  })

  // `saveState` rewrites the WHOLE file, and the load it writes back sits behind every SSH round
  // trip the sync just made. A concurrent writer in that window (the server runs this same sweep,
  // and nothing locks state.yaml) had its advances for OTHER agents silently reverted — a fleet
  // reported as behind moments after being synced.
  it('does not clobber a concurrent write to another agent made while it was syncing', async () => {
    const { transport } = fakeSSHTransport('')
    await registerSSHAgent('remote', 'remote-id', 'oldseed0000')
    await registerSSHAgent('peer', 'peer-id', 'oldseed0000')
    // `syncProjectTo` runs after `syncAgent` has loaded state and well before it writes back, so it
    // is the real window — this is a second process advancing `peer` mid-sync.
    vi.mocked(transport.syncProjectTo).mockImplementation(async () => {
      const concurrent = await loadState(dir)
      concurrent.agents.peer.seedCommit = 'advanced-by-the-other-sweep'
      await saveState(dir, concurrent)
    })
    mockedGetSSH.mockReturnValue(transport)

    await syncAgent(dir, 'remote')

    const after = await loadState(dir)
    expect(after.agents.peer.seedCommit).toBe('advanced-by-the-other-sweep')
    // …and this agent's own advance still landed.
    expect(after.agents.remote.seedCommit).not.toBe('oldseed0000')
  })

  // `quimby serve`'s base watcher runs this exact sweep whenever the host tip moves, which is the
  // moment a user is most likely to type `quimby sync` too. Git ref updates are compare-and-swap,
  // so the loser died with `cannot lock ref 'refs/tags/quimby/seed': is at <new> but expected
  // <old>` and was reported as skipped, having in fact been synced fine by the winner.
  it('holds an exclusive lock on the agent for the whole sync', async () => {
    const { transport } = fakeSSHTransport('')
    await registerSSHAgent('remote', 'remote-id', 'oldseed0000')
    let heldDuringPush = false
    // The push runs inside the agent lock, so it is a point the lock must already be taken at.
    vi.mocked(transport.syncProjectTo).mockImplementation(async () => {
      heldDuringPush = await exists(getAgentSyncLockDir(dir, 'remote'))
    })
    mockedGetSSH.mockReturnValue(transport)

    await syncAgent(dir, 'remote')

    expect(heldDuringPush).toBe(true)
    // …and released afterwards, or the next sync would wait out the full timeout for nothing.
    expect(await exists(getAgentSyncLockDir(dir, 'remote'))).toBe(false)
  })

  it('reports contention plainly when another process holds the agent, rather than half-syncing', async () => {
    const { transport } = fakeSSHTransport('')
    await registerSSHAgent('remote', 'remote-id', 'oldseed0000')
    mockedGetSSH.mockReturnValue(transport)
    // Stand in for a `quimby serve` poll cycle already syncing this agent.
    await mkdir(getAgentSyncLockDir(dir, 'remote'), { recursive: true })

    await expect(syncAgent(dir, 'remote', { lockWaitMs: 50 })).rejects.toThrow(
      /being synced by another quimby process/,
    )

    expect(transport.syncProjectTo).not.toHaveBeenCalled()
  })

  // The agent is a live process in its own repo and moves `quimby/seed` itself when it applies a
  // delivered base. That racer is inside the sandbox, so no host-side lock can exclude it — the
  // tag move has to treat "already exactly where I wanted it" as success.
  it('treats a tag move that lost the race, but landed where it wanted, as success', async () => {
    await registerLocalAgentClone('review', 'review-id')
    const head = await advanceHost('feature')
    const repoDir = getAgentRepoDir(dir, 'review-id')
    // `./agent.sh rebase` got there first: the tag is already at the target, and the host's own
    // `git tag -f` racing that dies with "cannot lock ref".
    await execa('git', ['fetch', 'origin'], { cwd: repoDir })
    await execa('git', ['tag', '-f', 'quimby/seed', head], { cwd: repoDir })
    await execa('git', ['tag', '-f', 'quimby/base', head], { cwd: repoDir })
    tagForceFailure.error = new Error(
      `cannot lock ref 'refs/tags/quimby/seed': is at ${head} but expected 3db6cf2c`,
    )

    const result = await syncAgent(dir, 'review')

    expect(result.newSeed).toBe(head)
  })

  it('still fails a tag move that neither landed nor was already where it wanted', async () => {
    await registerLocalAgentClone('review', 'review-id')
    await advanceHost('feature')
    tagForceFailure.error = new Error('cannot lock ref: unable to write')

    await expect(syncAgent(dir, 'review')).rejects.toThrow('unable to write')
  })

  it('drives the remote git commands over transport for an SSH agent (no local commits)', async () => {
    const { transport, calls } = fakeSSHTransport('') // no commits past seed
    mockedGetSSH.mockReturnValue(transport)
    await registerSSHAgent('remote', 'remote-id', 'oldseed0000')
    const head = (await execa('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim()

    const result = await syncAgent(dir, 'remote')

    expect(result).toEqual({
      newSeed: head,
      rebased: false,
      commitsReplayed: 0,
      baseCommit: head,
      applied: true,
      edgesUpdated: false,
    })
    expect(transport.syncProjectTo).toHaveBeenCalled()
    // exact remote command strings the algorithm's remote adapter must issue
    expect(calls).toContain('git log quimby/seed..HEAD --format=%H')
    expect(calls).toContain('git status --porcelain')
    // The fetch carries its own fallback: a fetch that could not update origin/<ref> because it is
    // ALREADY at the commit we came for has done its job, and only the bookkeeping raced.
    expect(calls.some((c) => c.startsWith('git fetch origin'))).toBe(true)
    expect(calls.some((c) => c.includes(`git cat-file -e ${head}^{commit}`))).toBe(true)
    // the routine advance is a fast-forward, never a reset — a reset would overwrite a
    // concurrent edit with no trace
    expect(calls.some((c) => c.includes(`git merge --ff-only ${head}`))).toBe(true)
    expect(calls.some((c) => c.startsWith('git reset --hard'))).toBe(false)
    // Both tag moves tolerate losing the compare-and-swap to the agent applying the base itself,
    // so long as the tag ends up exactly where this sync wanted it.
    expect(calls.some((c) => c.startsWith(`git tag -f quimby/seed ${head}`))).toBe(true)
    expect(calls.some((c) => c.startsWith(`git tag -f quimby/base ${head}`))).toBe(true)
    expect(calls.some((c) => c.includes(`[ "$(git rev-parse quimby/seed`))).toBe(true)
    // no local commits → fast-forward, never a rebase
    expect(calls.some((c) => c.startsWith('git rebase'))).toBe(false)
  })

  it('stashes, rebases, and pops for an SSH agent with dirty local commits', async () => {
    const { transport, calls } = fakeSSHTransport('h1\nh2') // two commits past seed
    // report a dirty tree so the stash/pop path runs
    ;(transport.exec as ReturnType<typeof vi.fn>).mockImplementation(async (cmd: string) => {
      calls.push(cmd)
      if (cmd.includes('log quimby/seed..HEAD')) return 'h1\nh2'
      if (cmd.includes('status --porcelain')) return ' M file.ts'
      return ''
    })
    mockedGetSSH.mockReturnValue(transport)
    await registerSSHAgent('remote', 'remote-id', 'oldseed0000')
    const head = (await execa('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim()

    const result = await syncAgent(dir, 'remote', { apply: true })

    expect(result).toEqual({
      newSeed: head,
      rebased: true,
      commitsReplayed: 2,
      baseCommit: head,
      applied: true,
      edgesUpdated: false,
    })
    expect(calls).toContain('git stash push --include-untracked -m quimby-sync')
    expect(calls).toContain(`git rebase ${head}`)
    expect(calls).toContain('git stash pop')
  })

  it('refreshes the Quimby-tier scaffold onto the agent dir without clobbering assignment/status', async () => {
    await registerLocalAgentClone('scaf', 'scaf-id')
    const agentDir = getAgentDir(dir, 'scaf-id')
    // pre-existing task/status the refresh must leave untouched
    await writeFile(join(agentDir, 'assignment.md'), 'MY TASK')
    await writeFile(join(agentDir, 'status.md'), 'working')
    await advanceHost('feature')

    await syncAgent(dir, 'scaf')

    // generated instruction + tool files land (or are refreshed) on disk
    expect(await exists(join(agentDir, 'CLAUDE.md'))).toBe(true)
    expect(await exists(join(agentDir, 'AGENTS.md'))).toBe(true)
    expect(await exists(join(agentDir, 'agent.sh'))).toBe(true)
    // …but the refresh writes only generated files — the agent's task and status survive
    expect(await readFile(join(agentDir, 'assignment.md'), 'utf8')).toBe('MY TASK')
    expect(await readFile(join(agentDir, 'status.md'), 'utf8')).toBe('working')
  })

  it('writes the refreshed scaffold over transport for an SSH agent', async () => {
    const { transport, files } = fakeSSHTransport('') // no commits past seed
    mockedGetSSH.mockReturnValue(transport)
    await registerSSHAgent('remote', 'remote-id', 'oldseed0000')

    await syncAgent(dir, 'remote')

    const written = Object.keys(files)
    expect(written.some((p) => p.endsWith('/CLAUDE.md'))).toBe(true)
    expect(written.some((p) => p.endsWith('/AGENTS.md'))).toBe(true)
    expect(written.some((p) => p.endsWith('/agent.sh'))).toBe(true)
  })
})
