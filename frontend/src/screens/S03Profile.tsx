import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import Screen from '../components/Screen'
import MicButton from '../components/MicButton'
import { ROUTES, progressFor } from '../flow'
import { useOnboarding, deriveAgeGroup } from '../state/onboardingStore'
import { api, cleanNickname } from '../lib/api'

const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/

export default function S03Profile() {
  const nav = useNavigate()
  const { t } = useTranslation()
  const s = useOnboarding()
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  /** Set once the wait stops looking like a tap that didn't register. */
  const [slow, setSlow] = useState(false)
  // S03 is reached either straight from the EMIS lookup (TN govt school) or straight
  // from the schoolType "No" branch — back should return to wherever they actually came from.
  const backRoute = s.isTNGovtSchool ? ROUTES.emis : ROUTES.schoolType

  // Creating the account is the first time this app talks to the API, and on a free-tier
  // host that request can wait out a container cold start. A child watching a dimmed
  // button for forty seconds has every reason to think the app has died, so after a few
  // seconds we say what is happening instead of leaving them to guess.
  useEffect(() => {
    if (!busy) {
      setSlow(false)
      return
    }
    const timer = setTimeout(() => setSlow(true), 4000)
    return () => clearTimeout(timer)
  }, [busy])

  const onNext = async () => {
    setError(null)
    if (s.nickname.trim().length === 0) return setError(t('s03.errNickname'))
    const ageGroup = deriveAgeGroup(s.dob)
    if (!ageGroup) return setError(t('s03.errDob'))
    if (s.pin.length !== 4) return setError(t('s03.errPinLength'))
    if (s.pin !== s.pinConfirm) return setError(t('s03.errPinMismatch'))
    const email = s.email.trim().toLowerCase()
    if (!EMAIL_PATTERN.test(email)) return setError(t('s03.errEmail'))

    setBusy(true)
    try {
      const nickname = cleanNickname(s.nickname)
      // Back from a later step and pressing Next again: the account made last time is
      // still unfinished and would block its own nickname and email. The server only
      // removes an account with no consent and no sessions, so a finished account
      // (say, another student's on a shared device) is never touched.
      if (s.childId) await api.discardAccount(s.childId).catch(() => null)
      const created = await api.createChild({
        emis: s.isTNGovtSchool ? s.emis : '',
        language: s.language,
        nickname,
        ageGroup,
        pin: s.pin,
        email,
      })
      if (!created.ok) {
        setError(t(created.reason === 'nickname_taken' ? 's03.errNicknameTaken' : 's03.errEmailTaken'))
        setBusy(false)
        return
      }
      // Persist childId + ageGroup; wipe DOB/PIN/email from memory immediately. The
      // nickname is kept in the same canonical form the server stored.
      s.setNickname(nickname)
      s.commitChild(created.childId, ageGroup)
      nav(ROUTES.parentConsent)
    } catch (err) {
      // This used to report errDob for EVERY failure, so a network timeout or a cold
      // start told the child their date of birth was wrong and sent them off correcting
      // a field that was already right. The validation above has already passed by this
      // point: anything thrown here came from the request, not from what they typed.
      console.error('[aram] createChild failed', err)
      setError(t('s03.errSaveFailed'))
      setBusy(false)
    }
  }

  const footer = (
    <>
      {error && (
        <div className="note-card pink">
          <span className="note-card-icon">⚠️</span>
          <span>{error}</span>
        </div>
      )}
      {busy && slow && (
        <div className="note-card teal">
          <span className="note-card-icon">⏳</span>
          <span>{t('s03.stillWorking')}</span>
        </div>
      )}
      <div className="btn-row">
        <button className="btn btn-back" onClick={() => nav(backRoute)} disabled={busy}>
          ← {t('common.back')}
        </button>
        <button className="btn btn-next" onClick={onNext} disabled={busy} aria-busy={busy}>
          {busy ? (
            <>
              <span className="btn-spinner" aria-hidden="true" />
              {t('s03.creating')}
            </>
          ) : (
            <>{t('common.next')} →</>
          )}
        </button>
      </div>
    </>
  )

  return (
    <Screen progress={progressFor(ROUTES.profile)} footer={footer}>
      <div className="bg-white">
        <div className="sc-sm">
          <div className="sc-anim-1" style={{ textAlign: 'center' }}>
            <div style={{ fontSize: '1.8rem', fontWeight: 800, color: '#1a1a18' }}>
              {t('s03.title')} 😊
            </div>
            <div style={{ fontSize: '1.1rem', color: '#aaa', marginTop: '0.4rem' }}>{t('s03.subtitle')}</div>
          </div>

          <div className="sc-anim-2">
            <div className="field-label">{t('s03.nickname')}</div>
            <div className="input-with-mic">
              <input
                className="sc-input"
                placeholder={t('s03.nicknamePlaceholder')}
                value={s.nickname}
                onChange={(e) => s.setNickname(e.target.value)}
              />
              <MicButton onTranscript={(text) => s.setNickname(text.replace(/[.\s]+$/, ''))} />
            </div>
          </div>

          <div className="sc-anim-3">
            <div className="field-label">{t('s03.dob')}</div>
            <div className="dob-row">
              <input
                className="sc-input"
                placeholder={t('s03.day')}
                inputMode="numeric"
                maxLength={2}
                value={s.dob.day}
                onChange={(e) => s.setDob({ day: e.target.value })}
              />
              <input
                className="sc-input"
                placeholder={t('s03.month')}
                inputMode="numeric"
                maxLength={2}
                value={s.dob.month}
                onChange={(e) => s.setDob({ month: e.target.value })}
              />
              <input
                className="sc-input"
                placeholder={t('s03.year')}
                inputMode="numeric"
                maxLength={4}
                value={s.dob.year}
                onChange={(e) => s.setDob({ year: e.target.value })}
              />
            </div>
            <div className="note-card teal" style={{ marginTop: '0.6rem' }}>
              <span className="note-card-icon">💡</span>
              <span>{t('s03.dobNote')}</span>
            </div>
          </div>

          <div className="sc-anim-4">
            <div className="field-label">✉️ {t('s03.email')}</div>
            <input
              className="sc-input"
              type="email"
              inputMode="email"
              autoComplete="email"
              autoCapitalize="none"
              spellCheck={false}
              maxLength={254}
              placeholder={t('s03.emailPlaceholder')}
              value={s.email}
              onChange={(e) => s.setEmail(e.target.value)}
            />
            <div className="note-card teal" style={{ marginTop: '0.6rem' }}>
              <span className="note-card-icon">💡</span>
              <span>{t('s03.emailNote')}</span>
            </div>
          </div>

          <div className="sc-anim-4">
            <div className="field-label">🔒 {t('s03.createPin')}</div>
            <input
              className="sc-input"
              type="password"
              inputMode="numeric"
              maxLength={4}
              placeholder="● ● ● ●"
              value={s.pin}
              onChange={(e) => s.setPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
            />
          </div>

          <div className="sc-anim-5">
            <div className="field-label">{t('s03.confirmPin')}</div>
            <input
              className="sc-input"
              type="password"
              inputMode="numeric"
              maxLength={4}
              placeholder="● ● ● ●"
              value={s.pinConfirm}
              onChange={(e) => s.setPinConfirm(e.target.value.replace(/\D/g, '').slice(0, 4))}
            />
            <div className="note-card teal" style={{ marginTop: '0.6rem' }}>
              <span className="note-card-icon">🔐</span>
              <span>{t('s03.pinNote')}</span>
            </div>
          </div>
        </div>
      </div>
    </Screen>
  )
}
