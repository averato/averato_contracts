// AverToken on a development node: the rules of docs/AVERATO_LEDGER_SPEC.md
// §2 (R2-R4) and §5.2. Here the minter role is a plain test account; in
// production it is the EnergyMint contract (energy_mint.test.js).
import test from 'node:test'
import assert from 'node:assert/strict'
import { acc, aver, read, source, COMPILER_URL } from './common.js'

const { admin, minter, registrar, pool, alice, bob, outsider } = acc
const as = (a) => ({ onAccount: a })

// A token whose `pool' account (here just a funded holder) has `n' µAVER.
async function funded(n) {
  const t = await aver()
  await t.allow(pool.address, as(registrar))
  await t.mint_energy(pool.address, n, 'energy|1', as(minter))
  return t
}

test('AVER: meta, roles, an empty supply', async () => {
  const t = await aver()
  assert.deepEqual(await read(t.meta_info()), { name: 'AVER', symbol: 'AVER', decimals: 6n })
  assert.equal(await read(t.total_supply()), 0n)
  assert.deepEqual(await read(t.roles()), [admin.address, minter.address, registrar.address])
})

test('R2: nothing to spend others\' AVER, no bridge, nothing payable', async () => {
  // The contract's interface as Averato's own compiler reads it.
  const r = await fetch(`${COMPILER_URL}/aci`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
                                                body: JSON.stringify({ code: source('AverToken'), options: {} }) })
  const contract = (await r.json()).find((e) => e.contract?.name === 'AverToken').contract
  const names = contract.functions.map((f) => f.name)
  for (const forbidden of ['approve', 'allowance', 'transfer_from', 'transfer_allowance', 'bridge', 'swap', 'redeem'])
    assert.ok(!names.includes(forbidden), `no ${forbidden}`)
  assert.ok(contract.functions.every((f) => !f.payable), 'no payable entrypoint')
  assert.equal(contract.payable, false, 'the contract takes no coins')
})

test('R4: only the minter creates AVER, and only for an allowlisted producer', async () => {
  const t = await aver()
  await assert.rejects(t.mint_energy(alice.address, 1000n, 'e1', as(minter)), /RECIPIENT_NOT_ALLOWED/)
  await t.allow(alice.address, as(registrar))
  await assert.rejects(t.mint_energy(alice.address, 1000n, 'e1', as(alice)), /FORBIDDEN/)
  await assert.rejects(t.mint_energy(alice.address, 1000n, 'e1', as(admin)), /FORBIDDEN/)
  await assert.rejects(t.mint_energy(alice.address, 0n, 'e1', as(minter)), /AMOUNT_NOT_POSITIVE/)
  const r = await t.mint_energy(alice.address, 1_000_000n, 'energy|42', as(minter))
  assert.deepEqual(r.decodedEvents.map((e) => e.name), ['Mint'])
  assert.equal(r.decodedEvents[0].args.at(-1), 'energy|42')
  assert.equal(await read(t.balance(alice.address)), 1_000_000n)
  assert.equal(await read(t.total_supply()), 1_000_000n)
})

test('Nobody burns AVER at will: only settlement through the minter, signed by the holder', async () => {
  const r = await fetch(`${COMPILER_URL}/aci`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
                                                body: JSON.stringify({ code: source('AverToken'), options: {} }) })
  const names = (await r.json()).find((e) => e.contract?.name === 'AverToken').contract.functions.map((f) => f.name)
  assert.ok(!names.includes('burn') && !names.includes('mint'), 'no burn or free mint entrypoint')
  const t = await funded(500n)
  await assert.rejects(t.settle_burn(pool.address, 10n, 'x', as(pool)), /FORBIDDEN/)              // not the minter
  await assert.rejects(t.settle_burn(pool.address, 10n, 'x', as(minter)), /NOT_SIGNED_BY_HOLDER/) // the minter alone can't
  assert.equal(await read(t.total_supply()), 500n)
})

test('R3: only allowlisted accounts send or receive', async () => {
  const t = await funded(1_000_000n)
  await assert.rejects(t.allow(alice.address, as(alice)), /FORBIDDEN/)        // only the registrar
  await t.allow(alice.address, as(registrar))
  await t.transfer(alice.address, 300_000n, 'credit-1', as(pool))
  await assert.rejects(t.transfer(outsider.address, 1n, 'x', as(alice)), /RECIPIENT_NOT_ALLOWED/)
  await assert.rejects(t.transfer(alice.address, 1n, 'x', as(outsider)), /SENDER_NOT_ALLOWED/)
  await t.allow(bob.address, as(registrar))
  await t.transfer(bob.address, 100_000n, 'transfer-1', as(alice))
  assert.equal(await read(t.balance(alice.address)), 200_000n)
  assert.equal(await read(t.balance(bob.address)), 100_000n)
  await assert.rejects(t.transfer(bob.address, 200_001n, 'x', as(alice)), /INSUFFICIENT_BALANCE/)
  await assert.rejects(t.transfer(alice.address, 1n, 'x', as(alice)), /SAME_ACCOUNT/)
  // Disallowed: keeps its balance, can neither send nor receive.
  await t.disallow(bob.address, as(registrar))
  assert.equal(await read(t.balance(bob.address)), 100_000n)
  await assert.rejects(t.transfer(alice.address, 1n, 'x', as(bob)), /SENDER_NOT_ALLOWED/)
  await assert.rejects(t.transfer(bob.address, 1n, 'x', as(alice)), /RECIPIENT_NOT_ALLOWED/)
  // The supply never changed by transfers.
  assert.equal(await read(t.total_supply()), 1_000_000n)
})

