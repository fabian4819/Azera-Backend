/**
 * Rumus ala spreadsheet untuk sel tabel platform (Master Sheet). Sel yang isinya diawali "=" dihitung di
 * server atas tabel Master (kolom A, B, … & baris 2, 3, … sama persis dengan yang tampil di platform), lalu
 * hasilnya yang dikirim ke dashboard client/PIC/creator & Google Sheet. Tanpa eval(): parser sendiri.
 *
 * Didukung: + - * / ^ & = <> < > <= >=, persen (10%), referensi A1 / $A$1, rentang A1:B5 & A:A, pemisah
 * argumen "," atau ";", dan fungsi di FUNCTIONS. Error tampil seperti Sheets: #DIV/0! #NAME? #VALUE! #REF! #ERROR!
 * Daftar fungsi di client (lib/formulaFunctions.ts, untuk saran saat mengetik) harus sama dengan FUNCTIONS.
 */
export type Cell = string | number

class FormulaError extends Error {
  constructor(public code: string) { super(code) }
}
type Scalar = number | string | boolean
type Value = Scalar | Scalar[]

// ---------- tokenizer ----------
type Tok =
  | { t: 'num'; v: number } | { t: 'str'; v: string } | { t: 'ref'; v: string } | { t: 'range'; a: string; b: string }
  | { t: 'func'; v: string } | { t: 'name'; v: string } | { t: 'op'; v: string } | { t: '(' } | { t: ')' } | { t: ',' }

const REF = /^\$?([A-Z]{1,3})\$?(\d{1,6})/i
const COLREF = /^\$?([A-Z]{1,3})/i

