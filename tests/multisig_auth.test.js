// MultisigAuth: Averato's admin account acts only on 2 of its 3 keys
// (docs/AVERATO_LEDGER_SPEC.md §6.4). Outcomes are read from the chain (see
// company_auth.test.js).
import test from 'node:test'
import assert from 'node:assert/strict'
import { AccountGeneralized, MemoryAccount, buildAuthTxHash, MIN_GAS_PRICE, Contract } from '@aeternity/aepp-sdk'
import { acc, sdk, node, source, aver, read } from './common.js'

const FEE = 10n ** 16n
const auth = source('MultisigAuth')

// An admin account on three fresh keys, made the AverToken's admin.
async function adminAccount() {
  const keys = [MemoryAccount.generate(), MemoryAccount.generate(), MemoryAccount.generate()]
  const base = MemoryAccount.generate()
  await sdk.spend(10n ** 21n, base.address, { onAccount: acc.admin })
  sdk.addAccount(base)
  const { gaContractId } = await sdk.createGeneralizedAccount('authorize', [keys.map((k) => k.address), 2n],
                                                              { onAccount: base, sourceCode: auth })
  sdk.removeAccount(base.address)
  const authC = await Contract.initialize({ ...sdk.getContext(), sourceCode: auth, address: gaContractId })
  const t = await aver()
  await t.set_role('admin', base.address, { onAccount: acc.admin })
  return { ga: new AccountGeneralized(base.address), keys, authC, t }
}

// Pause the token from the admin account, signed by `signers' with nonce n.
async function pause({ ga, t }, signers, n) {
  try {
    await t.pause({
      onAccount: ga,
      authData: async (tx) => {
        const h = await buildAuthTxHash(tx, { fee: FEE, gasPrice: MIN_GAS_PRICE, onNode: node })
        const sigs = await Promise.all(signers.map(async (k) => [k.address, await k.unsafeSign(h)]))
        return { sourceCode: auth, args: [n, sigs], fee: FEE, gasPrice: MIN_GAS_PRICE }
      },
    })
  } catch { /* the outcome is read from the chain */ }
  return read(t.paused())
}

test('2 of 3 keys act; one key, the same key twice, or an outside key do not', async () => {
  const a = await adminAccount()
  const [k1, k2, k3] = a.keys
  assert.equal(await pause(a, [k1], 1n), false, 'one key')
  assert.equal(await pause(a, [k1, k1], 1n), false, 'the same key twice')
  assert.equal(await pause(a, [k1, MemoryAccount.generate()], 1n), false, 'an outside key')
  assert.equal(await read(a.authC.next_nonce()), 1n)
  assert.equal(await pause(a, [k2, k3], 1n), true, 'two keys')
  assert.equal(await read(a.authC.next_nonce()), 2n)
})

test('A signed admin transaction cannot be replayed', async () => {
  const a = await adminAccount()
  const [k1, k2] = a.keys
  assert.equal(await pause(a, [k1, k2], 1n), true)
  await a.t.unpause({ onAccount: a.ga, authData: async (tx) => {
    const h = await buildAuthTxHash(tx, { fee: FEE, gasPrice: MIN_GAS_PRICE, onNode: node })
    return { sourceCode: auth, args: [2n, [[k1.address, await k1.unsafeSign(h)], [k2.address, await k2.unsafeSign(h)]]], fee: FEE, gasPrice: MIN_GAS_PRICE }
  } }).catch(() => {})
  assert.equal(await read(a.t.paused()), false)
  assert.equal(await pause(a, [k1, k2], 1n), false, 'the old nonce')
})
