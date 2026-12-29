import { withTaskGroup, type WaitOptions } from '@resiliencejs/sync'

/** Return the page title once its assets are ready too. */
export function preparePage(
  page: { title(): Promise<string>; loadAssets(signal: AbortSignal): Promise<void> },
  options?: WaitOptions,
): Promise<string> {
  return withTaskGroup((group) => {
    void group.spawn(({ signal }) => page.loadAssets(signal))
    return group.spawn(() => page.title())
  }, options)
}
