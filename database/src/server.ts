import { Hono, type Context } from "hono"
import { cors } from "hono/cors"
import { streamSSE } from "hono/streaming"
import { accessFilter, clearRuleCache, identify, migrate, MODES, rule, scope, sql, type Who } from "./core"
import { applyOps, extractOps, initialData } from "./ops"
import { countQuery, parse, PATH, select } from "./query"
import { setPresence, snapshotPresence, subscribeDoc, subscribePresence } from "./realtime"

await migrate()

const flat = (r: any) => ({ ...r.data, id: r.id, created_at: r.created_at, updated_at: r.updated_at })

const clean = (b: unknown) => {
  if (!b || typeof b !== "object" || Array.isArray(b)) return null
  const { id, created_at, updated_at, ...rest } = b as Record<string, unknown>
  return rest
}

const guard = async (c: Context, collection: string, action: "read" | "write", who?: Who) => {
  const w = who ?? (await identify(c.req.header("authorization"), c.req.header("x-service-key")))
  const s = scope((await rule(collection))[action], w)
  return { who: w, scope: s, ok: s !== "deny" }
}

type Guard = Awaited<ReturnType<typeof guard>>

const deny = (c: Context, g: Guard) => c.json({ error: "denied" }, g.who.uid ? 403 : 401)

const parseDocPath = (raw: string, requireId: boolean) => {
  const path = raw.replace(/^\/+|\/+$/g, "")
  if (!PATH.test(path)) return null
  const segs = path.split("/")
  if (requireId) {
    if (segs.length < 2 || segs.length % 2 !== 0) return null
    return { collection: segs.slice(0, -1).join("/"), id: segs[segs.length - 1] }
  }
  if (segs.length % 2 === 0) return null
  return { collection: path, id: Bun.randomUUIDv7() }
}

const saveDoc = async (
  db: typeof sql,
  g: Guard,
  collection: string,
  id: string,
  raw: Record<string, unknown>,
  merge: boolean,
  updateOnly = false
) => {
  const { plain, ops } = extractOps(raw)
  const init = initialData(plain, ops)
  const filter = g.scope === "all" ? sql`true` : accessFilter(collection, g.scope as "own" | "member", g.who)

  if (updateOnly) {
    const base = sql`documents.data || ${sql.json(plain as any)}`
    const nextData = ops.length ? applyOps(base, ops) : base
    const [row] = await db`
      update documents
      set data = ${nextData}, updated_at = now()
      where collection = ${collection} and id = ${id} and ${filter}
      returning id, data, created_at, updated_at`
    return row ?? null
  }

  const base = merge ? sql`documents.data || ${sql.json(plain as any)}` : sql`${sql.json(init as any)}`
  const nextData = merge && ops.length ? applyOps(base, ops) : base
  const [row] = await db`
    insert into documents (collection, id, owner, data)
    values (${collection}, ${id}, ${g.who.uid}, ${sql.json(init as any)})
    on conflict (collection, id) do update
    set data = ${nextData}, updated_at = now()
    where ${filter}
    returning id, data, created_at, updated_at`
  return row ?? null
}

const save = async (c: Context, collection: string, id: string, merge: boolean) => {
  const g = await guard(c, collection, "write")
  if (!g.ok) return deny(c, g)
  const data = clean(await c.req.json().catch(() => null))
  if (!data) return c.json({ error: "invalid" }, 400)
  const row = await saveDoc(sql, g, collection, id, data, merge)
  if (!row) return c.json({ error: "denied" }, 403)
  await sql.notify("nk", JSON.stringify({ c: collection, id }))
  return c.json(flat(row))
}

const app = new Hono()

app.use("*", cors({ maxAge: 86400 }))

app.onError((e, c) => {
  if ((e as any)?.status === 409) return c.json({ error: "conflict" }, 409)
  if ((e as any)?.status === 404) return c.json({ error: "missing" }, 404)
  if ((e as any)?.status === 403) return c.json({ error: "denied" }, 403)
  console.error(e)
  return c.json({ error: "internal" }, 500)
})

app.post("/doc/*", async (c) => {
  const p = parseDocPath(c.req.path.slice(5), false)
  return p ? save(c, p.collection, p.id, false) : c.json({ error: "invalid" }, 400)
})

app.put("/doc/*", async (c) => {
  const p = parseDocPath(c.req.path.slice(5), true)
  return p ? save(c, p.collection, p.id, false) : c.json({ error: "invalid" }, 400)
})

app.patch("/doc/*", async (c) => {
  const p = parseDocPath(c.req.path.slice(5), true)
  return p ? save(c, p.collection, p.id, true) : c.json({ error: "invalid" }, 400)
})

