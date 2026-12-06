import postgres from "postgres"
import { jwtVerify } from "jose"
import { timingSafeEqual } from "node:crypto"

export const sql = postgres(process.env.DATABASE_URL!, { max: Number(process.env.PG_POOL_MAX) || 50 })

const key = new TextEncoder().encode(process.env.JWT_SECRET!)
const service = process.env.SERVICE_KEY ?? ""

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

export type Who = { uid: string | null; email: string | null; admin: boolean }
export type Rule = { read: string; write: string }
export const MODES = ["public", "auth", "owner", "member", "none"]

export const migrate = () =>
  sql.unsafe(`
    create table if not exists documents (
      collection text not null,
      id text not null,
      owner uuid,
      data jsonb not null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      primary key (collection, id)
    );
    create index if not exists documents_owner on documents (collection, owner);
    create index if not exists documents_created on documents (collection, created_at);
    create index if not exists documents_updated on documents (collection, updated_at);
    create index if not exists documents_ts on documents (collection, (data->>'timestamp'));
    create index if not exists documents_data on documents using gin (data jsonb_path_ops);
    create table if not exists rules (
      collection text primary key,
      read text not null default 'owner',
      write text not null default 'owner'
    );
  `)

export const identify = async (auth?: string, svc?: string): Promise<Who> => {
  if (svc && service && same(svc, service)) return { uid: null, email: null, admin: true }
  const t = auth?.startsWith("Bearer ") ? auth.slice(7) : null
  if (!t) return { uid: null, email: null, admin: false }
  try {
    const { payload } = await jwtVerify(t, key, { algorithms: ["HS256"] })
    return {
      uid: payload.sub ?? null,
      email: typeof payload.email === "string" ? payload.email : null,
      admin: false
    }
  } catch {
    return { uid: null, email: null, admin: false }
  }
}

const cache = new Map<string, { r: Rule; t: number }>()

export const clearRuleCache = () => cache.clear()

const candidates = (collection: string) => {
  const segs = collection.split("/")
  const out = [collection]
  if (segs.length > 1) {
    out.push(segs.map((s, i) => (i % 2 === 1 ? "*" : s)).join("/"))
    out.push(segs[0])
  }
  return out
}

export const rule = async (collection: string): Promise<Rule> => {
  const hit = cache.get(collection)
  if (hit && hit.t > Date.now()) return hit.r
  const keys = candidates(collection)
  const rows = await sql`select collection, read, write from rules where collection in ${sql(keys)}`
  const byKey = new Map(rows.map((r) => [r.collection, { read: r.read, write: r.write }]))
  const r = keys.map((k) => byKey.get(k)).find(Boolean) ?? { read: "owner", write: "owner" }
  cache.set(collection, { r, t: Date.now() + 5000 })
  return r
}

export const scope = (mode: string, who: Who): "all" | "own" | "member" | "deny" => {
  if (who.admin || mode === "public") return "all"
  if (!who.uid || mode === "none") return "deny"
  if (mode === "auth") return "all"
  if (mode === "member") return "member"
  return "own"
}

export const accessFilter = (collection: string, scopeKind: "all" | "own" | "member", who: Who, alias = "documents") => {
  if (scopeKind === "all") return sql`true`
  if (scopeKind === "own") return sql`${sql(alias)}.owner = ${who.uid}`
  const ids = [who.uid, who.email].filter((x): x is string => Boolean(x))
  if (!ids.length) return sql`false`
  const segs = collection.split("/")
  if (segs.length >= 3) {
    const parentCol = segs.slice(0, -2).join("/")
    const parentId = segs[segs.length - 2]
    return sql`exists (
      select 1 from documents p
      where p.collection = ${parentCol} and p.id = ${parentId}
        and (p.owner = ${who.uid} or (p.data->'members') ?| ${sql.array(ids)})
    )`
  }
  return sql`(${sql(alias)}.owner = ${who.uid} or (${sql(alias)}.data->'members') ?| ${sql.array(ids)})`
}
