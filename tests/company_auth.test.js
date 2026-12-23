// CompanyAuth: a company's account controlled by its own Ethereum wallet
// (docs/AVERATO_LEDGER_SPEC.md §6.2, R7). The wallet signs with ethers'
// signMessage, which is MetaMask's personal_sign. Outcomes are read from the
// chain: the SDK cannot report the result of a generalized account's
// contract call ("callInfo is not available"), so every check is on state.
import test from 'node:test'
import assert from 'node:assert/strict'
import { AccountGeneralized, MemoryAccount, buildAuthTxHash, MIN_GAS_PRICE, Contract } from '@aeternity/aepp-sdk'
import { Wallet, getBytes } from 'ethers'
import { acc, sdk, node, source, aver, read } from './common.js'

const FEE = 10n ** 16n
const auth = source('CompanyAuth')

// A company account on `wallet', funded with 500 µAVER.
async function company(wallet) {
  const base = MemoryAccount.generate()
  await sdk.spend(10n ** 21n, base.address, { onAccount: acc.admin })
  sdk.addAccount(base)
  const { gaContractId } = await sdk.createGeneralizedAccount('authorize', [getBytes(wallet.address), acc.admin.address],
                                                              { onAccount: base, sourceCode: auth })
  sdk.removeAccount(base.address)        // the base key is no longer used (the Ledger destroys it, §6.1)
  const authC = await Contract.initialize({ ...sdk.getContext(), sourceCode: auth, address: gaContractId })
  const t = await aver()
  for (const a of [acc.pool.address, base.address, acc.bob.address]) await t.allow(a, { onAccount: acc.registrar })
  await t.mint_energy(acc.pool.address, 1000n, 'energy|1', { onAccount: acc.minter })
  await t.transfer(base.address, 500n, 'fund', { onAccount: acc.pool })
  return { ga: new AccountGeneralized(base.address), authC, t }
}

// Send 10 µAVER from the company to Bob, signed by `signer' with nonce `n'
// over `text' (default: the message the contract asks for). True when the
// chain took it.
async function send({ ga, authC, t }, signer, n, text) {
  const before = await read(t.balance(acc.bob.address))
  try {
    await t.transfer(acc.bob.address, 10n, `ref-${n}`, {
      onAccount: ga,
      authData: async (tx) => {
        const h = await buildAuthTxHash(tx, { fee: FEE, gasPrice: MIN_GAS_PRICE, onNode: node })
        const msg = text ? text(h) : await read(authC.message_for(h))
        return { sourceCode: auth, args: [n, getBytes(await signer.signMessage(msg))], fee: FEE, gasPrice: MIN_GAS_PRICE }
      },
    })
  } catch { /* see above: the outcome is read from the chain */ }
  return (await read(t.balance(acc.bob.address))) === before + 10n
}

test('R7: the company\'s own wallet moves its AVER, signing as MetaMask does', async () => {
  const wallet = Wallet.createRandom()
  const c = await company(wallet)
  assert.equal(await send(c, wallet, 1n), true)
  assert.equal(await read(c.authC.next_nonce()), 2n)
  assert.equal(await send(c, wallet, 2n), true)
  assert.equal(await read(c.t.balance(c.ga.address)), 480n)
})

test('Another wallet, an old nonce, or a different text are refused', async () => {
  const wallet = Wallet.createRandom()
  const c = await company(wallet)
  assert.equal(await send(c, Wallet.createRandom(), 1n), false, 'another wallet')
  assert.equal(await send(c, wallet, 1n), true)
  assert.equal(await send(c, wallet, 1n), false, 'a replayed nonce')
  assert.equal(await send(c, wallet, 5n), false, 'a nonce out of order')
  const other = (h) => `Averato AVER\nTransaction: ${Buffer.from(h).toString('hex')}\nNetwork: elsewhere`
  assert.equal(await send(c, wallet, 2n, other), false, 'a different text')
  assert.equal(await read(c.t.balance(c.ga.address)), 490n)
})

test('A lost key: the admin multisig recovers the account onto a new wallet', async () => {
  const lost = Wallet.createRandom()
  const fresh = Wallet.createRandom()
  const c = await company(lost)
  await assert.rejects(c.authC.recover(getBytes(fresh.address), { onAccount: acc.bob }), /FORBIDDEN/)
  await c.authC.recover(getBytes(fresh.address), { onAccount: acc.admin })
  assert.equal(await send(c, lost, 1n), false, 'the lost wallet')
  assert.equal(await send(c, fresh, 1n), true, 'the new wallet')
})
