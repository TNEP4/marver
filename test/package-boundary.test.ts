import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

/**
 * The published package ships `src/client` and `src/shared` (Vite compiles the shell from source in the canvas) but
 * never `src/server`. A value import from the server in client or shared code works in this repo and breaks every
 * canvas on the published package (0.40.0's RC: jam-laser.ts imported LASER_STYLE from server/jam/types.ts - a blank
 * canvas). Type-only imports are stripped, so they are fine.
 */
const ROOT = join(import.meta.dirname, '..')
const walk = (d: string): string[] => readdirSync(d).flatMap((f) => {
  const p = join(d, f)
  return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx|js|mjs)$/.test(f) && !f.endsWith('.d.ts') ? [p] : []
})
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { files: string[] }

describe('the published package is self-contained', () => {
  it('ships src/client and src/shared, not src/server', () => {
    expect(pkg.files).toEqual(expect.arrayContaining(['src/client', 'src/shared']))
    expect(pkg.files).not.toContain('src/server')
  })
  it('client and shared code import nothing from src/server but types', () => {
    const bad: string[] = []
    for (const f of [...walk(join(ROOT, 'src/client')), ...walk(join(ROOT, 'src/shared'))]) {
      const src = readFileSync(f, 'utf8')
      for (const m of src.matchAll(/^\s*(import|export)\s+(type\s+)?([^;]*?)\s+from\s+['"]([^'"]+)['"]/gm)) {
        const [, , typeOnly, names, spec] = m
        if (!/(^|\/)server\//.test(spec) || !spec.startsWith('.')) continue
        const allTypes = typeOnly || /^\{[^}]*\}$/.test(names.trim()) && names.replace(/[{}]/g, '').split(',').every((n) => !n.trim() || /^type\s/.test(n.trim()))
        if (!allTypes) bad.push(`${relative(ROOT, f)}: ${m[0].trim()}`)
      }
    }
    expect(bad).toEqual([])
  })
})
