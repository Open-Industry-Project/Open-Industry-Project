// Which arms of a program's IF and CASE statements it is not taking, read from the values it publishes.
//
// The values are the image at the end of a scan, not what each condition saw when it ran. So an arm is marked only
// when its condition can be worked out from published values alone, and these are left unmarked:
//   - a condition that calls anything, does arithmetic, or reads a name with no published value (a function block's
//     own variable, a 64-bit integer, a string);
//   - anything inside a loop, where the condition differs on each pass;
//   - function blocks, functions and methods, which run once per call;
//   - a condition reading a variable the scan sets before the statement and writes again at or after it
//     (`req := sensor; IF req THEN req := FALSE; ...`): the image holds the later value on every scan, never the one
//     the condition saw. A write in an arm that is itself not taken does not count, so a state machine with a reset
//     ahead of it keeps its marks while the reset is off.
// A variable written only after its condition (a CASE whose arms move its own selector) shows the arm the next scan
// takes, which differs from the one that ran for the one scan of a change.
//
// Pure: stLang.ts keeps a plan per text and asks it on every value push, for the range of the text on screen. A
// statement is worked out when it is asked for, with the earlier ones its answer depends on, so a push costs what is
// on screen and not the program.

import type { SourceSpan, TagValue } from '../../plc/types'
import { controllerCompiler } from '../../plc/controllerCompiler'
import { watchBit } from '../../core/watchTable'

/** A published value by its key upper-cased, or undefined when the image has none. */
export type ReadValue = (keyUpper: string) => TagValue | undefined

type Known = TagValue | undefined
type Eval = (read: ReadValue) => Known

type BExpr =
  | { n: 'b'; v: boolean }
  | { n: 'num'; v: number; big?: true }
  | { n: 'v'; name: string; o: number; q?: string; r?: number }
  | { n: 'm'; obj: BExpr; f: string; r?: number }
  | { n: 'i'; obj: BExpr; idx: BExpr[]; r?: number }
  | { n: 'bit'; obj: BExpr; b: number }
  | { n: 'u'; op: 'NOT' | 'NEG' | 'POS'; e: BExpr }
  | { n: 'bin'; op: string; l: BExpr; r: BExpr }
  | { n: 'x' }

type BCaseLabel =
  | { k: 's'; v: string }
  | { k: 'r'; lo: string; hi: string }
  | { k: 'n'; name: string; q?: string }

interface BArm {
  f: number
  t: number
  s: BStmt[]
}

type BStmt =
  | { k: 'if'; o: number; b: { c: BExpr; f: number; t: number; s: BStmt[] }[]; e?: BArm }
  | { k: 'case'; o: number; x: BExpr; c: { l: BCaseLabel[]; f: number; t: number; s: BStmt[] }[]; e?: BArm }
  | { k: 'w'; o: number; p: BExpr[] }

interface BranchSource {
  enums: Record<string, number>
  marked: BStmt[][]
  others: BExpr[][]
}

/** One arm of a statement: `arm` counts the arms in order, with the ELSE arm after the last. */
interface ArmRef {
  node: Node
  arm: number
}
interface Arm {
  span: SourceSpan
  inner: Node[]
}
/** A condition, and whether a write ahead of it makes the image the wrong thing to read it from: always (true), never
 *  (null), or while one of these arms, each holding such a write, is running. Made when the condition is first asked
 *  for: a text has far more conditions than a screen shows. */
type Cond = () => { cond: Eval; contest: true | ArmRef[] | null }
interface NodeBase {
  /** where the statement starts and where its last arm ends */
  start: number
  end: number
  /** the arm this statement is written in, or null at the top of a body */
  parent: ArmRef | null
  arms: Arm[]
  rest: Arm | null
}
type Node = (NodeBase & { kind: 'if'; conds: Cond[] }) | (NodeBase & { kind: 'case'; selector: Cond; matches: ((v: bigint) => boolean | undefined)[] })

/** The IF and CASE statements of a text, with their conditions ready to evaluate. */
export interface BranchPlan {
  /** the top statements of each marked body, in source order */
  readonly bodies: readonly (readonly Node[])[]
}

const UNKNOWN: Eval = () => undefined

interface Scope {
  /** the watch key a name written at an offset is published under (plc/watchScope.ts), or null */
  keyAt: (offset: number, name: string) => string | null
  /** an enumeration member's value: by `TYPE#MEMBER`, and by `MEMBER` alone where one enumeration has it */
  members: ReadonlyMap<string, number>
}

