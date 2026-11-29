import { Hono, type Context } from "hono"
import { cors } from "hono/cors"
import { randomInt } from "node:crypto"
import {
  USER_COLS,
  hash,
  migrate,
  pair,
  publicUser,
  randomToken,
  rotate,
  sendWebhook,
  sql,
  verify,
  verifyGoogleToken,
  type UserRow
} from "./core"

await migrate()

setInterval(() => {
  sql`delete from sessions where expires_at < now()`.catch(() => {})
  sql`delete from auth_tokens where expires_at < now()`.catch(() => {})
  sql`delete from otp_codes where expires_at < now()`.catch(() => {})
}, 3600000)

const validPassword = (p: string) => p.length >= 8 && p.length <= 256
const validEmail = (e: string) => /^\S+@\S+\.\S+$/.test(e)
const validPhone = (p: string) => /^\+[1-9]\d{6,14}$/.test(p)

const creds = async (c: Context) => {
  const b = await c.req.json().catch(() => ({}))
  const email = String(b.email ?? "").trim().toLowerCase()
  const password = String(b.password ?? "")
  const displayName = typeof b.displayName === "string" ? b.displayName.trim().slice(0, 128) : null
  return { email, password, displayName, ok: validEmail(email) && validPassword(password) }
}

const uidOf = async (c: Context) => {
  const t = c.req.header("authorization")?.slice(7)
  const p = t ? await verify(t).catch(() => null) : null
  return typeof p?.sub === "string" ? p.sub : null
}

const refreshOf = async (c: Context) => {
  const b = await c.req.json().catch(() => ({}))
  return typeof b.refresh === "string" ? b.refresh : null
}

const app = new Hono()

app.use("*", cors({ maxAge: 86400 }))

app.onError((e, c) => {
  console.error(e)
  return c.json({ error: "internal" }, 500)
})

app.post("/signup", async (c) => {
  const { email, password, displayName, ok } = await creds(c)
  if (!ok) return c.json({ error: "invalid" }, 400)
  const pw = await Bun.password.hash(password)
  const [user] = await sql<UserRow[]>`
    insert into users (email, password, display_name)
    values (${email}, ${pw}, ${displayName})
    on conflict do nothing
    returning ${USER_COLS}`
  if (!user) return c.json({ error: "exists" }, 409)
  return c.json(await pair(user), 201)
})

app.post("/signin", async (c) => {
  const { email, password, ok } = await creds(c)
  if (!ok) return c.json({ error: "invalid" }, 400)
  const [user] = await sql<UserRow[]>`select ${USER_COLS}, password from users where email = ${email}`
  if (!user || !user.password || !(await Bun.password.verify(password, user.password)))
    return c.json({ error: "denied" }, 401)
  return c.json(await pair(user))
})

app.post("/google", async (c) => {
  const { idToken } = await c.req.json().catch(() => ({}))
  if (typeof idToken !== "string" || !idToken) return c.json({ error: "invalid" }, 400)
  const g = await verifyGoogleToken(idToken).catch(() => null)
  if (!g) return c.json({ error: "denied" }, 401)

  let [user] = await sql<UserRow[]>`select ${USER_COLS} from users where google_sub = ${g.sub}`
  if (!user && g.email) {
    [user] = await sql<UserRow[]>`
      update users
      set google_sub = ${g.sub},
          email_verified = email_verified or ${g.emailVerified},
          display_name = coalesce(display_name, ${g.name}),
          photo_url = coalesce(photo_url, ${g.picture})
      where email = ${g.email}
      returning ${USER_COLS}`
  }
  if (!user) {
    [user] = await sql<UserRow[]>`
      insert into users (email, google_sub, email_verified, display_name, photo_url)
      values (${g.email}, ${g.sub}, ${g.emailVerified}, ${g.name}, ${g.picture})
      returning ${USER_COLS}`
  }
  return c.json(await pair(user))
})

