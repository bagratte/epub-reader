/**
 * Registers the service worker, which is what lets the app open with no
 * network at all: a registered worker answers the navigation request from
 * cache before any DNS, TCP or TLS happens.
 *
 * Only in production. Vite's dev server has no build manifest to precache,
 * and a stale worker in dev is a debugging trap.
 */
/**
 * Ask the browser not to evict us. Safari caps uninstalled sites at 7 days,
 * and what would go is the queue of positions the backend has not taken yet,
 * plus the app shell that lets the page open at all.
 */
async function requestPersistence(): Promise<boolean> {
  try {
    if (await navigator.storage.persisted?.()) return true
    return (await navigator.storage.persist?.()) ?? false
  } catch {
    return false
  }
}

export async function registerServiceWorker(): Promise<boolean> {
  if (!import.meta.env.PROD) return false
  // Service workers need a secure context. localhost counts; a plain-http LAN
  // address does not — see CLAUDE.md → Deployment.
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return false
  try {
    await navigator.serviceWorker.register('/sw.js', { scope: '/' })
    // Best-effort: on iOS this is what keeps Safari from clearing the reader
    // (worker registration included) after seven days of not opening it.
    await requestPersistence()
    return true
  } catch {
    return false
  }
}

type Listener = (online: boolean) => void

const RETRY_MIN_MS = 500
const RETRY_MAX_MS = 10_000

/**
 * `navigator.onLine` only knows whether an interface is up, which is the wrong
 * question here — the backend is this device's own service, and it can be
 * stopped while the wifi is perfect. Treat a failed request as the real signal
 * and let the events be a hint: each one prompts a probe rather than deciding
 * anything itself.
 *
 * A device going to sleep is what makes this matter. The wifi drops, or the
 * flush on the way out fails mid-suspend, and on waking nothing would ask
 * again — so becoming visible probes, and while the backend stays unreachable
 * and the page is on screen the probe repeats with a backoff, because the
 * first one after a wake can beat the backend's own process being thawed.
 */
export class Connectivity extends EventTarget {
  #online = navigator.onLine
  #retry: ReturnType<typeof setTimeout> | undefined
  #delay = RETRY_MIN_MS

  constructor() {
    super()
    addEventListener('online', () => void this.probe())
    addEventListener('offline', () => void this.probe())
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this.#wake()
      else this.#stopRetrying()
    })
    // A page restored from the back/forward cache was never hidden as far as
    // visibilitychange is concerned.
    addEventListener('pageshow', e => { if (e.persisted) this.#wake() })
  }

  get online() { return this.#online }

  set(online: boolean) {
    if (online) this.#stopRetrying()
    else this.#retryLater()
    if (online === this.#online) return
    this.#online = online
    this.dispatchEvent(new CustomEvent('change', { detail: online }))
  }

  onChange(fn: Listener) {
    this.addEventListener('change', e => fn((e as CustomEvent).detail))
  }

  /** Ask the server directly rather than trusting the interface state. */
  async probe(): Promise<boolean> {
    try {
      const res = await fetch('/api/books', { method: 'HEAD', cache: 'no-store' })
      this.set(res.ok)
      return res.ok
    } catch {
      this.set(false)
      return false
    }
  }

  #wake() {
    this.#stopRetrying()
    void this.probe()
  }

  #stopRetrying() {
    clearTimeout(this.#retry)
    this.#retry = undefined
    this.#delay = RETRY_MIN_MS
  }

  /** No-op while a retry is already queued, so failed writes don't push it out. */
  #retryLater() {
    if (this.#retry !== undefined || document.visibilityState !== 'visible') return
    this.#retry = setTimeout(() => {
      this.#retry = undefined
      void this.probe()
    }, this.#delay)
    this.#delay = Math.min(this.#delay * 2, RETRY_MAX_MS)
  }
}
