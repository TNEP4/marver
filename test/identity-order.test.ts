import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Who is in, in the order it happened (plan specs/43 section 8, audit C): the shell's comment store against a fake
 * comment API whose answers this test hands back in any order. A slow /me about the account that was in never makes
 * the page that person again after another signed in, and a profile answer after an account change never mixes two
 * people into one `me` (one's email, another's id) - which the drafts, the uploads and `x-mv-as` all follow.
 */

interface Call { path: string; init?: RequestInit; answer(status: number, body: unknown): void }
const net = vi.hoisted(() => ({
  calls: [] as { path: string; init?: RequestInit; answer(status: number, body: unknown): void }[],
  /** Answered at once: everything that does not say who is in. */
  auto: [[/^capabilities/, { delete: true }], [/^comments\//, { events: [] }], [/^seen$/, {}], [/^comment-ownership$/, { boards: {} }]] as [RegExp, unknown][],
}))

vi.mock('../src/client/shell/api.ts', async () => {
  const { create } = await import('zustand')
  const api = (path: string, init?: RequestInit) => new Promise<Response>((resolve) => {
    const answer = (status: number, body: unknown) => resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }))
    const auto = net.auto.find(([re]) => re.test(path))
    if (auto) return answer(200, auto[1])
    net.calls.push({ path, init, answer })
  })
  return {
    api, WS: '', scoped: (k: string) => k, canvasStopped: () => false,
    stoppedLink: (l: string) => l === 'checking' || l === 'down' || l === 'elsewhere',
    useLink: create(() => ({ link: 'live', shown: false, unsaved: false })),
    mvFetch: () => Promise.reject(new Error('no uploads here')), mvXhr: () => Promise.reject(new Error('no uploads here')),
    withWs: (u: string) => u,
  }
})
vi.mock('../src/client/shell/store.ts', () => ({
  fetchBoardNames: async () => [],
  useStore: { getState: () => ({ toasts: [], toast() {}, jamToast() {}, manifest: null }) },
}))

const A = { user: { email: 'a@x.io', name: 'Ann' }, id: 'idA', role: 'comment' }
const B = { user: { email: 'b@x.io', name: 'Bob' }, id: 'idB', role: 'comment' }
const meOf = (d: typeof A) => ({ ...d, boards: { b: 'comment' }, now: Date.now(), signIn: 'password' })

/** Every promise and answer that can move has moved. */
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)) }
/** The oldest call to `path` not answered yet (and it leaves the waiting list). */
const take = (path: string): Call => {
  const i = net.calls.findIndex((c) => c.path === path)
  if (i < 0) throw new Error(`no ${path} waiting (waiting: ${net.calls.map((c) => c.path).join(', ') || 'none'})`)
  return net.calls.splice(i, 1)[0]
}
const waiting = (path: string) => net.calls.filter((c) => c.path === path).length

const fresh = async () => {
  vi.resetModules()
  const { useComments } = await import('../src/client/shell/comments-store.ts')
  const { currentAccount } = await import('../src/client/shell/account.ts')
  const st = () => useComments.getState()
  return { st, currentAccount }
}
/** A page that loaded with `who` signed in. */
const loaded = async (who: typeof A) => {
  const s = await fresh()
  void s.st().load('b')
  take('me').answer(200, meOf(who))
  await settle()
  expect(s.st().me).toEqual({ ...who.user, id: who.id })
  return s
}

