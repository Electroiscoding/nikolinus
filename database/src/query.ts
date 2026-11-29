import { accessFilter, sql, type Who } from "./core"

const OPS = ["==", "!=", "<", "<=", ">", ">=", "in", "not-in", "contains", "array-contains", "array-contains-any"] as const
const META = new Set(["id", "created_at", "updated_at"])
export const PATH = /^[\w.:-]+(\/[\w.:-]+)*$/
const FIELD = /^.{1,128}$/s

type Op = (typeof OPS)[number]
type Where = [string, Op, unknown]
type Order = [string, "asc" | "desc"]

export type Query = {
  collection: string
  id?: string
  where: Where[]
  orderBy: Order[]
  limit: number
  limitToLast: boolean
  offset: number
  startAfter?: unknown[]
  startAt?: unknown[]
  endBefore?: unknown[]
  endAt?: unknown[]
}

const normField = (f: string) => (f === "__name__" ? "id" : f)
const path = (f: string) => sql`string_to_array(${f}::text, '.')`
const jb = (f: string) => (META.has(f) ? sql`to_jsonb(${sql(f)})` : sql`(data #> ${path(f)})`)
const txt = (f: string) => (META.has(f) ? sql`(${sql(f)}::text)` : sql`(data #>> ${path(f)})`)
const orderExpr = (f: string) => (META.has(f) ? sql`${sql(f)}` : sql`(data #> ${path(f)})`)

const cmp = (op: string) => {
  switch (op) {
    case "==": return sql`=`
    case "!=": return sql`<>`
    case "<": return sql`<`
    case "<=": return sql`<=`
    case ">": return sql`>`
    default: return sql`>=`
  }
}

const valExpr = (f: string, v: unknown) => {
  if (typeof v === "number") return sql`(case when jsonb_typeof(${jb(f)}) = 'number' then ${txt(f)}::numeric end)`
  if (typeof v === "boolean") return sql`(case when jsonb_typeof(${jb(f)}) = 'boolean' then ${txt(f)}::boolean end)`
  return txt(f)
}

const literal = (v: unknown) => {
  if (typeof v === "number") return sql`${v}::numeric`
  if (typeof v === "boolean") return sql`${v}::boolean`
  return sql`${String(v)}::text`
}

const cond = ([rawF, op, v]: Where) => {
  const f = normField(rawF)
  if (op === "contains" || op === "array-contains") return sql`${jb(f)} @> ${sql.json(v as any)}`
  if (op === "array-contains-any") {
    const list = (Array.isArray(v) ? v : []).slice(0, 30)
    if (!list.length) return sql`false`
    return list.map((x) => sql`${jb(f)} @> ${sql.json(x as any)}`).reduce((a, b) => sql`${a} or ${b}`)
  }
  if (op === "in" || op === "not-in") {
    const list = (Array.isArray(v) ? v : []).slice(0, 100).map(String)
    if (!list.length) return op === "in" ? sql`false` : sql`true`
    return op === "in" ? sql`${txt(f)} in ${sql(list)}` : sql`(${txt(f)} is null or ${txt(f)} not in ${sql(list)})`
  }
  if (v === null) return op === "==" ? sql`${txt(f)} is null` : sql`${txt(f)} is not null`
  return sql`${valExpr(f, v)} ${cmp(op)} ${literal(v)}`
}

const cursorCond = (orders: Order[], values: unknown[], inclusive: boolean, after: boolean) => {
  const n = Math.min(orders.length, values.length)
  if (!n) return null
  const branches: ReturnType<typeof sql>[] = []
  for (let i = 0; i < n; i++) {
    const [f, dir] = orders[i]
    const eqs = orders.slice(0, i).map(([ef], j) => sql`${valExpr(ef, values[j])} = ${literal(values[j])}`)
    const wantGt = after ? dir === "asc" : dir === "desc"
    const op = i === n - 1 && inclusive ? (wantGt ? ">=" : "<=") : wantGt ? ">" : "<"
    const cmpTerm = sql`${valExpr(f, values[i])} ${cmp(op)} ${literal(values[i])}`
    branches.push(eqs.length ? sql`(${eqs.reduce((a, b) => sql`${a} and ${b}`)} and ${cmpTerm})` : cmpTerm)
  }
  return sql`(${branches.reduce((a, b) => sql`${a} or ${b}`)})`
}

