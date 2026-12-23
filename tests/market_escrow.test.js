// MarketEscrow with AverToken on a development node (JOINT_PLAN_ADDITION_MARKETPLACE.md
// §4; the owner's decisions of 1 Dec 2026): no admin; release or refund by 2 of 3
// (buyer, seller, relay) or 2 of 2 (direct); the time lock pays the seller unless
// the buyer disputed; an unresolved dispute goes back to the buyer later. Since
// MARKET_FORMATS_v0.3 a relay is paid in introductions and its fee is 0; a v0.2 fee
// is due whatever the outcome (the seller's bond). Supply never changes.
import test from 'node:test'
import assert from 'node:assert/strict'
import { encode, decode, Encoding } from '@aeternity/aepp-sdk'
import { acc, deploy, read } from './common.js'

const { admin, minter, registrar, alice: buyer, bob: seller, pool: relay, outsider } = acc
const as = (a) => ({ onAccount: a })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// A development node makes blocks only for transactions, and the contract's clock is
// the block's: after waiting, one harmless transaction (allowing an allowed account again) moves it on.
const later = async (x, ms) => { await sleep(ms); await x.t.allow(relay.address, as(registrar)) }
const LOCK = 3000n, DISPUTE = 3000n
const NONE = { None: [] }, some = (a) => ({ Some: [a] })

async function setup() {
  const t = await deploy('AverToken', [admin.address, minter.address, registrar.address])
  const m = await deploy('MarketEscrow', [t.$options.address, DISPUTE, 600000n])
  const mAccount = encode(decode(m.$options.address), Encoding.AccountAddress)
  for (const a of [buyer.address, seller.address, relay.address, mAccount]) await t.allow(a, as(registrar))
  await t.mint_energy(buyer.address, 1000n, 'energy|b', as(minter))
  await t.mint_energy(seller.address, 100n, 'energy|s', as(minter))
  const bal = async (a) => Number(await read(t.balance(a)))
  const pay = (who, amount, ref) => t.transfer_call(m.$options.address, amount, ref, as(who))
  const balances = async () => [await bal(buyer.address), await bal(seller.address), await bal(relay.address), await bal(mAccount)]
  return { t, m, mAccount, bal, pay, balances }
}
const relayed = async (x, ref) => {
  await x.m.open(ref, seller.address, some(relay.address), 100n, 10n, LOCK, as(buyer))
  await x.pay(buyer, 100n, ref)
  assert.equal((await read(x.m.deal(ref))).state, 'opened')         // waits for the seller's bond
  await x.pay(seller, 10n, ref)
  assert.equal((await read(x.m.deal(ref))).state, 'held')
}

// v0.3 (the owner's decision of 12 December 2026): a relay is paid in introductions,
// never money, so a relayed deal arrives with fee 0. Nothing is bonded and nothing is
// paid out of the price — without `bonded = relay == None || fee == 0` at open, such a
// deal would wait for a bond of 0, which AverToken refuses, and never be held.
test('A relay paid in introductions (fee 0): the deal is held on the buyer\'s payment alone, and the relay is paid nothing', async () => {
  const x = await setup()
  await x.m.open('deal-0', seller.address, some(relay.address), 100n, 0n, LOCK, as(buyer))
  await x.pay(buyer, 100n, 'deal-0')
  assert.equal((await read(x.m.deal('deal-0'))).state, 'held')        // no bond is awaited
  await assert.rejects(x.pay(seller, 0n, 'deal-0'), /AMOUNT_NOT_POSITIVE/)
  await x.m.approve('deal-0', 'release', as(buyer))
  await x.m.approve('deal-0', 'release', as(relay))                  // 2 of 3, the relay among them
  assert.equal((await read(x.m.deal('deal-0'))).state, 'released')
  assert.deepEqual(await x.balances(), [900, 200, 0, 0])             // the seller gets the whole price; the relay nothing
  assert.equal(Number(await read(x.t.total_supply())), 1100)
})

test('A relay paid in introductions (fee 0), refunded: the buyer gets the whole price and the relay nothing', async () => {
  const x = await setup()
  await x.m.open('deal-0r', seller.address, some(relay.address), 100n, 0n, LOCK, as(buyer))
  await x.pay(buyer, 100n, 'deal-0r')
  await x.m.approve('deal-0r', 'refund', as(buyer))
  await x.m.approve('deal-0r', 'refund', as(seller))
  assert.equal((await read(x.m.deal('deal-0r'))).state, 'refunded')
  assert.deepEqual(await x.balances(), [1000, 100, 0, 0])
})

