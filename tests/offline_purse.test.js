// OfflinePurse (offline payments, docs/OFFLINE_PAYMENTS.md v0.2): AVER set aside online, notes signed by the owner's
// wallet offline, redeemed once each when the Ledger is back; release after the notice period. Development chain.
import test from 'node:test'
import assert from 'node:assert/strict'
import { encode, decode, Encoding } from '@aeternity/aepp-sdk'
import { Wallet, getBytes } from 'ethers'
import { acc, node, deploy, read } from './common.js'

const { admin, minter, registrar, alice: owner, bob: payee, outsider } = acc
const as = (a) => ({ onAccount: a })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test('An offline purse: notes redeem once each, per device and in any order, never beyond the purse; release after notice', async () => {
  const { networkId } = await node.getStatus()
  const t = await deploy('AverToken', [admin.address, minter.address, registrar.address])
  const p = await deploy('OfflinePurse', [t.$options.address, networkId, 3000n])                 // a 3 s notice for the test
  const pAccount = encode(decode(p.$options.address), Encoding.AccountAddress)
  for (const a of [owner.address, payee.address, pAccount]) await t.allow(a, as(registrar))
  await t.mint_energy(owner.address, 1000n, 'energy|o', as(minter))
  const w = Wallet.createRandom(), other = Wallet.createRandom()
  await assert.rejects(t.transfer_call(p.$options.address, 500n, 'fund', as(owner)), /NO_PURSE/)
  await p.open(getBytes(w.address), as(owner))
  await t.transfer_call(p.$options.address, 500n, 'fund', as(owner))
  assert.equal((await read(p.purse(owner.address))).balance, 500n)

  const note = async (device, seq, amount, wallet = w, issued = 1765900000000n) => {
    const text = await read(p.note_text(owner.address, device, seq, payee.address, amount, issued))
    return { args: [owner.address, device, seq, payee.address, amount, issued], sig: getBytes(await wallet.signMessage(text)), text }
  }
  const redeem = (n, args = n.args) => p.redeem(...args, n.sig, as(outsider))           // anyone may submit a note
  const n1 = await note('phone-a', 1n, 200n)
  assert.match(n1.text, /^AVER offline\|ak_.+\|phone-a\|1\|ak_.+\|200\|1765900000000\|/)
  await redeem(n1)
  assert.equal(await read(t.balance(payee.address)), 200n)
  assert.equal((await read(p.purse(owner.address))).balance, 300n)
  await assert.rejects(redeem(n1), /ALREADY_REDEEMED/)
  await assert.rejects(redeem(await note('phone-a', 2n, 50n, other)), /BAD_SIGNATURE/)                          // not the owner's wallet
  const n2 = await note('phone-a', 2n, 50n)
  await assert.rejects(redeem(n2, [owner.address, 'phone-a', 2n, payee.address, 90n, 1765900000000n]), /BAD_SIGNATURE/)   // amount altered
  await assert.rejects(redeem(await note('phone-a', 3n, 400n)), /PURSE_SHORT/)                                 // beyond the purse
  await redeem(await note('phone-b', 1n, 100n))                    // another device of the same owner: its own seq
  await redeem(await note('phone-a', 4n, 20n))                     // seq 4 before 2: any order
  await redeem(n2)
  assert.equal((await read(p.purse(owner.address))).balance, 130n)
  assert.equal(await read(t.balance(payee.address)), 370n)
  assert.equal(await read(p.is_redeemed(owner.address, 'phone-b', 1n)), true)

  // release: requested, not before the notice, then back to the owner
  await p.release_request(100n, as(owner))
  await assert.rejects(p.release(as(owner)), /NOT_YET/)
  for (let i = 0; ; i++) {
    try { await p.release(as(owner)); break } catch (e) {
      if (!/NOT_YET/.test(e.message) || i > 30) throw e
      await sleep(1000); await t.allow(payee.address, as(registrar))                         // a block, so time moves
    }
  }
  assert.equal(await read(t.balance(owner.address)), 600n)          // 1000 - 500 set aside + 100 released
  assert.equal((await read(p.purse(owner.address))).balance, 30n)
  assert.equal(await read(p.held()), 30n)
})
