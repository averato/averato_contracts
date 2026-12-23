// FirmAuth (owner, 20 Dec 2026): a company's account signed by `threshold' of its members' own wallets; a lost member
// replaced by the others; only the account itself changes its keys.
import test from 'node:test'
import assert from 'node:assert/strict'
import { AccountGeneralized, MemoryAccount, buildAuthTxHash, MIN_GAS_PRICE, Contract } from '@aeternity/aepp-sdk'
import { Wallet, getBytes } from 'ethers'
import { acc, sdk, node, source, aver, read } from './common.js'

const FEE = 10n ** 16n
const auth = source('FirmAuth')

async function firm(wallets, threshold) {
  const base = MemoryAccount.generate()
  await sdk.spend(10n ** 21n, base.address, { onAccount: acc.admin })
  sdk.addAccount(base)
  const { gaContractId } = await sdk.createGeneralizedAccount('authorize', [wallets.map((w) => getBytes(w.address)), threshold], { onAccount: base, sourceCode: auth })
  sdk.removeAccount(base.address)
  const authC = await Contract.initialize({ ...sdk.getContext(), sourceCode: auth, address: gaContractId })
  const t = await aver()
  for (const a of [acc.pool.address, base.address, acc.bob.address]) await t.allow(a, { onAccount: acc.registrar })
  await t.mint_energy(acc.pool.address, 1000n, 'energy|1', { onAccount: acc.minter })
  await t.transfer(base.address, 500n, 'fund', { onAccount: acc.pool })
  return { ga: new AccountGeneralized(base.address), authC, t, address: base.address }
}
async function own(c, signers, call) {
  const n = await read(c.authC.next_nonce())
  try {
    await call({ onAccount: c.ga, authData: async (tx) => {
      const h = await buildAuthTxHash(tx, { fee: FEE, gasPrice: MIN_GAS_PRICE, onNode: node })
      const text = await read(c.authC.message_for(h))
      return { sourceCode: auth, args: [n, await Promise.all(signers.map(async (w) => getBytes(await w.signMessage(text))))], fee: FEE, gasPrice: MIN_GAS_PRICE }
    } })
  } catch { /* read the outcome from the chain */ }
}
async function pays(c, signers) {
  const before = await read(c.t.balance(acc.bob.address))
  await own(c, signers, (o) => c.t.transfer(acc.bob.address, 10n, 'p', o))
  return (await read(c.t.balance(acc.bob.address))) === before + 10n
}

test('2 of 3 members: one signature is not enough, the same member twice is not two, two members pay', async () => {
  const [a, b, d] = [Wallet.createRandom(), Wallet.createRandom(), Wallet.createRandom()]
  const c = await firm([a, b, d], 2n)
  assert.equal(await pays(c, [a]), false)
  assert.equal(await pays(c, [a, a]), false)
  assert.equal(await pays(c, [a, Wallet.createRandom()]), false)
  assert.equal(await pays(c, [a, d]), true)
  assert.equal(await pays(c, [b, a, d]), true)
})

test('A lost phone: the other members replace it; a stranger cannot; 1 of 1 works as a single wallet', async () => {
  const [a, b, lost, nw] = [Wallet.createRandom(), Wallet.createRandom(), Wallet.createRandom(), Wallet.createRandom()]
  const c = await firm([a, b, lost], 2n)
  await assert.rejects(c.authC.set_keys([getBytes(nw.address)], 1n, { onAccount: acc.bob }), /FORBIDDEN/)
  await own(c, [a, b], (o) => c.authC.set_keys([a, b, nw].map((w) => getBytes(w.address)), 2n, o))
  assert.equal(await pays(c, [lost, a]), false, 'the lost phone no longer counts')
  assert.equal(await pays(c, [nw, b]), true)
  const single = await firm([a], 1n)
  assert.equal(await pays(single, [a]), true)
  assert.equal(await pays(single, [b]), false)
})
