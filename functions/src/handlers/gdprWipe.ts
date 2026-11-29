import type { Ctx } from "../core"

export default async (ctx: Ctx) => {
  if (!ctx.uid) throw Object.assign(new Error("denied"), { status: 401 })
  const [user] = await ctx.sql`select email from users where id = ${ctx.uid}`
  await ctx.sql.begin(async (tx: any) => {
    await tx`delete from documents where owner = ${ctx.uid}`
    await tx`delete from documents where collection like ${`users/${ctx.uid}/%`}`
    await tx`delete from documents where collection = 'users' and id = ${ctx.uid}`
    if (user?.email) {
      await tx`delete from documents where collection = 'users' and id = ${user.email}`
      await tx`delete from documents where collection = '_ntk_waitlist' and data->>'email' = ${user.email}`
    }
    await tx`delete from users where id = ${ctx.uid}`
  })
  return { ok: true }
}
