import { parseServerTiming, recordTiming } from './apiTiming'

/**
 * The one backend every request goes to. There is no offline/mock mode: accounts live in
 * the hosted database so a student can sign in from any device.
 *
 * - Production builds bake in VITE_API_URL (the Render URL). vite.config.ts refuses to
 *   build without it, so a build that cannot reach the database can never be deployed.
 * - In `npm run dev` it is normally left empty: requests go to the dev server's own
 *   origin and Vite proxies /api to the local FastAPI. That is what lets a phone on the
 *   same Wi-Fi use the app, since "localhost" on a phone means the phone itself.
 */
export const API_BASE = ((import.meta.env.VITE_API_URL as string | undefined) ?? '').trim().replace(/\/$/, '')

/** The URL the app is talking to. Shown in the debug overlay. */
export const backendBaseUrl = API_BASE || `${typeof location === 'undefined' ? '' : location.origin} (dev proxy)`

/**
 * Render's free plan sleeps after ~15 minutes idle and takes 30-60 s to wake. Pinging the
 * no-database health check as soon as the app opens starts that wake-up while the child is
 * still on the welcome or login screen, instead of when they press "Sign in".
 */
export function wakeBackend(): void {
  void fetch(`${API_BASE}/live`, { method: 'GET', cache: 'no-store' }).catch(() => {})
}

export async function backendRequest<T>(path: string, options?: RequestInit): Promise<T> {
  const baseUrl = API_BASE
  // Single choke point for every call in the app, so timing every request costs one
  // wrapper here rather than a change at each call site.
  const method = options?.method ?? 'GET'
  const startedAt = performance.now()
  let response: Response
  try {
    response = await fetch(`${baseUrl}${path}`, {
      ...options,
      headers: { 'Content-Type': 'application/json', ...options?.headers },
    })
  } catch (error) {
    // status 0: the request never reached a server. Recorded too — a request that dies
    // after 40 seconds is the single most useful data point for a cold-start problem.
    recordTiming({ method, path, status: 0, ms: performance.now() - startedAt })
    throw error
  }

  const { appMs, uptimeMs } = parseServerTiming(response.headers.get('Server-Timing'))
  recordTiming({
    method,
    path,
    status: response.status,
    ms: performance.now() - startedAt,
    serverMs: appMs,
    uptimeMs,
  })

  if (!response.ok) {
    // FastAPI sends {"detail": "..."} — unwrap it so screens can show the server's own
    // sentence instead of a blob of JSON. Anything else is passed through as-is.
    const body = await response.text()
    let detail = body
    try {
      const parsed = JSON.parse(body) as { detail?: unknown }
      if (typeof parsed.detail === 'string') detail = parsed.detail
    } catch {
      // Not JSON. The raw body is the best message available.
    }
    throw new Error(detail || `API request failed: ${response.status}`)
  }
  return response.json() as Promise<T>
}

export function post<T>(path: string, body: unknown): Promise<T> {
  return backendRequest<T>(path, { method: 'POST', body: JSON.stringify(body) })
}
