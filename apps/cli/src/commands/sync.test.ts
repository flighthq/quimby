import { afterEach, describe, expect, it, vi } from 'vitest'

const syncAgents = vi.hoisted(() => vi.fn())
const offerConflictNudge = vi.hoisted(() => vi.fn(async () => true))
const offerApplyBaseNudge = vi.hoisted(() => vi.fn(async () => true))
const offerApplyBaseNudgeAll = vi.hoisted(() => vi.fn(async () => 0))

vi.mock('../conflictNudge', () => ({
  offerApplyBaseNudge,
  offerApplyBaseNudgeAll,
  offerConflictNudge,
}))

vi.mock('@quimbyhq/workspace', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  resolveWorkspace: vi.fn(async () => ({
    state: { id: 'proj-id', agents: {} },
    repoRoot: '/fake/root',
  })),
}))
// Default syncAgents to the real implementation so the existing validation tests
// (name-or-all required, not-found) keep exercising real behavior; the dedupe test
// overrides per-call.
vi.mock('@quimbyhq/agent', async (importOriginal) => {
  const actual = (await importOriginal()) as { syncAgents: typeof syncAgents }
  syncAgents.mockImplementation(actual.syncAgents as never)
  return { ...actual, syncAgents }
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('runSyncCommand', () => {
  it('offers the resolve-conflict nudge when a rebase conflict rolls back cleanly', async () => {
    const { SyncConflictError } = await import('@quimbyhq/errors')
    const workspace = await import('@quimbyhq/workspace')
    vi.mocked(workspace.resolveWorkspace).mockResolvedValueOnce({
      state: {
        id: 'proj-id',
        sourceRef: 'main',
        agents: { builder: { id: 'b', name: 'builder', syncRef: 'main' } },
      },
      repoRoot: '/fake/root',
    } as never)
    syncAgents.mockRejectedValueOnce(new SyncConflictError('conflicts with main', true))

    const { default: cmd } = await import('./sync')
    await expect(
      cmd.run!({ args: { agent: 'builder', all: false, force: false, current: false } } as never),
    ).rejects.toThrow(/conflicts with main/)

    expect(offerConflictNudge).toHaveBeenCalledWith(
      expect.objectContaining({
        displayName: 'builder',
        syncRef: 'main',
        whenNonInteractive: 'print',
      }),
    )
  })

  // Naming one agent is close to deciding to wake it; a sweep is housekeeping. So the single sync
  // still asks, `--all` only says how, and --nudge / --no-nudge settle it either way.
  describe('nudge default', () => {
    async function deferAll(args: Record<string, unknown>) {
      const workspace = await import('@quimbyhq/workspace')
      vi.mocked(workspace.resolveWorkspace).mockResolvedValueOnce({
        state: {
          id: 'proj-id',
          agents: { a: { id: 'a', name: 'a' }, b: { id: 'b', name: 'b' } },
        },
        repoRoot: '/fake/root',
      } as never)
      const names = args.all ? ['a', 'b'] : [args.agent as string]
      syncAgents.mockResolvedValueOnce(names.map((name) => ({ name, outcome: 'delivered' })))
      const { default: cmd } = await import('./sync')
      await cmd.run!({ args: { all: false, force: false, current: false, ...args } } as never)
    }

    it('asks for a single agent', async () => {
      await deferAll({ agent: 'a' })
      expect(offerApplyBaseNudge).toHaveBeenCalledWith(
        expect.objectContaining({ decided: undefined }),
      )
    })

    it('only prints for --all', async () => {
      await deferAll({ all: true })
      expect(offerApplyBaseNudgeAll).toHaveBeenCalledWith(
        expect.objectContaining({ decided: 'print' }),
      )
    })

    it('wakes without asking with --nudge, and never with --no-nudge', async () => {
      await deferAll({ all: true, nudge: true })
      expect(offerApplyBaseNudgeAll).toHaveBeenLastCalledWith(
        expect.objectContaining({ decided: 'nudge' }),
      )
      await deferAll({ agent: 'a', nudge: false })
      expect(offerApplyBaseNudge).toHaveBeenLastCalledWith(
        expect.objectContaining({ decided: 'print' }),
      )
    })
  })

  it('does not offer a nudge when the agent repo is wedged (agentClean false)', async () => {
    const { SyncConflictError } = await import('@quimbyhq/errors')
    const workspace = await import('@quimbyhq/workspace')
    vi.mocked(workspace.resolveWorkspace).mockResolvedValueOnce({
      state: {
        id: 'proj-id',
        sourceRef: 'main',
        agents: { builder: { id: 'b', name: 'builder' } },
      },
      repoRoot: '/fake/root',
    } as never)
    syncAgents.mockRejectedValueOnce(new SyncConflictError('wedged', false))

    const { default: cmd } = await import('./sync')
    await expect(
      cmd.run!({ args: { agent: 'builder', all: false, force: false, current: false } } as never),
    ).rejects.toThrow(/wedged/)
    expect(offerConflictNudge).not.toHaveBeenCalled()
  })

  it('is a function', async () => {
    const { default: cmd } = await import('./sync')
    expect(typeof cmd.run).toBe('function')
  })

  it('requires a name or --all', async () => {
    const { default: cmd } = await import('./sync')
    await expect(cmd.run!({ args: { all: false, force: false } } as never)).rejects.toThrow(
      'Specify',
    )
  })

  it('throws when the agent does not exist', async () => {
    const { default: cmd } = await import('./sync')
    await expect(
      cmd.run!({ args: { agent: 'ghost', all: false, force: false } } as never),
    ).rejects.toThrow('not found')
  })

  it('dedupes positionals and forwards the flags into syncAgents', async () => {
    // Resolve to an empty outcome list, which is what the real syncAgents returns — mocking it as
    // `undefined` was drift that hid the command's use of the return value.
    syncAgents.mockResolvedValueOnce([] as never)
    const { default: cmd } = await import('./sync')
    await cmd.run!({
      args: {
        agent: 'a',
        _: ['a', 'b', 'a'],
        all: false,
        force: true,
        base: 'release',
        current: true,
      },
    } as never)
    expect(syncAgents).toHaveBeenCalledTimes(1)
    expect(syncAgents.mock.calls[0][0]).toMatchObject({
      names: ['a', 'b'],
      all: false,
      force: true,
      base: 'release',
      current: true,
    })
  })
})
