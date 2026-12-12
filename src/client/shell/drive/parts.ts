/** What the executor works with, wired (spec 47): play, the elements, the spotlight and the UI mask. */
import { playOps } from '../play-ops.ts'
import { elements } from './elements.ts'
import type { Parts } from './run.ts'
import { spotlight } from './spotlight.ts'
import { ui } from './ui-mask.ts'

export const parts: Pick<Parts, 'play' | 'els' | 'spot' | 'ui'> = { play: playOps, els: elements, spot: spotlight, ui }
