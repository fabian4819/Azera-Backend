/** Cek satu-jalan: `npx tsx src/modules/campaigns/briefBlocks.test.ts` */
import assert from 'node:assert'
import { publicBriefText, stripPicMgFee } from './briefBlocks'

const brief = '*Nano Torabika | AZERA* ✨\n\n*Benefit:*\n💰 Fee Rp85.000\n- Produk\n\n_fee pic 5k, mg 5k_\n\n*Syarat:*\n- Minfol 1000\n\n*Daftar:*\nhttps://azerakol.id/apply/2256b8'
assert.equal(publicBriefText(brief), '*Nano Torabika | AZERA* ✨\n\n*Syarat:*\n- Minfol 1000\n\n*Daftar:*\nhttps://azerakol.id/apply/2256b8')
assert.equal(publicBriefText('_mg 5k_\n\n*Syarat:*\n- a'), '*Syarat:*\n- a')
assert.equal(publicBriefText(undefined), '')
assert.equal(stripPicMgFee(brief), '*Nano Torabika | AZERA* ✨\n\n*Benefit:*\n💰 Fee Rp85.000\n- Produk\n\n*Syarat:*\n- Minfol 1000\n\n*Daftar:*\nhttps://azerakol.id/apply/2256b8')
const manual = '*X | AZERA*\n\n*Fee:*\n💰 No-minimum folls: 50k _(fee pic 5k, mg 5k)_\n💰 Micro: 350-700k.  _(fee pic 30k, mg 30k)_\n\n*SOW:*\n- 1x RTP'
assert.equal(stripPicMgFee(manual), '*X | AZERA*\n\n*Fee:*\n💰 No-minimum folls: 50k\n💰 Micro: 350-700k.\n\n*SOW:*\n- 1x RTP')
assert.equal(publicBriefText(manual), '*X | AZERA*\n\n*SOW:*\n- 1x RTP')
assert.equal(stripPicMgFee('*Benefit:*\n💰 Fee Rp50.000\n_fee pic 5k, mg 5k_\n\n- a'), '*Benefit:*\n💰 Fee Rp50.000\n\n- a')
console.log('ok')