function tokenize(src: string): Tok[] {
  const out: Tok[] = []
  let i = 0
  while (i < src.length) {
    const ch = src[i]
    if (/\s/.test(ch)) { i++; continue }
    if (ch === '"') {
      let j = i + 1, s = ''
      while (j < src.length) {
        if (src[j] === '"' && src[j + 1] === '"') { s += '"'; j += 2; continue }
        if (src[j] === '"') break
        s += src[j++]
      }
      if (j >= src.length) throw new FormulaError('#ERROR!')
      out.push({ t: 'str', v: s }); i = j + 1; continue
    }
    const numM = src.slice(i).match(/^\d+(\.\d+)?([eE][+-]?\d+)?/)
    if (numM) { out.push({ t: 'num', v: Number(numM[0]) }); i += numM[0].length; continue }
    if (/[A-Za-z$_]/.test(ch)) {
      const rest = src.slice(i)
      // Rentang A1:B5 atau A:B
      const r1 = rest.match(/^(\$?[A-Z]{1,3}\$?\d{0,6}):(\$?[A-Z]{1,3}\$?\d{0,6})(?![A-Za-z0-9_(])/i)
      if (r1) { out.push({ t: 'range', a: r1[1].replace(/\$/g, '').toUpperCase(), b: r1[2].replace(/\$/g, '').toUpperCase() }); i += r1[0].length; continue }
      const word = rest.match(/^[A-Za-z_$][A-Za-z0-9_.$]*/)![0]
      if (src[i + word.length] === '(') { out.push({ t: 'func', v: word.toUpperCase() }); i += word.length; continue }
      const ref = word.match(REF)
      if (ref && ref[0].length === word.length) { out.push({ t: 'ref', v: word.replace(/\$/g, '').toUpperCase() }); i += word.length; continue }
      out.push({ t: 'name', v: word.toUpperCase() }); i += word.length; continue
    }
    const two = src.slice(i, i + 2)
    if (['<=', '>=', '<>'].includes(two)) { out.push({ t: 'op', v: two }); i += 2; continue }
    if ('+-*/^&=<>%'.includes(ch)) { out.push({ t: 'op', v: ch }); i++; continue }
    if (ch === '(') { out.push({ t: '(' }); i++; continue }
    if (ch === ')') { out.push({ t: ')' }); i++; continue }
    if (ch === ',' || ch === ';') { out.push({ t: ',' }); i++; continue }
    throw new FormulaError('#ERROR!')
  }
  return out
}

// ---------- parser (recursive descent) ----------
type Node =
  | { k: 'num'; v: number } | { k: 'str'; v: string } | { k: 'bool'; v: boolean } | { k: 'ref'; v: string }
  | { k: 'range'; a: string; b: string } | { k: 'call'; name: string; args: Node[] }
  | { k: 'bin'; op: string; l: Node; r: Node } | { k: 'neg'; e: Node } | { k: 'pct'; e: Node }

function parse(tokens: Tok[]): Node {
  let p = 0
  const peek = () => tokens[p]
  const isOp = (...ops: string[]) => { const t = peek(); return t?.t === 'op' && ops.includes(t.v) }
  const take = () => tokens[p++]
  const binary = (next: () => Node, ops: string[]) => () => {
    let l = next()
    while (isOp(...ops)) { const op = (take() as { v: string }).v; l = { k: 'bin', op, l, r: next() } }
    return l
  }
  const primary = (): Node => {
    const t = take()
    if (!t) throw new FormulaError('#ERROR!')
    if (t.t === 'num') return { k: 'num', v: t.v }
    if (t.t === 'str') return { k: 'str', v: t.v }
    if (t.t === 'ref') return { k: 'ref', v: t.v }
    if (t.t === 'range') return { k: 'range', a: t.a, b: t.b }
    if (t.t === 'name') {
      if (t.v === 'TRUE' || t.v === 'FALSE') return { k: 'bool', v: t.v === 'TRUE' }
      throw new FormulaError('#NAME?')
    }
    if (t.t === 'func') {
      if (take()?.t !== '(') throw new FormulaError('#ERROR!')
      const args: Node[] = []
      if (peek()?.t !== ')') {
        for (;;) {
          args.push(peek()?.t === ',' || peek()?.t === ')' ? { k: 'str', v: '' } : expr())
          if (peek()?.t === ',') { take(); continue }
          break
        }
      }
      if (take()?.t !== ')') throw new FormulaError('#ERROR!')
      return { k: 'call', name: t.v, args }
    }
    if (t.t === '(') { const e = expr(); if (take()?.t !== ')') throw new FormulaError('#ERROR!'); return e }
    throw new FormulaError('#ERROR!')
  }
  const postfix = (): Node => { let e = primary(); while (isOp('%')) { take(); e = { k: 'pct', e } } return e }
  const unary = (): Node => {
    if (isOp('-')) { take(); return { k: 'neg', e: unary() } }
    if (isOp('+')) { take(); return unary() }
    return postfix()
  }
  const power = binary(unary, ['^'])
  const mul = binary(power, ['*', '/'])
  const add = binary(mul, ['+', '-'])
  const concat = binary(add, ['&'])
  const expr: () => Node = binary(concat, ['=', '<>', '<', '>', '<=', '>='])
  const root = expr()
  if (p !== tokens.length) throw new FormulaError('#ERROR!')
  return root
}

// ---------- helpers ----------
const colIndex = (letters: string) => [...letters.toUpperCase()].reduce((n, ch) => n * 26 + (ch.charCodeAt(0) - 64), 0) - 1

/** Angka dari isi sel: number apa adanya; teks "Rp 1.250.000" / "12,5" / "10rb" / "1,5jt" / "5%" → angka (format Indonesia) */
export function toNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'boolean') return v ? 1 : 0
  const t = String(v ?? '').trim().toLowerCase()
  if (!t) return null
  const m = t.match(/^(?:rp\.?\s*)?(-?[\d.,]+)\s*(k|rb|ribu|m|jt|juta|%)?$/)
  if (!m) return null
  let n = Number(m[1].replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.'))
  if (Number.isNaN(n)) return null
  if (m[2] === 'k' || m[2] === 'rb' || m[2] === 'ribu') n *= 1e3
  else if (m[2] === 'm' || m[2] === 'jt' || m[2] === 'juta') n *= 1e6
  else if (m[2] === '%') n /= 100
  return n
}
const num = (v: Scalar): number => {
  if (v === '') return 0
  const n = toNumber(v)
  if (n === null) throw new FormulaError('#VALUE!')
  return n
}
const str = (v: Scalar): string => (typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : typeof v === 'number' ? String(Math.round(v * 1e10) / 1e10) : v)
function bool(v: Scalar): boolean {
  if (typeof v === 'boolean') return v
  if (typeof v === 'number') return v !== 0
  if (v.toUpperCase() === 'TRUE') return true
  if (v.toUpperCase() === 'FALSE') return false
  throw new FormulaError('#VALUE!')
}
const flat = (vals: Value[]): Scalar[] => vals.flatMap((v) => (Array.isArray(v) ? v : [v]))
const scalar = (v: Value): Scalar => (Array.isArray(v) ? (v.length ? v[0] : '') : v)
/** Angka dari argumen fungsi agregat: dari rentang cuma sel berisi angka yang dihitung (teks dilewati), seperti Sheets */
const nums = (vals: Value[]) => vals.flatMap((v) => (Array.isArray(v) ? v.map(toNumber).filter((n): n is number => n !== null) : [num(v)]))

