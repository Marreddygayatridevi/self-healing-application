import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import OAuthCallback from './OAuthCallback'
import './styles.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode>{window.location.pathname === '/auth/callback' ? <OAuthCallback /> : <App />}</StrictMode>,
)