app.post("/phone/send", async (c) => {
  const b = await c.req.json().catch(() => ({}))
  const phoneNumber = String(b.phoneNumber ?? "").trim()
  if (!validPhone(phoneNumber)) return c.json({ error: "invalid" }, 400)
  const code = String(randomInt(100000, 1000000))
  const [row] = await sql`
    insert into otp_codes (phone_number, code_hash, expires_at)
    values (${phoneNumber}, ${hash(code)}, now() + interval '5 minutes')
    returning id`
  const sent = await sendWebhook("SMS_WEBHOOK_URL", "SMS_WEBHOOK_KEY", { phoneNumber, code }).catch(() => false)
  if (!sent) {
    await sql`delete from otp_codes where id = ${row.id}`
    return c.json({ error: "sms_not_configured" }, 503)
  }
  return c.json({ verificationId: row.id })
})

app.post("/phone/verify", async (c) => {
  const b = await c.req.json().catch(() => ({}))
  const verificationId = typeof b.verificationId === "string" ? b.verificationId : ""
  const code = String(b.code ?? "").trim()
  if (!verificationId || !/^\d{6}$/.test(code)) return c.json({ error: "invalid" }, 400)
  const [otp] = await sql`
    update otp_codes set attempts = attempts + 1
    where id = ${verificationId} and expires_at > now() and attempts < 5
    returning phone_number, code_hash`
  if (!otp || otp.code_hash !== hash(code)) return c.json({ error: "denied" }, 401)
  await sql`delete from otp_codes where id = ${verificationId}`
  let [user] = await sql<UserRow[]>`select ${USER_COLS} from users where phone_number = ${otp.phone_number}`
  if (!user) {
    [user] = await sql<UserRow[]>`
      insert into users (phone_number) values (${otp.phone_number}) returning ${USER_COLS}`
  }
  return c.json(await pair(user))
})

app.post("/anonymous", async (c) => {
  const [user] = await sql<UserRow[]>`insert into users (is_anonymous) values (true) returning ${USER_COLS}`
  return c.json(await pair(user), 201)
})

app.post("/verify-email/send", async (c) => {
  const uid = await uidOf(c)
  if (!uid) return c.json({ error: "denied" }, 401)
  const [user] = await sql<UserRow[]>`select ${USER_COLS} from users where id = ${uid}`
  if (!user?.email) return c.json({ error: "invalid" }, 400)
  if (user.email_verified) return c.json({ ok: true })
  const token = randomToken()
  await sql`
    insert into auth_tokens (token, user_id, kind, expires_at)
    values (${hash(token)}, ${uid}, 'verify_email', now() + interval '24 hours')`
  const sent = await sendWebhook("EMAIL_WEBHOOK_URL", "EMAIL_WEBHOOK_KEY", {
    type: "verify_email",
    email: user.email,
    token
  }).catch(() => false)
  if (!sent) return c.json({ error: "email_not_configured" }, 503)
  return c.json({ ok: true })
})

app.post("/verify-email/confirm", async (c) => {
  const { token } = await c.req.json().catch(() => ({}))
  if (typeof token !== "string" || !token) return c.json({ error: "invalid" }, 400)
  const [row] = await sql`
    delete from auth_tokens
    where token = ${hash(token)} and kind = 'verify_email' and expires_at > now()
    returning user_id`
  if (!row) return c.json({ error: "denied" }, 401)
  await sql`update users set email_verified = true where id = ${row.user_id}`
  return c.json({ ok: true })
})

app.post("/password-reset/request", async (c) => {
  const b = await c.req.json().catch(() => ({}))
  const email = String(b.email ?? "").trim().toLowerCase()
  if (!validEmail(email)) return c.json({ error: "invalid" }, 400)
  if (!process.env.EMAIL_WEBHOOK_URL) return c.json({ error: "email_not_configured" }, 503)
  const [user] = await sql<UserRow[]>`select ${USER_COLS} from users where email = ${email}`
  if (user) {
    const token = randomToken()
    await sql`
      insert into auth_tokens (token, user_id, kind, expires_at)
      values (${hash(token)}, ${user.id}, 'reset_password', now() + interval '1 hour')`
    await sendWebhook("EMAIL_WEBHOOK_URL", "EMAIL_WEBHOOK_KEY", {
      type: "reset_password",
      email,
      token
    })
  }
  return c.json({ ok: true })
})