/** The key of a place (`a`, `a.b`, `a[i].c`) upper-cased, as a function of the values: an index may be a variable. */
function placeKey(e: BExpr, scope: Scope): ((read: ReadValue) => string | null) | null {
  if (e.n === 'v') {
    if (e.r || e.q !== undefined) return null
    const key = scope.keyAt(e.o, e.name)
    if (key === null) return null
    const upper = key.toUpperCase()
    return () => upper
  }
  if (e.n === 'm') {
    const base = placeKey(e.obj, scope)
    if (!base) return null
    const field = `.${e.f.toUpperCase()}`
    return (read) => {
      const b = base(read)
      return b === null ? null : b + field
    }
  }
  if (e.n === 'i') {
    const base = placeKey(e.obj, scope)
    if (!base) return null
    const indices = e.idx.map((ix) => compile(ix, scope))
    return (read) => {
      const b = base(read)
      if (b === null) return null
      const at: number[] = []
      for (const ix of indices) {
        const v = ix(read)
        if (typeof v !== 'number' || !Number.isInteger(v)) return null
        at.push(v)
      }
      return `${b}[${at.join(',')}]`
    }
  }
  return null
}

/** A place's path upper-cased, as far as it is fixed: `a.b` for `a.b`, `a` for `a[i].b` and for a bit of `a`. */
function pathOf(e: BExpr, scope: Scope): { path: string; whole: boolean } | null {
  if (e.n === 'v') {
    if (e.r || e.q !== undefined) return null
    const key = scope.keyAt(e.o, e.name)
    return key === null ? null : { path: key.toUpperCase(), whole: true }
  }
  if (e.n === 'm') {
    const base = pathOf(e.obj, scope)
    return base && base.whole ? { path: `${base.path}.${e.f.toUpperCase()}`, whole: true } : base
  }
  if (e.n === 'i' || e.n === 'bit') {
    const base = pathOf(e.obj, scope)
    return base && { path: base.path, whole: false }
  }
  return null
}

/** The paths an expression reads, each with its prefixes: a write of `a` or of `a.b` changes what `a.b.c` reads. */
function readsOf(e: BExpr, scope: Scope, out = new Set<string>()): Set<string> {
  const place = pathOf(e, scope)
  if (place) {
    const parts = place.path.split('.')
    for (let n = 1; n <= parts.length; n++) out.add(parts.slice(0, n).join('.'))
  }
  if (e.n === 'm' || e.n === 'bit') readsOf(e.obj, scope, out)
  else if (e.n === 'i') {
    readsOf(e.obj, scope, out)
    for (const ix of e.idx) readsOf(ix, scope, out)
  } else if (e.n === 'u') readsOf(e.e, scope, out)
  else if (e.n === 'bin') {
    readsOf(e.l, scope, out)
    readsOf(e.r, scope, out)
  }
  return out
}

/** Every write in some statements, at any depth and in source order. */
function eachWrite(stmts: readonly BStmt[], scope: Scope, found: (path: string, at: number) => void): void {
  const add = (e: BExpr, at: number): void => {
    const place = pathOf(e, scope)
    if (place) found(place.path, at)
  }
  for (const s of stmts) {
    if (s.k === 'w') {
      for (const p of s.p) add(p, s.o)
    } else if (s.k === 'if') {
      for (const b of s.b) eachWrite(b.s, scope, found)
      if (s.e) eachWrite(s.e.s, scope, found)
    } else if (s.k === 'case') {
      for (const c of s.c) eachWrite(c.s, scope, found)
      if (s.e) eachWrite(s.e.s, scope, found)
    }
  }
}

const COMPARE: Partial<Record<string, (a: number, b: number) => boolean>> = {
  '=': (a, b) => a === b,
  '<>': (a, b) => a !== b,
  '<': (a, b) => a < b,
  '<=': (a, b) => a <= b,
  '>': (a, b) => a > b,
  '>=': (a, b) => a >= b,
}

