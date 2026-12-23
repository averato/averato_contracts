// AverEscrow with AverToken on a development node: selling AVER back to a
// producer (docs/AVERATO_LEDGER_SPEC.md §7a, decision D18). The seller's AVER
// waits in the contract; it reaches the producer only when the seller
// confirms the euros (or the admin settles a dispute), and returns when the
// producer declines, the deadline passes, or the admin decides. Supply never
// changes.
import test from 'node:test'
import assert from 'node:assert/strict'
import { encode, decode, Encoding } from '@aeternity/aepp-sdk'
import { acc, deploy, read } from './common.js'

const { admin, minter, registrar, alice: seller, bob: producer, outsider } = acc
const as = (a) => ({ onAccount: a })
const HOLD_MS = 2000n
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function setup() {
  const t = await deploy('AverToken', [admin.address, minter.address, registrar.address])
  const e = await deploy('AverEscrow', [t.$options.address, admin.address, HOLD_MS])
  const escrowAccount = encode(decode(e.$options.address), Encoding.AccountAddress)
  await t.set_escrow(e.$options.address, as(admin))
  for (const a of [seller.address, producer.address, escrowAccount]) await t.allow(a, as(registrar))
  await t.mint_energy(seller.address, 1000n, 'energy|1', as(minter))
  const bal = async (a) => read(t.balance(a))
  return { t, e, escrowAccount, bal }
}

test('The seller deposits in one signed transaction; the sale is held, nothing created or lost', async () => {
  const { t, e, escrowAccount, bal } = await setup()
  await t.deposit_escrow(producer.address, 300n, 'order-1', as(seller))
  assert.equal(await bal(seller.address), 700n)
  assert.equal(await bal(escrowAccount), 300n)
  const s = await read(e.sale('order-1'))
  assert.equal(s.state, 'held')
  assert.equal(s.seller, seller.address)
  assert.equal(s.producer, producer.address)
  assert.equal(await read(e.held()), 300n)
  await assert.rejects(t.deposit_escrow(producer.address, 10n, 'order-1', as(seller)), /DUPLICATE_ORDER/)
  await assert.rejects(t.deposit_escrow(outsider.address, 10n, 'order-x', as(seller)), /RECIPIENT_NOT_ALLOWED/)
  await assert.rejects(t.deposit_escrow(producer.address, 5000n, 'order-y', as(seller)), /INSUFFICIENT_BALANCE/)
  // Only the token can register a sale.
  await assert.rejects(e.received(seller.address, outsider.address, 1n, 'order-z', as(outsider)), /FORBIDDEN/)
  assert.equal(await read(t.total_supply()), 1000n)
})

test('Released to the producer only when the seller confirms the euros', async () => {
  const { t, e, bal } = await setup()
  await t.deposit_escrow(producer.address, 300n, 'order-1', as(seller))
  await assert.rejects(e.release('order-1', as(producer)), /FORBIDDEN/)       // the producer cannot take it
  await assert.rejects(e.release('order-1', as(outsider)), /FORBIDDEN/)
  await e.release('order-1', as(seller))
  assert.equal(await bal(producer.address), 300n)
  assert.equal((await read(e.sale('order-1'))).state, 'released')
  assert.equal(await read(e.held()), 0n)
  await assert.rejects(e.release('order-1', as(seller)), /NOT_HELD/)
  await assert.rejects(e.refund('order-1', as(producer)), /NOT_HELD/)
  assert.equal(await read(t.total_supply()), 1000n)
})

test('Back to the seller: the producer declines, or the deadline passes', async () => {
  const { t, e, bal } = await setup()
  await t.deposit_escrow(producer.address, 100n, 'order-1', as(seller))
  await e.refund('order-1', as(producer))                                       // declined
  assert.equal(await bal(seller.address), 1000n)
  await t.deposit_escrow(producer.address, 100n, 'order-2', as(seller))
  await assert.rejects(e.refund('order-2', as(outsider)), /NOT_YET/)
  await sleep(Number(HOLD_MS) + 1500)
  // A development node makes blocks only for transactions, and the contract's
  // clock is the block's: one harmless transaction moves it on.
  await t.allow(outsider.address, as(registrar))
  await e.refund('order-2', as(outsider))                                       // anyone, once the deadline has passed
  assert.equal(await bal(seller.address), 1000n)
  assert.equal((await read(e.sale('order-2'))).state, 'refunded')
})

test('A dispute: only the admin (2 of 3) decides either way', async () => {
  const { t, e, bal } = await setup()
  await t.deposit_escrow(producer.address, 100n, 'order-1', as(seller))
  await t.deposit_escrow(producer.address, 200n, 'order-2', as(seller))
  await e.release('order-1', as(admin))
  await e.refund('order-2', as(admin))
  assert.equal(await bal(producer.address), 100n)
  assert.equal(await bal(seller.address), 900n)
  assert.equal(await read(e.held()), 0n)
})

test('Without an escrow set, nothing can be deposited', async () => {
  const t = await deploy('AverToken', [admin.address, minter.address, registrar.address])
  await t.allow(seller.address, as(registrar))
  await t.allow(producer.address, as(registrar))
  await t.mint_energy(seller.address, 10n, 'e', as(minter))
  await assert.rejects(t.deposit_escrow(producer.address, 1n, 'o', as(seller)), /NO_ESCROW/)
  await assert.rejects(t.set_escrow(t.$options.address, as(seller)), /FORBIDDEN/)
})
