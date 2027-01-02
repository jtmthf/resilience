/** Whether a wait has ended, after everything that is pending has run. */
export async function hasEnded(wait: Promise<unknown>): Promise<boolean> {
  let ended = false
  const end = () => {
    ended = true
  }
  wait.then(end, end)
  await new Promise((resolve) => {
    setTimeout(resolve)
  })
  return ended
}