app.post("/password-reset/confirm", async (c) => {
  const b = await c.req.json().catch(() => ({}))
  const token = typeof b.token === "string" ? b.token : ""
  const newPassword = String(b.newPassword ?? "")
  if (!token || !validPassword(newPassword)) return c.json({ error: "invalid" }, 400)
  const [row] = await sql`
    delete from auth_tokens
    where token = ${hash(token)} and kind = 'reset_password' and expires_at > now()
    returning user_id`
  if (!row) return c.json({ error: "denied" }, 401)
  const pw = await Bun.password.hash(newPassword)
  await sql`update users set password = ${pw} where id = ${row.user_id}`
  await sql`delete from sessions where user_id = ${row.user_id}`
  return c.json({ ok: true })
})

app.post("/password/change", async (c) => {
  const uid = await uidOf(c)
  if (!uid) return c.json({ error: "denied" }, 401)
  const b = await c.req.json().catch(() => ({}))
  const currentPassword = String(b.currentPassword ?? "")
  const newPassword = String(b.newPassword ?? "")
  if (!validPassword(newPassword)) return c.json({ error: "invalid" }, 400)
  const [user] = await sql<UserRow[]>`select ${USER_COLS}, password from users where id = ${uid}`
  if (!user || !user.password || !(await Bun.password.verify(currentPassword, user.password)))
    return c.json({ error: "denied" }, 401)
  const pw = await Bun.password.hash(newPassword)
  await sql`update users set password = ${pw} where id = ${uid}`
  return c.json({ ok: true })
})

app.post("/refresh", async (c) => {
  const raw = await refreshOf(c)
  const out = raw ? await rotate(raw) : null
  return out ? c.json(out) : c.json({ error: "denied" }, 401)
})

app.post("/signout", async (c) => {
  const raw = await refreshOf(c)
  if (raw) await sql`delete from sessions where token = ${hash(raw)}`
  return c.json({ ok: true })
})

app.get("/me", async (c) => {
  const uid = await uidOf(c)
  if (!uid) return c.json({ error: "denied" }, 401)
  const [user] = await sql<UserRow[]>`select ${USER_COLS} from users where id = ${uid}`
  return user ? c.json(publicUser(user)) : c.json({ error: "denied" }, 401)
})

app.patch("/me", async (c) => {
  const uid = await uidOf(c)
  if (!uid) return c.json({ error: "denied" }, 401)
  const b = await c.req.json().catch(() => ({}))
  const displayName = typeof b.displayName === "string" ? b.displayName.trim().slice(0, 128) : undefined
  const photoUrl = typeof b.photoUrl === "string" ? b.photoUrl.trim().slice(0, 1024) : undefined
  const [user] = await sql<UserRow[]>`
    update users set
      display_name = ${displayName !== undefined ? displayName : sql`display_name`},
      photo_url = ${photoUrl !== undefined ? photoUrl : sql`photo_url`}
    where id = ${uid}
    returning ${USER_COLS}`
  return user ? c.json(publicUser(user)) : c.json({ error: "denied" }, 401)
})

app.delete("/me", async (c) => {
  const uid = await uidOf(c)
  if (!uid) return c.json({ error: "denied" }, 401)
  const b = await c.req.json().catch(() => ({}))
  const [user] = await sql<UserRow[]>`select ${USER_COLS}, password from users where id = ${uid}`
  if (!user) return c.json({ error: "denied" }, 401)
  if (user.password) {
    const pw = String(b.password ?? "")
    if (!(await Bun.password.verify(pw, user.password))) return c.json({ error: "denied" }, 401)
  }
  await sql`delete from users where id = ${uid}`
  return c.json({ ok: true })
})

export default { port: Number(process.env.PORT ?? 4001), fetch: app.fetch, maxRequestBodySize: 1 << 16 }
