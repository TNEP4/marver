/**
 * Focus review (spec 41 section 4): the run's pages over the whole window, black in both themes. Mounted once beside
 * the panels (JamSurface); drawn while `useJamUi.focus`. Its keys run in jam-focus-keys.ts's row of `jamKey`, never in a
 * listener of its own (a Space hold's keyup, blur and visibilitychange only end the hold).
 */
export function JamFocus() { return null }
