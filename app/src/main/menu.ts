/**
 * The menu bar (spec 28 A2.7, A2.14 #24, #25; frames mac-app/07-menu-bar, 08-menus). Owner: the window stream.
 *
 * Three kinds of item (v1.10 r1 #3):
 * - the app's own keys (keys.ts) carry their accelerators and are handled in `before-input-event`, whose
 *   `preventDefault()` also stops the menu's key equivalent: a key fires once; a click runs the same command;
 * - the Edit roles keep their native accelerators and reach the page first, as text fields need;
 * - a canvas item (its `mv:menu`) carries no accelerator: its hint is in its name ("Fit All (⇧1)"), so the key
 *   stays the page's. Every way of choosing it sends `mv:menu-click` once; a checkbox's own toggle is never kept -
 *   right after any canvas item's click, accepted or stale, the menu is built again from the page's last items.
 * Stale callbacks (v1.10 r1 #10): each canvas item and tab item records its tab, that tab's document (its commit
 * count) and its trust when the menu is built; a click acts only if all three still hold.
 *
 * The native-only commands (hide, hide others, minimize, full screen) keep their roles in the menu: their key
 * equivalents never fire while a page has focus, since before-input-event ran the same command first. Full screen has
 * no item of ours (app 1.3.1): AppKit's own is the one in View, and ⌃⌘F is keys.ts's (see "One full-screen item").
 *
 * Pure (no Electron import): `menuTemplate(model, acts)` is unit-tested; `views.ts` builds and applies it,
 * rebuilt (debounced 100 ms) when the active tab, its items or a tab's state change. A2's items: all of A2.7 but
 * the performance report and Check for Updates (A5); A3 adds Mark a Flash (⌃⌥F) to Help. A4 (A4.6 #49): a shared
 * canvas's File items are Open in Browser and Copy Link, its View items Reload and Force Reload - no Reveal in
 * Finder, no Mark All as Seen, no canvas items. A5 (A5.1 #22, #28, #29): the updater's item after About Marver - its
 * label and enablement update-model.ts's `menuItem`, its click the same entry the pill calls, acting only while its
 * token holds; the model is part of the key, so every state change rebuilds - Help's Export Performance Report…, and
 * Marver Help on the install page.
 */
import type { MenuItemConstructorOptions } from 'electron'
import { TAB_STRIP, type MenuItem, type TabStrip } from '../../../src/shared/app-api.ts'
import type { TabKind } from '../shared/channels.ts'
import { ACCELERATORS, type AppCommand } from './keys.ts'
import type { UpdateMenuItem, UpdateToken } from './update-model.ts'
import { T } from './timings.ts'

/** What a click must still find (v1.10 r1 #10). */
export interface MenuToken { tab: string; commit: number; trusted: boolean }

export interface MenuModel {
  active: {
    id: string
    kind: TabKind
    name: string
    token: MenuToken
    trusted: boolean
    canClose: boolean
    canReload: boolean
  }
  /** the active canvas's own items, while it is trusted */
  canvas: { token: MenuToken; items: MenuItem[] } | null
  /** Home, then each canvas with its key, then Settings: every tab, even past » */
  tabs: { id: string; name: string; word?: string; key?: number; active: boolean; token: MenuToken }[]
  /** macOS 14 and later draw `header` items; before, a disabled item stands in (A2.14 #24) */
  header: boolean
  /** A5.1 #22: the updater's item after About Marver (update-model.ts's `menuItem`); null, none (`blocked feed`) */
  update: UpdateMenuItem | null
  /** spec 48 D: the Tab strip setting in force - View > Tab Strip's radio mark (absent: no Tab Strip item) */
  strip?: TabStrip
}

export interface MenuActs {
  run(cmd: AppCommand): void
  holds(t: MenuToken): boolean
  canvasClick(t: MenuToken, id: string): void
  tab(t: MenuToken, what: 'activate' | 'open-browser' | 'reveal' | 'copy-link' | 'reload' | 'force-reload'): void
  help(): void
  perfFiles(): void
  /** A5.1 #22: the same entry the pill calls; acts only while the token (state and version) still holds */
  update(token: UpdateToken): void
  /** A5.1 #28: Help > Export Performance Report…, a save panel, then the file shown in Finder */
  exportReport(): void
  /** spec 48 D: View > Tab Strip - the setting written as Settings writes it */
  strip?(mode: TabStrip): void
  /** build the menu again now (after any canvas item's click: the mark shows the page's state) */
  rebuild(): void
  /**
   * Spec 30 #49: a tab item clicked after its token stopped holding. Nothing acts - that is `tab`'s rule - but the input
   * came and is recorded (`noop untrusted`). Optional: a menu built with no recorder (a test) has none.
   */
  stale?(t: MenuToken, what: 'activate' | 'open-browser' | 'reveal' | 'copy-link' | 'reload' | 'force-reload'): void
}

