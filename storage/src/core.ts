import postgres from "postgres"
import { jwtVerify } from "jose"
import { timingSafeEqual } from "node:crypto"
import { mkdirSync } from "node:fs"
import { join, resolve } from "node:path"

export const sql = postgres(process.env.DATABASE_URL!, { max: 15 })
export const storageRoot = resolve(process.env.STORAGE_DIR ?? "./data")
mkdirSync(storageRoot, { recursive: true })

const key = new TextEncoder().encode(process.env.JWT_SECRET!)
const service = process.env.SERVICE_KEY ?? ""

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

export type Who = { uid: string | null; admin: boolean }
export type Rule = { read: string; write: string }
export const MODES = ["public", "auth", "owner", "none"]

export const migrate = () =>
  sql.unsafe(`
    create table if not exists storage_objects (
      path text primary key,
      blob_id uuid not null,
      owner uuid,
      content_type text not null default 'application/octet-stream',
      size bigint not null,
      etag text not null,
      metadata jsonb not null default '{}',
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    create index if not exists storage_objects_owner on storage_objects (owner);
    create table if not exists storage_rules (
      prefix text primary key,
      read text not null default 'owner',
      write text not null default 'owner'
    );
  `)

export const identify = async (auth?: string, svc?: string): Promise<Who> => {
  if (svc && service && same(svc, service)) return { uid: null, admin: true }
  const t = auth?.startsWith("Bearer ") ? auth.slice(7) : null
  if (!t) return { uid: null, admin: false }
  try {
    const { payload } = await jwtVerify(t, key, { algorithms: ["HS256"] })
    return { uid: payload.sub ?? null, admin: false }
  } catch {
    return { uid: null, admin: false }
  }
}

export const cleanPath = (raw: string) => {
  const p = raw.replace(/^\/+|\/+$/g, "")
  if (!p || p.length > 512 || p.includes("..") || !/^[\w./-]+$/.test(p)) return null
  return p
}

export const blobFile = (blobId: string) => join(storageRoot, blobId)

const cache = new Map<string, { r: Rule; t: number }>()
export const clearRuleCache = () => cache.clear()

export const ruleFor = async (path: string): Promise<Rule> => {
  const segs = path.split("/")
  const prefixes = segs.map((_, i) => segs.slice(0, i + 1).join("/")).reverse()
  prefixes.push("*")
  const rows = await sql`select prefix, read, write from storage_rules where prefix in ${sql(prefixes)}`
  const byPrefix = new Map(rows.map((r) => [r.prefix, { read: r.read, write: r.write }]))
  return prefixes.map((p) => byPrefix.get(p)).find(Boolean) ?? { read: "owner", write: "owner" }
}

export const scope = (mode: string, who: Who): "all" | "own" | "deny" => {
  if (who.admin || mode === "public") return "all"
  if (!who.uid || mode === "none") return "deny"
  return mode === "auth" ? "all" : "own"
}
