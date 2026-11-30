import type { StaffRole } from '../state/onboardingStore'
import { post } from './backendClient'

export interface StaffLoginResult {
  ok: boolean
  user_id?: string
  display_name?: string
  language?: string
  distance?: number
}

// Shown on the admin login screen for testing. The real check is verify_admin() in the
// database, which holds only a bcrypt hash; change that password before going live.
const ADMIN_USERNAME = 'admin'
const ADMIN_PASSWORD = 'aram-admin'

export function staffLabel(role: StaffRole): string {
  return {
    student: 'Student',
    parent: 'Parent',
    headmaster: 'Headmaster',
    counsellor: 'Psychologist / counsellor',
    admin: 'Admin',
  }[role]
}

export async function registerStaffAccount(
  role: Exclude<StaffRole, 'student' | 'admin'>,
  name: string,
  language: string,
  faceDescriptor: number[],
): Promise<{ user_id: string; display_name: string }> {
  return post('/api/staff/register', {
    role,
    display_name: name,
    language,
    face_descriptor: faceDescriptor,
  })
}

export async function verifyStaffFaceAccount(
  role: Exclude<StaffRole, 'student' | 'admin'>,
  faceDescriptor: number[],
): Promise<StaffLoginResult> {
  return post('/api/staff/verify-face', {
    role,
    display_name: 'face login',
    language: 'en',
    face_descriptor: faceDescriptor,
  })
}

export async function loginAdmin(username: string, password: string): Promise<StaffLoginResult> {
  return post('/api/admin/login', { username, password })
}

export function adminDemoCredentials(): { username: string; password: string } {
  return { username: ADMIN_USERNAME, password: ADMIN_PASSWORD }
}
