// Readiness-watchdog policy, kept pure so it can be unit-tested apart from the browser-coupled
// store (which imports Vite virtual modules and can't load under vitest).
//
// The frame host posts sh:ready SYNCHRONOUSLY after it renders, so a frame that misses the
// deadline has not failed - its dev-server module fetches just haven't settled (Vite re-optimizing
// dependencies, or the box saturated by parallel Live Jam agents). A genuine failure takes the
// separate immediate sh:error path. So a silent deadline earns exactly ONE automatic re-navigation
// on a fresh revision; a second silence stays 'loading' forever (never a red failure card).

export interface ReadyNode {
  status: 'loading' | 'ready' | 'error'
  readyRetried?: boolean
  missing?: boolean
}

/** Arm the 10s watchdog only for a present, still-loading, not-yet-retried frame. A missing or
 *  absent frame must NOT spend the one-shot allowance - it has no live iframe booting, and would
 *  otherwise burn its retry before its file even arrives. */
export function shouldArmReadyWatch(node: ReadyNode, hasFrame: boolean): boolean {
  return node.status === 'loading' && !node.readyRetried && hasFrame && !node.missing
}

/** Whether an automatic (watchdog-driven) reload still applies: one shot, and only while the frame
 *  is still silently loading. A frame that already went ready/error, or already spent its retry,
 *  is left alone. */
export function canAutoReload(node: ReadyNode): boolean {
  return node.status === 'loading' && !node.readyRetried
}

/** What a silence comes to (spec 30 #20): the first a retry, the second giving up - the watchdog's own line says which,
 *  before it acts. */
export const silenceAction = (node: ReadyNode, hasFrame: boolean): 'retry' | 'gave-up' => (shouldArmReadyWatch(node, hasFrame) ? 'retry' : 'gave-up')

/** Spec 48 G: the errors a dependency rebuild leaves in a frame that was open across it. An edit brought in a new library,
 *  Vite bundled its pre-bundles again under new names, and the frame's document still asks for the old ones: a fetch of
 *  one fails (Vite answers 504 Outdated Optimize Dep) - that alone says so. Or half old and half new modules make two
 *  Reacts and a hook reads a null dispatcher - which a bug can do too: that one counts only when the dev server says
 *  it renamed its pre-bundles lately. The code is fine either way: a fresh document of the frame renders it. */
const STALE_DEPS = /Outdated Optimize Dep|dynamically imported module:? \S*\/(?:\.vite-marver|node_modules\/\.vite)\/deps\//
const TWO_REACTS = /of null \(reading 'use[A-Z]\w*'\)|dispatcher is null|Invalid hook call/
export const depsRebuilt = (message: string): boolean => STALE_DEPS.test(message)
export const twoReacts = (message: string): boolean => TWO_REACTS.test(message)
/** A frame heals quietly at most once in this long: a second failure shows the card, so a real bug stays visible. */
export const HEAL_MS = 30_000
/** How lately the pre-bundles must have been renamed for two Reacts to be theirs. */
export const DEPS_RECENT_MS = 120_000

/** What a frame's error comes to: `reload` - one of that family, the first in HEAL_MS: a fresh document, no card;
 *  `ask` - two Reacts, and how long ago the dev server renamed its pre-bundles is not known yet (`depsAgoMs`): ask it,
 *  then decide again; `drop` - the document already being replaced said more; `card` - anything else, the failure
 *  shown. `retried`: this load already had its one automatic reload (the ready watchdog's) - the allowance is shared.
 *  `healed` keeps, per node, when its last quiet reload was and the document it replaced. */
export function healAction(healed: Map<string, { at: number; boot: string }>, key: string, boot: string, message: string,
  o: { now?: number; retried?: boolean; depsAgoMs?: number | null } = {}): 'reload' | 'ask' | 'drop' | 'card' {
  const now = o.now ?? Date.now(), last = healed.get(key)
  if (last && last.boot === boot) return 'drop'
  if (o.retried || (last && now - last.at < HEAL_MS)) return 'card'
  if (!depsRebuilt(message)) {
    if (!twoReacts(message)) return 'card'
    if (o.depsAgoMs === undefined) return 'ask'
    if (o.depsAgoMs === null || o.depsAgoMs > DEPS_RECENT_MS) return 'card'
  }
  healed.set(key, { at: now, boot })
  return 'reload'
}
