import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './i18n'
import './styles/tokens.css'
import './styles/globals.css'
import './styles/screens.css'
import './styles/session.css'
import './styles/devtools.css'
import App from './App'
import { wakeBackend } from './lib/backendClient'
import { clearLegacyLocalAccounts } from './lib/legacyCleanup'

clearLegacyLocalAccounts()
wakeBackend()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
