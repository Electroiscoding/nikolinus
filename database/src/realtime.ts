import { sql } from "./core"

type DocListener = (id: string) => void
type PresenceListener = (event: string, data: unknown) => void

const docSubs = new Map<string, Set<DocListener>>()
let listening = false

export const subscribeDoc = async (collection: string, fn: DocListener) => {
  if (!listening) {
    listening = true
    await sql.listen("nk", (p) => {
      const m = JSON.parse(p) as { c: string; id: string }
      const set = docSubs.get(m.c)
      if (!set) return
      for (const cb of set) cb(m.id)
    })
  }
  let set = docSubs.get(collection)
  if (!set) {
    set = new Set()
    docSubs.set(collection, set)
  }
  set.add(fn)
  return () => {
    set!.delete(fn)
    if (!set!.size) docSubs.delete(collection)
  }
}

type Entry = { state: Record<string, unknown>; exp: number }
const presence = new Map<string, Map<string, Entry>>()
const presenceSubs = new Map<string, Set<PresenceListener>>()

const emitPresence = (channel: string, event: string, data: unknown) => {
  const subs = presenceSubs.get(channel)
  if (!subs) return
  for (const cb of subs) cb(event, data)
}

setInterval(() => {
  const now = Date.now()
  for (const [channel, members] of presence) {
    for (const [uid, entry] of members) {
      if (entry.exp <= now) {
        members.delete(uid)
        emitPresence(channel, "remove", { uid })
      }
    }
    if (!members.size) presence.delete(channel)
  }
}, 2000)

export const setPresence = (channel: string, uid: string, state: Record<string, unknown> | null, ttlMs = 10000) => {
  let members = presence.get(channel)
  if (!state) {
    if (members?.delete(uid)) {
      if (!members.size) presence.delete(channel)
      emitPresence(channel, "remove", { uid })
    }
    return
  }
  if (!members) {
    members = new Map()
    presence.set(channel, members)
  }
  const ttl = Math.min(Math.max(ttlMs, 1000), 60000)
  members.set(uid, { state, exp: Date.now() + ttl })
  emitPresence(channel, "upsert", { uid, state })
}

export const snapshotPresence = (channel: string) => {
  const now = Date.now()
  const members = presence.get(channel)
  const out: Record<string, Record<string, unknown>> = {}
  if (!members) return out
  for (const [uid, entry] of members) {
    if (entry.exp > now) out[uid] = entry.state
  }
  return out
}

export const subscribePresence = (channel: string, fn: PresenceListener) => {
  let subs = presenceSubs.get(channel)
  if (!subs) {
    subs = new Set()
    presenceSubs.set(channel, subs)
  }
  subs.add(fn)
  return () => {
    subs!.delete(fn)
    if (!subs!.size) presenceSubs.delete(channel)
  }
}