beforeEach(() => {
  net.calls.length = 0
  vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] })   // the load's /me retries never fire on their own
  vi.stubGlobal('document', { cookie: 'mv_c=t' })
  vi.stubGlobal('location', { hash: '', search: '', pathname: '/', assign() {} })
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('who is in, in order (audit C)', () => {
  it('a /me answered after a newer sign-in in this tab is not taken: the page stays the one who signed in', async () => {
    const { st, currentAccount } = await fresh()
    void st().load('b')
    const slow = take('me')                     // sent while A's cookie was in
    const signing = st().signIn('b@x.io', 'pw')
    take('auth/signin').answer(200, B)
    expect(await signing).toBeNull()
    expect(st().me).toEqual({ ...B.user, id: 'idB' })
    slow.answer(200, meOf(A))                   // A's answer, late
    await settle()
    expect(st().me).toEqual({ ...B.user, id: 'idB' })
    expect(currentAccount()).toBe('idB')
  })

  it('a sign-in in another tab: only the newest /me is taken, whichever answers first', async () => {
    for (const lateFirst of [false, true]) {
      const { st, currentAccount } = await loaded(A)
      void st().load('b')                       // asked while A was in
      const old = take('me')
      void st().load('b')                       // asked after the other tab signed B in
      const now = take('me')
      if (lateFirst) { old.answer(200, meOf(A)); await settle(); now.answer(200, meOf(B)) }
      else { now.answer(200, meOf(B)); await settle(); old.answer(200, meOf(A)) }
      await settle()
      expect(st().me).toEqual({ ...B.user, id: 'idB' })
      expect(currentAccount()).toBe('idB')
      net.calls.length = 0
    }
  })

  it('a 401 for a call sent before a newer sign-in does not sign the page out', async () => {
    const { st } = await loaded(A)
    void st().load('b')
    const slow = take('me')
    const signing = st().signIn('b@x.io', 'pw')
    take('auth/signin').answer(200, B)
    await signing
    slow.answer(401, { error: 'signed out', signIn: 'password' })
    await settle()
    expect(st().signedOut).toBe(false)
    expect(st().me).toEqual({ ...B.user, id: 'idB' })
  })

  it('a profile answer after a sign-in in this tab: ignored, never A\'s profile under B\'s id', async () => {
    const { st, currentAccount } = await loaded(A)
    const saving = st().saveProfile({ name: 'Ann 2' })
    const prof = take('profile')
    const signing = st().signIn('b@x.io', 'pw')
    take('auth/signin').answer(200, B)
    await signing
    prof.answer(200, { user: { email: 'a@x.io', name: 'Ann 2' } })
    expect(await saving).toMatch(/someone else/)
    expect(st().me).toEqual({ ...B.user, id: 'idB' })
    expect(currentAccount()).toBe('idB')
  })

  it('a profile write that went as another tab\'s account: ignored, and who is in is asked', async () => {
    const { st, currentAccount } = await loaded(A)
    const saving = st().saveProfile({ name: 'Ann 2' })
    // the cookie was B's when the write arrived: the server answered B's profile
    take('profile').answer(200, { user: { email: 'b@x.io', name: 'Ann 2' } })
    expect(await saving).toMatch(/someone else/)
    expect(st().me).toEqual({ ...A.user, id: 'idA' })   // not { email: b, id: idA }
    take('me').answer(200, meOf(B))
    await settle()
    expect(st().me).toEqual({ ...B.user, id: 'idB' })
    expect(currentAccount()).toBe('idB')
  })

  it('still works: load, a profile edit keeping the id, a sign-out, a sign-in', async () => {
    const { st, currentAccount } = await loaded(A)
    expect(currentAccount()).toBe('idA')
    expect(st().myBoards).toEqual({ b: 'comment' })
    // a profile edit: the new name, the same id - and a /me sent before it, answered after, does not bring the old name back
    void st().load('b')
    const before = take('me')
    const saving = st().saveProfile({ name: 'Ann 2' })
    take('profile').answer(200, { user: { email: 'a@x.io', name: 'Ann 2' } })
    expect(await saving).toBeNull()
    expect(st().me).toEqual({ email: 'a@x.io', name: 'Ann 2', id: 'idA' })
    before.answer(200, meOf(A))
    await settle()
    expect(st().me?.name).toBe('Ann 2')
    expect(currentAccount()).toBe('idA')
    // signed out (another tab, the session ended): the next /me says so, the person and their words are kept
    void st().load('b')
    take('me').answer(401, { error: 'signed out', signIn: 'password' })
    await settle()
    expect(st().signedOut).toBe(true)
    expect(currentAccount()).toBe('idA')
    // back in as B: me, the account and the boards follow (a /me asked after the sign-in)
    const signing = st().signIn('b@x.io', 'pw')
    take('auth/signin').answer(200, B)
    expect(await signing).toBeNull()
    expect(st().signedOut).toBe(false)
    expect(st().me).toEqual({ ...B.user, id: 'idB' })
    expect(currentAccount()).toBe('idB')
    await settle()
    expect(waiting('me')).toBe(1)
    take('me').answer(200, { ...meOf(B), boards: { b: 'view' } })
    await settle()
    expect(st().myBoards).toEqual({ b: 'view' })
    expect(st().me).toEqual({ ...B.user, id: 'idB' })
  })

  it('a refused sign-in changes nothing', async () => {
    const { st, currentAccount } = await loaded(A)
    const signing = st().signIn('b@x.io', 'wrong')
    take('auth/signin').answer(401, { error: 'wrong email or password' })
    expect(await signing).toBe('wrong email or password')
    expect(st().me).toEqual({ ...A.user, id: 'idA' })
    expect(currentAccount()).toBe('idA')
  })
})
