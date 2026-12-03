/**
 * Cek satu-jalan: `npx tsx src/lib/formula.test.ts`
 * Rumus ala spreadsheet di tabel platform: kolom A = index 0, baris 2 = baris data pertama.
 */
import assert from 'node:assert'
import { evaluateTable, toNumber } from './formula'

const calc = (rows: (string | number)[][]) => evaluateTable(rows).values

// A: nama, B: views, C: likes, D: comments, E: rumus
const t = calc([
  ['Diana', 18000, 1200, '300', '=(C2+D2)/B2*100'],
  ['Tasya', '9.500', 410, 40, '=ROUND((C3+D3)/B3*100; 1)'],
  ['Naila', '', 0, 0, '=C4/B4'],
  ['Total', '=SUM(B2:B4)', '=SUM(C2:C4)', '=AVERAGE(D2:D3)', '=E2+E3'],
])
assert.equal(t[0][4], 8.3333333333, 'aritmatika + string angka')
assert.equal(t[1][4], 4.7, 'ROUND dengan pemisah ;')
assert.equal(t[2][4], '#DIV/0!', 'bagi nol')
assert.equal(t[3][1], 27500, 'SUM rentang, "9.500" format Indonesia, sel kosong dilewati')
assert.equal(t[3][2], 1610, 'SUM')
assert.equal(t[3][3], 170, 'AVERAGE')
assert.equal(t[3][4], 13.0333333333, 'rumus merujuk sel rumus lain')

const f = calc([
  ['done', 10, '=IF(B2>5, "besar", "kecil")', '=COUNTIF(A2:A4, "done")', '=SUMIF(A2:A4; "done"; B2:B4)'],
  ['revisi', 3, '=IF(B3>5, "besar", "kecil")', '=COUNTIF(B2:B4, ">=3")', '=A2&" - "&A3'],
  ['done', 7, '=IFERROR(1/0, "-")', '=AND(B2>1, B3<5)', '=UPPER(A3)'],
])
assert.equal(f[0][2], 'besar'); assert.equal(f[1][2], 'kecil', 'IF')
assert.equal(f[0][3], 2, 'COUNTIF teks'); assert.equal(f[1][3], 3, 'COUNTIF kriteria angka')
assert.equal(f[0][4], 17, 'SUMIF')
assert.equal(f[1][4], 'done - revisi', 'concat &')
assert.equal(f[2][2], '-', 'IFERROR'); assert.equal(f[2][3], 'TRUE', 'AND'); assert.equal(f[2][4], 'REVISI', 'UPPER')

const e = calc([
  ['=FOO(1)', '=B2', '=1+', '=A1', '=10%*200', '=$B$3*2'],
  ['x', 5, '="a"*2', '=-B3+1', '=2^3', '=SUM(B2:B3)'],
])
assert.equal(e[0][0], '#NAME?', 'fungsi tidak dikenal')
assert.equal(e[0][1], '#REF!', 'merujuk diri sendiri (melingkar)')
assert.equal(e[0][2], '#ERROR!', 'rumus tidak lengkap')
assert.equal(e[0][3], '#REF!', 'baris 1 = header')
assert.equal(e[0][4], 20, 'persen'); assert.equal(e[0][5], 10, 'referensi absolut $B$3')
assert.equal(e[1][2], '#VALUE!', 'teks dikali angka'); assert.equal(e[1][3], -4, 'negasi'); assert.equal(e[1][4], 8, 'pangkat')
assert.equal(e[1][5], '#REF!', 'error di sel yang dirujuk ikut terbawa (B2 melingkar)')

assert.equal(toNumber('Rp 1.250.000'), 1250000); assert.equal(toNumber('1,5jt'), 1500000); assert.equal(toNumber('12,5'), 12.5)
assert.equal(toNumber('abc'), null); assert.equal(toNumber('5%'), 0.05)

const none = [['a', 1]]
assert.equal(evaluateTable(none).values, none, 'tanpa rumus: tabel dikembalikan apa adanya')
console.log('formula.test OK')
