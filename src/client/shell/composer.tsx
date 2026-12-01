/**
 * One composer for every place you write (spec 41 section 6, frames live-jam-v2/30-36): words, mentions, the IME guard,
 * ⏎ / ⇧⏎ - and files (paste, drop, the +), as 28 px chips with every state.
 *
 * P0 (the contract commit, plan specs/42-files-build-plan.md section 8): the props every place uses, and a plain field
 * that honours them without files, so the places can be written against it. Package C builds the real one from
 * Comments.tsx's CommentInput; nothing but C edits this file.
 */
import { useState } from 'react'
import type { FileRef } from '../../shared/files.ts'
import { cmd, type CmdHandle, type CmdName } from './commands.ts'

export type ComposerPlace = 'comment' | 'reply' | 'edit' | 'note' | 'readback' | 'quick' | 'answer'

/** A chip as the composer holds it: a stored file (its `FileRef`), or one on its way, failed or refused. */
export type ComposerFile =
  | { key: string; state: 'stored'; ref: FileRef }
  | { key: string; state: 'uploading' | 'failed'; name: string; size: number; preview?: string; why?: string }
  | { key: string; state: 'refused'; name: string; size: number; why: string }

export interface ComposerProps {
  place: ComposerPlace
  value: string
  onChange(v: string): void
  /** the chips (files already attached, or on their way); absent: this place takes no files */
  files?: ComposerFile[]
  onFiles?(next: ComposerFile[]): void
  /** ends `h` (spec 30) at ⏎ or Send - called only when every file is stored and there are words or files */
  onSubmit(h: CmdHandle): void | Promise<unknown>
  onCancel(): void
  placeholder: string
  sendLabel: string
  sendCmd: CmdName
  /** the board the files are stored under (plan D8); null: no +, paste and drop do nothing */
  board: string | null
  /** `@marver` leads the field (Quick fix, an answer on a Jam thread) */
  tag?: boolean
  /** the drop veil's colour: teal only on a Jam note during a capture */
  accent?: 'blue' | 'teal'
  /** an edit: Send becomes Save (a check), off until something changes */
  save?: boolean
  owner: boolean
  frame?: string
  autoFocus?: boolean
  disabled?: boolean
}

/** P0's stand-in: a plain field with ⏎ to send and ⇧⏎ for a new line. */
export function Composer(p: ComposerProps) {
  const [busy, setBusy] = useState(false)
  const submit = async () => {
    if (busy || !p.value.trim()) return
    const h = cmd(p.sendCmd, { via: 'key', in: 'shell', frame: p.frame })
    setBusy(true)
    try { await p.onSubmit(h) } finally { setBusy(false) }
  }
  return (
    <textarea rows={1} value={p.value} placeholder={p.placeholder} disabled={busy || p.disabled} autoFocus={p.autoFocus}
      onChange={(e) => p.onChange(e.target.value)}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Escape') { cmd('draft-discard', { via: 'key', in: 'shell', frame: p.frame }); p.onCancel(); return }
        if (e.key === 'Enter' && !e.shiftKey && !(e.nativeEvent as unknown as { isComposing?: boolean }).isComposing) { e.preventDefault(); void submit() }
      }} />
  )
}
