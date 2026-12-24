import { describe, expect, it } from 'vitest'

import {
  getAgentDir,
  getAgentHandoffDir,
  getAgentHandoffInOpenedLedgerPath,
  getAgentHandoffInProcessedDir,
  getAgentHandoffInReceivedDir,
  getAgentHandoffInReceivedParcelDir,
  getAgentHandoffOutBouncedDir,
  getAgentHandoffOutBouncedRecipientDir,
  getAgentHandoffOutDraftDir,
  getAgentHandoffOutDraftRecipientDir,
  getAgentHandoffOutQueuedDir,
  getAgentHandoffOutQueuedRecipientDir,
  getAgentHandoffOutSentDir,
  getAgentHandoffOutSentRecipientDir,
  getAgentRepoDir,
  getAgentsDir,
  getAgentStatusMirrorDir,
  getProjectRegistryPath,
  getQuimbyDir,
  getStagingDir,
  getStagingHandoffDir,
  getStatePath,
  getStorageRoot,
  getStorageWorkspaceDir,
  getTmuxConfigPath,
  getUserConfigDir,
  getUserDataDir,
  resolveUserDirs,
} from './localPaths'

describe('getAgentDir', () => {
  it('returns agent dir by name', () => {
    expect(getAgentDir('/root', 'alice')).toBe('/root/.quimby/agents/alice')
  })
})

describe('getAgentHandoffDir', () => {
  it('returns the handoff root under agent dir', () => {
    expect(getAgentHandoffDir('/root', 'alice')).toBe('/root/.quimby/agents/alice/handoff')
  })
})

describe('getAgentHandoffInOpenedLedgerPath', () => {
  it('returns the engaged-parcels ledger under in/', () => {
    expect(getAgentHandoffInOpenedLedgerPath('/root', 'alice')).toBe(
      '/root/.quimby/agents/alice/handoff/in/.opened',
    )
  })
})

describe('getAgentHandoffInProcessedDir', () => {
  it('returns the processed-parcels dir under in/', () => {
    expect(getAgentHandoffInProcessedDir('/root', 'alice')).toBe(
      '/root/.quimby/agents/alice/handoff/in/processed',
    )
  })
})

describe('getAgentHandoffInReceivedDir', () => {
  it('returns the received-parcels scan root under in/', () => {
    expect(getAgentHandoffInReceivedDir('/root', 'alice')).toBe(
      '/root/.quimby/agents/alice/handoff/in/received',
    )
  })
})

describe('getAgentHandoffInReceivedParcelDir', () => {
  it('returns a delivered parcel dir under in/received, content-named', () => {
    expect(getAgentHandoffInReceivedParcelDir('/root', 'alice', 'bob-a1b2c3d4')).toBe(
      '/root/.quimby/agents/alice/handoff/in/received/bob-a1b2c3d4',
    )
  })
})

describe('getAgentHandoffOutBouncedDir', () => {
  it('returns the bounced-parcel dir under out/', () => {
    expect(getAgentHandoffOutBouncedDir('/root', 'alice')).toBe(
      '/root/.quimby/agents/alice/handoff/out/bounced',
    )
  })
})

describe('getAgentHandoffOutBouncedRecipientDir', () => {
  it('returns a bounced parcel by the recipient it was addressed to', () => {
    expect(getAgentHandoffOutBouncedRecipientDir('/root', 'alice', 'user')).toBe(
      '/root/.quimby/agents/alice/handoff/out/bounced/user',
    )
  })
})

describe('getAgentHandoffOutDraftDir', () => {
  it('returns the unscanned authoring root under out/', () => {
    expect(getAgentHandoffOutDraftDir('/root', 'alice')).toBe(
      '/root/.quimby/agents/alice/handoff/out/draft',
    )
  })
})

describe('getAgentHandoffOutDraftRecipientDir', () => {
  it('returns an authored parcel addressed by recipient', () => {
    expect(getAgentHandoffOutDraftRecipientDir('/root', 'alice', 'bob')).toBe(
      '/root/.quimby/agents/alice/handoff/out/draft/bob',
    )
  })
})

describe('getAgentHandoffOutQueuedDir', () => {
  it('returns the queued scan root under out/', () => {
    expect(getAgentHandoffOutQueuedDir('/root', 'alice')).toBe(
      '/root/.quimby/agents/alice/handoff/out/queued',
    )
  })
})

