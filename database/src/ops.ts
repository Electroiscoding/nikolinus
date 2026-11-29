import { sql } from "./core"

type FieldOp =
  | { $op: "serverTimestamp" }
  | { $op: "increment"; value: number }
  | { $op: "arrayUnion"; values: unknown[] }
  | { $op: "arrayRemove"; values: unknown[] }
  | { $op: "delete" }

type Transform = { path: string[]; op: FieldOp }

const OPS = new Set(["serverTimestamp", "increment", "arrayUnion", "arrayRemove", "delete"])

const isOp = (v: unknown): v is FieldOp =>
  Boolean(v && typeof v === "object" && !Array.isArray(v) && OPS.has((v as any).$op))

export const extractOps = (input: Record<string, unknown>) => {
  const plain: Record<string, unknown> = {}
  const ops: Transform[] = []

  const walk = (obj: Record<string, unknown>, target: Record<string, unknown>, prefix: string[]) => {
    for (const [k, v] of Object.entries(obj)) {
      const path = k.includes(".") && prefix.length === 0 ? k.split(".") : [...prefix, k]
      if (isOp(v)) {
        ops.push({ path, op: v })
      } else if (v && typeof v === "object" && !Array.isArray(v)) {
        const sub: Record<string, unknown> = {}
        walk(v as Record<string, unknown>, sub, path)
        if (Object.keys(sub).length && !k.includes(".")) target[k] = sub
      } else if (!k.includes(".")) {
        target[k] = v
      } else {
        ops.push({ path, op: { $op: "serverTimestamp" } })
        // Fallback: dot-path literal values are applied via jsonb_set
        ops[ops.length - 1] = { path, op: { $op: "__set__", value: v } as any }
      }
    }
  }

  walk(input, plain, [])
  return { plain, ops }
}

const pgPath = (path: string[]) => sql`${sql.array(path)}::text[]`

export const initialData = (plain: Record<string, unknown>, ops: Transform[]) => {
  const out = structuredClone(plain)
  const setAt = (path: string[], val: unknown) => {
    let cur: any = out
    for (let i = 0; i < path.length - 1; i++) {
      if (!cur[path[i]] || typeof cur[path[i]] !== "object") cur[path[i]] = {}
      cur = cur[path[i]]
    }
    cur[path[path.length - 1]] = val
  }
  const now = new Date().toISOString()
  for (const { path, op } of ops) {
    if (op.$op === "serverTimestamp") setAt(path, now)
    else if (op.$op === "increment") setAt(path, Number(op.value) || 0)
    else if (op.$op === "arrayUnion") setAt(path, Array.isArray(op.values) ? [...new Set(op.values)] : [])
    else if ((op as any).$op === "__set__") setAt(path, (op as any).value)
  }
  return out
}

export const applyOps = (base: ReturnType<typeof sql>, ops: Transform[]) => {
  let expr = base
  for (const { path, op } of ops) {
    const p = pgPath(path)
    if (op.$op === "delete") {
      expr = sql`(${expr} #- ${p})`
    } else if (op.$op === "serverTimestamp") {
      expr = sql`jsonb_set(${expr}, ${p}, to_jsonb(to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')), true)`
    } else if (op.$op === "increment") {
      const n = Number(op.value) || 0
      expr = sql`jsonb_set(${expr}, ${p}, to_jsonb(coalesce((case when jsonb_typeof(${expr} #> ${p}) = 'number' then (${expr} #>> ${p})::numeric end), 0) + ${n}), true)`
    } else if (op.$op === "arrayUnion") {
      const vals = sql.json((Array.isArray(op.values) ? op.values : []) as any)
      expr = sql`jsonb_set(${expr}, ${p}, (
        coalesce(case when jsonb_typeof(${expr} #> ${p}) = 'array' then ${expr} #> ${p} end, '[]'::jsonb) ||
        coalesce((select jsonb_agg(e) from jsonb_array_elements(${vals}) e
          where not (coalesce(case when jsonb_typeof(${expr} #> ${p}) = 'array' then ${expr} #> ${p} end, '[]'::jsonb) @> jsonb_build_array(e))), '[]'::jsonb)
      ), true)`
    } else if (op.$op === "arrayRemove") {
      const vals = sql.json((Array.isArray(op.values) ? op.values : []) as any)
      expr = sql`jsonb_set(${expr}, ${p}, coalesce((
        select jsonb_agg(e) from jsonb_array_elements(
          coalesce(case when jsonb_typeof(${expr} #> ${p}) = 'array' then ${expr} #> ${p} end, '[]'::jsonb)
        ) e where not (${vals} @> jsonb_build_array(e))
      ), '[]'::jsonb), true)`
    } else if ((op as any).$op === "__set__") {
      expr = sql`jsonb_set(${expr}, ${p}, ${sql.json((op as any).value as any)}, true)`
    }
  }
  return expr
}
