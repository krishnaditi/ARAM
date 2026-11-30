import { post, backendRequest } from './backendClient'
import type { FlagLevel } from '../data/clusters'

/**
 * Data-access layer for onboarding.
 *
 * Every operation goes through the FastAPI service and PostgreSQL RPCs on the hosted
 * database: PIN hashing/verification via pgcrypto, consent writes, session creation.
 * There is deliberately no local/offline stand-in: an account kept only on one device
 * cannot be signed into from another, which is the whole point of having an account.
 */

export interface CreateChildInput {
  emis: string
  language: string
  nickname: string
  ageGroup: string
  pin: string
  email: string
}

export type CreateChildResult = { ok: true; childId: string } | { ok: false; reason: 'email_taken' | 'nickname_taken' }

export type EmailLookupResult = { ok: true; nickname: string; ageGroup: string } | { ok: false }

export interface ConsentFlags {
  parentConsent: boolean
  childAssent: boolean
  cameraOptIn: boolean
  voiceOptIn: boolean
}

export interface ReturningContext {
  name: string
  daysSinceLast: number
  streak: number
  sessionsCompleted: number
  buddiesUnlocked: number
  achievements: number
  clinicianAlertPending: boolean
}

export interface ChildProfile {
  nickname: string
  ageGroup: string
  language: string
  schoolId: string
  parentConsent: boolean
  childAssent: boolean
  cameraOptIn: boolean
  voiceOptIn: boolean
  locked: boolean
  faceRegistered: boolean
  sessions: number
  createdAt: string
  email: string
}

export interface PinChangeInput {
  /** Must match the stored nickname. */
  nickname: string
  /** Must match the stored age band. */
  ageGroup: string
  currentPin: string
  newPin: string
}

export interface MutationResult {
  ok: boolean
  /** 'invalid' | 'details_mismatch' | 'wrong_pin' | 'same_pin' | 'locked' | 'invalid_new_pin' */
  reason?: string
  remainingAttempts?: number
  nickname?: string
}

export interface VerifyPinResult {
  ok: boolean
  remainingAttempts: number
  locked: boolean
}

export interface RegisterFaceResult {
  /** False only for the block band: a near-certain match, and onboarding must stop. */
  ok: boolean
  /** False when a borderline match meant the face was deliberately NOT stored. */
  stored?: boolean
  /** True for the review band: the child carries on with a PIN, staff are notified. */
  review?: boolean
  /** 'duplicate' — the descriptor already belongs to another active account. */
  reason?: string
  /** Role of the account it matched: 'student', 'counsellor', … Never a name or an id. */
  existingRole?: string
}

export interface FaceOverrideResult {
  ok: boolean
  /** Name of the staff member whose face authorised the skip. */
  staffName?: string
}

export interface DiscardAccountResult {
  ok: boolean
  /** False when there was nothing to remove; 'finalised' when the account is real. */
  removed?: boolean
  reason?: string
}

export interface VerifyFaceResult {
  ok: boolean
  /** Euclidean distance to the registered descriptor (lower = more similar). Exposed for
   * debugging/tuning FACE_MATCH_THRESHOLD, never shown to the child. */
  distance: number
}

export interface ChildLoginResult {
  ok: boolean
  childId?: string
  nickname?: string
  language?: string
  ageGroup?: string
  faceRegistered?: boolean
  /** The account's EMIS code ('' when the student is not at a TN government school). */
  schoolId?: string
  /** 'invalid' | 'locked' — only set when ok is false. */
  reason?: string
}

export interface DashboardSummary {
  students: number
  sessions: number
  alerts: number
}

export interface StartedSession {
  sessionId: string
  sessionNumber: number
}

/** One confirmed basket item, ready to become a CLUSTER_FLAG row. */
export interface ClusterFlagItem {
  /** Canonical issue id, or `free_<subId>_<n>`. */
  issueId: string
  clusterId: string
  subId: string
  /** Where the child tapped it — browse-path analysis only, never counts. */
  entrySubId: string
  emotions: string[]
  flag: FlagLevel
  free: boolean
  freeText?: string
  rank: number
}

