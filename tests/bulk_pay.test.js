// BulkPay (P-3, bulk payments and payroll): a payer prepares a batch, then sends exactly its total with
// AverToken.transfer_call; every payee is paid in that transaction, all or none. Two signatures for N payees.
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryAccount, encode, decode, Encoding } from '@aeternity/aepp-sdk'
import { acc, deploy, read } from './common.js'

const { admin, registrar, pool: firm, alice, bob, outsider } = acc
const as = (a) => ({ onAccount: a })
const acct = (c) => encode(decode(c.$options.address), Encoding.AccountAddress)

test('A payroll: prepared, paid in one transfer of exactly its total, all or none; used once; cancellable before payment', async () => {
  const t = await deploy('AverToken', [admin.address, admin.address, registrar.address])
  const b = await deploy('BulkPay', [t.$options.address, 3n])
  for (const a of [firm.address, alice.address, bob.address, outsider.address, acct(b)]) await t.allow(a, as(registrar))
  await t.mint_energy(firm.address, 100_000_000n, 'test', as(admin))
  const wages = [[alice.address, 30_000_000n], [bob.address, 25_000_000n], [outsider.address, 20_000_000n]]

  await assert.rejects(b.prepare('2026-12', [...wages, [MemoryAccount.generate().address, 1n]], as(firm)), /BAD_SIZE/)
  await assert.rejects(b.prepare('2026-12', [[alice.address, 1n], [alice.address, 2n]], as(firm)), /DUPLICATE_PAYEE/)
  await assert.rejects(b.prepare('2026-12', [[alice.address, 0n]], as(firm)), /BAD_AMOUNT/)
  await assert.rejects(b.prepare('2026-12', [[firm.address, 1n]], as(firm)), /SAME_ACCOUNT/)
  await b.prepare('2026-12', wages, as(firm))
  assert.equal((await read(b.batch(firm.address, '2026-12'))).total, 75_000_000n)
  await assert.rejects(b.prepare('2026-12', wages, as(firm)), /DUPLICATE_BATCH/)

  await assert.rejects(t.transfer_call(b.$options.address, 74_000_000n, '2026-12', as(firm)), /WRONG_AMOUNT/)
  await assert.rejects(t.transfer_call(b.$options.address, 75_000_000n, 'other', as(firm)), /NO_BATCH/)
  await t.transfer_call(b.$options.address, 75_000_000n, '2026-12', as(firm))
  assert.equal(await read(b.held()), 75_000_000n)                                   // funded
  await b.pay(firm.address, '2026-12', as(outsider))                                 // anyone pays it out
  assert.equal(await read(t.balance(alice.address)), 30_000_000n)
  assert.equal(await read(t.balance(bob.address)), 25_000_000n)
  assert.equal(await read(t.balance(outsider.address)), 20_000_000n)
  assert.equal(await read(t.balance(firm.address)), 25_000_000n)
  assert.equal(await read(t.balance(acct(b))), 0n)                                  // nothing held
  await assert.rejects(t.transfer_call(b.$options.address, 1_000_000n, '2026-12', as(firm)), /NOT_PREPARED/)
  await assert.rejects(b.pay(firm.address, '2026-12', as(outsider)), /NOT_FUNDED/)

  // All or none: a payee that may not hold AVER makes the whole payment fail, nobody is paid.
  await t.disallow(bob.address, as(registrar))
  await b.prepare('2027-01', [[alice.address, 1_000_000n], [bob.address, 1_000_000n]], as(firm))
  await t.transfer_call(b.$options.address, 2_000_000n, '2027-01', as(firm))
  await assert.rejects(b.pay(firm.address, '2027-01', as(outsider)), /RECIPIENT_NOT_ALLOWED/)
  assert.equal(await read(t.balance(alice.address)), 30_000_000n)
  // The payer cancels the funded batch: its total comes back; only the payer may.
  await assert.rejects(b.cancel('2027-01', as(alice)), /NO_BATCH/)
  await b.cancel('2027-01', as(firm))
  assert.equal(await read(t.balance(firm.address)), 25_000_000n)
  assert.equal(await read(b.held()), 0n)
  await assert.rejects(b.pay(firm.address, '2027-01', as(outsider)), /NOT_FUNDED/)
})