const parseOrders = (raw: unknown): Order[] => {
  if (!Array.isArray(raw) || !raw.length) return [["created_at", "asc"]]
  const list = Array.isArray(raw[0]) ? raw : [raw]
  return list.slice(0, 5).map((o: any) => {
    if (!Array.isArray(o) || typeof o[0] !== "string" || !FIELD.test(o[0])) throw new Error("orderBy")
    return [normField(o[0]), o[1] === "desc" ? "desc" : "asc"]
  })
}

const arr = (v: unknown) => (v === undefined ? undefined : Array.isArray(v) ? v : [v])

export const parse = (b: any): Query => {
  if (typeof b?.collection !== "string" || !PATH.test(b.collection) || b.collection.split("/").length % 2 === 0)
    throw new Error("collection")
  const where: Where[] = (Array.isArray(b.where) ? b.where : []).slice(0, 15).map((w: any) => {
    if (!Array.isArray(w) || typeof w[0] !== "string" || !FIELD.test(w[0]) || !(OPS as readonly unknown[]).includes(w[1]))
      throw new Error("where")
    return [w[0], w[1], w[2]]
  })
  const id = typeof b.id === "string" && /^[\w.:-]{1,256}$/.test(b.id) ? b.id : undefined
  return {
    collection: b.collection,
    id,
    where,
    orderBy: parseOrders(b.orderBy),
    limit: Math.min(Math.max(Math.trunc(Number(b.limit)) || 50, 1), 1000),
    limitToLast: b.limitToLast === true,
    offset: Math.max(Math.trunc(Number(b.offset)) || 0, 0),
    startAfter: arr(b.startAfter),
    startAt: arr(b.startAt),
    endBefore: arr(b.endBefore),
    endAt: arr(b.endAt)
  }
}

export const select = (q: Query, scopeKind: "all" | "own" | "member", who: Who, id?: string) => {
  const parts = [sql`collection = ${q.collection}`, ...q.where.map(cond)]
  const access = accessFilter(q.collection, scopeKind, who)
  if (scopeKind !== "all") parts.push(access)
  const targetId = id ?? q.id
  if (targetId) parts.push(sql`id = ${targetId}`)

  const cursors = [
    q.startAfter && cursorCond(q.orderBy, q.startAfter, false, true),
    q.startAt && cursorCond(q.orderBy, q.startAt, true, true),
    q.endBefore && cursorCond(q.orderBy, q.endBefore, false, false),
    q.endAt && cursorCond(q.orderBy, q.endAt, true, false)
  ].filter((x): x is ReturnType<typeof sql> => Boolean(x))
  parts.push(...cursors)

  const flip = q.limitToLast && !targetId
  const orderSql = q.orderBy
    .map(([f, d]) => {
      const desc = flip ? d === "asc" : d === "desc"
      return sql`${orderExpr(f)} ${desc ? sql`desc` : sql`asc`}`
    })
    .reduce((a, b) => sql`${a}, ${b}`)

  return sql`
    select id, data, created_at, updated_at from documents
    where ${parts.reduce((a, b) => sql`${a} and ${b}`)}
    order by ${orderSql}, id ${flip ? sql`desc` : sql`asc`}
    limit ${targetId ? 1 : q.limit} offset ${targetId ? 0 : q.offset}`
}

export const countQuery = (q: Query, scopeKind: "all" | "own" | "member", who: Who) => {
  const parts = [sql`collection = ${q.collection}`, ...q.where.map(cond)]
  if (scopeKind !== "all") parts.push(accessFilter(q.collection, scopeKind, who))
  return sql`select count(*)::int as count from documents where ${parts.reduce((a, b) => sql`${a} and ${b}`)}`
}
