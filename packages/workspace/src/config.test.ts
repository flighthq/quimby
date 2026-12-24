import { mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'

import { getLocalConfigPath, getProjectConfigPath, getUserConfigDir } from '@quimbyhq/paths'
import type { QuimbyConfig } from '@quimbyhq/types'
import { writeYaml } from '@quimbyhq/utils'
import { join } from 'pathe'
import { describe, expect, it } from 'vitest'

import {
  collectConfigWarnings,
  getFocusGraceSeconds,
  getMailboxRetentionMs,
  getUserConfigPath,
  isHostAliasBound,
  loadQuimbyConfig,
  mergeConfigs,
  normalizeCheck,
  normalizeFocusPolicy,
  resolveAgentInstructions,
  resolveAgentRoleConfig,
  resolveBoundHostAlias,
  resolveConfiguredAgent,
  resolveFocusPolicy,
  resolveHostAlias,
  resolveIntegratePolicy,
  resolveLayoutExpr,
  resolveNudgePolicy,
  resolvePreset,
  resolvePresetLayout,
  resolveRole,
  resolveSSHConnection,
  saveDefaultPreset,
  saveHostAliasBinding,
  saveMergeModeDefault,
} from './config'

const config = {
  defaults: {
    runtime: 'local',
    entrypoint: 'claude',
    check: { command: 'npm test', verifyByDefault: false },
  },
  roles: {
    builder: {
      runtimeProfile: 'sbxClaude',
      runtime: 'sbx',
      check: { command: 'npm run ci' },
      tmux: true,
    },
    reviewer: {
      entrypoint: 'codex --model "gpt 5"',
      check: 'npm run lint',
    },
  },
  runtimeProfiles: {
    sbxClaude: { runtime: 'sbx', entrypoint: 'claude' },
    openshellOllama: {
      runtime: 'openshell',
      entrypoint: 'codex',
      provider: 'ollama',
      ollama: { host: 'http://gpu:11434' },
    },
  },
  layouts: {
    review: 'reviewer | (builder integration) / ($ $):30',
  },
  presets: {
    loop: {
      agents: {
        builder: { role: 'builder', hostAlias: 'gpu' },
        reviewer: 'reviewer',
      },
      layout: 'review',
    },
  },
  hosts: {
    gpu: { type: 'ssh' as const, host: 'me@gpu', port: 2222, base: '/srv/quimby' },
  },
}

describe('collectConfigWarnings', () => {
  it('reports a storage.minFree it cannot read rather than silently using the default', () => {
    expect(collectConfigWarnings({ storage: { minFree: 'plenty' } })).toEqual([
      expect.stringContaining('storage.minFree'),
    ])
    expect(collectConfigWarnings({ storage: { minFree: '10%' } })).toEqual([])
  })

  it('accepts `nudge` on an agent entry and on a role — the recipient governs', () => {
    expect(
      collectConfigWarnings({
        roles: { builder: { nudge: 'all' } },
        presets: {
          default: {
            agents: {
              review: { role: 'review', directs: ['builder'], nudge: 'all' },
              builder: { role: 'builder', nudge: 'never' },
            },
          },
        },
      }),
    ).toEqual([])
  })

  it('accepts `whenFocused` at every level a recipient policy may be declared', () => {
    expect(
      collectConfigWarnings({
        whenFocused: 'hold',
        defaults: { whenFocused: 'nudge' },
        roles: { builder: { whenFocused: 'nudge' } },
        presets: { default: { agents: { review: { role: 'review', whenFocused: 'hold' } } } },
      }),
    ).toEqual([])
  })

  it('flags an unparseable `focusGrace`, so a typo does not silently widen the guard', () => {
    const warnings = collectConfigWarnings({ focusGrace: 'soon' })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('focusGrace')
    expect(warnings[0]).toContain('45s')
  })

  it('flags an unrecognized `whenFocused` value at each declaration site', () => {
    const warnings = collectConfigWarnings({
      whenFocused: 'off' as 'hold',
      roles: { builder: { whenFocused: 'always' as 'hold' } },
      presets: { default: { agents: { review: { whenFocused: 'yes' as 'hold' } } } },
    })
    expect(warnings).toHaveLength(3)
    expect(warnings.join('\n')).toContain('whenFocused')
    expect(warnings.join('\n')).toContain('roles.builder.whenFocused')
    expect(warnings.join('\n')).toContain('presets.default.agents.review.whenFocused')
    for (const warning of warnings) expect(warning).toContain('Valid: hold | nudge.')
  })

  it('flags an unknown key under `defaults`, the container nothing used to validate', () => {
    const warnings = collectConfigWarnings({ defaults: { host: 'me@gpu' } as never })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('defaults.host')
    expect(warnings[0]).toContain('Valid keys:')
  })

  it('accepts `hostAlias` on `defaults` and on a role', () => {
    expect(
      collectConfigWarnings({
        defaults: { hostAlias: 'remote' },
        roles: { builder: { hostAlias: 'gpu' } },
      }),
    ).toEqual([])
  })

  it('flags a key quimby will ignore, so a plausible-looking typo is not silent', () => {
    const warnings = collectConfigWarnings({
      presets: { default: { agents: { review: { role: 'review', escalate: 'x' } as never } } },
    })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('presets.default.agents.review.escalate')
    expect(warnings[0]).toContain('Valid keys:')
  })

  it('flags a nudge value that names no policy, wherever it is declared', () => {
    const warnings = collectConfigWarnings({
      nudge: 'sometimes' as 'all',
      presets: { d: { agents: { review: { nudge: 'loud' as 'all' } } } },
    })
    expect(warnings).toHaveLength(2)
    expect(warnings.join(' ')).toContain('all | directed | never')
    expect(warnings.join(' ')).toContain('presets.d.agents.review.nudge')
  })

  it('accepts the legacy always/focus spellings without warning', () => {
    expect(
      collectConfigWarnings({
        nudge: 'always' as 'all',
        presets: { d: { agents: { review: { nudge: 'focus' as 'directed' } } } },
      }),
    ).toEqual([])
  })

  it('flags an unknown role key too', () => {
    const [warning] = collectConfigWarnings({ roles: { builder: { wakes: 'always' } as never } })
    expect(warning).toContain('roles.builder.wakes')
  })

  it('is silent for a correct config', () => {
    expect(
      collectConfigWarnings({
        nudge: 'all',
        roles: { builder: { runtime: 'sbx', escalatesTo: ['review'] } },
        presets: {
          default: { agents: { builder: { role: 'builder', count: 4, runtimeProfile: 'codex' } } },
        },
      }),
    ).toEqual([])
  })
})

describe('getFocusGraceSeconds', () => {
  it('defaults to 45s — long enough to pause mid-prompt, short enough that watching releases', () => {
    expect(getFocusGraceSeconds({})).toBe(45)
    expect(getFocusGraceSeconds(undefined)).toBe(45)
  })

  it('parses a duration, and reads a bare number as minutes like every other duration key', () => {
    expect(getFocusGraceSeconds({ focusGrace: '90s' })).toBe(90)
    expect(getFocusGraceSeconds({ focusGrace: '2m' })).toBe(120)
    expect(getFocusGraceSeconds({ focusGrace: 2 })).toBe(120)
  })

  it('falls back rather than disabling the guard, since too-short is the dangerous direction', () => {
    expect(getFocusGraceSeconds({ focusGrace: 'soon' })).toBe(45)
    expect(getFocusGraceSeconds({ focusGrace: '0s' })).toBe(45)
  })
})

describe('getMailboxRetentionMs', () => {
  it('defaults to 7 days', () => {
    expect(getMailboxRetentionMs({})).toBe(7 * 24 * 60 * 60 * 1000)
    expect(getMailboxRetentionMs(undefined)).toBe(7 * 24 * 60 * 60 * 1000)
  })

  it('parses a duration, accepts 0, and falls back on nonsense rather than sweeping', () => {
    expect(getMailboxRetentionMs({ mailboxRetention: '48h' })).toBe(48 * 60 * 60 * 1000)
    expect(getMailboxRetentionMs({ mailboxRetention: 0 })).toBe(0)
    expect(getMailboxRetentionMs({ mailboxRetention: 'soon' })).toBe(7 * 24 * 60 * 60 * 1000)
  })
})

describe('getUserConfigPath', () => {
  it('names config.yaml under the user config dir', () => {
    const path = getUserConfigPath()
    expect(path).toBe(join(getUserConfigDir(), 'config.yaml'))
    expect(path.endsWith('config.yaml')).toBe(true)
  })
})

describe('isHostAliasBound', () => {
  it('treats a real address as bound', () => {
    expect(isHostAliasBound({ host: 'me@box' }, 'remote')).toBe(true)
  })

  it('treats absent, empty, or self-referential host as unbound', () => {
    expect(isHostAliasBound(undefined, 'remote')).toBe(false)
    expect(isHostAliasBound({ host: '' }, 'remote')).toBe(false)
    expect(isHostAliasBound({ host: 'remote' }, 'remote')).toBe(false)
  })
})

describe('loadQuimbyConfig', () => {
  it('keeps tracked shared intent authoritative while local config adds names and private bindings', async () => {
    const dir = join(tmpdir(), `quimby-config-${crypto.randomUUID()}`)
    try {
      await mkdir(join(dir, '.quimby'), { recursive: true })
      await writeYaml(getProjectConfigPath(dir), {
        roles: {
          builder: { runtimeProfile: 'tracked-profile' },
        },
        runtimeProfiles: {
          'tracked-profile': { runtime: 'sbx', entrypoint: 'claude' },
          local: { runtime: 'local', entrypoint: 'claude' },
        },
        hosts: {
          remote: { type: 'ssh', host: 'remote' },
        },
      })
      await writeYaml(getLocalConfigPath(dir), {
        roles: {
          builder: { runtimeProfile: 'local-profile' },
          reviewer: { runtimeProfile: 'local-profile' },
        },
        runtimeProfiles: {
          'tracked-profile': {
            runtime: 'openshell',
            entrypoint: 'codex',
            env: { LOCAL_ONLY: '1' },
          },
          'local-profile': {
            runtime: 'openshell',
            entrypoint: 'codex',
            provider: 'ollama',
            ollama: { host: 'http://localhost:11434' },
          },
        },
        hosts: {
          remote: { type: 'ssh', host: 'me@box' },
        },
      })

      const loaded = await loadQuimbyConfig(dir)

      expect(resolveRole(loaded, 'builder').runtimeProfile).toBe('tracked-profile')
      expect(resolveRole(loaded, 'reviewer').runtimeProfile).toBe('local-profile')
      expect(loaded.runtimeProfiles?.['tracked-profile']).toMatchObject({
        runtime: 'sbx',
        entrypoint: 'claude',
        env: { LOCAL_ONLY: '1' },
      })
      expect(loaded.runtimeProfiles?.['local-profile']).toMatchObject({
        runtime: 'openshell',
        ollama: { host: 'http://localhost:11434' },
      })
      expect(resolveBoundHostAlias(loaded, 'remote')).toEqual({ host: 'me@box' })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('mergeConfigs', () => {
  it('merges integrate per key, so a later layer cannot drop `from`', () => {
    const merged = mergeConfigs(
      { integrate: { from: 'integration' } },
      // A layer that names only `branch` is the case the per-key merge exists for: whole-object
      // override would drop the `from` the tracked config declared, silently disabling integration.
      { integrate: { branch: 'quimby/landed' } as QuimbyConfig['integrate'] },
    )

    expect(merged.integrate).toEqual({ from: 'integration', branch: 'quimby/landed' })
  })

  it('carries every top-level scalar, including ones added after this was written', () => {
    // The regression: merge copied top-level keys by a hand-maintained list, so a key nobody
    // remembered to add was dropped in silence — a config saying `whenFocused: nudge` loaded as
    // the default, and the server then reported that default back as if it were the file's.
    const merged = mergeConfigs(
      {},
      {
        nudge: 'all',
        whenFocused: 'nudge',
        focusGrace: '90s',
        mergeMode: 'commits',
        default: 'fleet',
      },
    )
    expect(merged.nudge).toBe('all')
    expect(merged.whenFocused).toBe('nudge')
    expect(merged.focusGrace).toBe('90s')
    expect(merged.mergeMode).toBe('commits')
    expect(merged.default).toBe('fleet')
  })

  it('lets a later config override an earlier scalar, and keeps the earlier one otherwise', () => {
    const merged = mergeConfigs({ whenFocused: 'hold', focusGrace: '2m' }, { whenFocused: 'nudge' })
    expect(merged.whenFocused).toBe('nudge')
    expect(merged.focusGrace).toBe('2m')
  })

  it('layers pool keys per-key so a project ceiling and a user reap threshold coexist', () => {
    const merged = mergeConfigs({ pool: { idleTimeout: '2h' } }, { pool: { maxLive: 3 } })
    expect(merged.pool).toEqual({ idleTimeout: '2h', maxLive: 3 })
  })

  it('lets a later layer override one pool key without dropping the other', () => {
    const merged = mergeConfigs(
      { pool: { maxLive: 3, idleTimeout: '2h' } },
      { pool: { maxLive: 6 } },
    )
    expect(merged.pool).toEqual({ maxLive: 6, idleTimeout: '2h' })
  })

  it('carries storage.minFree through a layer that does not mention it', () => {
    const merged = mergeConfigs({ storage: { minFree: '100G' } }, { pool: { maxLive: 3 } })
    expect(merged.storage).toEqual({ minFree: '100G' })
  })

  it('layers runtime profile machine settings without replacing tracked launch defaults', () => {
    expect(
      mergeConfigs(
        {
          runtimeProfiles: {
            ollama: {
              runtime: 'openshell',
              entrypoint: 'codex',
              provider: 'ollama',
              env: { CODEX_HOME: '~/.codex' },
            },
          },
        },
        {
          runtimeProfiles: {
            ollama: {
              ollama: { host: 'http://gpu:11434' },
              env: { CODEX_HOME: '/srv/codex', EXTRA: '1' },
              requiredTools: ['codex'],
            },
          },
        },
      ).runtimeProfiles?.ollama,
    ).toEqual({
      runtime: 'openshell',
      entrypoint: 'codex',
      provider: 'ollama',
      env: { CODEX_HOME: '/srv/codex', EXTRA: '1' },
      ollama: { host: 'http://gpu:11434' },
      requiredTools: ['codex'],
      permissions: undefined,
    })
  })

  it('does not fabricate an empty ollama for a non-ollama profile', () => {
    const profile = mergeConfigs({
      runtimeProfiles: { sbx: { runtime: 'sbx', entrypoint: 'codex', requiredTools: ['codex'] } },
    }).runtimeProfiles?.sbx
    expect(profile).toEqual({ runtime: 'sbx', entrypoint: 'codex', requiredTools: ['codex'] })
    expect('ollama' in (profile ?? {})).toBe(false)
  })

  it('folds a legacy `recipes` map into `presets` (presets wins on a clash)', () => {
    const merged = mergeConfigs(
      { recipes: { a: { layout: 'x' }, b: { layout: 'legacy' } } },
      { presets: { b: { layout: 'new' } } },
    )
    expect(merged.presets?.a).toEqual({ layout: 'x' })
    expect(merged.presets?.b).toEqual({ layout: 'new' })
  })

  it('carries the default preset name through the merge, last layer winning', () => {
    expect(mergeConfigs({ default: 'a' }, { default: 'b' }).default).toBe('b')
    expect(mergeConfigs({ default: 'a' }, {}).default).toBe('a')
  })

  it('carries mergeMode through the merge, last layer winning', () => {
    // Layer order is user → local → project; a per-repo value overrides a user-global one.
    expect(mergeConfigs({ mergeMode: 'squashed' }, { mergeMode: 'commits' }).mergeMode).toBe(
      'commits',
    )
    expect(mergeConfigs({ mergeMode: 'commits' }, {}).mergeMode).toBe('commits')
  })
})

describe('normalizeCheck', () => {
  it('wraps a string check into a command object', () => {
    expect(normalizeCheck('npm run lint')).toEqual({ command: 'npm run lint' })
    expect(normalizeCheck(resolveRole(config, 'reviewer').check)).toEqual({
      command: 'npm run lint',
    })
  })

  it('passes a check object through unchanged', () => {
    expect(normalizeCheck({ command: 'npm test', verifyByDefault: true })).toEqual({
      command: 'npm test',
      verifyByDefault: true,
    })
  })

  it('returns undefined for an unset check but wraps an empty-string command', () => {
    expect(normalizeCheck(undefined)).toBeUndefined()
    expect(normalizeCheck('')).toEqual({ command: '' })
  })
})

describe('normalizeFocusPolicy', () => {
  it('accepts the three canonical policies', () => {
    expect(normalizeFocusPolicy('hold')).toBe('hold')
    expect(normalizeFocusPolicy('nudge')).toBe('nudge')
    expect(normalizeFocusPolicy('directed')).toBe('directed')
  })

  it('returns undefined for anything else, so the caller falls back to its default', () => {
    expect(normalizeFocusPolicy('always')).toBeUndefined()
    expect(normalizeFocusPolicy('')).toBeUndefined()
    expect(normalizeFocusPolicy(undefined)).toBeUndefined()
  })
})

describe('resolveAgentInstructions', () => {
  const cfg = {
    roles: { builder: { instructions: 'Do the work in repo/.' } },
    presets: {
      d: {
        agents: {
          builder: { role: 'builder' },
          manager: { role: 'builder', instructions: 'Keep every builder busy.' },
        },
      },
    },
  }

  it('falls back to the role charter', () => {
    expect(resolveAgentInstructions(cfg, { name: 'builder', role: 'builder' })).toBe(
      'Do the work in repo/.',
    )
  })

  it('lets an agent entry replace its role charter', () => {
    expect(resolveAgentInstructions(cfg, { name: 'manager', role: 'builder' })).toBe(
      'Keep every builder busy.',
    )
  })

  it('is undefined when nothing declares one', () => {
    expect(resolveAgentInstructions({}, { name: 'solo' })).toBeUndefined()
  })
})

describe('resolveAgentRoleConfig', () => {
  it('resolves agent config as defaults + role + per-agent overrides', () => {
    expect(
      resolveAgentRoleConfig(config, {
        role: 'builder',
        runtime: 'local',
        runtimeProfile: 'sbxClaude',
        check: { verifyByDefault: true },
      }),
    ).toMatchObject({
      runtime: 'local',
      entrypoint: 'claude',
      check: { command: 'npm run ci', verifyByDefault: true },
    })
  })

  it('falls back to bare defaults when the agent names no role', () => {
    expect(resolveAgentRoleConfig(config, undefined)).toMatchObject({
      runtime: 'local',
      entrypoint: 'claude',
      check: { command: 'npm test', verifyByDefault: false },
    })
  })

  it('inherits a hostAlias from defaults, then a role, then the agent entry', () => {
    const remote = {
      ...config,
      defaults: { ...config.defaults, hostAlias: 'remote' },
      roles: { ...config.roles, builder: { ...config.roles.builder, hostAlias: 'gpu' } },
    }
    expect(resolveAgentRoleConfig(remote, undefined).hostAlias).toBe('remote')
    expect(resolveAgentRoleConfig(remote, 'reviewer').hostAlias).toBe('remote')
    expect(resolveAgentRoleConfig(remote, { role: 'builder' }).hostAlias).toBe('gpu')
    expect(resolveAgentRoleConfig(remote, { role: 'builder', hostAlias: 'other' }).hostAlias).toBe(
      'other',
    )
  })
})

describe('resolveBoundHostAlias', () => {
  it('returns the binding when an alias has a real address', () => {
    const cfg = { hosts: { gpu: { host: 'me@gpu', port: 2222, base: '/srv' } } }
    expect(resolveBoundHostAlias(cfg, 'gpu')).toEqual({ host: 'me@gpu', port: 2222, base: '/srv' })
  })

  it('returns null for an unbound or undeclared alias', () => {
    expect(resolveBoundHostAlias({ hosts: { remote: { host: 'remote' } } }, 'remote')).toBeNull()
    expect(resolveBoundHostAlias({}, 'remote')).toBeNull()
  })
})

describe('resolveConfiguredAgent', () => {
  it('wraps a string shorthand as a role reference', () => {
    expect(resolveConfiguredAgent(config, 'builder')).toEqual({ role: 'builder' })
  })

  it('returns an empty object for an undefined agent', () => {
    expect(resolveConfiguredAgent(config, undefined)).toEqual({})
  })

  it('passes an object agent through unchanged', () => {
    const agent = { role: 'builder', runtime: 'local' }
    expect(resolveConfiguredAgent(config, agent)).toBe(agent)
  })
})

describe('resolveFocusPolicy', () => {
  it('defaults to directed — derive the hold from the authority graph', () => {
    expect(resolveFocusPolicy({})).toBe('directed')
  })

  it('lets the recipient override the workspace default', () => {
    expect(resolveFocusPolicy({ whenFocused: 'hold' }, { whenFocused: 'nudge' })).toBe('nudge')
    expect(resolveFocusPolicy({ whenFocused: 'nudge' })).toBe('nudge')
  })

  it('is independent of the nudge policy — nudge: all does not release the focus guard', () => {
    expect(resolveFocusPolicy({ nudge: 'all' })).toBe('directed')
  })

  it('falls back to the default on a typo rather than failing a courier run', () => {
    expect(resolveFocusPolicy({ whenFocused: 'off' as 'hold' })).toBe('directed')
  })
})

describe('resolveHostAlias', () => {
  it('returns the declared alias config', () => {
    expect(resolveHostAlias(config, 'gpu')).toMatchObject({ host: 'me@gpu', port: 2222 })
  })

  it('returns undefined when no alias is requested', () => {
    expect(resolveHostAlias(config, undefined)).toBeUndefined()
  })

  it('throws for an unknown alias', () => {
    expect(() => resolveHostAlias(config, 'missing')).toThrow('Host alias "missing" not found')
  })
})

describe('resolveIntegratePolicy', () => {
  it('returns null when the workspace declares none', () => {
    expect(resolveIntegratePolicy({})).toBeNull()
    expect(resolveIntegratePolicy(undefined)).toBeNull()
  })

  it('resolves the agent to pull from, with an optional landing branch', () => {
    expect(resolveIntegratePolicy({ integrate: { from: 'integration' } })).toEqual({
      from: 'integration',
    })
    expect(
      resolveIntegratePolicy({ integrate: { from: 'integration', branch: 'quimby/landed' } }),
    ).toEqual({ from: 'integration', branch: 'quimby/landed' })
  })

  it('names a malformed entry rather than silently not integrating', () => {
    const warnings: string[] = []
    expect(
      resolveIntegratePolicy({ integrate: { from: '  ' } }, (m) => warnings.push(m)),
    ).toBeNull()
    expect(warnings[0]).toContain('`from:`')
  })
})

describe('resolveLayoutExpr', () => {
  it('resolves a named layout to its expression', () => {
    expect(resolveLayoutExpr(config, 'review')).toBe('reviewer | (builder integration) / ($ $):30')
  })

  it('resolves the object layout form to its expr', () => {
    expect(resolveLayoutExpr({ layouts: { r: { expr: 'a | b' } } }, 'r')).toBe('a | b')
  })

  it('passes an unknown name through as a raw expression', () => {
    expect(resolveLayoutExpr(config, 'a | b')).toBe('a | b')
  })
})

describe('resolveNudgePolicy', () => {
  it('defaults to directed — only work the graph aims at you', () => {
    expect(resolveNudgePolicy({})).toBe('directed')
  })

  it('lets the recipient override the workspace default', () => {
    expect(resolveNudgePolicy({ nudge: 'never' }, { nudge: 'all' })).toBe('all')
    expect(resolveNudgePolicy({ nudge: 'all' })).toBe('all')
  })

  it('accepts the legacy always/focus spellings', () => {
    expect(resolveNudgePolicy({ nudge: 'always' as 'all' })).toBe('all')
    expect(resolveNudgePolicy({}, { nudge: 'focus' })).toBe('directed')
  })

  it('falls back to the default on a typo rather than failing a courier run', () => {
    expect(resolveNudgePolicy({ nudge: 'sometimes' as 'all' })).toBe('directed')
  })
})

describe('resolvePreset', () => {
  it('returns the named preset', () => {
    expect(Object.keys(resolvePreset(config, 'loop').agents ?? {})).toEqual(['builder', 'reviewer'])
  })

  it('throws for an unknown preset', () => {
    expect(() => resolvePreset(config, 'missing')).toThrow('Preset "missing" not found')
  })
})

describe('resolvePresetLayout', () => {
  it('resolves a preset to its referenced layout expression', () => {
    expect(resolvePresetLayout(config, 'loop')).toBe('reviewer | (builder integration) / ($ $):30')
  })

  it('inlines an expression given via the object form', () => {
    const cfg = { presets: { p: { layout: { expr: 'a | b' } } } }
    expect(resolvePresetLayout(cfg, 'p')).toBe('a | b')
  })

  it('throws when a preset references an undefined layout', () => {
    const cfg = { layouts: { real: 'a | b' }, presets: { p: { layout: 'typo' } } }
    expect(() => resolvePresetLayout(cfg, 'p')).toThrow(
      /references layout "typo", which is not defined.*defined: real/,
    )
  })

  it('throws when a preset carries no layout', () => {
    expect(() => resolvePresetLayout({ presets: { p: {} } }, 'p')).toThrow(
      'Preset "p" has no layout',
    )
  })
})

describe('resolveRole', () => {
  it('merges defaults into a role and lets the role override fields', () => {
    expect(resolveRole(config, 'builder')).toMatchObject({
      runtime: 'sbx',
      runtimeProfile: 'sbxClaude',
      entrypoint: 'claude',
      check: { command: 'npm run ci', verifyByDefault: false },
      tmux: true,
    })
  })

  it('throws for an unknown role', () => {
    expect(() => resolveRole(config, 'missing')).toThrow('Role "missing" not found')
  })
})

describe('resolveSSHConnection', () => {
  it('binds an explicit alias to its private address', () => {
    const cfg = { hosts: { remote: { host: 'me@box', base: '/srv' } } }
    expect(resolveSSHConnection(cfg, { type: 'ssh', alias: 'remote' })).toEqual({
      location: { type: 'ssh', host: 'me@box', alias: 'remote', base: '/srv' },
    })
  })

  it('treats a legacy host that names a declared alias as that alias', () => {
    const cfg = { hosts: { remote: { host: 'me@box' } } }
    expect(resolveSSHConnection(cfg, { type: 'ssh', host: 'remote' })).toEqual({
      location: { type: 'ssh', host: 'me@box', alias: 'remote' },
    })
  })

  it('passes a concrete host through unchanged', () => {
    expect(resolveSSHConnection({}, { type: 'ssh', host: 'me@box', port: 22 })).toEqual({
      location: { type: 'ssh', host: 'me@box', port: 22 },
    })
  })

  it('reports an unbound alias for the caller to prompt on', () => {
    const cfg = { hosts: { remote: { host: 'remote' } } }
    expect(resolveSSHConnection(cfg, { type: 'ssh', alias: 'remote', base: '/srv' })).toEqual({
      unboundAlias: 'remote',
      base: '/srv',
    })
  })

  it('prefers a location override over the alias binding for port and base', () => {
    const cfg = { hosts: { remote: { host: 'me@box', port: 22, base: '/default' } } }
    expect(resolveSSHConnection(cfg, { type: 'ssh', alias: 'remote', port: 2222 })).toEqual({
      location: { type: 'ssh', host: 'me@box', alias: 'remote', port: 2222, base: '/default' },
    })
  })
})

describe('saveDefaultPreset', () => {
  it('writes the default preset name to local project config, preserving other content', async () => {
    const dir = join(tmpdir(), `quimby-default-${crypto.randomUUID()}`)
    await mkdir(join(dir, '.quimby'), { recursive: true })
    await writeYaml(getLocalConfigPath(dir), { roles: { builder: { runtime: 'sbx' } } })
    try {
      const path = await saveDefaultPreset(dir, 'remote')
      expect(path).toBe(getLocalConfigPath(dir))
      const written = await loadQuimbyConfig(dir)
      expect(written.default).toBe('remote')
      expect(written.roles?.builder).toEqual({ runtime: 'sbx' })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('saveHostAliasBinding', () => {
  it('writes the binding to local project config, preserving other content', async () => {
    const dir = join(tmpdir(), `quimby-bind-${crypto.randomUUID()}`)
    await mkdir(join(dir, '.quimby'), { recursive: true })
    await writeYaml(getLocalConfigPath(dir), { roles: { builder: { runtime: 'sbx' } } })
    try {
      const path = await saveHostAliasBinding(dir, 'remote', { host: 'me@box', port: 2222 })
      expect(path).toBe(getLocalConfigPath(dir))
      const written = await loadQuimbyConfig(dir)
      expect(written.hosts?.remote).toEqual({ type: 'ssh', host: 'me@box', port: 2222 })
      expect(written.roles?.builder).toEqual({ runtime: 'sbx' })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('saveMergeModeDefault', () => {
  it('writes the merge mode to local project config, preserving other content', async () => {
    const dir = join(tmpdir(), `quimby-mergemode-${crypto.randomUUID()}`)
    await mkdir(join(dir, '.quimby'), { recursive: true })
    await writeYaml(getLocalConfigPath(dir), { roles: { builder: { runtime: 'sbx' } } })
    try {
      const path = await saveMergeModeDefault(dir, 'commits')
      expect(path).toBe(getLocalConfigPath(dir))
      const written = await loadQuimbyConfig(dir)
      expect(written.mergeMode).toBe('commits')
      expect(written.roles?.builder).toEqual({ runtime: 'sbx' })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
