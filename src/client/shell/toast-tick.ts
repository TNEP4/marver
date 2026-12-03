/** A notice wears the green tick only when it reports something done: "could not send the request - try again" with a
 *  tick read as success (0.43 RC) */
const NOT_DONE = /^(could ?n[o']t|couldn't|can't|cannot|failed|unable|no |not |nothing |commenting is not|this board is published|[^-]* failed)/i
export const saysDone = (text: string): boolean => !NOT_DONE.test(text)
