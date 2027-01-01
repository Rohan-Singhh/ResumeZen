import { lazy } from 'react';

/**
 * Route-level code splitting that survives a deploy.
 *
 * Every build gives each page chunk a new hashed file name, and the previous
 * build's files stop being served. A tab that was opened before a deploy still
 * holds the old names, so the first navigation to a page it has not loaded yet
 * asks for a file that no longer exists. The import rejects, and without
 * handling React unmounts the whole app: the address bar shows the new route
 * over a blank page until the visitor refreshes.
 *
 * A failed chunk therefore reloads the page once. The browser fetches the
 * current index.html and lands on the route the visitor asked for. The reload
 * is remembered for a short while, so a chunk that is genuinely broken shows
 * the error screen instead of reloading forever.
 */

const RELOADED_AT = 'rz:chunk-reload-at';
const RELOAD_WINDOW_MS = 30_000;

const reloadedRecently = (storage, now) => {
  const at = Number(storage.getItem(RELOADED_AT));
  return Number.isFinite(at) && at > 0 && now - at < RELOAD_WINDOW_MS;
};

/**
 * Reloads the page unless it was already reloaded for this reason a moment ago.
 * @returns {boolean} whether a reload was started
 */
export function reloadForNewBuild({ storage = window.sessionStorage, now = Date.now(), reload = () => window.location.reload() } = {}) {
  try {
    if (reloadedRecently(storage, now)) return false;
    storage.setItem(RELOADED_AT, String(now));
  } catch {
    // Storage is unavailable (private mode, blocked cookies): without a way to
    // remember the reload, reloading could loop. Show the error screen instead.
    return false;
  }
  reload();
  return true;
}

/**
 * Wraps a dynamic import so a missing chunk reloads the page instead of
 * rejecting. While the reload is under way the promise stays pending, which
 * keeps the route's loading fallback on screen.
 */
export const withReloadOnMissingChunk = (load, options) => () =>
  load().catch((error) => {
    if (reloadForNewBuild(options)) return new Promise(() => {});
    throw error;
  });

/** `React.lazy` for a page, with the reload behaviour above. */
export const lazyRoute = (load) => lazy(withReloadOnMissingChunk(load));
