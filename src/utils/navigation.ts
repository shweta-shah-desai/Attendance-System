import { router } from 'expo-router';
import type { Href } from 'expo-router';

/**
 * Pop the stack, or land on `fallback` when there is nothing beneath us.
 *
 * A bare `router.back()` warns "The action 'GO_BACK' was not handled by any
 * navigator" whenever the current screen is the only one in the history -
 * after a `router.replace`, on a deep link, or on a Fast Refresh in dev. The
 * guard turns that dead end into a real destination.
 */
export function goBack(fallback: Href = '/(tabs)/home') {
  if (router.canGoBack()) {
    router.back();
    return;
  }
  router.replace(fallback);
}