app.get("/doc/*", async (c) => {
  const p = parseDocPath(c.req.path.slice(5), true)
  if (!p) return c.json({ error: "invalid" }, 400)
  const g = await guard(c, p.collection, "read")
  if (!g.ok) return deny(c, g)
  const filter = g.scope === "all" ? sql`true` : accessFilter(p.collection, g.scope as "own" | "member", g.who)
  const [row] = await sql`
    select id, data, created_at, updated_at from documents
    where collection = ${p.collection} and id = ${p.id} and ${filter}`
  return row ? c.json(flat(row)) : c.json({ error: "missing" }, 404)
})

app.delete("/doc/*", async (c) => {
  const p = parseDocPath(c.req.path.slice(5), true)
  if (!p) return c.json({ error: "invalid" }, 400)
  const g = await guard(c, p.collection, "write")
  if (!g.ok) return deny(c, g)
  const filter = g.scope === "all" ? sql`true` : accessFilter(p.collection, g.scope as "own" | "member", g.who)
  const rows = await sql`
    delete from documents
    where collection = ${p.collection} and id = ${p.id} and ${filter}
    returning id`
  if (!rows.length) return c.json({ error: "missing" }, 404)
  await sql.notify("nk", JSON.stringify({ c: p.collection, id: p.id }))
  return c.json({ ok: true })
})

app.post("/batch", async (c) => {
  const body = await c.req.json().catch(() => null)
  const ops = Array.isArray(body?.ops) ? body.ops : null
  if (!ops || !ops.length || ops.length > 500) return c.json({ error: "invalid" }, 400)

  const who = await identify(c.req.header("authorization"), c.req.header("x-service-key"))
  const guards = new Map<string, Guard>()

  for (const op of ops) {
    if (
      !op ||
      !["set", "update", "delete"].includes(op.type) ||
      typeof op.collection !== "string" ||
      !PATH.test(op.collection) ||
      op.collection.split("/").length % 2 === 0 ||
      typeof op.id !== "string" ||
      !/^[\w.:-]{1,256}$/.test(op.id)
    )
      return c.json({ error: "invalid" }, 400)
    if (!guards.has(op.collection)) {
      const g = await guard(c, op.collection, "write", who)
      if (!g.ok) return deny(c, g)
      guards.set(op.collection, g)
    }
  }

  const changed: { c: string; id: string }[] = []
  const results = await sql.begin(async (tx: any) => {
    const out: unknown[] = []
    for (const op of ops) {
      const g = guards.get(op.collection)!
      if (op.precondition) {
        const [cur] = await tx`
          select updated_at from documents where collection = ${op.collection} and id = ${op.id} for update`
        if (op.precondition.exists === true && !cur) throw Object.assign(new Error("conflict"), { status: 409 })
        if (op.precondition.exists === false && cur) throw Object.assign(new Error("conflict"), { status: 409 })
        if (
          op.precondition.updated_at &&
          (!cur || new Date(cur.updated_at).toISOString() !== new Date(op.precondition.updated_at).toISOString())
        )
          throw Object.assign(new Error("conflict"), { status: 409 })
      }

      if (op.type === "delete") {
        const filter = g.scope === "all" ? sql`true` : accessFilter(op.collection, g.scope as "own" | "member", g.who)
        const rows = await tx`
          delete from documents where collection = ${op.collection} and id = ${op.id} and ${filter} returning id`
        if (!rows.length && op.precondition?.exists) throw Object.assign(new Error("missing"), { status: 404 })
        out.push({ ok: true })
      } else {
        const data = clean(op.data)
        if (!data) throw Object.assign(new Error("invalid"), { status: 400 })
        const row = await saveDoc(tx, g, op.collection, op.id, data, op.type === "update" || Boolean(op.merge), op.type === "update")
        if (!row) throw Object.assign(new Error(op.type === "update" ? "missing" : "denied"), { status: op.type === "update" ? 404 : 403 })
        out.push(flat(row))
      }
      changed.push({ c: op.collection, id: op.id })
    }
    return out
  })

  for (const m of changed) await sql.notify("nk", JSON.stringify(m))
  return c.json({ results })
})

app.post("/query", async (c) => {
  const q = await c.req.json().then(parse).catch(() => null)
  if (!q) return c.json({ error: "invalid" }, 400)
  const g = await guard(c, q.collection, "read")
  if (!g.ok) return deny(c, g)
  const rows = await select(q, g.scope as "all" | "own" | "member", g.who)
  const out = (q.limitToLast ? [...rows].reverse() : rows).map(flat)
  return c.json(out)
})

app.post("/count", async (c) => {
  const q = await c.req.json().then(parse).catch(() => null)
  if (!q) return c.json({ error: "invalid" }, 400)
  const g = await guard(c, q.collection, "read")
  if (!g.ok) return deny(c, g)
  const [row] = await countQuery(q, g.scope as "all" | "own" | "member", g.who)
  return c.json(row)
})

