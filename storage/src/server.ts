import { Hono, type Context } from "hono"
import { cors } from "hono/cors"
import { unlink } from "node:fs/promises"
import { blobFile, cleanPath, clearRuleCache, identify, migrate, MODES, ruleFor, scope, sql } from "./core"

await migrate()

const guard = async (c: Context, path: string, action: "read" | "write") => {
  const who = await identify(c.req.header("authorization"), c.req.header("x-service-key"))
  const s = scope((await ruleFor(path))[action], who)
  return { who, ok: s !== "deny", own: s === "own" ? who.uid : null }
}

const deny = (c: Context, uid: string | null) => c.json({ error: "denied" }, uid ? 403 : 401)

const app = new Hono()

app.use("*", cors({ maxAge: 86400 }))

app.onError((e, c) => {
  console.error(e)
  return c.json({ error: "internal" }, 500)
})

const upload = async (c: Context, path: string) => {
  const g = await guard(c, path, "write")
  if (!g.ok) return deny(c, g.who.uid)

  const ctHeader = c.req.header("content-type") ?? ""
  let bytes: ArrayBuffer
  let contentType = ctHeader.split(";")[0] || "application/octet-stream"
  let metadata: Record<string, unknown> = {}

  if (ctHeader.includes("multipart/form-data")) {
    const form = await c.req.formData()
    const file = form.get("file")
    if (!(file instanceof File)) return c.json({ error: "invalid" }, 400)
    bytes = await file.arrayBuffer()
    contentType = file.type || "application/octet-stream"
    const metaRaw = form.get("metadata")
    if (typeof metaRaw === "string") metadata = JSON.parse(metaRaw)
  } else {
    bytes = await c.req.arrayBuffer()
  }

  const etag = new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
  const [existing] = await sql`select blob_id, owner from storage_objects where path = ${path}`
  if (existing && g.own && existing.owner !== g.own) return c.json({ error: "denied" }, 403)

  const blobId = existing?.blob_id ?? crypto.randomUUID()
  await Bun.write(blobFile(blobId), bytes)

  const [row] = await sql`
    insert into storage_objects (path, blob_id, owner, content_type, size, etag, metadata)
    values (${path}, ${blobId}, ${g.who.uid}, ${contentType}, ${bytes.byteLength}, ${etag}, ${sql.json(metadata as any)})
    on conflict (path) do update
    set content_type = excluded.content_type,
        size = excluded.size,
        etag = excluded.etag,
        metadata = excluded.metadata,
        updated_at = now()
    where ${g.own ? sql`storage_objects.owner = ${g.own}` : sql`true`}
    returning path, content_type, size, etag, metadata, created_at, updated_at`
  return c.json({ ...row, size: Number(row.size) }, existing ? 200 : 201)
}

app.put("/object/*", async (c) => {
  const path = cleanPath(c.req.path.slice(8))
  return path ? upload(c, path) : c.json({ error: "invalid" }, 400)
})

app.post("/object/*", async (c) => {
  const path = cleanPath(c.req.path.slice(8))
  return path ? upload(c, path) : c.json({ error: "invalid" }, 400)
})

app.get("/object/*", async (c) => {
  const path = cleanPath(c.req.path.slice(8))
  if (!path) return c.json({ error: "invalid" }, 400)
  const g = await guard(c, path, "read")
  if (!g.ok) return deny(c, g.who.uid)
  const [row] = await sql`
    select blob_id, content_type, size, etag from storage_objects
    where path = ${path} and ${g.own ? sql`owner = ${g.own}` : sql`true`}`
  if (!row) return c.json({ error: "missing" }, 404)

  const file = Bun.file(blobFile(row.blob_id))
  const size = Number(row.size)
  const range = c.req.header("range")
  const headers: Record<string, string> = {
    "content-type": row.content_type,
    etag: `"${row.etag}"`,
    "accept-ranges": "bytes"
  }

  if (range?.startsWith("bytes=")) {
    const [s, e] = range.slice(6).split("-")
    const start = s ? Number(s) : 0
    const end = e ? Math.min(Number(e), size - 1) : size - 1
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= size)
      return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } })
    headers["content-range"] = `bytes ${start}-${end}/${size}`
    headers["content-length"] = String(end - start + 1)
    return new Response(file.slice(start, end + 1), { status: 206, headers })
  }

  headers["content-length"] = String(size)
  return new Response(file, { headers })
})

app.get("/meta/*", async (c) => {
  const path = cleanPath(c.req.path.slice(6))
  if (!path) return c.json({ error: "invalid" }, 400)
  const g = await guard(c, path, "read")
  if (!g.ok) return deny(c, g.who.uid)
  const [row] = await sql`
    select path, owner, content_type, size, etag, metadata, created_at, updated_at from storage_objects
    where path = ${path} and ${g.own ? sql`owner = ${g.own}` : sql`true`}`
  return row ? c.json({ ...row, size: Number(row.size) }) : c.json({ error: "missing" }, 404)
})

app.delete("/object/*", async (c) => {
  const path = cleanPath(c.req.path.slice(8))
  if (!path) return c.json({ error: "invalid" }, 400)
  const g = await guard(c, path, "write")
  if (!g.ok) return deny(c, g.who.uid)
  const [row] = await sql`
    delete from storage_objects
    where path = ${path} and ${g.own ? sql`owner = ${g.own}` : sql`true`}
    returning blob_id`
  if (!row) return c.json({ error: "missing" }, 404)
  await unlink(blobFile(row.blob_id)).catch(() => {})
  return c.json({ ok: true })
})

app.get("/list", async (c) => {
  const prefix = (c.req.query("prefix") ?? "").replace(/^\/+/, "")
  const g = await guard(c, prefix || "*", "read")
  if (!g.ok) return deny(c, g.who.uid)
  const limit = Math.min(Math.max(Number(c.req.query("limit")) || 100, 1), 1000)
  const offset = Math.max(Number(c.req.query("offset")) || 0, 0)
  const rows = await sql`
    select path, content_type, size, etag, metadata, created_at, updated_at
    from storage_objects
    where path like ${prefix + "%"} and ${g.own ? sql`owner = ${g.own}` : sql`true`}
    order by path asc
    limit ${limit} offset ${offset}`
  return c.json(rows.map((r) => ({ ...r, size: Number(r.size) })))
})

app.put("/rules", async (c) => {
  const who = await identify(c.req.header("authorization"), c.req.header("x-service-key"))
  if (!who.admin) return c.json({ error: "denied" }, 403)
  const b = await c.req.json().catch(() => ({}))
  const prefix = typeof b.prefix === "string" ? b.prefix.replace(/^\/+|\/+$/g, "") : ""
  if (!prefix) return c.json({ error: "invalid" }, 400)
  const read = MODES.includes(b.read) ? b.read : "owner"
  const write = MODES.includes(b.write) ? b.write : "owner"
  await sql`
    insert into storage_rules (prefix, read, write) values (${prefix}, ${read}, ${write})
    on conflict (prefix) do update set read = excluded.read, write = excluded.write`
  clearRuleCache()
  return c.json({ prefix, read, write })
})

export default { port: Number(process.env.PORT ?? 4004), fetch: app.fetch, maxRequestBodySize: 100 << 20 }
