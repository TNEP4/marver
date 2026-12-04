/** A notice wears the green tick only when it reports something done: "could not send the request - try again" with a
 *  tick read as success (0.43 RC). A failure says so in its words - could not, failed, blocked, not saved, try again -
 *  and those words anywhere in a notice take the tick away */
const NOT_DONE = /\b(could ?n[o']t|couldn't|can't|cannot|failed|fails|unable|blocked|refused|interrupted|unknown|too large|not saved|not sent|not made|not queued|not added|not available|try again|is published view only|words so far are kept|kept here|kept in this browser|already exists|brings it back)\b|^(no |not |nothing |play: |layout: )| first$| instead$/i
export const saysDone = (text: string): boolean => !NOT_DONE.test(text)
