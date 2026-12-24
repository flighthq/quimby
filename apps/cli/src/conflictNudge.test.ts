import type { AgentState } from '@quimbyhq/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const confirm = vi.hoisted(() => vi.fn())
const hasAgentSession = vi.hoisted(() => vi.fn(async () => true))
const nudgeAgentSession = vi.hoisted(() => vi.fn(async () => {}))
const info = vi.hoisted(() => vi.fn())

vi.mock('@clack/prompts', () => ({ confirm, isCancel: (v: unknown) => v === Symbol.for('cancel') }))
vi.mock('@quimbyhq/session', () => ({ hasAgentSession, nudgeAgentSession }))
vi.mock('@quimbyhq/utils', () => ({ logger: { info } }))

const {
  applyBaseNudgeCommand,
  conflictNudgeCommand,
  offerApplyBaseNudge,
  offerApplyBaseNudgeAll,
  offerConflictNudge,
} = await import('./conflictNudge')

const agent = { id: 'a1', name: 'builder', tmux: true } as AgentState

let prevOut: boolean | undefined
let prevIn: boolean | undefined

function setTTY(value: boolean): void {
  process.stdout.isTTY = value
  process.stdin.isTTY = value
}

beforeEach(() => {
  prevOut = process.stdout.isTTY
  prevIn = process.stdin.isTTY
  confirm.mockReset()
  hasAgentSession.mockReset()
  hasAgentSession.mockResolvedValue(true)
  nudgeAgentSession.mockReset()
  info.mockReset()
})

afterEach(() => {
  process.stdout.isTTY = prevOut as boolean
  process.stdin.isTTY = prevIn as boolean
})

describe('applyBaseNudgeCommand', () => {
  // `sync --nudge` re-delivers (a no-op for an agent already holding the base) and wakes it, which
  // is shorter to type than the courier text and cannot drift from what the prompt would have sent.
  it('points at sync --nudge', () => {
    expect(applyBaseNudgeCommand('builder')).toContain('quimby sync builder --nudge')
  })
})

// The deliver-vs-apply split made the CONFLICT offer unreachable for the common case: a routine
// sync no longer attempts the rebase, so it cannot fail, so that prompt never appears. Without
// this offer, syncing a busy agent delivers the base and leaves nobody able to tell it to take one.
describe('offerApplyBaseNudge', () => {
  it('nudges (forced) when the user accepts', async () => {
    setTTY(true)
    confirm.mockResolvedValue(true)

    expect(
      await offerApplyBaseNudge({ agent, displayName: 'builder', whenNonInteractive: 'print' }),
    ).toBe(true)
    expect(nudgeAgentSession).toHaveBeenCalledWith(expect.objectContaining({ force: true }))
    // it must name the TOOL, not a raw git rebase — the tool is what refuses on a dirty tree
    expect(nudgeAgentSession).toHaveBeenCalledWith(
      expect.objectContaining({ courier: expect.stringContaining('./agent.sh rebase') }),
    )
  })

  // It used to print `(N commit(s) behind)` from the sync outcome's `commitsReplayed` — the agent's
  // OWN commits since its seed, which is what TRIGGERED the deferral, not a distance from the base.
  // The dirty deferral has that count at zero, so the prompt read `(0 commit(s) behind)`: a number
  // that was neither true nor the reason.
  it('names a dirty tree as the reason, and the flag that gets past it', async () => {
    setTTY(true)
    confirm.mockResolvedValue(true)
    await offerApplyBaseNudge({
      agent,
      displayName: 'builder',
      deferred: 'dirty',
      whenNonInteractive: 'print',
    })
    const asked = String(confirm.mock.calls[0][0].message)
    expect(asked).toContain('its tree is dirty')
    // The obvious action cannot work here — the tool refuses on a dirty tree — so the offer has to
    // name the one that can.
    expect(asked).toContain('quimby sync builder --apply')
    expect(asked).not.toContain('behind')
  })

  it('names the agent’s own commits as the reason when that is what deferred it', async () => {
    setTTY(true)
    confirm.mockResolvedValue(true)
    await offerApplyBaseNudge({
      agent,
      displayName: 'builder',
      deferred: 'commits',
      whenNonInteractive: 'print',
    })
    const asked = String(confirm.mock.calls[0][0].message)
    expect(asked).toContain('commits of its own')
    expect(asked).not.toContain('behind')
  })

  it('only prints when there is no TTY — waking an agent stays the user’s call', async () => {
    setTTY(false)
    expect(
      await offerApplyBaseNudge({ agent, displayName: 'builder', whenNonInteractive: 'print' }),
    ).toBe(false)
    expect(nudgeAgentSession).not.toHaveBeenCalled()
    expect(info).toHaveBeenCalledWith(expect.stringContaining('quimby sync builder --nudge'))
  })

  it('does what the caller decided, without asking, TTY or not', async () => {
    setTTY(true)
    expect(
      await offerApplyBaseNudge({
        agent,
        displayName: 'builder',
        whenNonInteractive: 'print',
        decided: 'nudge',
      }),
    ).toBe(true)
    expect(
      await offerApplyBaseNudge({
        agent,
        displayName: 'builder',
        whenNonInteractive: 'print',
        decided: 'print',
      }),
    ).toBe(false)
    expect(confirm).not.toHaveBeenCalled()
    expect(nudgeAgentSession).toHaveBeenCalledTimes(1)
  })

  it('prints the paste-able command when the user declines', async () => {
    setTTY(true)
    confirm.mockResolvedValue(false)
    expect(
      await offerApplyBaseNudge({ agent, displayName: 'builder', whenNonInteractive: 'print' }),
    ).toBe(false)
    expect(nudgeAgentSession).not.toHaveBeenCalled()
    expect(info).toHaveBeenCalledWith(expect.stringContaining('quimby sync builder --nudge'))
  })

  // Diverged means nothing to replay: a wake cannot help, so it is not offered at all.
  it('offers nothing for a diverged agent', async () => {
    setTTY(true)
    expect(
      await offerApplyBaseNudge({
        agent,
        displayName: 'builder',
        whenNonInteractive: 'print',
        deferred: 'diverged',
      }),
    ).toBe(false)
    expect(confirm).not.toHaveBeenCalled()
    expect(nudgeAgentSession).not.toHaveBeenCalled()
  })

  // A stopped agent has no prompt to type into, and it will apply the base itself on next run —
  // so this reports that rather than implying the base is stuck.
  it('reports how it resolves itself when the agent is not running', async () => {
    hasAgentSession.mockResolvedValue(false)
    expect(
      await offerApplyBaseNudge({ agent, displayName: 'builder', whenNonInteractive: 'print' }),
    ).toBe(false)
    expect(info).toHaveBeenCalledWith(expect.stringContaining("isn't running"))
    expect(nudgeAgentSession).not.toHaveBeenCalled()
  })
})

