/**
 * What the device stores of a sign-out the server has still to be told of.
 *
 * The device lets go of a sign-in in one stored step (suspendQueueIdentity) and asks the server to end the session
 * afterwards. That the server is still to be told is stored in that same step, so a tab closed or a connection
 * lost at any moment after it leaves the next start of the application knowing; it goes once the server has
 * answered, and whatever the device stores next (a sign-in begun or made, a session the server found over) takes
 * its place. The queue, the cleanup and the sign-in on the tab are the real ones, over a stand-in for the
 * database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The queue's database as these tests need it: rows by key in four tables, and transactions that are stored
// whole or not at all. A transaction opened inside another belongs to it, as Dexie has it. What the state row
// holds each time a transaction has been stored is kept, because that is what another tab, the worker or the
// next start can read. One caller at a time: nothing here runs side by side.
const database = vi.hoisted(() => {
  const SESSION_KEY = 'active'
  const KEY_FIELDS = { state: 'key', pending: 'id', quarantine: 'id', receipts: 'id' }
  const emptyTables = () => Object.fromEntries(Object.keys(KEY_FIELDS).map(name => [name, new Map()]))
  let tables = emptyTables()
  let transactionsOpen = 0
  let sessionsStored = []
  const table = name => ({
    get: async key => structuredClone(tables[name].get(key)),
    put: async row => { tables[name].set(row[KEY_FIELDS[name]], structuredClone(row)) },
    delete: async key => { tables[name].delete(key) },
    toArray: async () => structuredClone([...tables[name].values()]),
    clear: async () => { tables[name].clear() },
    toCollection: () => ({ modify: async change => { for (const row of tables[name].values()) change(row) } }),
    where: () => ({ startsWith: prefix => ({ delete: async () => {
      for (const key of [...tables[name].keys()]) if (key.startsWith(prefix)) tables[name].delete(key)
    } }) }),
  })
  const copyOf = held => Object.fromEntries(Object.entries(held).map(([name, rows]) => [name, new Map(structuredClone([...rows]))]))
  async function transaction(...parameters) {
    const work = parameters.at(-1)
    const outermost = transactionsOpen === 0
    const tablesBefore = copyOf(tables)
    transactionsOpen += 1
    try {
      const result = await work()
      if (outermost) sessionsStored.push(structuredClone(tables.state.get(SESSION_KEY)))
      return result
    } catch (failure) {
      if (outermost) tables = tablesBefore
      throw failure
    } finally {
      transactionsOpen -= 1
    }
  }
  class QueueDatabase {
    state = table('state')
    pending = table('pending')
    quarantine = table('quarantine')
    receipts = table('receipts')
    transaction = transaction
    version() { return { stores() {} } }
  }
  return {
    QueueDatabase,
    SESSION_KEY,
    empty: () => { tables = emptyTables(); transactionsOpen = 0; sessionsStored = [] },
    session: () => structuredClone(tables.state.get(SESSION_KEY)),
    sessionsStored: () => sessionsStored,
  }
})

vi.mock('dexie', () => ({ default: database.QueueDatabase }))
// The application's other database, which that stand-in does not model: only its legacy settings are cleared here.
vi.mock('../db/database', () => ({ db: { settings: { filter: () => ({ delete: async () => {} }) } } }))

import { settleSignOut } from '../db/mutationQueue'
import { beginIdentityTransition, establishOfflineIdentity, forgetBoundIdentity } from '../utils/offlineIdentity'

const OWNER = { owner_id: 7, owner_key: 'a'.repeat(64), generation: '1'.repeat(64) }

// What the device stores once it has let go of a sign-in: under a new revision each time, bound to nobody, and
// refusing any start that did not begin it (establishOfflineIdentity).
const signedOutUnder = revision => ({ key: database.SESSION_KEY, revision, identity: null, transition: true })
const owedUnder = revision => ({ ...signedOutUnder(revision), signOutOwed: true })

const signedOut = session => Boolean(session) && !session.identity
const owesTheServer = session => Boolean(session?.signOutOwed)

// A sign-in on this tab: the stored state names its owner, and so does the tab.
async function signIn() {
  const transition = await beginIdentityTransition()
  await establishOfflineIdentity(OWNER.owner_id, transition.revision)
  return database.session()
}

// The reader signs out, as the sign-in state asks for it (AuthContext).
const signOutByTheReader = () => beginIdentityTransition({ logout: true, signOutOwed: true })

// The other ends of a sign-in, none of which leaves the server anything to be told.
const ENDS_THAT_OWE_NOTHING = [
  ['a session the server found over', signedIn => beginIdentityTransition({ logout: true, expectedRevision: signedIn.revision })],
  ['account deletion, where the server has ended the session itself', () => beginIdentityTransition({ logout: true, signOutOwed: false })],
  ['a sign-in that begins', () => beginIdentityTransition()],
]

beforeEach(() => {
  database.empty()
  forgetBoundIdentity()
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(OWNER)))
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the device lets go of a sign-in and stores what it owes the server in one step', () => {
  it('a reader\'s sign-out is stored as owed', async () => {
    await signIn()
    const storedBefore = database.sessionsStored().length

    const transition = await signOutByTheReader()

    expect(transition).toEqual(owedUnder(expect.any(String)))
    expect(database.session()).toEqual(transition)
    // Whatever the tab does after this step can be cut short. No state was stored in which the device has signed
    // out and the server is owed nothing.
    const storedSince = database.sessionsStored().slice(storedBefore)
    expect(storedSince.filter(signedOut)).not.toEqual([])
    expect(storedSince.filter(signedOut).every(owesTheServer)).toBe(true)
  })

  it.each(ENDS_THAT_OWE_NOTHING)('%s owes nothing', async (_, end) => {
    const signedIn = await signIn()

    const transition = await end(signedIn)

    expect(transition).toEqual(signedOutUnder(expect.any(String)))
    expect(database.session()).toEqual(transition)
  })
})

describe('the server has ended the session', () => {
  it('nothing is owed any more, and the device stores what a completed sign-out always left', async () => {
    await signIn()
    const owed = await signOutByTheReader()

    await settleSignOut(owed.revision)

    expect(database.session()).toEqual(signedOutUnder(owed.revision))
  })

  it('an answer for an earlier sign-out leaves a later one owed', async () => {
    await signIn()
    const earlier = await signOutByTheReader()
    await signIn()
    const later = await signOutByTheReader()

    await settleSignOut(earlier.revision)

    expect(database.session()).toEqual(owedUnder(later.revision))
  })

  it('an answer that comes after a sign-in on the device changes nothing of it', async () => {
    await signIn()
    const owed = await signOutByTheReader()
    const signedInAgain = await signIn()

    await settleSignOut(owed.revision)

    expect(database.session()).toEqual(signedInAgain)
  })
})

describe('whatever the device stores next takes the place of a sign-out that is still owed', () => {
  it('a sign-in that begins', async () => {
    await signIn()
    await signOutByTheReader()

    const transition = await beginIdentityTransition()

    expect(database.session()).toEqual(signedOutUnder(transition.revision))
  })

  it('a sign-in that is made', async () => {
    await signIn()
    await signOutByTheReader()

    const signedInAgain = await signIn()

    expect(signedInAgain.identity).toEqual(OWNER)
    expect(owesTheServer(signedInAgain)).toBe(false)
  })

  it('a session the server found over while the sign-out was being sent', async () => {
    await signIn()
    const owed = await signOutByTheReader()

    const transition = await beginIdentityTransition({ logout: true, expectedRevision: owed.revision })

    expect(database.session()).toEqual(signedOutUnder(transition.revision))
    expect(transition.revision).not.toBe(owed.revision)
  })
})
