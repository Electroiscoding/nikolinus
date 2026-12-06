type TokenSource = { token(): Promise<string | null> }
type Op = "==" | "!=" | "<" | "<=" | ">" | ">=" | "in" | "not-in" | "contains" | "array-contains" | "array-contains-any"
export type Doc = { id: string; created_at: string; updated_at: string; [k: string]: any }
type Order = [string, "asc" | "desc"]
type Spec = {
  collection: string
  id?: string
  where?: [string, Op, unknown][]
  orderBy?: Order | Order[]
  limit?: number
  limitToLast?: boolean
  offset?: number
  startAfter?: unknown[]
  startAt?: unknown[]
  endBefore?: unknown[]
  endAt?: unknown[]
}

export const FieldValue = {
  serverTimestamp: () => ({ $op: "serverTimestamp" as const }),
  increment: (value: number) => ({ $op: "increment" as const, value }),
  arrayUnion: (...values: unknown[]) => ({ $op: "arrayUnion" as const, values }),
  arrayRemove: (...values: unknown[]) => ({ $op: "arrayRemove" as const, values }),
  delete: () => ({ $op: "delete" as const })
}

const sort = (docs: Doc[], spec: Spec) => {
  const orders: Order[] = !spec.orderBy
    ? [["created_at", "asc"]]
    : Array.isArray(spec.orderBy[0])
      ? (spec.orderBy as Order[])
      : [spec.orderBy as Order]
  const pick = (o: Doc, f: string) => f.split(".").reduce<any>((a, k) => a?.[k], o)
  return docs.sort((a, b) => {
    for (const [f, d] of orders) {
      const m = d === "desc" ? -1 : 1
      const x = pick(a, f)
      const y = pick(b, f)
      if (x > y) return m
      if (x < y) return -m
    }
    return 0
  })
}

const encodePath = (p: string) => p.split("/").map(encodeURIComponent).join("/")

export class Database {
  constructor(
    readonly url: string,
    readonly auth?: TokenSource,
    readonly extra: Record<string, string> = {}
  ) {}

  async headers() {
    const t = await this.auth?.token()
    return { "content-type": "application/json", ...this.extra, ...(t ? { authorization: `Bearer ${t}` } : {}) }
  }

  async request<T>(path: string, method = "GET", body?: unknown): Promise<T> {
    const r = await fetch(this.url + path, {
      method,
      headers: await this.headers(),
      body: body === undefined ? undefined : JSON.stringify(body)
    })
    const j = await r.json().catch(() => ({}))
    if (!r.ok) throw Object.assign(new Error(j.error ?? r.statusText), { status: r.status })
    return j
  }

  collection(name: string) {
    return new Collection(this, { collection: name })
  }

  presence(channel: string) {
    return new PresenceRef(this, channel)
  }

  batch() {
    return new WriteBatch(this)
  }

  async runTransaction<T>(fn: (tx: Transaction) => Promise<T>, retries = 5): Promise<T> {
    for (let i = 0; i < retries; i++) {
      const tx = new Transaction(this)
      const out = await fn(tx)
      try {
        await tx.commit()
        return out
      } catch (e: any) {
        if (e?.status !== 409 || i === retries - 1) throw e
      }
    }
    throw new Error("tx_failed")
  }