test('Pause: nothing moves and nothing is created; only the admin pauses', async () => {
  const t = await funded(500n)
  await t.allow(alice.address, as(registrar))
  await t.transfer(alice.address, 100n, 'c', as(pool))
  await assert.rejects(t.pause(as(minter)), /FORBIDDEN/)
  await t.pause(as(admin))
  assert.equal(await read(t.paused()), true)
  await assert.rejects(t.transfer(pool.address, 1n, 'x', as(alice)), /PAUSED/)
  await assert.rejects(t.mint_energy(pool.address, 1n, 'x', as(minter)), /PAUSED/)
  await t.unpause(as(admin))
  await t.transfer(pool.address, 1n, 'back', as(alice))
})

test('Roles: only the admin changes them', async () => {
  const t = await aver()
  await assert.rejects(t.set_role('minter', alice.address, as(minter)), /FORBIDDEN/)
  await assert.rejects(t.set_role('owner', alice.address, as(admin)), /UNKNOWN_ROLE/)
  await t.set_role('minter', bob.address, as(admin))
  await t.allow(pool.address, as(registrar))
  await assert.rejects(t.mint_energy(pool.address, 1n, 'x', as(minter)), /FORBIDDEN/)  // the old minter
  await t.mint_energy(pool.address, 1n, 'x', as(bob))
})

test('Agents: the owner\'s limits stop an agent; nothing moves before limits are set', async () => {
  const t = await funded(1_000n)
  const company = alice, agent = bob
  for (const a of [company, agent, outsider]) await t.allow(a.address, as(registrar))
  await t.transfer(agent.address, 500n, 'fund', as(pool))
  await assert.rejects(t.link(agent.address, company.address, as(alice)), /FORBIDDEN/)   // only the registrar links
  await t.link(agent.address, company.address, as(registrar))
  await assert.rejects(t.transfer(outsider.address, 1n, 'x', as(agent)), /OVER_LIMIT_PER_TRANSFER/)  // no limits yet
  await assert.rejects(t.set_limits(agent.address, 50n, 100n, 300n, as(agent)), /FORBIDDEN/)        // the agent can't
  await assert.rejects(t.set_limits(agent.address, 50n, 40n, 300n, as(company)), /BAD_LIMITS/)
  await t.set_limits(agent.address, 50n, 100n, 300n, as(company))
  await t.transfer(outsider.address, 50n, 'a1', as(agent))
  await assert.rejects(t.transfer(outsider.address, 51n, 'x', as(agent)), /OVER_LIMIT_PER_TRANSFER/)
  await t.transfer(outsider.address, 50n, 'a2', as(agent))
  await assert.rejects(t.transfer(outsider.address, 1n, 'x', as(agent)), /OVER_LIMIT_PER_DAY/)
  const s = await read(t.spent_of(agent.address))
  assert.equal(s.day_amount, 100n)
  // Above its limits the agent stops; its company pays (a person's approval).
  await t.transfer(company.address, 0n + 1n, 'x', as(pool))
  await t.transfer(outsider.address, 1n, 'by-the-company', as(company))
})

test('A replacement AverToken imports balances, allowed flags, limits and spending once, then seals on its first use', async () => {
  const { deploy } = await import('./common.js')
  const as = (a) => ({ onAccount: a })
  const t = await deploy('AverToken', [admin.address, minter.address, registrar.address])
  await assert.rejects(t.import_account(alice.address, 5n, true, as(registrar)), /FORBIDDEN/)
  await t.import_account(alice.address, 7_000_000n, true, as(admin))
  await t.import_account(bob.address, 0n, false, as(admin))
  await assert.rejects(t.import_account(alice.address, 1n, true, as(admin)), /ALREADY_IMPORTED/)
  await t.import_limits(bob.address, alice.address, 1n, 2n, 3n, as(admin))
  await t.import_spent(bob.address, 1n, 1n, 0n, 1n, as(admin))
  assert.equal(await read(t.total_supply()), 7_000_000n)
  assert.equal(await read(t.balance(alice.address)), 7_000_000n)
  assert.equal(await read(t.allowed(bob.address)), false)
  assert.equal((await read(t.limits_of(bob.address))).owner, alice.address)
  await t.allow(pool.address, as(registrar))
  await t.transfer(pool.address, 1n, 'first use', as(alice))
  assert.equal(await read(t.sealed()), true)
  await assert.rejects(t.import_account(outsider.address, 1n, true, as(admin)), /SEALED/)
})
