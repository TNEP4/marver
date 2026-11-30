/**
 * Focus review's keys (spec 41 section 4): one row, placed first in `jamKey`'s rows (jam-keys.ts) - the review row is off
 * while focus review is open, so one press never decides two reviews. Window keys and keys forwarded from frames and the
 * stage reach it the same way.
 */
import { cmd, type CmdOpts } from './commands.ts'
import { sync, type Row } from './jam-keys.ts'
import type { useJamUi } from './jam-state.ts'

type Ui = ReturnType<typeof useJamUi.getState>

/** The focus row: on while focus review is open (P0: never - package C turns it on with the overlay). */
export function focusRow(ui: Ui): Row {
  return {
    on: () => false,
    keys: {
      Escape: (o: CmdOpts) => sync(cmd('jam-focus-close', o), () => ui.setFocus(false)),
      g: (o: CmdOpts) => sync(cmd('jam-frames', o), () => {}),
    },
  }
}
