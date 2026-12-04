import { useEffect, useState } from 'react'
import { saveAuthentication } from './api'

export default function OAuthCallback() {
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const parameters = new URLSearchParams(window.location.search)
    const token = parameters.get('token')
    const email = parameters.get('email')
    const name = parameters.get('name') ?? ''
    const callbackError = parameters.get('error')

    if (callbackError) {
      setError(callbackError)
      return
    }
    if (!token || !email) {
      setError('Google sign-in did not return a valid access token.')
      return
    }

    saveAuthentication(token, { email, name })
    // Remove the one-time token from the address bar before entering the app.
    window.history.replaceState({}, '', window.location.pathname)
    window.location.replace('/')
  }, [])

  return <main className="auth-layout"><section className="auth-card"><div><p className="eyebrow">SIGNING YOU IN</p><h2>{error ? 'Sign-in failed' : 'Completing sign-in'}</h2><p>{error ?? 'Your secure session is being prepared.'}</p></div>{error && <a className="button primary" href="/">Return to sign in</a>}</section></main>
}