app.get("/health", (c) => c.json({ ok: true }))

app.post("/watch", async (c) => {
  const q = await c.req.json().then(parse).catch(() => null)
  if (!q) return c.json({ error: "invalid" }, 400)
  const g = await guard(c, q.collection, "read")
  if (!g.ok) return deny(c, g)
  const sc = g.scope as "all" | "own" | "member"
  c.header("x-accel-buffering", "no")
  return streamSSE(c, async (s) => {
    const send = (event: string, d: unknown) => s.writeSSE({ event, data: JSON.stringify(d) })
    const unsub = await subscribeDoc(q.collection, (id) => {
      if (q.id && id !== q.id) return
      select(q, sc, g.who, id)
        .then(([r]) => (r ? send("upsert", flat(r)) : send("remove", { id })))
        .catch(() => {})
    })
    try {
      const initial = await select(q, sc, g.who)
      await send("init", (q.limitToLast ? [...initial].reverse() : initial).map(flat))
      for (let i = 0; i < 40 && !s.aborted; i++) {
        await s.sleep(15000)
        await send("ping", 1)
      }
    } finally {
      unsub()
    }
  })
})

app.post("/presence", async (c) => {
  const who = await identify(c.req.header("authorization"), c.req.header("x-service-key"))
  const actor = who.uid ?? (who.admin ? "admin" : null)
  if (!actor) return c.json({ error: "denied" }, 401)
  const b = await c.req.json().catch(() => null)
  if (!b || typeof b.channel !== "string" || !PATH.test(b.channel)) return c.json({ error: "invalid" }, 400)
  const state = b.state == null ? null : typeof b.state === "object" && !Array.isArray(b.state) ? b.state : undefined
  if (state === undefined) return c.json({ error: "invalid" }, 400)
  setPresence(b.channel, actor, state, Number(b.ttlMs) || 10000)
  return c.json({ ok: true })
})

app.get("/presence/:channel", async (c) => {
  const who = await identify(c.req.header("authorization"), c.req.header("x-service-key"))
  if (!who.uid && !who.admin) return c.json({ error: "denied" }, 401)
  const channel = c.req.param("channel")
  if (!PATH.test(channel)) return c.json({ error: "invalid" }, 400)
  return c.json(snapshotPresence(channel))
})

app.post("/presence/watch", async (c) => {
  const who = await identify(c.req.header("authorization"), c.req.header("x-service-key"))
  if (!who.uid && !who.admin) return c.json({ error: "denied" }, 401)
  const b = await c.req.json().catch(() => null)
  if (!b || typeof b.channel !== "string" || !PATH.test(b.channel)) return c.json({ error: "invalid" }, 400)
  c.header("x-accel-buffering", "no")
  return streamSSE(c, async (s) => {
    const send = (event: string, d: unknown) => s.writeSSE({ event, data: JSON.stringify(d) })
    const unsub = subscribePresence(b.channel, (ev, d) => {
      send(ev, d).catch(() => {})
    })
    try {
      await send("init", snapshotPresence(b.channel))
      for (let i = 0; i < 40 && !s.aborted; i++) {
        await s.sleep(15000)
        await send("ping", 1)
      }
    } finally {
      unsub()
    }
  })
})

app.get("/rules", async (c) => {
  const who = await identify(c.req.header("authorization"), c.req.header("x-service-key"))
  if (!who.admin) return c.json({ error: "denied" }, 403)
  return c.json(await sql`select collection, read, write from rules order by collection`)
})

const upsertRule = async (c: Context, collection: string) => {
  if (!PATH.test(collection.replace(/\*/g, "x"))) return c.json({ error: "invalid" }, 400)
  const who = await identify(c.req.header("authorization"), c.req.header("x-service-key"))
  if (!who.admin) return c.json({ error: "denied" }, 403)
  const b = await c.req.json().catch(() => ({}))
  const read = MODES.includes(b.read) ? b.read : "owner"
  const write = MODES.includes(b.write) ? b.write : "owner"
  await sql`
    insert into rules (collection, read, write) values (${collection}, ${read}, ${write})
    on conflict (collection) do update set read = excluded.read, write = excluded.write`
  clearRuleCache()
  return c.json({ collection, read, write })
}

app.put("/rules", async (c) => {
  const b = await c.req.json().catch(() => ({}))
  if (typeof b.pattern !== "string" || !b.pattern) return c.json({ error: "invalid" }, 400)
  return upsertRule(c, b.pattern)
})

app.put("/rules/:collection", (c) => upsertRule(c, c.req.param("collection")))

export default { port: Number(process.env.PORT ?? 4002), fetch: app.fetch, idleTimeout: 120, maxRequestBodySize: 1 << 20 }