  watch(spec: Spec, cb: (docs: Doc[]) => void, onError?: (e: unknown) => void) {
    const ac = new AbortController()
    const map = new Map<string, Doc>()
    let wait = 1000

    const emit = () => {
      const sorted = sort([...map.values()], spec)
      const n = spec.limit ?? 50
      cb(spec.limitToLast ? sorted.slice(-n) : sorted.slice(0, n))
    }

    const frame = (raw: string) => {
      let ev = ""
      let data = ""
      for (const l of raw.split("\n")) {
        if (l.startsWith("event: ")) ev = l.slice(7)
        else if (l.startsWith("data: ")) data += l.slice(6)
      }
      if (ev === "init") {
        map.clear()
        for (const d of JSON.parse(data) as Doc[]) map.set(d.id, d)
      } else if (ev === "upsert") {
        const d = JSON.parse(data) as Doc
        map.set(d.id, d)
      } else if (ev === "remove") map.delete(JSON.parse(data).id)
      else return
      emit()
    }

    const loop = async () => {
      while (!ac.signal.aborted) {
        try {
          const res = await fetch(this.url + "/watch", {
            method: "POST",
            headers: await this.headers(),
            body: JSON.stringify(spec),
            signal: ac.signal
          })
          if (!res.ok || !res.body) throw new Error(String(res.status))
          wait = 1000
          const reader = res.body.getReader()
          const dec = new TextDecoder()
          let buf = ""
          for (;;) {
            const { value, done } = await reader.read()
            if (done) break
            buf += dec.decode(value, { stream: true })
            let i: number
            while ((i = buf.indexOf("\n\n")) >= 0) {
              frame(buf.slice(0, i))
              buf = buf.slice(i + 2)
            }
          }
        } catch (e) {
          if (!ac.signal.aborted) {
            onError?.(e)
            wait = Math.min(wait * 2, 30000)
          }
        }
        if (!ac.signal.aborted) await new Promise((r) => setTimeout(r, wait))
      }
    }

    void loop()
    return () => ac.abort()
  }
}

export class Query {
  constructor(protected db: Database, protected spec: Spec) {}

  where(field: string, op: Op, value: unknown) {
    return new Query(this.db, { ...this.spec, where: [...(this.spec.where ?? []), [field, op, value]] })
  }

  orderBy(field: string, dir: "asc" | "desc" = "asc") {
    const prev = !this.spec.orderBy
      ? []
      : Array.isArray(this.spec.orderBy[0])
        ? (this.spec.orderBy as Order[])
        : [this.spec.orderBy as Order]
    return new Query(this.db, { ...this.spec, orderBy: [...prev, [field, dir]] })
  }

  limit(n: number) {
    return new Query(this.db, { ...this.spec, limit: n, limitToLast: false })
  }

  limitToLast(n: number) {
    return new Query(this.db, { ...this.spec, limit: n, limitToLast: true })
  }

  offset(n: number) {
    return new Query(this.db, { ...this.spec, offset: n })
  }

  startAfter(...values: unknown[]) {
    return new Query(this.db, { ...this.spec, startAfter: values })
  }

  startAt(...values: unknown[]) {
    return new Query(this.db, { ...this.spec, startAt: values })
  }

  endBefore(...values: unknown[]) {
    return new Query(this.db, { ...this.spec, endBefore: values })
  }

  endAt(...values: unknown[]) {
    return new Query(this.db, { ...this.spec, endAt: values })
  }

  get() {
    return this.db.request<Doc[]>("/query", "POST", this.spec)
  }

  async count() {
    const r = await this.db.request<{ count: number }>("/count", "POST", this.spec)
    return r.count
  }

  onSnapshot(cb: (docs: Doc[]) => void, onError?: (e: unknown) => void) {
    return this.db.watch(this.spec, cb, onError)
  }
}

export class Collection extends Query {
  add(data: object) {
    return this.db.request<Doc>(`/doc/${encodePath(this.spec.collection)}`, "POST", data)
  }

  doc(id: string) {
    return new Ref(this.db, this.spec.collection, id)
  }
}

export class Ref {
  constructor(readonly db: Database, readonly collectionName: string, readonly id: string) {}

  private get path() {
    return `/doc/${encodePath(this.collectionName)}/${encodeURIComponent(this.id)}`
  }

  collection(name: string) {
    return new Collection(this.db, { collection: `${this.collectionName}/${this.id}/${name}` })
  }

  get() {
    return this.db.request<Doc>(this.path).catch((e) => (e.status === 404 ? null : Promise.reject(e)))
  }

  set(data: object, opts?: { merge?: boolean }) {
    return this.db.request<Doc>(this.path, opts?.merge ? "PATCH" : "PUT", data)
  }

  update(data: object) {
    return this.db.request<Doc>(this.path, "PATCH", data)
  }

  delete() {
    return this.db.request<{ ok: true }>(this.path, "DELETE")
  }

