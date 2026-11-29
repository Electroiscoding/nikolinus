export type User = {
  id: string
  email: string | null
  phoneNumber: string | null
  emailVerified: boolean
  isAnonymous: boolean
  displayName: string | null
  photoUrl: string | null
}
type Session = { access: string; refresh: string; user: User }
type Store = {
  getItem(k: string): string | null | Promise<string | null>
  setItem(k: string, v: string): void | Promise<void>
  removeItem(k: string): void | Promise<void>
}

const KEY = "nikolinus.session"

const defaultStore = (): Store | undefined => {
  try {
    return globalThis.localStorage
  } catch {
    return undefined
  }
}

const expiry = (jwt: string) =>
  JSON.parse(atob(jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).exp * 1000

export class Auth {
  private session: Session | null = null
  private ready: Promise<void>
  private pending: Promise<Session | null> | null = null
  private listeners = new Set<(u: User | null) => void>()

  constructor(readonly url: string, private store: Store | undefined = defaultStore()) {
    this.ready = Promise.resolve(store?.getItem(KEY)).then((v) => {
      if (v) this.session = JSON.parse(v)
    })
  }

  private async req<T>(path: string, method: string, body?: unknown, bearer?: string | null): Promise<T> {
    const r = await fetch(this.url + path, {
      method,
      headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    const j = await r.json().catch(() => ({}))
    if (!r.ok) throw Object.assign(new Error(j.error ?? r.statusText), { status: r.status })
    return j
  }

  private async set(s: Session | null) {
    this.session = s
    if (s) await this.store?.setItem(KEY, JSON.stringify(s))
    else await this.store?.removeItem(KEY)
    this.listeners.forEach((f) => f(s?.user ?? null))
  }

  async signUp(email: string, password: string, displayName?: string) {
    const s = await this.req<Session>("/signup", "POST", { email, password, displayName })
    await this.set(s)
    return s.user
  }

  async signIn(email: string, password: string) {
    const s = await this.req<Session>("/signin", "POST", { email, password })
    await this.set(s)
    return s.user
  }

  async signInWithGoogle(idToken: string) {
    const s = await this.req<Session>("/google", "POST", { idToken })
    await this.set(s)
    return s.user
  }

  sendPhoneOtp(phoneNumber: string) {
    return this.req<{ verificationId: string }>("/phone/send", "POST", { phoneNumber })
  }

  async verifyPhoneOtp(verificationId: string, code: string) {
    const s = await this.req<Session>("/phone/verify", "POST", { verificationId, code })
    await this.set(s)
    return s.user
  }

  async signInAnonymously() {
    const s = await this.req<Session>("/anonymous", "POST", {})
    await this.set(s)
    return s.user
  }

  async sendEmailVerification() {
    return this.req<{ ok: true }>("/verify-email/send", "POST", {}, await this.token())
  }

  confirmEmailVerification(token: string) {
    return this.req<{ ok: true }>("/verify-email/confirm", "POST", { token })
  }

  requestPasswordReset(email: string) {
    return this.req<{ ok: true }>("/password-reset/request", "POST", { email })
  }

  confirmPasswordReset(token: string, newPassword: string) {
    return this.req<{ ok: true }>("/password-reset/confirm", "POST", { token, newPassword })
  }

  async changePassword(currentPassword: string, newPassword: string) {
    return this.req<{ ok: true }>("/password/change", "POST", { currentPassword, newPassword }, await this.token())
  }

  async updateProfile(data: { displayName?: string; photoUrl?: string }) {
    const u = await this.req<User>("/me", "PATCH", data, await this.token())
    if (this.session) await this.set({ ...this.session, user: u })
    return u
  }

  async reload() {
    const t = await this.token()
    if (!t || !this.session) return null
    const u = await this.req<User>("/me", "GET", undefined, t)
    await this.set({ ...this.session, user: u })
    return u
  }

  async deleteAccount(password?: string) {
    await this.req<{ ok: true }>("/me", "DELETE", { password }, await this.token())
    await this.set(null)
  }

  async signOut() {
    await this.ready
    const s = this.session
    await this.set(null)
    if (s) await this.req("/signout", "POST", { refresh: s.refresh }).catch(() => {})
  }

  async user() {
    await this.ready
    return this.session?.user ?? null
  }

  onChange(f: (u: User | null) => void) {
    this.listeners.add(f)
    this.ready.then(() => f(this.session?.user ?? null))
    return () => {
      this.listeners.delete(f)
    }
  }

  async token(): Promise<string | null> {
    await this.ready
    const s = this.session
    if (!s) return null
    if (expiry(s.access) - Date.now() > 30000) return s.access
    this.pending ??= this.req<Session>("/refresh", "POST", { refresh: s.refresh })
      .then(async (n) => {
        await this.set(n)
        return n
      })
      .catch(async (e) => {
        if (e.status === 401) await this.set(null)
        return null
      })
      .finally(() => {
        this.pending = null
      })
    return (await this.pending)?.access ?? null
  }
}