/** Kriteria COUNTIF/SUMIF: ">10", "<=5", "<>x", "=done", "done", 10 */
function criteria(c: Scalar): (v: Scalar) => boolean {
  const s = str(c)
  const m = s.match(/^(<=|>=|<>|<|>|=)?(.*)$/)!
  const op = m[1] || '=', rhs = m[2]
  const rn = toNumber(rhs)
  return (v) => {
    const vn = toNumber(v)
    if (op !== '=' && op !== '<>') {
      if (rn === null || vn === null) return false
      return op === '<' ? vn < rn : op === '>' ? vn > rn : op === '<=' ? vn <= rn : vn >= rn
    }
    const eq = rn !== null && vn !== null ? vn === rn : str(v).toLowerCase() === rhs.toLowerCase()
    return op === '<>' ? !eq : eq
  }
}

type Fn = (args: Node[], ev: (n: Node) => Value) => Value
const agg = (fn: (ns: number[]) => number): Fn => (args, ev) => fn(nums(args.map(ev)))
const digits = (d: Node | undefined, ev: (n: Node) => Value) => 10 ** (d ? num(scalar(ev(d))) : 0)
const FUNCTIONS: Record<string, Fn> = {
  SUM: agg((ns) => ns.reduce((a, b) => a + b, 0)),
  AVERAGE: agg((ns) => { if (!ns.length) throw new FormulaError('#DIV/0!'); return ns.reduce((a, b) => a + b, 0) / ns.length }),
  MIN: agg((ns) => (ns.length ? Math.min(...ns) : 0)),
  MAX: agg((ns) => (ns.length ? Math.max(...ns) : 0)),
  COUNT: (args, ev) => flat(args.map(ev)).filter((v) => v !== '' && toNumber(v) !== null).length,
  COUNTA: (args, ev) => flat(args.map(ev)).filter((v) => v !== '').length,
  COUNTBLANK: (args, ev) => flat(args.map(ev)).filter((v) => v === '').length,
  COUNTIF: ([r, c], ev) => { const test = criteria(scalar(ev(c))); return flat([ev(r)]).filter(test).length },
  SUMIF: ([r, c, s], ev) => {
    const range = flat([ev(r)]), sums = s ? flat([ev(s)]) : range, test = criteria(scalar(ev(c)))
    return range.reduce<number>((acc, v, i) => (test(v) ? acc + (toNumber(sums[i]) ?? 0) : acc), 0)
  },
  AVERAGEIF: ([r, c, s], ev) => {
    const range = flat([ev(r)]), vals = s ? flat([ev(s)]) : range, test = criteria(scalar(ev(c)))
    const picked = range.map((v, i) => (test(v) ? toNumber(vals[i]) : null)).filter((n): n is number => n !== null)
    if (!picked.length) throw new FormulaError('#DIV/0!')
    return picked.reduce((a, b) => a + b, 0) / picked.length
  },
  IF: ([c, a, b], ev) => (bool(scalar(ev(c))) ? (a ? ev(a) : true) : b ? ev(b) : false),
  IFERROR: ([a, b], ev) => { try { return scalar(ev(a)) } catch (e) { if (e instanceof FormulaError) return b ? ev(b) : ''; throw e } },
  AND: (args, ev) => flat(args.map(ev)).filter((v) => v !== '').every(bool),
  OR: (args, ev) => flat(args.map(ev)).filter((v) => v !== '').some(bool),
  NOT: ([a], ev) => !bool(scalar(ev(a))),
  ROUND: ([a, d], ev) => { const p = digits(d, ev); return Math.round(num(scalar(ev(a))) * p) / p },
  ROUNDUP: ([a, d], ev) => { const p = digits(d, ev), x = num(scalar(ev(a))); return Math.sign(x) * Math.ceil(Math.abs(x) * p) / p },
  ROUNDDOWN: ([a, d], ev) => { const p = digits(d, ev), x = num(scalar(ev(a))); return Math.sign(x) * Math.floor(Math.abs(x) * p) / p },
  ABS: ([a], ev) => Math.abs(num(scalar(ev(a)))),
  CONCAT: (args, ev) => flat(args.map(ev)).map(str).join(''),
  CONCATENATE: (args, ev) => flat(args.map(ev)).map(str).join(''),
  LEN: ([a], ev) => str(scalar(ev(a))).length,
  UPPER: ([a], ev) => str(scalar(ev(a))).toUpperCase(),
  LOWER: ([a], ev) => str(scalar(ev(a))).toLowerCase(),
  TRIM: ([a], ev) => str(scalar(ev(a))).trim().replace(/\s+/g, ' '),
}

// ---------- evaluator ----------
/**
 * Hitung semua sel rumus di tabel. `rows[r][c]`: baris tabel tanpa header (baris sheet = r + 2), kolom = index
 * tampil (A = 0). Hasil: tabel yang sel rumusnya sudah diganti hasilnya + rumus asli per "r:c" (untuk diedit admin).
 */
