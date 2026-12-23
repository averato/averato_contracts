// AveriToken on a development node: the investment token
// (docs/AVERATO_LEDGER_SPEC.md §7b, v0.8). After every step the supply
// equals what was issued minus what was retired.
import test from 'node:test'
import assert from 'node:assert/strict'
import { acc, deploy, read, source, COMPILER_URL } from './common.js'

const { admin, registrar, alice: investor, outsider } = acc
const issuer = acc.minter                 // the Ledger's AVERi issuer
const bookKeeper = acc.bob                // VClaw, keeper of the books of partners
const company = acc.pool                  // project A's own company (ДПК)
const as = (a) => ({ onAccount: a })
const AVERi = (x) => BigInt(Math.round(x * 1e6))      // µAVERi = kWh

async function setup() {
  const t = await deploy('AveriToken', [admin.address, issuer.address, registrar.address, bookKeeper.address])
  await t.set_project('solar-park-a', company.address, true, as(admin))
  await t.set_project('wind-b', outsider.address, true, as(admin))
  await t.allow(investor.address, as(registrar))
  const balanced = async () => {
    const [issued, retired] = await read(t.totals())
    assert.equal(await read(t.total_supply()), issued - retired, 'supply == issued - retired')
  }
  return { t, balanced }
}

test('AVERi: its own token; nothing moves it between holders, nothing links it to AVER', async () => {
  const { t } = await setup()
  assert.deepEqual(await read(t.meta_info()), { name: 'AVERi', symbol: 'AVERi', decimals: 6n })
  const r = await fetch(`${COMPILER_URL}/aci`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
                                                body: JSON.stringify({ code: source('AveriToken'), options: {} }) })
  const c = (await r.json()).find((e) => e.contract?.name === 'AveriToken').contract
  const names = c.functions.map((f) => f.name)
  for (const forbidden of ['transfer', 'approve', 'transfer_from', 'mint_energy', 'settle', 'settle_burn', 'swap', 'convert', 'redeem'])
    assert.ok(!names.includes(forbidden), `no ${forbidden}`)
  assert.ok(c.functions.every((f) => !f.payable) && c.payable === false, 'takes no coins')
})

test('Issued only by the issuer, for euros paid to an active project, to a verified investor', async () => {
  const { t, balanced } = await setup()
  await assert.rejects(t.issue(investor.address, 'solar-park-a', AVERi(0.01), 'pay-1', as(admin)), /FORBIDDEN/)
  await assert.rejects(t.issue(outsider.address, 'solar-park-a', AVERi(0.01), 'pay-1', as(issuer)), /INVESTOR_NOT_ALLOWED/)
  await assert.rejects(t.issue(investor.address, 'no-such', AVERi(0.01), 'pay-1', as(issuer)), /UNKNOWN_PROJECT/)
  // €1 500 at €0.15 per kWh = 10 000 kWh = 0.01 AVERi.
  const r = await t.issue(investor.address, 'solar-park-a', AVERi(0.01), 'pay-1', as(issuer))
  assert.equal(r.decodedEvents[0].name, 'Issued')
  assert.equal(r.decodedEvents[0].args.at(-1), 'solar-park-a|pay-1')
  assert.equal(await read(t.balance(investor.address, 'solar-park-a')), AVERi(0.01))
  assert.equal(await read(t.outstanding('solar-park-a')), AVERi(0.01))
  await t.set_project('solar-park-a', company.address, false, as(admin))
  await assert.rejects(t.issue(investor.address, 'solar-park-a', 1n, 'pay-2', as(issuer)), /PROJECT_INACTIVE/)
  await balanced()
})

test('Destroyed when the shares are entered in the book, by the book keeper only', async () => {
  const { t, balanced } = await setup()
  await t.issue(investor.address, 'solar-park-a', AVERi(0.02), 'pay-1', as(issuer))
  await assert.rejects(t.retire(investor.address, 'solar-park-a', AVERi(0.01), 'shares', 'book-1', as(issuer)), /FORBIDDEN/)
  await assert.rejects(t.retire(investor.address, 'solar-park-a', AVERi(0.01), 'gift', 'book-1', as(bookKeeper)), /BAD_REASON/)
  const r = await t.retire(investor.address, 'solar-park-a', AVERi(0.015), 'shares', 'book-1', as(bookKeeper))
  assert.equal(r.decodedEvents[0].args.at(-1), 'shares|solar-park-a|book-1')
  await t.retire(investor.address, 'solar-park-a', AVERi(0.005), 'refund', 'refund-1', as(bookKeeper))
  assert.equal(await read(t.balance(investor.address, 'solar-park-a')), 0n)
  assert.equal(await read(t.total_supply()), 0n)
  assert.deepEqual(await read(t.totals()), [AVERi(0.02), AVERi(0.02)])
  await balanced()
})

test('Earmarked: AVERi bought for one project never pays for another', async () => {
  const { t, balanced } = await setup()
  await t.issue(investor.address, 'solar-park-a', AVERi(0.01), 'pay-1', as(issuer))
  await assert.rejects(t.retire(investor.address, 'wind-b', AVERi(0.01), 'shares', 'book-x', as(bookKeeper)), /INSUFFICIENT_BALANCE/)
  assert.equal(await read(t.balance(investor.address, 'wind-b')), 0n)
  await balanced()
})

test('Pause stops issuing, not retiring; only the admin pauses and changes roles', async () => {
  const { t, balanced } = await setup()
  await t.issue(investor.address, 'solar-park-a', AVERi(0.01), 'pay-1', as(issuer))
  await assert.rejects(t.pause(as(issuer)), /FORBIDDEN/)
  await t.pause(as(admin))
  await assert.rejects(t.issue(investor.address, 'solar-park-a', 1n, 'pay-2', as(issuer)), /PAUSED/)
  await t.retire(investor.address, 'solar-park-a', AVERi(0.01), 'shares', 'book-1', as(bookKeeper))
  await t.unpause(as(admin))
  await assert.rejects(t.set_role('issuer', outsider.address, as(registrar)), /FORBIDDEN/)
  await t.set_role('issuer', outsider.address, as(admin))
  await assert.rejects(t.issue(investor.address, 'solar-park-a', 1n, 'pay-3', as(issuer)), /FORBIDDEN/)   // the old issuer
  await t.issue(investor.address, 'solar-park-a', 1n, 'pay-3', as(outsider))
  await balanced()
})
