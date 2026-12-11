/**
 * What the executor works with, wired (spec 47): play, the elements, the spotlight and the UI mask.
 *
 * TODO(drive47): stand-ins until packages 2 and 3 are in - leaving play and Hide UI work, the rest says it is not here.
 * Then this file is its imports and one line:
 *   export const parts: Pick<Parts, 'play' | 'els' | 'spot' | 'ui'> = { play: playOps, els: elementOps, spot: spotlight, ui: uiOps }
 */
import { playCtl } from '../Play.tsx'
import { useStore } from '../store.ts'
import { isHideUI, toggleHideUI } from '../Toolbar.tsx'
import type { Fail } from './contract.ts'
import type { Parts } from './run.ts'

const no: Fail = { ok: false, code: 'not-here', message: 'this part of drive is not built here yet' }
export const parts: Pick<Parts, 'play' | 'els' | 'spot' | 'ui'> = {
  play: {
    surface: () => null, list: () => null, enter: async () => no, step: async () => no, prepare: async () => {},
    leave: async () => (!useStore.getState().play || playCtl.leave() ? { ok: true } : { ok: false, code: 'locked', message: 'this board is locked to this view' }),
  },
  els: { find: () => no, list: () => [], seen: () => false, untilSeen: async () => false, scroll: async () => no, click: async () => no, type: async () => no },
  spot: { on() {}, off() {}, name: () => null },
  ui: {
    read: () => ({ all: !isHideUI(), sidebar: useStore.getState().panelOpen, toolbar: !isHideUI(), pins: true, notes: true, folders: true }),
    set({ all }) { if (all !== undefined && all === isHideUI()) toggleHideUI() },
    clear() {},
  },
}
