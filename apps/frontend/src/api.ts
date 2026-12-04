export const apiBaseUrl = import.meta.env.VITE_BACKEND_URL ?? 'http://localhost:3001'

const accessTokenKey = 'rebound_access_token'
const userKey = 'rebound_user'

export type StoredUser = { email: string; name: string }

export function getAccessToken() {
  return localStorage.getItem(accessTokenKey)
}

export function saveAuthentication(token: string, user: StoredUser) {
  localStorage.setItem(accessTokenKey, token)
  localStorage.setItem(userKey, JSON.stringify(user))
}

export function clearAuthentication() {
  localStorage.removeItem(accessTokenKey)
  localStorage.removeItem(userKey)
}

export async function apiFetch(path: string, options: RequestInit = {}) {
  const headers = new Headers(options.headers)
  const token = getAccessToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  // GitHub OAuth/installation state remains a short-lived HttpOnly cookie;
  // include it while Bearer tokens authenticate all protected API requests.
  return fetch(`${apiBaseUrl}${path}`, { credentials: 'include', ...options, headers })
}
