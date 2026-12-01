import { useOnboarding } from '../state/onboardingStore'

/**
 * Earlier builds could run with no backend, keeping a pretend account (and staff faces)
 * in this browser's localStorage. Those accounts never existed on the server, so they
 * cannot sign in anywhere, and a device still pointing at one would send a `mock-…` id
 * to the real API. Runs once per app start; cheap and idempotent.
 */
const LEGACY_KEYS = ['aram.mock.child', 'aram.mock.faces', 'aram.staff.accounts']

export function clearLegacyLocalAccounts(): void {
  try {
    LEGACY_KEYS.forEach((key) => localStorage.removeItem(key))
  } catch {
    // Storage blocked (private mode, managed devices): nothing stored, nothing to clear.
  }
  const { childId, reset } = useOnboarding.getState()
  if (childId?.startsWith('mock-')) reset()
}