describe('getAgentHandoffOutQueuedRecipientDir', () => {
  it('returns a queued parcel addressed by recipient', () => {
    expect(getAgentHandoffOutQueuedRecipientDir('/root', 'alice', 'bob')).toBe(
      '/root/.quimby/agents/alice/handoff/out/queued/bob',
    )
  })
})

describe('getAgentHandoffOutSentDir', () => {
  it('returns the delivery-ledger dir under out/', () => {
    expect(getAgentHandoffOutSentDir('/root', 'alice')).toBe(
      '/root/.quimby/agents/alice/handoff/out/sent',
    )
  })
})

describe('getAgentHandoffOutSentRecipientDir', () => {
  it('returns a delivered parcel in the ledger by recipient', () => {
    expect(getAgentHandoffOutSentRecipientDir('/root', 'alice', 'bob')).toBe(
      '/root/.quimby/agents/alice/handoff/out/sent/bob',
    )
  })
})

describe('getAgentRepoDir', () => {
  it('returns repo subdir of the agent dir', () => {
    expect(getAgentRepoDir('/root', 'bob')).toBe('/root/.quimby/agents/bob/repo')
  })
})

describe('getAgentsDir', () => {
  it('returns agents dir under .quimby', () => {
    expect(getAgentsDir('/root')).toBe('/root/.quimby/agents')
  })
})

describe('getAgentStatusMirrorDir', () => {
  it('returns the status-mirror dir at the agent root, outside handoff/', () => {
    expect(getAgentStatusMirrorDir('/root', 'alice')).toBe('/root/.quimby/agents/alice/status')
  })
})

describe('getProjectRegistryPath', () => {
  it('returns projects.yaml under the user config dir', () => {
    expect(getProjectRegistryPath()).toBe(`${getUserConfigDir()}/projects.yaml`)
  })
})

describe('getQuimbyDir', () => {
  it('returns .quimby under repo root', () => {
    expect(getQuimbyDir('/foo/bar')).toBe('/foo/bar/.quimby')
  })
})

describe('getStagingDir', () => {
  it('returns the staging dir under .quimby', () => {
    expect(getStagingDir('/root')).toBe('/root/.quimby/staging')
  })
})

describe('getStagingHandoffDir', () => {
  it('returns a staged parcel dir by name', () => {
    expect(getStagingHandoffDir('/root', 'alice-a1b2c3d4')).toBe(
      '/root/.quimby/staging/alice-a1b2c3d4',
    )
  })
})

describe('getStatePath', () => {
  it('returns state.yaml path', () => {
    expect(getStatePath('/root')).toBe('/root/.quimby/state.yaml')
  })
})

describe('getStorageRoot', () => {
  it('returns the durable workspace storage root under user data', () => {
    expect(getStorageRoot()).toBe(`${getUserDataDir()}/workspaces`)
  })
})

describe('getStorageWorkspaceDir', () => {
  it('returns a durable workspace dir by project id', () => {
    expect(getStorageWorkspaceDir('proj')).toBe(`${getStorageRoot()}/proj`)
  })
})

describe('getTmuxConfigPath', () => {
  it('returns the .quimby/tmux.conf path', () => {
    expect(getTmuxConfigPath('/root')).toBe('/root/.quimby/tmux.conf')
  })
})

describe('resolveUserDirs', () => {
  it('uses XDG defaults on Linux', () => {
    expect(resolveUserDirs({ platform: 'linux', home: '/home/me', env: {} })).toEqual({
      configBase: '/home/me/.config',
      dataBase: '/home/me/.local/share',
    })
  })

  it('uses Application Support on macOS when XDG is not set', () => {
    expect(resolveUserDirs({ platform: 'darwin', home: '/Users/me', env: {} })).toEqual({
      configBase: '/Users/me/Library/Application Support',
      dataBase: '/Users/me/Library/Application Support',
    })
  })

  it('uses AppData locations on Windows when XDG is not set', () => {
    expect(resolveUserDirs({ platform: 'win32', home: 'C:/Users/me', env: {} })).toEqual({
      configBase: 'C:/Users/me/AppData/Roaming',
      dataBase: 'C:/Users/me/AppData/Local',
    })
  })

  it('lets explicit env vars override platform defaults', () => {
    expect(
      resolveUserDirs({
        platform: 'darwin',
        home: '/Users/me',
        env: { XDG_CONFIG_HOME: '/cfg', QUIMBY_DATA_HOME: '/data' },
      }),
    ).toEqual({
      configBase: '/cfg',
      dataBase: '/Users/me/Library/Application Support',
      dataDir: '/data',
    })
  })
})