function compile(e: BExpr, scope: Scope): Eval {
  switch (e.n) {
    case 'b': {
      const v = e.v
      return () => v
    }
    case 'num': {
      if (e.big !== undefined) return UNKNOWN
      const v = e.v
      return () => v
    }
    case 'v': {
      if (e.q !== undefined) {
        const v = scope.members.get(`${e.q.toUpperCase()}#${e.name.toUpperCase()}`)
        return () => v
      }
      const key = placeKey(e, scope)
      if (!key) return UNKNOWN
      const member = scope.members.get(e.name.toUpperCase())
      return (read) => {
        const k = key(read)
        return k === null ? undefined : (read(k) ?? member)
      }
    }
    case 'm':
    case 'i': {
      const key = placeKey(e, scope)
      if (!key) return UNKNOWN
      return (read) => {
        const k = key(read)
        return k === null ? undefined : read(k)
      }
    }
    case 'bit': {
      const key = placeKey(e.obj, scope)
      if (!key) return UNKNOWN
      const bit = e.b
      return (read) => {
        const k = key(read)
        return k === null ? undefined : watchBit(read(k), bit)
      }
    }
    case 'u': {
      const inner = compile(e.e, scope)
      const op = e.op
      return (read) => {
        const v = inner(read)
        if (op === 'NOT') return typeof v === 'boolean' ? !v : undefined
        if (typeof v !== 'number') return undefined
        return op === 'NEG' ? -v : v
      }
    }
    case 'bin': {
      const left = compile(e.l, scope)
      const right = compile(e.r, scope)
      const op = e.op
      if (op === 'AND' || op === 'OR' || op === 'XOR') {
        return (read) => {
          const a = left(read)
          const b = right(read)
          if (op === 'AND' && (a === false || b === false)) return false
          if (op === 'OR' && (a === true || b === true)) return true
          if (typeof a !== 'boolean' || typeof b !== 'boolean') return undefined
          return op === 'AND' ? a && b : op === 'OR' ? a || b : a !== b
        }
      }
      const compare = COMPARE[op]
      if (!compare) return UNKNOWN
      return (read) => {
        const a = left(read)
        const b = right(read)
        if (typeof a === 'boolean' && typeof b === 'boolean') return op === '=' ? a === b : op === '<>' ? a !== b : undefined
        if (typeof a !== 'number' || typeof b !== 'number') return undefined
        const result = compare(a, b)
        if ((!Number.isInteger(a) || !Number.isInteger(b)) && compare(Math.fround(a), Math.fround(b)) !== result) return undefined
        return result
      }
    }
    default:
      return UNKNOWN
  }
}

function labelMatch(labels: readonly BCaseLabel[], scope: Scope): (v: bigint) => boolean | undefined {
  const tests = labels.map((l): ((v: bigint) => boolean | undefined) => {
    if (l.k === 's') {
      const target = BigInt(l.v)
      return (v) => v === target
    }
    if (l.k === 'r') {
      const lo = BigInt(l.lo)
      const hi = BigInt(l.hi)
      return (v) => v >= lo && v <= hi
    }
    const value = scope.members.get(l.q !== undefined ? `${l.q.toUpperCase()}#${l.name.toUpperCase()}` : l.name.toUpperCase())
    return (v) => (value === undefined ? undefined : v === BigInt(value))
  })
  return (v) => {
    let unknown = false
    for (const test of tests) {
      const hit = test(v)
      if (hit) return true
      if (hit === undefined) unknown = true
    }
    return unknown ? undefined : false
  }
}

/** One body's statements. `elsewhere` says whether another body writes a variable. */
function bodyOf(stmts: readonly BStmt[], scope: Scope, elsewhere: (path: string) => boolean): Node[] {
  const sites = new Map<string, { at: number; owner: ArmRef | null }[]>()
  const contestOf = (reads: Iterable<string>, start: number): true | ArmRef[] | null => {
    const owners: ArmRef[] = []
    for (const r of reads) {
      const written = sites.get(r) ?? []
      const after = written.length > 0 && written[written.length - 1]!.at >= start
      const other = elsewhere(r)
      if (other && after) return true
      if (!(after || other)) continue
      for (const w of written) {
        if (w.at >= start) break
        if (!w.owner) return true
        owners.push(w.owner)
      }
    }
    return owners.length > 0 ? owners : null
  }
  const cond = (e: BExpr, start: number): Cond => {
    let made: ReturnType<Cond> | null = null
    return () => (made ??= { cond: compile(e, scope), contest: contestOf(readsOf(e, scope), start) })
  }
  const walk = (list: readonly BStmt[], owner: ArmRef | null): Node[] => {
    const out: Node[] = []
    for (const s of list) {
      if (s.k === 'w') {
        for (const p of s.p) {
          const place = pathOf(p, scope)
          if (!place) continue
          const entries = sites.get(place.path)
          if (entries) entries.push({ at: s.o, owner })
          else sites.set(place.path, [{ at: s.o, owner }])
        }
        continue
      }
      const start = s.o
      const base = { start, end: start, parent: owner, arms: [], rest: null }
      let made: Node
      let bodies: { body: BStmt[]; span: SourceSpan }[]
      if (s.k === 'if') {
        made = { ...base, kind: 'if', conds: s.b.map((b) => cond(b.c, start)) }
        bodies = s.b.map((b) => ({ body: b.s, span: { from: b.f, to: b.t } }))
      } else {
        made = { ...base, kind: 'case', selector: cond(s.x, start), matches: s.c.map((c) => labelMatch(c.l, scope)) }
        bodies = s.c.map((c) => ({ body: c.s, span: { from: c.f, to: c.t } }))
      }
      made.arms = bodies.map((b, i) => ({ span: b.span, inner: walk(b.body, { node: made, arm: i }) }))
      if (s.e) made.rest = { span: { from: s.e.f, to: s.e.t }, inner: walk(s.e.s, { node: made, arm: bodies.length }) }
      const lastArm = made.rest ?? made.arms[made.arms.length - 1]
      made.end = lastArm ? lastArm.span.to : start
      out.push(made)
    }
    return out
  }
  return walk(stmts, null)
}