export interface SafeguardFlagInput {
  sessionId: string | null
  issueId: string
  severity: 'amber' | 'red'
  clusterId: string | null
  subId: string | null
}

export interface ClusterSelectionInput {
  sessionId: string | null
  childId: string | null
  items: ClusterFlagItem[]
}

// ───────────────────────────── PostgreSQL API implementation ─────────────────────────

async function remoteCreateChild(input: CreateChildInput): Promise<CreateChildResult> {
  try {
    const row = await post<{ child_id: string }>('/api/students', {
      emis: input.emis,
      language: input.language,
      nickname: cleanNickname(input.nickname),
      age_group: input.ageGroup,
      pin: input.pin,
      email: input.email,
    })
    return { ok: true, childId: row.child_id }
  } catch (error) {
    if (error instanceof Error && (error.message === 'email_taken' || error.message === 'nickname_taken')) {
      return { ok: false, reason: error.message }
    }
    throw error
  }
}

/** Writes both consents + opt-ins and creates SESSION #1 atomically (RPC enforces both consents). */
/** Finds an account from nickname + PIN alone, on any device. Nicknames are unique, so
 *  no school code is sent: a code the device remembered from another student would only
 *  narrow the search to the wrong school. */
async function remoteLoginWithPin(nickname: string, pin: string): Promise<ChildLoginResult> {
  return toLoginResult(await post('/api/students/login', { nickname: cleanNickname(nickname), pin }))
}

async function remoteLookupByEmail(email: string): Promise<EmailLookupResult> {
  const row = await post<{ ok: boolean; nickname?: string; age_group?: string }>('/api/students/forgot-pin/lookup', { email })
  return row.ok ? { ok: true, nickname: row.nickname ?? '', ageGroup: row.age_group ?? '' } : { ok: false }
}

async function remoteResetPinByEmail(email: string, newPin: string): Promise<{ ok: boolean }> {
  const row = await post<{ ok: boolean }>('/api/students/forgot-pin/reset', { email, new_pin: newPin })
  return { ok: Boolean(row.ok) }
}

async function remoteLoginWithFace(descriptor: number[]): Promise<ChildLoginResult> {
  return toLoginResult(await post('/api/students/login-face', { descriptor }))
}

function toLoginResult(row: Record<string, unknown>): ChildLoginResult {
  if (!row.ok) return { ok: false, reason: String(row.reason ?? 'invalid') }
  return {
    ok: true,
    childId: String(row.child_id),
    nickname: String(row.nickname ?? ''),
    language: String(row.language ?? 'en'),
    ageGroup: String(row.age_group ?? ''),
    faceRegistered: Boolean(row.face_registered),
    schoolId: String(row.school_id ?? ''),
  }
}

async function remoteFinalizeOnboarding(
  childId: string,
  consents: ConsentFlags,
): Promise<{ sessionId: string; sessionNumber: number }> {
  const row = await post<{ session_id: string; session_number: number }>(`/api/students/${childId}/finalize`, {
    parent_consent: consents.parentConsent,
    child_assent: consents.childAssent,
    camera_opt_in: consents.cameraOptIn,
    voice_opt_in: consents.voiceOptIn,
  })
  return { sessionId: row.session_id, sessionNumber: row.session_number }
}

async function remoteVerifyPin(childId: string, pin: string): Promise<VerifyPinResult> {
  const row = await post<{ ok: boolean; remaining_attempts: number; locked: boolean }>(`/api/students/${childId}/verify-pin`, { pin })
  return { ok: row.ok, remainingAttempts: row.remaining_attempts, locked: row.locked }
}

