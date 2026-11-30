/**
 * Jam's picture URLs and the canvas's CSRF token (spec 41 P0): read by the review card and focus review alike.
 */
import { ROUTE } from '../const.ts'
import { withWs } from './api.ts'

/** The canvas's CSRF token, from its cookie: every Jam request carries it as `x-mv-c`. */
export const csrf = () => /(?:^|;\s*)mv_c=([\w-]+)/.exec(document.cookie)?.[1] ?? ''
/** An <img> cannot send a header: its URL names the workspace, which the server's guard reads (A1.11). */
export const picture = (id?: string) => (id ? withWs(`${ROUTE}/api/jam/picture?id=${encodeURIComponent(id)}`) : undefined)