/** The plan of a source text: the code outside every POU and each PROGRAM's body. `keyAt` is the text's watch scopes'. */
export function branchPlan(source: string, keyAt: (offset: number, name: string) => string | null): BranchPlan | null {
  const data = controllerCompiler()?.queryJson<BranchSource | null>(17, source, {})
  if (!data) return null
  const keys = new Map<number, string | null>()
  const scope: Scope = {
    keyAt: (offset, name) => {
      let key = keys.get(offset)
      if (key === undefined) keys.set(offset, (key = keyAt(offset, name)))
      return key
    },
    members: new Map(Object.entries(data.enums)),
  }
  const writes = [
    ...data.marked.map((body) => {
      const paths = new Set<string>()
      eachWrite(body, scope, (path) => paths.add(path))
      return paths
    }),
    ...data.others.map((places) => {
      const paths = new Set<string>()
      for (const p of places) {
        const place = pathOf(p, scope)
        if (place) paths.add(place.path)
      }
      return paths
    }),
  ]
  const writers = new Map<string, number>()
  for (const paths of writes) for (const p of paths) writers.set(p, (writers.get(p) ?? 0) + 1)
  return { bodies: data.marked.map((body, i) => bodyOf(body, scope, (path) => (writers.get(path) ?? 0) > (writes[i]!.has(path) ? 1 : 0))) }
}

/** How long a chain of statements, each waiting on an earlier one, is followed before the answer is "not known". */
const CHAIN = 200

/**
 * The arms not taken under these values that reach into `from`..`to` of the text, outermost only: nothing inside a
 * skipped arm is listed again.
 */
export function untakenSpans(plan: BranchPlan, read: ReadValue, from = 0, to = Infinity): SourceSpan[] {
  const known = new Map<Node, boolean[]>()
  const running = (ref: ArmRef, depth: number): boolean => {
    for (let a: ArmRef | null = ref; a; a = a.node.parent) if (skipped(a.node, depth)[a.arm]) return false
    return true
  }
  const judged = (c: Cond, depth: number): Known => {
    const { cond, contest } = c()
    if (contest === true) return undefined
    if (contest && (depth >= CHAIN || contest.some((ref) => running(ref, depth + 1)))) return undefined
    return cond(read)
  }
  const skipped = (n: Node, depth: number): boolean[] => {
    const had = known.get(n)
    if (had) return had
    const out = new Array<boolean>(n.arms.length + 1).fill(false)
    if (n.kind === 'if') {
      let settled = false
      n.conds.forEach((c, i) => {
        const v = settled ? false : judged(c, depth)
        if (v === false) out[i] = true
        else if (v === true) settled = true
      })
      out[n.arms.length] = settled
    } else {
      const v = judged(n.selector, depth)
      if ((typeof v === 'number' && Number.isSafeInteger(v)) || (typeof v === 'string' && /^-?\d{1,20}$/.test(v))) {
        const exact = BigInt(v)
        const hits = n.matches.map((m) => m(exact))
        const taken = hits.indexOf(true)
        hits.forEach((hit, i) => {
          out[i] = hit === false || (taken >= 0 && i !== taken && hit === true)
        })
        out[n.arms.length] = taken >= 0
      }
    }
    known.set(n, out)
    return out
  }
  const spans: SourceSpan[] = []
  const visit = (nodes: readonly Node[]): void => {
    for (const n of nodes) {
      if (n.end <= from) continue
      if (n.start >= to) break
      const out = skipped(n, 0)
      const arm = (a: Arm, i: number): void => {
        if (!out[i]) visit(a.inner)
        else if (a.span.to > a.span.from && a.span.from < to && a.span.to > from) spans.push(a.span)
      }
      n.arms.forEach(arm)
      if (n.rest) arm(n.rest, n.arms.length)
    }
  }
  for (const nodes of plan.bodies) visit(nodes)
  return spans
}