/** Help > Marver Help: the install page on GitHub (A5.1 #29, #30), `docs/app.md` in the marver repo. */
export const HELP_URL = 'https://github.com/TNEP4/marver/blob/main/docs/app.md'

const sep: MenuItemConstructorOptions = { type: 'separator' }
/** spec 48 D: View > Tab Strip's items, in the setting's order */
export const STRIP_LABELS: Record<TabStrip, string> = { always: 'Always', hideUi: 'With Hide UI', hover: 'Wake on Hover', never: 'Never' }

export function menuTemplate(m: MenuModel, acts: MenuActs): MenuItemConstructorOptions[] {
  const cmd = (c: AppCommand, label: string, extra: Partial<MenuItemConstructorOptions> = {}): MenuItemConstructorOptions =>
    ({ label, ...(ACCELERATORS[c] ? { accelerator: ACCELERATORS[c] } : {}), click: () => acts.run(c), ...extra })
  const guarded = (t: MenuToken, fn: () => void) => () => { if (acts.holds(t)) fn() }
  /** a tab item's click: its action only while its token holds; a stale click is still an input (spec 30 #49) */
  const tabItem = (t: MenuToken, what: Parameters<MenuActs['tab']>[1]) => () => { if (acts.holds(t)) acts.tab(t, what); else acts.stale?.(t, what) }
  const header = (label: string): MenuItemConstructorOptions => m.header ? { type: 'header', label } : { label, enabled: false }
  const canvasItem = (it: MenuItem): MenuItemConstructorOptions => {
    const t = m.canvas!.token
    return {
      id: `cv:${it.id}`,
      label: it.hint ? `${it.label} (${it.hint})` : it.label,   // never an accelerator: the key stays the page's
      ...(it.checked === undefined ? {} : { type: 'checkbox' as const, checked: it.checked }),
      click: () => { guarded(t, () => acts.canvasClick(t, it.id))(); acts.rebuild() },
    }
  }
  const items = (g: 'view' | 'jam' | 'file') => (m.canvas?.items ?? []).filter((i) => i.group === g)
  const viewItems = items('view')
  const jamItems = items('jam')
  // spec 31: a canvas's File items (Export PDF…), under its name with the tab's own
  const fileItems = items('file')
  const a = m.active
  const local = a.kind === 'local'
  const remote = a.kind === 'remote'

  return [
    { label: 'Marver', submenu: [
      { role: 'about' },
      ...(m.update ? [((u) => ({ id: 'update', label: u.label, enabled: u.enabled, click: () => { if (u.token) acts.update(u.token) } }))(m.update)] : []), sep,
      cmd('settings', 'Settings…'), sep,
      { role: 'services' }, sep,
      { role: 'hide', accelerator: 'Cmd+H' }, { role: 'hideOthers', accelerator: 'Alt+Cmd+H' }, { role: 'unhide' }, sep,
      cmd('quit', 'Quit Marver'),                              // never role quit: the guarded quit (A2.2)
    ] },
    { label: 'File', submenu: [
      cmd('home', 'Home'), cmd('open-link', 'Open Link…'), sep,
      cmd('close-tab', 'Close Tab', { enabled: a.canClose }), cmd('close-window', 'Close Window'),
      ...(local ? [sep, header(a.name),
        { label: 'Open in Browser', enabled: a.trusted, click: tabItem(a.token, 'open-browser') },
        { label: 'Reveal in Finder', click: tabItem(a.token, 'reveal') },
        { label: 'Copy Local Link', enabled: a.trusted, click: tabItem(a.token, 'copy-link') },
        ...(fileItems.length ? [sep, ...fileItems.map(canvasItem)] : []),
      ] : remote ? [sep, header(a.name),
        // a shared canvas: its own link, through sessions.ts's checked openOutside; nothing of a repo
        { label: 'Open in Browser', click: tabItem(a.token, 'open-browser') },
        { label: 'Copy Link', click: tabItem(a.token, 'copy-link') },
      ] : []),
    ] },
    { label: 'Edit', submenu: [
      { role: 'undo' }, { role: 'redo' }, sep, { role: 'cut' }, { role: 'copy' }, { role: 'paste' },
      { role: 'pasteAndMatchStyle' }, { role: 'delete' }, { role: 'selectAll' },
    ] },
    { label: 'View', submenu: [
      ...(viewItems.length ? [header(a.name), ...viewItems.map(canvasItem), sep] : []),
      // tab items (v1.10 r1 #10): a click reloads the tab the menu was built for, only while its document and
      // trust still hold - never whichever tab is active by then. The keys are the app's (keys.ts: the active tab)
      cmd('reload', 'Reload Canvas', { id: 'reload', enabled: a.canReload, click: tabItem(a.token, 'reload') }),
      cmd('force-reload', 'Force Reload', { id: 'force-reload', enabled: a.canReload, click: tabItem(a.token, 'force-reload') }), sep,
      // spec 48 D: the Tab strip setting, as Settings' View group has it; a pick of the mark in force writes nothing
      ...(m.strip ? [{ label: 'Tab Strip', id: 'tab-strip', submenu: TAB_STRIP.map((mode): MenuItemConstructorOptions => ({
        id: `strip:${mode}`, type: 'radio', label: STRIP_LABELS[mode], checked: m.strip === mode,
        click: () => { if (m.strip !== mode) acts.strip?.(mode); acts.rebuild() },
      })) }, sep] : []),
      // no full-screen item of ours (app 1.3.1): AppKit adds its own here (fn-F), and ⌃⌘F is keys.ts's - see below
      cmd('devtools', 'Developer Tools'),
    ] },
    ...(jamItems.length ? [{ label: 'Jam', submenu: jamItems.map(canvasItem) }] : []),
    { label: 'Window', submenu: [
      { role: 'minimize', accelerator: 'Cmd+M' }, { role: 'zoom' }, sep,
      cmd('next-tab', 'Next Tab'), cmd('prev-tab', 'Previous Tab'), sep,
      ...m.tabs.map((t): MenuItemConstructorOptions => ({
        id: `tab:${t.id}`, type: 'checkbox', checked: t.active,
        label: t.word ? `${t.name} - ${t.word}` : t.name,
        accessibilityLabel: t.word ? `${t.name}, ${t.word}` : t.name,
        ...(t.key ? { accelerator: `Cmd+${t.key}` } : {}),
        click: () => { tabItem(t.token, 'activate')(); acts.rebuild() },
      })),
      sep, { role: 'front' },
    ] },
    { role: 'help', submenu: [
      { label: 'Marver Help', click: () => acts.help() }, sep,
      cmd('mark-flash', 'Mark a Flash'),
      { label: 'Show Performance Files', click: () => acts.perfFiles() },
      { label: 'Export Performance Report…', click: () => acts.exportReport() },
    ] },
  ]
}