export function evaluateTable(rows: Cell[][]): { values: Cell[][]; formulas: Record<string, string> } {
  const formulas: Record<string, string> = {}
  rows.forEach((r, ri) => r.forEach((v, ci) => { if (typeof v === 'string' && v.startsWith('=') && v.length > 1) formulas[`${ri}:${ci}`] = v }))
  if (!Object.keys(formulas).length) return { values: rows, formulas }
  const width = Math.max(0, ...rows.map((r) => r.length))
  const cache = new Map<string, Scalar | FormulaError>()
  const visiting = new Set<string>()

  const cellAt = (ri: number, ci: number): Scalar => {
    if (ri < 0 || ci < 0) throw new FormulaError('#REF!')
    if (ri >= rows.length || ci >= width) return ''
    const key = `${ri}:${ci}`
    if (!formulas[key]) { const v = rows[ri]?.[ci]; return v === undefined ? '' : v }
    if (cache.has(key)) { const c = cache.get(key)!; if (c instanceof FormulaError) throw c; return c }
    if (visiting.has(key)) throw new FormulaError('#REF!') // rumus melingkar
    visiting.add(key)
    try {
      const v = scalar(evalNode(parse(tokenize(formulas[key].slice(1)))))
      cache.set(key, v)
      return v
    } catch (e) {
      const err = e instanceof FormulaError ? e : new FormulaError('#ERROR!')
      cache.set(key, err)
      throw err
    } finally {
      visiting.delete(key)
    }
  }
  const refPos = (ref: string) => { const m = ref.match(REF)!; return { ci: colIndex(m[1]), ri: Number(m[2]) - 2 } }
  const rangeVals = (a: string, b: string): Scalar[] => {
    const whole = (x: string) => !/\d/.test(x)
    const ca = colIndex(a.match(COLREF)![1]), cb = colIndex(b.match(COLREF)![1])
    // Baris 1 = header (bukan data): rentang yang mencakup baris 1 dihitung mulai baris data pertama
    const ra = whole(a) ? 0 : Math.max(0, Number(a.match(REF)![2]) - 2)
    const rb = whole(b) ? rows.length - 1 : Math.max(0, Number(b.match(REF)![2]) - 2)
    const out: Scalar[] = []
    for (let r = Math.min(ra, rb); r <= Math.max(ra, rb); r++) for (let c = Math.min(ca, cb); c <= Math.max(ca, cb); c++) out.push(cellAt(r, c))
    return out
  }
  const compare = (op: string, l: Scalar, r: Scalar): boolean => {
    const ln = typeof l === 'boolean' ? null : toNumber(l), rn = typeof r === 'boolean' ? null : toNumber(r)
    const both = ln !== null && rn !== null
    const a: number | string = both ? ln : str(l).toLowerCase(), b: number | string = both ? rn : str(r).toLowerCase()
    return op === '=' ? a === b : op === '<>' ? a !== b : op === '<' ? a < b : op === '>' ? a > b : op === '<=' ? a <= b : a >= b
  }
  const evalNode = (n: Node): Value => {
    switch (n.k) {
      case 'num': case 'str': case 'bool': return n.v
      case 'ref': { const { ri, ci } = refPos(n.v); if (ri < 0) throw new FormulaError('#REF!'); return cellAt(ri, ci) }
      case 'range': return rangeVals(n.a, n.b)
      case 'neg': return -num(scalar(evalNode(n.e)))
      case 'pct': return num(scalar(evalNode(n.e))) / 100
      case 'call': {
        const fn = FUNCTIONS[n.name]
        if (!fn) throw new FormulaError('#NAME?')
        return fn(n.args, evalNode)
      }
      case 'bin': {
        const l = scalar(evalNode(n.l)), r = scalar(evalNode(n.r))
        switch (n.op) {
          case '+': return num(l) + num(r)
          case '-': return num(l) - num(r)
          case '*': return num(l) * num(r)
          case '/': { const d = num(r); if (d === 0) throw new FormulaError('#DIV/0!'); return num(l) / d }
          case '^': return num(l) ** num(r)
          case '&': return str(l) + str(r)
          default: return compare(n.op, l, r)
        }
      }
    }
  }

  const values = rows.map((r, ri) => r.map((v, ci): Cell => {
    if (!formulas[`${ri}:${ci}`]) return v
    try {
      const out = cellAt(ri, ci)
      if (typeof out === 'number') return Number.isFinite(out) ? Math.round(out * 1e10) / 1e10 : '#NUM!'
      return str(out)
    } catch (e) {
      return e instanceof FormulaError ? e.code : '#ERROR!'
    }
  }))
  return { values, formulas }
}
