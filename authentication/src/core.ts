import postgres from "postgres"
import { SignJWT, createRemoteJWKSet, jwtVerify } from "jose"

export const sql = postgres(process.env.DATABASE_URL!, { max: 10 })

const key = new TextEncoder().encode(process.env.JWT_SECRET!)
const googleJWKS = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"))

export type UserRow = {
  id: string
  email: string | null
  phone_number: string | null
  google_sub: string | null
  email_verified: boolean
  is_anonymous: boolean
  display_name: string | null
  photo_url: string | null
  password: string | null
}

export const publicUser = (u: UserRow) => ({
  id: u.id,
  email: u.email,
  phoneNumber: u.phone_number,
  emailVerified: u.email_verified,
  isAnonymous: u.is_anonymous,
  displayName: u.display_name,
  photoUrl: u.photo_url
})

export const USER_COLS = sql`id, email, phone_number, google_sub, email_verified, is_anonymous, display_name, photo_url`

export const migrate = () =>
  sql.unsafe(`
    create table if not exists users (
      id uuid primary key default gen_random_uuid(),
      email text unique,
      password text,
      phone_number text unique,
      google_sub text unique,
      email_verified boolean not null default false,
      is_anonymous boolean not null default false,
      display_name text,
      photo_url text,
      created_at timestamptz not null default now()
    );
    alter table users alter column email drop not null;
    alter table users alter column password drop not null;
    alter table users add column if not exists phone_number text unique;
    alter table users add column if not exists google_sub text unique;
    alter table users add column if not exists email_verified boolean not null default false;
    alter table users add column if not exists is_anonymous boolean not null default false;
    alter table users add column if not exists display_name text;
    alter table users add column if not exists photo_url text;
    create table if not exists sessions (
      token text primary key,
      user_id uuid not null references users(id) on delete cascade,
      expires_at timestamptz not null
    );
    create index if not exists sessions_user on sessions (user_id);
    create table if not exists auth_tokens (
      token text primary key,
      user_id uuid not null references users(id) on delete cascade,
      kind text not null,
      expires_at timestamptz not null
    );
    create table if not exists otp_codes (
      id uuid primary key default gen_random_uuid(),
      phone_number text not null,
      code_hash text not null,
      attempts int not null default 0,
      expires_at timestamptz not null
    );
  `)

export const hash = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex")

export const randomToken = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")

export const verify = async (token: string) =>
  (await jwtVerify(token, key, { algorithms: ["HS256"] })).payload

export const pair = async (u: UserRow) => {
  const raw = randomToken()
  await sql`insert into sessions (token, user_id, expires_at) values (${hash(raw)}, ${u.id}, now() + interval '30 days')`
  const access = await new SignJWT({
    email: u.email,
    phone: u.phone_number,
    email_verified: u.email_verified,
    anon: u.is_anonymous
  })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(u.id)
    .setIssuedAt()
    .setExpirationTime("15m")
    .sign(key)
  return { access, refresh: raw, user: publicUser(u) }
}

export const rotate = async (raw: string) => {
  const [s] = await sql`delete from sessions where token = ${hash(raw)} and expires_at > now() returning user_id`
  if (!s) return null
  const [u] = await sql<UserRow[]>`select ${USER_COLS} from users where id = ${s.user_id}`
  return u ? pair(u) : null
}

export const verifyGoogleToken = async (idToken: string) => {
  const aud = process.env.GOOGLE_CLIENT_ID || undefined
  const { payload } = await jwtVerify(idToken, googleJWKS, {
    issuer: ["https://accounts.google.com", "accounts.google.com"],
    ...(aud ? { audience: aud } : {})
  })
  return {
    sub: payload.sub!,
    email: typeof payload.email === "string" ? payload.email.trim().toLowerCase() : null,
    emailVerified: payload.email_verified === true,
    name: typeof payload.name === "string" ? payload.name : null,
    picture: typeof payload.picture === "string" ? payload.picture : null
  }
}

export const sendWebhook = async (urlEnv: string, keyEnv: string, payload: unknown) => {
  const url = process.env[urlEnv]
  if (!url) return false
  const secret = process.env[keyEnv]
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(secret ? { authorization: `Bearer ${secret}` } : {}) },
    body: JSON.stringify(payload)
  })
  if (!res.ok) throw new Error(`webhook ${urlEnv} failed: ${res.status}`)
  return true
}