// `sync --all` deferring several agents used to print a count and stop, so the sweep looked broken
// next to a single `quimby sync <agent>` — which defers identically and only LOOKS successful
// because it goes on to offer this nudge. One prompt for the set closes that gap without
// reintroducing a prompt per agent.
describe('offerApplyBaseNudgeAll', () => {
  const two = [
    { agent, displayName: 'foreman' },
    { agent: { id: 'b2', name: 'builder2', tmux: true } as AgentState, displayName: 'builder2' },
  ]

  it('asks once for the whole set, then nudges each agent', async () => {
    setTTY(true)
    confirm.mockResolvedValue(true)

    expect(await offerApplyBaseNudgeAll({ agents: two, whenNonInteractive: 'print' })).toBe(2)
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(nudgeAgentSession).toHaveBeenCalledTimes(2)
    expect(nudgeAgentSession).toHaveBeenCalledWith(expect.objectContaining({ force: true }))
  })

  it('names the agents in the prompt, so it is clear what is being woken', async () => {
    setTTY(true)
    confirm.mockResolvedValue(true)
    await offerApplyBaseNudgeAll({ agents: two, whenNonInteractive: 'print' })
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('foreman, builder2') }),
    )
  })

  it('nudges nothing and prints the one command that would, when declined', async () => {
    setTTY(true)
    confirm.mockResolvedValue(false)
    expect(await offerApplyBaseNudgeAll({ agents: two, whenNonInteractive: 'print' })).toBe(0)
    expect(nudgeAgentSession).not.toHaveBeenCalled()
    expect(info).toHaveBeenCalledWith(
      expect.stringContaining('quimby sync foreman builder2 --nudge'),
    )
  })

  // A sweep is housekeeping: `sync --all` decides `print` unless --nudge was given, so it never
  // prompts to wake a whole fleet at once — and with --nudge it wakes them without asking.
  it('does what the caller decided, without asking', async () => {
    setTTY(true)
    expect(
      await offerApplyBaseNudgeAll({ agents: two, whenNonInteractive: 'print', decided: 'print' }),
    ).toBe(0)
    expect(
      await offerApplyBaseNudgeAll({ agents: two, whenNonInteractive: 'print', decided: 'nudge' }),
    ).toBe(2)
    expect(confirm).not.toHaveBeenCalled()
  })

  it('only prints when there is no TTY', async () => {
    setTTY(false)
    expect(await offerApplyBaseNudgeAll({ agents: two, whenNonInteractive: 'print' })).toBe(0)
    expect(nudgeAgentSession).not.toHaveBeenCalled()
  })

  // A stopped agent cannot be typed into and applies the base on its next run; it must be named
  // rather than silently dropped from the set the prompt covers.
  it('reports stopped agents separately and prompts only for the live ones', async () => {
    setTTY(true)
    confirm.mockResolvedValue(true)
    hasAgentSession.mockResolvedValueOnce(false).mockResolvedValueOnce(true)

    expect(await offerApplyBaseNudgeAll({ agents: two, whenNonInteractive: 'print' })).toBe(1)
    expect(info).toHaveBeenCalledWith(expect.stringContaining('foreman'))
    expect(nudgeAgentSession).toHaveBeenCalledTimes(1)
  })

  // The reported confusion: diverged agents were lumped in with "applies the base itself on its
  // next run", and the wake line named agents the output had not explained. Grouped by remedy, a
  // diverged agent is never in the wake list, and every name in it appears just above.
  it('groups by what would move each agent, and never offers to wake a diverged one', async () => {
    setTTY(false)
    const mk = (id: string) => ({ id, name: id, tmux: true }) as AgentState
    hasAgentSession.mockImplementation(
      (async (a: AgentState) => a.id !== 'manager' && a.id !== 'auditor') as never,
    )
    await offerApplyBaseNudgeAll({
      agents: [
        { agent: mk('foreman'), displayName: 'foreman', deferred: 'commits', commitsReplayed: 5 },
        { agent: mk('manager'), displayName: 'manager', deferred: 'commits', commitsReplayed: 1 },
        { agent: mk('builder3'), displayName: 'builder3', deferred: 'dirty' },
        { agent: mk('auditor'), displayName: 'auditor', deferred: 'diverged' },
        { agent: mk('builder5'), displayName: 'builder5', deferred: 'diverged' },
      ],
      whenNonInteractive: 'print',
      decided: 'print',
      baseCommit: '095990b3aaaa',
    })
    const lines = info.mock.calls.map((c) => String(c[0]))
    expect(lines[0]).toBe('Base 095990b3 was delivered but not applied to 5 agent(s):')
    expect(lines[1]).toContain(
      'running: foreman (5 commit(s)), builder3 (uncommitted work); not running: manager (1 commit(s))',
    )
    expect(lines[2]).toContain('Diverged, nothing to replay — auditor (not running), builder5.')
    expect(lines[2]).toContain('--current -f')
    expect(lines[3]).toBe(
      'To wake the running ones to apply it: quimby sync foreman builder3 --nudge',
    )
  })

  it('does nothing at all when no deferred agent is running', async () => {
    setTTY(true)
    hasAgentSession.mockResolvedValue(false)
    expect(await offerApplyBaseNudgeAll({ agents: two, whenNonInteractive: 'print' })).toBe(0)
    expect(confirm).not.toHaveBeenCalled()
  })
})

