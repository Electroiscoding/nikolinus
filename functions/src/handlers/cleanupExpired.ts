import type { Ctx } from "../core"

export default async (ctx: Ctx) => {
  if (!ctx.admin) throw Object.assign(new Error("denied"), { status: 403 })
  const now = new Date().toISOString()
  const rows = await ctx.sql`
    delete from documents
    where (collection like 'chats/%/messages' or collection like 'groups/%/messages')
      and data->>'expiresAt' is not null
      and data->>'expiresAt' <= ${now}
    returning collection, id`
  for (const r of rows) await ctx.sql.notify("nk", JSON.stringify({ c: r.collection, id: r.id }))
  return { deleted: rows.length }
}
