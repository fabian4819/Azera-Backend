/** Cek satu-jalan: `npx tsx src/modules/campaigns/clientColumns.test.ts` */
import assert from 'node:assert'
import { sanitizeClientColumns } from './clientColumns'

const out = sanitizeClientColumns([
  { id: 'a.b$c', label: '  Prioritas ', tab: 'tracker' },
  { label: 'prioritas' }, // judul dobel (beda huruf besar) dibuang
  { label: 'Status' }, // judul kolom tetap sheet client dibuang
  { label: '' },
  { id: 'x', label: 'Budget', tab: 'aneh' },
])
assert.strictEqual(out.length, 2)
assert.deepStrictEqual(out[0], { id: 'abc', label: 'Prioritas', tab: 'tracker' }, "id tanpa '.'/'$' (path Mongo)")
assert.deepStrictEqual(out[1], { id: 'x', label: 'Budget', tab: 'listing' }, 'tab tidak dikenal -> listing')
assert.ok(/^[\w-]+$/.test(sanitizeClientColumns([{ id: '...', label: 'Kosong' }])[0].id), 'id kosong setelah dibersihkan -> uuid')
assert.strictEqual(sanitizeClientColumns(Array.from({ length: 30 }, (_, i) => ({ label: `K${i}` }))).length, 20)
assert.deepStrictEqual(sanitizeClientColumns('bukan array'), [])

console.log('ok, clientColumns')
