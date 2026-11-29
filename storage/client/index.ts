type TokenSource = { token(): Promise<string | null> }
export type StorageMeta = {
  path: string
  content_type: string
  size: number
  etag: string
  metadata: Record<string, unknown>
  created_at: string
  updated_at: string
}

const encodePath = (p: string) => p.split("/").map(encodeURIComponent).join("/")

export class Storage {
  constructor(
    readonly url: string,
    readonly auth?: TokenSource,
    readonly extra: Record<string, string> = {}
  ) {}

  private async headers(extra: Record<string, string> = {}) {
    const t = await this.auth?.token()
    return { ...this.extra, ...(t ? { authorization: `Bearer ${t}` } : {}), ...extra }
  }

  ref(path: string) {
    return new StorageRef(this, path.replace(/^\/+|\/+$/g, ""))
  }

  async req<T>(path: string, method = "GET", body?: BodyInit, extraHeaders: Record<string, string> = {}): Promise<T> {
    const r = await fetch(this.url + path, { method, headers: await this.headers(extraHeaders), body })
    const j = await r.json().catch(() => ({}))
    if (!r.ok) throw Object.assign(new Error(j.error ?? r.statusText), { status: r.status })
    return j
  }
}

export class StorageRef {
  constructor(private storage: Storage, readonly path: string) {}

  put(data: Blob | ArrayBuffer | Uint8Array | string, contentType = "application/octet-stream") {
    return this.storage.req<StorageMeta>(`/object/${encodePath(this.path)}`, "PUT", data as BodyInit, {
      "content-type": contentType
    })
  }

  async getBytes() {
    const t = await this.storage.auth?.token()
    const r = await fetch(`${this.storage.url}/object/${encodePath(this.path)}`, {
      headers: { ...this.storage.extra, ...(t ? { authorization: `Bearer ${t}` } : {}) }
    })
    if (!r.ok) throw Object.assign(new Error(r.statusText), { status: r.status })
    return r.arrayBuffer()
  }

  downloadUrl() {
    return `${this.storage.url}/object/${encodePath(this.path)}`
  }

  metadata() {
    return this.storage.req<StorageMeta>(`/meta/${encodePath(this.path)}`)
  }

  delete() {
    return this.storage.req<{ ok: true }>(`/object/${encodePath(this.path)}`, "DELETE")
  }

  list(limit = 100, offset = 0) {
    const q = new URLSearchParams({ prefix: this.path, limit: String(limit), offset: String(offset) })
    return this.storage.req<StorageMeta[]>(`/list?${q}`)
  }
}
