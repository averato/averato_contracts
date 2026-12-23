// PersonAuth (owner, 20 Dec 2026): a person's account on its own wallet; the key changes only by the account itself or
// by recovery through trusted contacts and a waiting period. Outcomes are read from the chain's state (the SDK cannot
// report a generalized account's call result).
import test from 'node:test'
import assert from 'node:assert/strict'
import { AccountGeneralized, MemoryAccount, buildAuthTxHash, MIN_GAS_PRICE, Contract } from '@aeternity/aepp-sdk'
import { Wallet, getBytes } from 'ethers'
import { acc, sdk, node, source, aver, read } from './common.js'

const FEE = 10n ** 16n
const auth = source('PersonAuth')
const hex = (b) => '0x' + Buffer.from(b).toString('hex')

async function person(wallet, delay) {
  const base = MemoryAccount.generate()
  await sdk.spend(10n ** 21n, base.address, { onAccount: acc.admin })
  sdk.addAccount(base)
  const { gaContractId } = await sdk.createGeneralizedAccount('authorize', [getBytes(wallet.address), delay], { onAccount: base, sourceCode: auth })
  sdk.removeAccount(base.address)
  const authC = await Contract.initialize({ ...sdk.getContext(), sourceCode: auth, address: gaContractId })
  const t = await aver()
  for (const a of [acc.pool.address, base.address, acc.bob.address]) await t.allow(a, { onAccount: acc.registrar })
  await t.mint_energy(acc.pool.address, 1000n, 'energy|1', { onAccount: acc.minter })
  await t.transfer(base.address, 500n, 'fund', { onAccount: acc.pool })
  return { ga: new AccountGeneralized(base.address), authC, t, address: base.address }
}

// A transaction of the account itself, signed by `wallet' (its nonce read from the chain).
async function own(c, wallet, call) {
  const n = await read(c.authC.next_nonce())
  try {
    await call({ onAccount: c.ga, authData: async (tx) => {
      const h = await buildAuthTxHash(tx, { fee: FEE, gasPrice: MIN_GAS_PRICE, onNode: node })
      return { sourceCode: auth, args: [n, getBytes(await wallet.signMessage(await read(c.authC.message_for(h))))], fee: FEE, gasPrice: MIN_GAS_PRICE }
    } })
  } catch { /* read the outcome from the chain */ }
}
async function pays(c, wallet) {
  const before = await read(c.t.balance(acc.bob.address))
  await own(c, wallet, (o) => c.t.transfer(acc.bob.address, 10n, 'p', o))
  return (await read(c.t.balance(acc.bob.address))) === before + 10n
}
const key = async (c) => hex(await read(c.authC.eth_address()))

test('Only the account itself changes its key or its contacts; a stranger is refused (the CompanyAuth flaw)', async () => {
  const w = Wallet.createRandom(), thief = Wallet.createRandom(), w2 = Wallet.createRandom()
  const c = await person(w, 0n)
  assert.equal(await read(c.authC.owner()), c.address)
  await assert.rejects(c.authC.change_key(getBytes(thief.address), { onAccount: acc.bob }), /FORBIDDEN/)
  await assert.rejects(c.authC.set_contacts([getBytes(thief.address)], 1n, { onAccount: acc.bob }), /FORBIDDEN/)
  await assert.rejects(c.authC.cancel_recovery({ onAccount: acc.bob }), /FORBIDDEN/)
  assert.equal(await key(c), w.address.toLowerCase())
  assert.equal(await pays(c, w), true)
  await own(c, w, (o) => c.authC.change_key(getBytes(w2.address), o))       // the account's own, signed by its key
  assert.equal(await key(c), w2.address.toLowerCase())
  assert.equal(await pays(c, w), false, 'the old wallet')
  assert.equal(await pays(c, w2), true, 'the new wallet')
})

test('Recovery: 2 of 3 trusted contacts confirm a new wallet; the old phone can cancel; after the wait it moves', async () => {
  const lost = Wallet.createRandom(), fresh = Wallet.createRandom()
  const contacts = [Wallet.createRandom(), Wallet.createRandom(), Wallet.createRandom()]
  const c = await person(lost, 0n)
  await assert.rejects(c.authC.start_recovery(getBytes(fresh.address), [], { onAccount: acc.bob }), /NO_CONTACTS/)
  await own(c, lost, (o) => c.authC.set_contacts(contacts.map((x) => getBytes(x.address)), 2n, o))
  assert.equal(await read(c.authC.needed()), 2n)
  const text = await read(c.authC.recovery_message(getBytes(fresh.address)))
  assert.match(text, new RegExp(`^Averato recovery\\nAccount: ${c.address}\\nNew wallet: ${fresh.address.toLowerCase()}\\nRecovery: 1\\nNetwork: aver$`))
  const conf = async (ws) => Promise.all(ws.map(async (x) => getBytes(await x.signMessage(text))))
  const outsider = Wallet.createRandom()
  await assert.rejects(c.authC.start_recovery(getBytes(fresh.address), await conf([contacts[0], outsider]), { onAccount: acc.bob }), /NOT_ENOUGH_CONFIRMATIONS/)
  await assert.rejects(c.authC.start_recovery(getBytes(fresh.address), await conf([contacts[0], contacts[0]]), { onAccount: acc.bob }), /NOT_ENOUGH_CONFIRMATIONS/)
  // started by anyone; the old phone cancels it
  await c.authC.start_recovery(getBytes(fresh.address), await conf([contacts[0], contacts[2]]), { onAccount: acc.bob })
  assert.notEqual(await read(c.authC.pending()), undefined)
  await own(c, lost, (o) => c.authC.cancel_recovery(o))
  assert.equal(await read(c.authC.pending()), undefined)
  // started again and finished (no wait on this account): the new wallet pays, the lost one cannot
  await c.authC.start_recovery(getBytes(fresh.address), await conf([contacts[1], contacts[2]]), { onAccount: acc.bob })
  await c.authC.finish_recovery({ onAccount: acc.bob })
  assert.equal(await key(c), fresh.address.toLowerCase())
  assert.equal(await pays(c, lost), false)
  assert.equal(await pays(c, fresh), true)
  // the old confirmations name recovery 1: they cannot start another
  await assert.rejects(c.authC.start_recovery(getBytes(lost.address), await conf([contacts[1], contacts[2]]), { onAccount: acc.bob }), /NOT_ENOUGH_CONFIRMATIONS/)
})

test('The waiting period: a recovery cannot finish early', async () => {
  const w = Wallet.createRandom(), fresh = Wallet.createRandom(), contacts = [Wallet.createRandom(), Wallet.createRandom()]
  const c = await person(w, 3n * 24n * 3600n * 1000n)
  await own(c, w, (o) => c.authC.set_contacts(contacts.map((x) => getBytes(x.address)), 2n, o))
  const text = await read(c.authC.recovery_message(getBytes(fresh.address)))
  await c.authC.start_recovery(getBytes(fresh.address), await Promise.all(contacts.map(async (x) => getBytes(await x.signMessage(text)))), { onAccount: acc.bob })
  await assert.rejects(c.authC.finish_recovery({ onAccount: acc.bob }), /TOO_EARLY/)
  await assert.rejects(c.authC.start_recovery(getBytes(fresh.address), [], { onAccount: acc.bob }), /RECOVERY_UNDER_WAY/)
  assert.equal(await key(c), w.address.toLowerCase())
  assert.equal(await pays(c, w), true, 'the current key still works during the wait')
})