  onSnapshot(cb: (doc: Doc | null) => void, onError?: (e: unknown) => void) {
    return this.db.watch({ collection: this.collectionName, id: this.id }, (docs) => cb(docs[0] ?? null), onError)
  }
}

type BatchOp = {
  type: "set" | "update" | "delete"
  collection: string
  id: string
  data?: object
  merge?: boolean
  precondition?: { exists?: boolean; updated_at?: string }
}

export class WriteBatch {
  protected ops: BatchOp[] = []
  constructor(protected db: Database) {}

  set(ref: Ref, data: object, opts?: { merge?: boolean }) {
    this.ops.push({ type: "set", collection: ref.collectionName, id: ref.id, data, merge: opts?.merge })
    return this
  }

  update(ref: Ref, data: object) {
    this.ops.push({ type: "update", collection: ref.collectionName, id: ref.id, data })
    return this
  }

  delete(ref: Ref) {
    this.ops.push({ type: "delete", collection: ref.collectionName, id: ref.id })
    return this
  }

  commit() {
    return this.db.request<{ results: unknown[] }>("/batch", "POST", { ops: this.ops })
  }
}

export class Transaction extends WriteBatch {
  private seen = new Map<string, { exists: boolean; updated_at?: string }>()

  async get(ref: Ref) {
    const doc = await ref.get()
    this.seen.set(`${ref.collectionName}/${ref.id}`, doc ? { exists: true, updated_at: doc.updated_at } : { exists: false })
    return doc
  }

  override commit() {
    const ops = this.ops.map((op) => {
      const pre = this.seen.get(`${op.collection}/${op.id}`)
      return pre ? { ...op, precondition: pre } : op
    })
    return this.db.request<{ results: unknown[] }>("/batch", "POST", { ops })
  }
}

export class PresenceRef {
  constructor(private db: Database, readonly channel: string) {}

  set(state: Record<string, unknown>, ttlMs = 10000) {
    return this.db.request<{ ok: true }>("/presence", "POST", { channel: this.channel, state, ttlMs })
  }

  clear() {
    return this.db.request<{ ok: true }>("/presence", "POST", { channel: this.channel, state: null })
  }

  get() {
    return this.db.request<Record<string, Record<String, unknown>>>(`/presence/${encodeURIComponent(this.channel)}`)
  }

  watch(cb: (members: Record<string, Record<string, unknown>>) => void, onError?: (e: unknown) => void) {
    const ac = new AbortController()
    let map: Record<string, Record<String, unknown>> = {}
    let wait = 1000
    const frame = (raw: string) => {
      let ev = ""
      let data = ""
      for (const l of raw.split("\n")) {
        if (l.startsWith("event: ")) ev = l.slice(7)
        else if (l.startsWith("data: ")) data += l.slice(6)
      }
      if (ev === "init") map = JSON.parse(data)
      else if (ev === "upsert") {
        const d = JSON.parse(data)
        map = { ...map, [d.uid]: d.state }
      } else if (ev === "remove") {
        const { [JSON.parse(data).uid]: _, ...rest } = map
        map = rest
      } else return
      cb(map)
    }
    const loop = async () => {
      while (!ac.signal.aborted) {
        try {
          const res = await fetch(this.db.url + "/presence/watch", {
            method: "POST",
            headers: await this.db.headers(),
            body: JSON.stringify({ channel: this.channel }),
            signal: ac.signal
          })
          if (!res.ok || !res.body) throw new Error(String(res.status))
          wait = 1000
          const reader = res.body.getReader()
          const dec = new TextDecoder()
          let buf = ""
          for (;;) {
            const { value, done } = await reader.read()
            if (done) break
            buf += dec.decode(value, { stream: true })
            let i: number
            while ((i = buf.indexOf("\n\n")) >= 0) {
              frame(buf.slice(0, i))
              buf = buf.slice(i + 2)
            }
          }
        } catch (e) {
          if (!ac.signal.aborted) {
            onError?.(e)
            wait = Math.min(wait * 2, 30000)
          }
        }
        if (!ac.signal.aborted) await new Promise((r) => setTimeout(r, wait))
      }
    }
    void loop()
    return () => ac.abort()
  }
}