/** Stores the 128-d face descriptor produced client-side by faceApi.ts — only the
 * descriptor crosses the wire, never the photo itself. The RPC refuses a descriptor
 * that already belongs to another active account, in any school and any role, so a
 * `{ok: false, reason: 'duplicate'}` answer here is an ordinary outcome, not a failure. */
async function remoteRegisterFace(childId: string, descriptor: number[]): Promise<RegisterFaceResult> {
  const r = await post<Record<string, unknown>>(`/api/students/${childId}/face`, { descriptor })
  return {
    ok: Boolean(r.ok),
    stored: Boolean(r.stored),
    review: Boolean(r.review),
    reason: r.reason ? String(r.reason) : undefined,
    existingRole: r.existing_role ? String(r.existing_role) : undefined,
  }
}

/** Staff authorisation to pass the mandatory face step. `descriptor` is the STAFF
 *  member's face, not the child's. */
async function remoteOverrideFaceStep(childId: string, descriptor: number[]): Promise<FaceOverrideResult> {
  const r = await post<Record<string, unknown>>(`/api/students/${childId}/face-override`, { descriptor })
  return { ok: Boolean(r.ok), staffName: r.staff_name ? String(r.staff_name) : undefined }
}

/** Removes an onboarding record that never completed. The RPC refuses to touch an
 *  account with consent on record or any session history. */
async function remoteGetProfile(childId: string): Promise<ChildProfile> {
  const r = await backendRequest<Record<string, unknown>>(`/api/students/${childId}/profile`)
  return {
    nickname: String(r.nickname ?? ''),
    ageGroup: String(r.age_group ?? ''),
    language: String(r.language ?? 'en'),
    schoolId: String(r.school_id ?? ''),
    parentConsent: Boolean(r.parent_consent),
    childAssent: Boolean(r.child_assent),
    cameraOptIn: Boolean(r.camera_opt_in),
    voiceOptIn: Boolean(r.voice_opt_in),
    locked: Boolean(r.locked),
    faceRegistered: Boolean(r.face_registered),
    sessions: Number(r.sessions ?? 0),
    createdAt: String(r.created_at ?? ''),
    email: String(r.email ?? ''),
  }
}

function toMutationResult(r: Record<string, unknown>): MutationResult {
  return {
    ok: Boolean(r.ok),
    reason: r.reason ? String(r.reason) : undefined,
    remainingAttempts: r.remaining_attempts === undefined ? undefined : Number(r.remaining_attempts),
    nickname: r.nickname ? String(r.nickname) : undefined,
  }
}

async function remoteRenameChild(childId: string, nickname: string): Promise<MutationResult> {
  return toMutationResult(await post(`/api/students/${childId}/nickname`, { nickname: cleanNickname(nickname) }))
}

async function remoteChangePin(childId: string, input: PinChangeInput): Promise<MutationResult> {
  return toMutationResult(
    await post(`/api/students/${childId}/pin`, {
      nickname: cleanNickname(input.nickname),
      age_group: input.ageGroup,
      current_pin: input.currentPin,
      new_pin: input.newPin,
    }),
  )
}

async function remoteUpdateOptIns(childId: string, camera: boolean, voice: boolean): Promise<MutationResult> {
  return toMutationResult(
    await post(`/api/students/${childId}/optins`, { camera_opt_in: camera, voice_opt_in: voice }),
  )
}

async function remoteDiscardAccount(childId: string): Promise<DiscardAccountResult> {
  const r = await post<Record<string, unknown>>(`/api/students/${childId}/discard`, {})
  return {
    ok: Boolean(r.ok),
    removed: Boolean(r.removed),
    reason: r.reason ? String(r.reason) : undefined,
  }
}

async function remoteVerifyFace(childId: string, descriptor: number[]): Promise<VerifyFaceResult> {
  return post<VerifyFaceResult>(`/api/students/${childId}/verify-face`, { descriptor })
}

