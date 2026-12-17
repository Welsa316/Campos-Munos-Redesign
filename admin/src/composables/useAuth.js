import { ref, computed } from 'vue'
import { rawFetch } from './useApi.js'
import { sessionExpired } from './appStatus.js'
import { toast } from './useToast.js'
import { signOutReached } from '../utils/session.js'
import { forgetAll as forgetResults } from '../modules/results/lastSeen.js'
import { applyTheme, cacheTheme, DEFAULT_THEME } from '../data/themes.js'
import { DEFAULT_TEXT_SIZE, textSizeFor } from '../data/textSizes.js'

const isAuthenticated = ref(false)
const adminEmail = ref('')
// Who is signed in and what they may do (server/auth/capabilities.js). The
// portal only uses this to decide what to show; the API checks every
// request on its own.
const profile = ref({ name: '', displayName: '', role: '', roleLabel: '', capabilities: [], avatar: null, theme: DEFAULT_THEME, customTheme: null, textSize: DEFAULT_TEXT_SIZE })
const loading = ref(false)
let verified = false

const capabilitySet = computed(() => new Set(profile.value.capabilities))

function applyProfile(data) {
  isAuthenticated.value = true
  adminEmail.value = data.email
  profile.value = {
    name: data.name || '',
    displayName: data.displayName || '',
    role: data.role || '',
    roleLabel: data.roleLabel || '',
    capabilities: Array.isArray(data.capabilities) ? data.capabilities : [],
    // { kind: 'fluent'|'emoji', key, bg, chosen } (server/auth/avatars.js)
    avatar: data.avatar || null,
    // Colour theme (server/auth/themes.js); the whole portal follows it.
    theme: data.theme || DEFAULT_THEME,
    // The person's own colours (Themes → Custom), kept even while a preset
    // is on so they can go back to them; null until they make one.
    customTheme: data.customTheme || null,
    // How large they read chat text (data/textSizes.js); saved to the account.
    textSize: textSizeFor(data.textSize),
  }
  applyTheme(profile.value.theme, profile.value.customTheme)
  cacheTheme(profile.value.theme, profile.value.customTheme)
}

function clearProfile() {
  isAuthenticated.value = false
  adminEmail.value = ''
  profile.value = { name: '', displayName: '', role: '', roleLabel: '', capabilities: [], avatar: null, theme: DEFAULT_THEME, customTheme: null }
  // Signed out (or someone else signing in on this computer): back to Classic.
  applyTheme(DEFAULT_THEME)
  cacheTheme(null)
  // Nobody's figures stay on a computer after sign-out.
  forgetResults()
}

/**
 * Switch this account's theme on screen (the caller saves it). For
 * 'custom', `custom` is the person's colours (kept when omitted).
 */
export function setTheme(key, custom) {
  const customTheme = custom === undefined ? profile.value.customTheme : custom
  profile.value = { ...profile.value, theme: key, customTheme }
  applyTheme(key, customTheme)
  cacheTheme(key, customTheme)
}

/** Show chats at this size now (the caller saves it). */
export function setTextSize(key) {
  profile.value = { ...profile.value, textSize: textSizeFor(key) }
}

/** True when the signed-in account has every named capability. */
export function can(...names) {
  return names.every((n) => capabilitySet.value.has(n))
}

/** True when it has at least one of them. */
export function canAny(...names) {
  return names.some((n) => capabilitySet.value.has(n))
}

/** Home (the dashboard) for any account that may do anything; else the no-access page. */
export function homeRoute() {
  return { name: capabilitySet.value.size ? 'Home' : 'NoAccess' }
}

export function useAuth() {
  async function verify() {
    if (verified) return isAuthenticated.value

    loading.value = true
    // Only a 401 means signed out. A network blip or a 5xx is tried once more,
    // and if it still fails the next navigation checks again.
    let settled = false
    try {
      for (let attempt = 0; attempt < 2 && !settled; attempt++) {
        if (attempt) await new Promise((r) => setTimeout(r, 800))
        try {
          const res = await rawFetch('/api/auth/verify')
          if (res.ok) { applyProfile(await res.json()); settled = true } else if (res.status === 401) { clearProfile(); settled = true }
        } catch { /* try again */ }
      }
      if (!settled) clearProfile()
    } finally {
      loading.value = false
      verified = settled
    }

    return isAuthenticated.value
  }

  async function login(email, password, { remember = false } = {}) {
    const res = await rawFetch('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password, remember: remember === true }),
    })

    const data = await res.json().catch(() => ({}))

    if (!res.ok) {
      throw new Error(data.error || 'Login failed')
    }

    applyProfile(data)
    verified = true
    // Signed in again in the same tab: requests may run again.
    sessionExpired.value = false
  }

  /** Signs out; false (and an error toast) when the server never heard it, so the button can be pressed again. */
  async function logout() {
    if (!(await signOutReached(() => rawFetch('/api/auth/logout', { method: 'POST' })))) {
      toast({ text: 'Sign-out did not reach the server, so you are still signed in. Check the connection and try again.', tone: 'error' })
      return false
    }
    clearProfile()
    verified = false
    return true
  }

  return {
    isAuthenticated,
    adminEmail,
    profile,
    loading,
    can,
    canAny,
    homeRoute,
    // After the account changes something about itself (its picture).
    updateProfile: applyProfile,
    verify,
    login,
    logout,
  }
}