// ---------------------------------------------------------------------------------------------------------------
// One full-screen item (app 1.3.1)
//
// macOS 26 showed View's full screen twice: our `togglefullscreen` role item (⌃⌘F) and AppKit's own (fn-F). AppKit
// adds its item to the View menu whenever no item there sends its `toggleFullScreen:` - and Electron's role sends its
// own `toggleFullScreenMode:`, so AppKit never sees ours. A first try registered `NSFullScreenMenuItemEverywhere` NO
// before ready: the 1.3.1 draft's acceptance in a clean macOS 26.6.2 VM (2 Dec) still showed both items, so it does not
// govern this insertion. The app now keeps no full-screen item of its own and lets AppKit's be the one, as TextEdit's
// "Enter Full Screen" (fn-F) is. ⌃⌘F is not lost: keys.ts matches it in `before-input-event` on every app view (the
// window is all views), so it toggles full screen as before; the menu just shows AppKit's fn-F.

// ---------------------------------------------------------------------------------------------------------------
// The rebuild: debounced 100 ms

export interface MenuPorts { model(): MenuModel; acts: MenuActs; apply(t: MenuItemConstructorOptions[]): void }
let ports: MenuPorts | null = null
let timer: ReturnType<typeof setTimeout> | undefined
let lastKey = ''

export function startMenu(p: MenuPorts): void { ports = p; buildNow() }

/** Build and apply now; skipped when nothing the menu shows changed. */
export function buildNow(force = false): void {
  if (timer) { clearTimeout(timer); timer = undefined }
  if (!ports) return
  const m = ports.model()
  const key = JSON.stringify(m)
  if (!force && key === lastKey) return
  lastKey = key
  ports.apply(menuTemplate(m, ports.acts))
}

/** The menu shows what changed within 100 ms (A2.7). */
export function invalidateMenu(): void {
  if (!ports || timer) return
  timer = setTimeout(() => { timer = undefined; buildNow() }, T.menuDebounceMs)
  ;(timer as { unref?: () => void }).unref?.()
}

/** Kept for main.ts's first call before the ports exist: the native roles only. */
export function buildMenu(): void { /* views.ts calls startMenu() at ready */ }
