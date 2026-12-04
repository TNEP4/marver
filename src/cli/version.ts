/**
 * `marver version <scene>` (0.44, spec 44 V3): keep the scene as it is now as `<scene>-v<N>/` on its archive board,
 * before a round started in chat - the same `keepVersion` a Live Jam run goes through, behind the same lock, so a chat
 * round and a Jam round make identical versions and never two at once. Nothing is kept when the scene has not changed
 * since its newest version; a run that holds one now is joined.
 */
import { NAME } from './name.ts'
import { keepVersion } from '../server/versions.ts'

export async function versionCommand(root: string, scene: string, opts: { before?: string } = {}): Promise<void> {
  const name = scene.replace(/\/+$/, '')
  if (!name || name.includes('/')) throw new Error(`name a scene: \`${NAME} version <scene>\` (its folder under design/scenes/)`)
  const r = await keepVersion(root, name, { ...(typeof opts.before === 'string' && opts.before.trim() ? { before: opts.before.trim() } : {}) })
  if ('error' in r) throw new Error(`could not keep a version of ${name}: ${r.error}`)
  const v = `${name}-v${r.n}`
  if (r.how === 'took') console.log(`  + ${v} (${r.frames.length} frame${r.frames.length === 1 ? '' : 's'}) on ${r.board}`)
  else if (r.how === 'joined') console.log(`  ${v} is the version a Live Jam run keeps of ${name} now - it is this round's too`)
  else console.log(`  ${name} has not changed since ${v} - nothing new kept`)
  if (r.unpinned) console.log(`  ${v} is not on ${r.board} yet: ${r.unpinned} - it is pinned at the next version or the next marver dev`)
  console.log(`\n  the before: npx ${NAME} link ${v} --board ${r.board}`)
}