test('A sale through a relay: released by 2 of 3; seller and relay paid at once; supply unchanged', async () => {
  const x = await setup()
  await relayed(x, 'deal-1')
  assert.deepEqual(await x.balances(), [900, 90, 0, 110])
  await x.m.approve('deal-1', 'release', as(buyer))
  assert.equal((await read(x.m.deal('deal-1'))).state, 'held')        // one say is not enough
  await x.m.approve('deal-1', 'release', as(seller))
  assert.equal((await read(x.m.deal('deal-1'))).state, 'released')
  // Seller: 90 + 100 (the price less the fee, and its bond back); relay: its fee; the escrow empty.
  assert.deepEqual(await x.balances(), [900, 190, 10, 0])
  assert.equal(Number(await read(x.t.total_supply())), 1100)
  await assert.rejects(x.m.approve('deal-1', 'refund', as(buyer)), /NOT_HELD/)
})

test('A dispute through a relay: refunded by buyer and relay; the relay still gets its fee (the bond)', async () => {
  const x = await setup()
  await relayed(x, 'deal-2')
  await x.m.dispute('deal-2', as(buyer))
  await x.m.approve('deal-2', 'release', as(seller))
  await x.m.approve('deal-2', 'refund', as(buyer))
  await x.m.approve('deal-2', 'refund', as(relay))
  assert.equal((await read(x.m.deal('deal-2'))).state, 'refunded')
  assert.deepEqual(await x.balances(), [1000, 90, 10, 0])               // buyer whole; seller paid the fee from its bond
})

test('A direct sale: the time lock pays the seller when nobody disputes; not before', async () => {
  const x = await setup()
  await x.m.open('deal-3', seller.address, NONE, 50n, 0n, LOCK, as(buyer))
  await x.pay(buyer, 50n, 'deal-3')
  assert.equal((await read(x.m.deal('deal-3'))).state, 'held')        // no bond for a direct sale
  await assert.rejects(x.m.settle('deal-3', as(outsider)), /NOT_YET/)
  await later(x, Number(LOCK) + 1500)
  await x.m.settle('deal-3', as(outsider))                             // anyone, once time has decided
  assert.deepEqual(await x.balances(), [950, 150, 0, 0])
})

test('A direct sale disputed and unresolved: back to the buyer after the dispute time (E6a)', async () => {
  const x = await setup()
  await x.m.open('deal-4', seller.address, NONE, 50n, 0n, LOCK, as(buyer))
  await x.pay(buyer, 50n, 'deal-4')
  await x.m.dispute('deal-4', as(buyer))
  await x.m.approve('deal-4', 'refund', as(buyer))
  await x.m.approve('deal-4', 'release', as(seller))                   // 2 of 2 not reached either way
  await assert.rejects(x.m.settle('deal-4', as(outsider)), /NOT_YET/)
  await later(x, Number(DISPUTE) + 1500)
  await x.m.settle('deal-4', as(outsider))
  assert.equal((await read(x.m.deal('deal-4'))).state, 'refunded')
  assert.deepEqual(await x.balances(), [1000, 100, 0, 0])
})

test('Guards: parties only; the buyer disputes, in time; exact amounts; only the token pays in; cancel returns what arrived', async () => {
  const x = await setup()
  await relayed(x, 'deal-5')
  await assert.rejects(x.m.approve('deal-5', 'release', as(outsider)), /NOT_A_PARTY/)
  await assert.rejects(x.m.dispute('deal-5', as(seller)), /NOT_THE_BUYER/)
  await assert.rejects(x.m.approve('deal-5', 'steal', as(buyer)), /BAD_OUTCOME/)
  await assert.rejects(x.m.on_receive(buyer.address, 100n, 'deal-5', as(buyer)), /FORBIDDEN/)
  await assert.rejects(x.m.open('deal-5', seller.address, NONE, 1n, 0n, LOCK, as(buyer)), /DUPLICATE_DEAL/)
  await assert.rejects(x.m.open('deal-x', seller.address, NONE, 10n, 1n, LOCK, as(buyer)), /FEE_WITHOUT_RELAY/)
  await assert.rejects(x.m.open('deal-y', seller.address, NONE, 10n, 0n, 999999999n, as(buyer)), /BAD_LOCK/)
  await later(x, Number(LOCK) + 1500)
  await assert.rejects(x.m.dispute('deal-5', as(buyer)), /TOO_LATE/)
  // A deal whose bond never came: the buyer cancels it and gets its price back.
  await x.m.open('deal-6', seller.address, some(relay.address), 40n, 4n, LOCK, as(buyer))
  await assert.rejects(x.pay(buyer, 39n, 'deal-6'), /WRONG_AMOUNT/)
  await x.pay(buyer, 40n, 'deal-6')
  await assert.rejects(x.pay(outsider, 4n, 'deal-6'), /SENDER_NOT_ALLOWED|UNEXPECTED_PAYMENT/)
  const before = await x.bal(buyer.address)
  await x.m.cancel('deal-6', as(buyer))
  assert.equal(await x.bal(buyer.address), before + 40)
  assert.equal((await read(x.m.deal('deal-6'))).state, 'cancelled')
})
