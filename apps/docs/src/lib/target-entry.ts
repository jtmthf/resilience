/**
 * The pages teach the API of #296 under its final name. Until #311 removes the old API, the new one
 * lives at `/next`, and the examples import it from there so that they compile and run.
 */
export const asTargetEntry = (text: string): string =>
  text.replaceAll('@resiliencejs/policies/next', '@resiliencejs/policies')
