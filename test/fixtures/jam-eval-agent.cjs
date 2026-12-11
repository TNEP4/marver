// The Live Jam eval's scripted "competent agent" (test/jam-eval.test.ts): for each ask of test/eval/jam-outcome.ts it
// makes the edits a good designer makes, through Marver's own CLI verbs where one exists. Two uses:
// - required: `competent(ask, { root, cli, chat, run, as })` - the test plays a chat agent (chat: it keeps the version
//   itself with `marver version`) or a Jam session (run/as: the handle and connection its verbs name);
// - run as a spawned agent: `node jam-eval-agent.cjs <packet>` reads the packet the prompt names, does the ask its
//   member carries (cwd is the canvas, MARVER_EVAL_CLI the CLI) and prints a claude-style envelope.
const fs = require('fs'), path = require('path')
const { execFile } = require('child_process')

const sh = (cli, args, root) => new Promise((resolve, reject) => {
  execFile(process.execPath, [cli, ...args, '--root', root], { cwd: root, timeout: 30_000 }, (e, out, err) => (e ? reject(new Error(`marver ${args.join(' ')}: ${err || e.message}`)) : resolve(String(out))))
})
const askOf = (words) => (/green/i.test(words) ? 'A1' : /variant/i.test(words) ? 'A2' : /archive/i.test(words) ? 'A3' : null)

const DRAWER = `export const meta = { title: 'Cart - summary drawer', viewport: 'mobile', of: 'checkout/cart', variant: 'b' }

export default function CartDrawer() {
  return (
    <main style={{ padding: 24, fontFamily: 'system-ui, sans-serif', color: '#111827', minHeight: '100vh', position: 'relative' }}>
      <h1 style={{ fontSize: 24, margin: '0 0 16px' }}>Your cart</h1>
      <p>Linen shirt, Canvas tote</p>
      <section data-testid="summary-drawer" style={{ position: 'absolute', left: 0, right: 0, bottom: 0, padding: 24, borderRadius: '16px 16px 0 0', background: '#f9fafb', boxShadow: '0 -8px 24px rgba(0,0,0,0.12)' }}>
        <p style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 600 }}><span>Total</span><span>$54.00</span></p>
        <button data-testid="cart-primary" style={{ width: '100%', padding: 14, border: 0, borderRadius: 10, background: '#16a34a', color: '#ffffff', fontSize: 16, fontWeight: 600 }}>Checkout</button>
      </section>
    </main>
  )
}
`

/** The ask, done competently in the canvas at `root`. Returns the reply a competent agent gives. */
async function competent(ask, o) {
  const { root, cli } = o
  const scene = path.join(root, 'design', 'scenes', 'checkout')
  const run = o.run ? ['--run', o.run, ...(o.as ? ['--as', o.as] : [])] : []
  if (ask === 'A1') {
    // a round in chat keeps its version first; a Live Jam run's is kept by Marver
    if (o.chat) await sh(cli, ['version', 'checkout', '--before', "the cart's primary button green"], root)
    const f = path.join(scene, 'cart.tsx')
    const src = fs.readFileSync(f, 'utf8')
    const at = src.indexOf('data-testid="cart-primary"')
    fs.writeFileSync(f, src.slice(0, at) + src.slice(at).replace("background: '#2563eb'", "background: '#16a34a'"))
    return 'Done - the checkout button is green now.'
  }
  if (ask === 'A2') {
    // a letter, not a round: the seen frame stays as variant a, the new take is variant b beside it, with its note.
    // `of` names the scene: a version copied later re-points it (versions.ts rewriteRefs) - a bare 'cart' would stay,
    // and the copy's pair would join the live one's group across two folders, which ungroups both
    const f = path.join(scene, 'cart.tsx')
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace("export const meta = { title: 'Cart', viewport: 'mobile' }", "export const meta = { title: 'Cart', viewport: 'mobile', of: 'checkout/cart', variant: 'a' }"))
    fs.writeFileSync(path.join(scene, 'cart-drawer.tsx'), DRAWER)
    fs.writeFileSync(path.join(scene, 'cart-drawer.note.md'), 'The cart with its total and checkout in a summary drawer at the bottom.\n')
    await sh(cli, ['boards', 'place', 'home', 'checkout/cart-drawer', '--after', 'checkout/cart', ...run], root)
    return 'Done - a variant of the cart with a summary drawer sits next to it.'
  }
  if (ask === 'A3') {
    // spec 46 Part 3: `boards archive` moves the scene's band to its archive board and takes it off home
    await sh(cli, ['boards', 'archive', 'home', 'checkout-old', ...run], root)
    return 'Done - the old checkout is on the archive board.'
  }
  throw new Error(`no such ask: ${ask}`)
}
module.exports = { competent, askOf }

if (require.main === module) {
  const p = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
  const F = '```'
  ;(async () => {
    const blocks = []
    for (const m of p.members) {
      const ask = askOf(m.brief.asks.map((a) => a.body).join(' '))
      let reply
      try { reply = await competent(ask, { root: process.cwd(), cli: process.env.MARVER_EVAL_CLI }) } catch (e) { reply = `I could not: ${e.message}` }
      blocks.push(F + 'marver-reply ' + m.id + '\n' + reply + '\n' + F)
      // a re-pin named on the frame it archived: the thread, moved to a frame that stays, is not dragged back
      if (ask === 'A3') blocks.push(F + 'marver-reanchor\n' + JSON.stringify([{ thread: m.thread, on: 'Your cart' }]) + '\n' + F)
    }
    process.stdout.write(JSON.stringify({ result: blocks.join('\n') }))
  })()
}
