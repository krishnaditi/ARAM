import { useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import Screen from '../components/Screen'
import { ROUTES } from '../flow'
import { useOnboarding } from '../state/onboardingStore'
import { getFaceDescriptor } from '../lib/faceApi'
import { registerStaffAccount, staffLabel, verifyStaffFaceAccount } from '../lib/staffAuth'
import { useCamera } from '../lib/useCamera'

type StaffRegistrationRole = 'parent' | 'headmaster' | 'counsellor'

export default function StaffRegister() {
  const nav = useNavigate()
  const { t } = useTranslation()
  const [params] = useSearchParams()
  const roleParam = params.get('role')
  const role: StaffRegistrationRole = roleParam === 'headmaster' || roleParam === 'counsellor' ? roleParam : 'parent'
  const [name, setName] = useState('')
  const [message, setMessage] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const cam = useCamera()
  const setStaffSession = useOnboarding((s) => s.setStaffSession)
  const language = useOnboarding((s) => s.language)

  const capture = async () => {
    const canvas = cam.captureCanvas()
    if (!canvas) return
    setBusy(true)
    setMessage(null)
    try {
      const descriptor = await getFaceDescriptor(canvas, cam.captureCanvas)
      cam.stop()
      if (!descriptor) {
        setMessage('No face detected. Please face the camera in good light and try again.')
        return
      }
      const match = await verifyStaffFaceAccount(role, Array.from(descriptor))
      if (match.ok && match.display_name) {
        setStaffSession(role, match.display_name, match.user_id)
        nav(ROUTES.staffDashboard)
        return
      }
      if (!name.trim()) {
        setMessage('No account matched this face. Enter your name to register.')
        return
      }
      const account = await registerStaffAccount(role, name, language, Array.from(descriptor))
      setStaffSession(role, account.display_name, account.user_id)
      nav(ROUTES.staffDashboard)
    } catch (error) {
      cam.stop()
      // fetch rejects with a TypeError when the request never reached the server; any
      // other Error here carries the API's own explanation — most usefully the 409 for
      // a face that already belongs to an account, in any role.
      setMessage(
        error instanceof Error && !(error instanceof TypeError)
          ? error.message
          : 'We could not use the camera right now. Please try again.',
      )
    } finally {
      setBusy(false)
    }
  }

  const start = () => {
    setMessage(null)
    void cam.start()
  }

  const showCamera = cam.stage === 'connecting' || cam.stage === 'streaming'

  return (
    <Screen footer={
      <div className="btn-row">
        <button className="btn btn-back" onClick={() => nav(ROUTES.login)}>← {t('common.back')}</button>
        {showCamera && cam.stage === 'streaming' && (
          <button className="btn btn-primary" onClick={() => void capture()} disabled={busy}>
            {busy ? 'Checking…' : 'Capture face →'}
          </button>
        )}
      </div>
    }>
      <div className="bg-gradient">
        <div className="sc" style={{ justifyContent: 'center', gap: '1.4rem' }}>
          <div className="aram-logo-wrap sc-anim-1">
            <div className="aram-logo-circle sc-float">🤳</div>
            <div style={{ fontSize: '1.6rem', fontWeight: 800, color: '#1a1a18' }}>
              {`${staffLabel(role)} sign in`}
            </div>
            <div style={{ fontSize: '1.1rem', color: '#888', marginTop: '0.4rem' }}>
              Look at the camera to sign in. New here? Enter your name first and your face will be registered.
            </div>
          </div>

          <div className="sc-anim-2">
            <div className="field-label">Your name (only needed the first time)</div>
            <input className="sc-input" value={name} onChange={(event) => setName(event.target.value)} placeholder="Enter your name" />
          </div>

          {showCamera ? (
            <div className="sc-anim-3" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '1rem' }}>
              <div className="face-camera-frame">
                <video ref={cam.videoRef} className="face-camera-video" playsInline muted onLoadedMetadata={cam.markStreaming} />
              </div>
              {cam.stage === 'connecting' && <div className="note-card gray">Turning on your camera…</div>}
            </div>
          ) : (
            <button className="main-cta sc-anim-3" onClick={start}>
              <div className="main-cta-icon">📷</div>
              <div className="main-cta-text">
                <div className="main-cta-title">Continue with face →</div>
                <div className="main-cta-sub">Only a face code is saved, never a photo</div>
              </div>
            </button>
          )}

          {message && <div className="note-card pink sc-anim-4">⚠️ {message}</div>}
        </div>
      </div>
    </Screen>
  )
}
