import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The queue's database as these tests need it: rows by key, and transactions that are stored whole or not at
// all. A transaction opened inside another belongs to it, as Dexie has it. What the state row holds each time a
// transaction has been stored is kept, because that is what another tab or the worker can read. One caller at a
// time: nothing here runs side by side.
const database = vi.hoisted(() => {
  const SESSION_KEY = 'active'
  let rows = new Map()
  let transactionsOpen = 0
  let sessionsStored = []
  const state = {
    get: async key => structuredClone(rows.get(key)),
    put: async row => { rows.set(row.key, structuredClone(row)) },
    delete: async key => { rows.delete(key) },
  }
  async function transaction(...parameters) {
    const work = parameters.at(-1)
    const outermost = transactionsOpen === 0
    const rowsBefore = new Map(rows)
    transactionsOpen += 1
    try {
      const result = await work()
      if (outermost) sessionsStored.push(structuredClone(rows.get(SESSION_KEY)))
      return result
    } catch (failure) {
      if (outermost) rows = rowsBefore
      throw failure
    } finally {
      transactionsOpen -= 1
    }
  }
  class QueueDatabase {
    state = state
    transaction = transaction
    version() { return { stores() {} } }
  }
  return {
    QueueDatabase,
    SESSION_KEY,
    empty: () => { rows = new Map(); transactionsOpen = 0; sessionsStored = [] },
    hold: session => { rows.set(SESSION_KEY, { key: SESSION_KEY, ...session }) },
    row: key => structuredClone(rows.get(key)),
    session: () => structuredClone(rows.get(SESSION_KEY)),
    sessionsStored: () => sessionsStored,
  }
})

vi.mock('dexie', () => ({ default: database.QueueDatabase }))
// The application's other database, which that stand-in does not model: only its legacy settings are cleared here.
vi.mock('../db/database', () => ({ db: { settings: { filter: () => ({ delete: async () => {} }) } } }))

import { getQueueState, withQueueLock } from '../db/mutationQueue'
import { bindPrivateSession, privateSessionValid, OFFLINE_SESSION_MS } from '../utils/privateStorage'
import { establishOfflineIdentity } from '../utils/offlineIdentity'
import { createAccountQueue } from '../swAccountQueue'

const ORIGIN = 'https://gearcargo.example'
const OWNER = { owner_id: 7, owner_key: 'a'.repeat(64), generation: '1'.repeat(64) }
const NOW = Date.UTC(2026, 11, 13, 12)
const LIFETIME_RUN_OUT = NOW - 1
const SIGNED_OUT_REVISION = 'signed-out-for-this-sign-in'
const OVERTAKING_REVISION = 'signed-out-for-a-later-sign-in'
const KEPT_REVISION = 'bound-earlier'
const TAB = 'tab-that-signs-in'
const TAB_ROW = `private-client:${TAB}`
const SIGNED_OUT = { revision: SIGNED_OUT_REVISION, identity: null, transition: true }
const OVERTAKEN_MESSAGE = 'Sign-in changed. Reload before saving offline changes.'

// What every lifetime check ends: a stored session that names its owner and has no lifetime left. Open pages
// look each 30 seconds (AuthContext.jsx) and the worker looks at each private read (swPrivateCache.js).
const endedByALifetimeCheck = session => Boolean(session?.identity) && !privateSessionValid(session, NOW)

// The worker's account queue, over the store functions sw.js gives it.
const workerQueue = () => createAccountQueue({
  queue: { getAll: async () => [] }, origin: ORIGIN, getIdentity: async () => OWNER, fetchFn: vi.fn(), notifyClients: vi.fn(),
  store: { withLock: withQueueLock, getState: getQueueState, bind: bindPrivateSession },
})

beforeEach(() => {
  database.empty()
  vi.useFakeTimers({ toFake: ['Date'], now: NOW })
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(OWNER)))
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('a sign-in is stored bound and unlocked at once', () => {
  it('by a page that has no worker yet', async () => {
    database.hold(SIGNED_OUT)

    await establishOfflineIdentity(OWNER.owner_id, SIGNED_OUT_REVISION)

    expect(database.sessionsStored().filter(endedByALifetimeCheck)).toEqual([])
    expect(database.session()).toMatchObject({ identity: OWNER, privateUntil: NOW + OFFLINE_SESSION_MS })
  })

  it('by the worker, which notes the tab that signed in under the same revision', async () => {
    database.hold(SIGNED_OUT)

    const answer = await workerQueue().bind(OWNER, SIGNED_OUT_REVISION, TAB)

    expect(database.sessionsStored().filter(endedByALifetimeCheck)).toEqual([])
    expect(answer).toEqual({ success: true, state: database.session() })
    expect(answer.state).toMatchObject({ identity: OWNER, privateUntil: NOW + OFFLINE_SESSION_MS })
    expect(answer.state.revision).not.toBe(SIGNED_OUT_REVISION)
    expect(database.row(TAB_ROW)).toEqual({ key: TAB_ROW, revision: answer.state.revision })
  })

  it('and a start that finds its own session, its lifetime run out, gets a new lifetime under the revision it had', async () => {
    database.hold({ revision: KEPT_REVISION, identity: OWNER, privateUntil: LIFETIME_RUN_OUT })

    const session = await bindPrivateSession(OWNER, KEPT_REVISION, TAB)

    expect(session).toEqual({ key: database.SESSION_KEY, revision: KEPT_REVISION, identity: OWNER, privateUntil: NOW + OFFLINE_SESSION_MS })
    expect(database.session()).toEqual(session)
    expect(database.row(TAB_ROW)).toEqual({ key: TAB_ROW, revision: KEPT_REVISION })
  })

  it('or not at all: a sign-in that a later one has overtaken unlocks nothing and notes no tab', async () => {
    const overtaking = { revision: OVERTAKING_REVISION, identity: null, transition: true }
    database.hold(overtaking)

    await expect(bindPrivateSession(OWNER, SIGNED_OUT_REVISION, TAB)).rejects.toThrow(OVERTAKEN_MESSAGE)

    expect(database.session()).toEqual({ key: database.SESSION_KEY, ...overtaking })
    expect(database.row(TAB_ROW)).toBeUndefined()
  })
})