async function remoteGetReturningContext(childId: string): Promise<ReturningContext> {
  const r = await backendRequest<Record<string, unknown>>(`/api/students/${childId}/context`)
  return {
    name: String(r.name ?? ''),
    daysSinceLast: Number(r.days_since_last ?? 0),
    streak: Number(r.streak ?? 0),
    sessionsCompleted: Number(r.sessions_completed ?? 0),
    buddiesUnlocked: Number(r.buddies_unlocked ?? 0),
    achievements: Number(r.achievements ?? 0),
    clinicianAlertPending: Boolean(r.clinician_alert_pending ?? false),
  }
}

async function remoteClearClinicianAlert(childId: string): Promise<void> {
  await post(`/api/students/${childId}/clear-alert`, {})
}

async function remoteDashboard(userId: string): Promise<DashboardSummary> {
  return backendRequest<DashboardSummary>(`/api/users/${userId}/dashboard`)
}

/** Opens a SESSION row for this sitting. Called when the child enters C01. */
async function remoteStartSession(childId: string): Promise<StartedSession> {
  const row = await post<{ session_id: string; session_number: number }>(
    `/api/students/${childId}/sessions`,
    {},
  )
  return { sessionId: row.session_id, sessionNumber: row.session_number }
}

/** Amber and red disclosures are written the moment they are made, never batched. */
async function remoteRaiseSafeguardFlag(input: SafeguardFlagInput): Promise<void> {
  if (!input.sessionId) return
  await post(`/api/sessions/${input.sessionId}/safeguard-flag`, {
    issue_id: input.issueId,
    severity: input.severity,
    cluster_id: input.clusterId,
    sub_id: input.subId,
  })
}

/** All CLUSTER_FLAG rows for the confirmed basket, written in one transaction. */
async function remoteSaveClusterSelection(input: ClusterSelectionInput): Promise<void> {
  if (!input.sessionId) return
  await post(`/api/sessions/${input.sessionId}/cluster-flags`, {
    items: input.items.map((i) => ({
      issue_id: i.issueId,
      cluster_id: i.clusterId,
      sub_id: i.subId,
      entry_sub_id: i.entrySubId,
      feeling_tags: i.emotions,
      flag: i.flag === false ? null : i.flag,
      free_text: i.free ? (i.freeText ?? '') : null,
      priority_rank: i.rank,
    })),
  })
}

// ─────────────────────────── Public API ───────────────────────────

/**
 * The canonical spelling of a nickname, matching nickname_clean() in the database:
 * Unicode NFC (so the same Hindi/Tamil/Telugu/Malayalam name typed on two different
 * keyboards is the same string), runs of whitespace collapsed to one space, trimmed.
 * The database applies the same rule; doing it here too keeps what the device stores
 * identical to what the server stored.
 */
export function cleanNickname(nickname: string): string {
  return nickname.normalize('NFC').replace(/\s+/g, ' ').trim()
}

export const api = {
  createChild: remoteCreateChild,
  loginWithPin: remoteLoginWithPin,
  lookupByEmail: remoteLookupByEmail,
  resetPinByEmail: remoteResetPinByEmail,
  loginWithFace: remoteLoginWithFace,
  finalizeOnboarding: remoteFinalizeOnboarding,
  verifyPin: remoteVerifyPin,
  registerFace: remoteRegisterFace,
  getProfile: (childId: string): Promise<ChildProfile | null> => remoteGetProfile(childId),
  renameChild: remoteRenameChild,
  changePin: remoteChangePin,
  updateOptIns: remoteUpdateOptIns,
  overrideFaceStep: remoteOverrideFaceStep,
  discardAccount: remoteDiscardAccount,
  verifyFace: remoteVerifyFace,
  getReturningContext: remoteGetReturningContext,
  clearClinicianAlert: remoteClearClinicianAlert,
  dashboard: remoteDashboard,
  startSession: remoteStartSession,
  raiseSafeguardFlag: remoteRaiseSafeguardFlag,
  saveClusterSelection: remoteSaveClusterSelection,
}