describe('conflictNudgeCommand', () => {
  it('is a ready-to-paste nudge naming the ref to rebase onto', () => {
    expect(conflictNudgeCommand('builder', 'main')).toContain(
      'quimby nudge builder -m "rebase onto origin/main and resolve conflicts"',
    )
  })
})

describe('offerConflictNudge', () => {
  it('nudges (forced) when the user accepts the prompt', async () => {
    setTTY(true)
    confirm.mockResolvedValue(true)

    expect(
      await offerConflictNudge({
        agent,
        displayName: 'builder',
        syncRef: 'main',
        whenNonInteractive: 'print',
      }),
    ).toBe(true)
    // forced: this is the answer to a command the user just ran, not a background courier
    expect(nudgeAgentSession).toHaveBeenCalledWith(expect.objectContaining({ force: true }))
    expect(nudgeAgentSession).toHaveBeenCalledWith(
      expect.objectContaining({ courier: 'rebase onto origin/main and resolve conflicts' }),
    )
  })

  it('prints the command instead when the user declines', async () => {
    setTTY(true)
    confirm.mockResolvedValue(false)

    expect(
      await offerConflictNudge({
        agent,
        displayName: 'builder',
        syncRef: 'main',
        whenNonInteractive: 'print',
      }),
    ).toBe(false)
    expect(nudgeAgentSession).not.toHaveBeenCalled()
    expect(info.mock.calls.flat().join(' ')).toContain('quimby nudge builder')
  })

  it('never wakes a conflicted agent behind your back when non-interactive and "print"', async () => {
    setTTY(false)

    expect(
      await offerConflictNudge({
        agent,
        displayName: 'builder',
        syncRef: 'main',
        whenNonInteractive: 'print',
      }),
    ).toBe(false)
    expect(confirm).not.toHaveBeenCalled()
    expect(nudgeAgentSession).not.toHaveBeenCalled()
  })

  it('fires unprompted when non-interactive and "nudge" (merge keeps its scripted behavior)', async () => {
    setTTY(false)

    expect(
      await offerConflictNudge({
        agent,
        displayName: 'builder',
        syncRef: 'main',
        whenNonInteractive: 'nudge',
      }),
    ).toBe(true)
    expect(confirm).not.toHaveBeenCalled()
    expect(nudgeAgentSession).toHaveBeenCalled()
  })

  it('reports how to start a stopped agent rather than prompting for a session that isn’t there', async () => {
    setTTY(true)
    hasAgentSession.mockResolvedValue(false)

    expect(
      await offerConflictNudge({
        agent,
        displayName: 'builder',
        syncRef: 'main',
        whenNonInteractive: 'nudge',
      }),
    ).toBe(false)
    expect(confirm).not.toHaveBeenCalled()
    expect(nudgeAgentSession).not.toHaveBeenCalled()
    expect(info.mock.calls.flat().join(' ')).toContain('quimby start builder')
  })
})
