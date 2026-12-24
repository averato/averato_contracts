// EnergyMint with AverToken on a development node: AVER = kWh delivered to
// and used inside the ecosystem (docs/AVERATO_LEDGER_SPEC.md §5.3, v0.6).
// After every step: the supply equals delivered minus settled energy.
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryAccount, Contract, AccountGeneralized, buildAuthTxHash, MIN_GAS_PRICE, encode, decode, Encoding, hash }
  from '@aeternity/aepp-sdk'
import { Wallet, getBytes } from 'ethers'
import { acc, sdk, node, source, deploy, read } from './common.js'

const { admin, registrar, pool: producer, alice, bob, outsider } = acc
const gateway = acc.minter                       // the Ledger's meter gateway, the attester
const as = (a) => ({ onAccount: a })
const kWh = (x) => BigInt(Math.round(x * 1e6))   // µAVER = µkWh
const CYCLE = 24n                                // hours; debt is due by the end of its day here
const H = 240n                                   // an hour in cycle 10

async function setup() {
  const t = await deploy('AverToken', [admin.address, admin.address, registrar.address])
  const e = await deploy('EnergyMint', [t.$options.address, admin.address, [gateway.address], CYCLE])
  await t.set_role('minter', encode(decode(e.$options.address), Encoding.AccountAddress), as(admin))
  const meters = { producer: MemoryAccount.generate(), alice: MemoryAccount.generate(), bob: MemoryAccount.generate() }
  for (const a of [producer, alice, bob, outsider]) await t.allow(a.address, as(registrar))
  await e.set_producer(producer.address, meters.producer.address, 10_000n, 'licence:ref-1', true, as(admin))   // 10 kW
  await e.set_consumer(alice.address, producer.address, meters.alice.address, true, as(admin))
  await e.set_consumer(bob.address, producer.address, meters.bob.address, true, as(admin))
  const reading = async (meter, kind, a, hour, amount) =>
    meter.unsafeSign(hash(await read(e.reading_text(kind, a, hour, amount))))
  const produce = async (hour, amount, meter = meters.producer, by = gateway) =>
    e.report_production(producer.address, hour, amount, await reading(meter, 'production', producer.address, hour, amount), as(by))
  const consume = async (who, hour, amount, meter = meters[who === alice ? 'alice' : 'bob']) =>
    e.report_consumption(who.address, hour, amount, await reading(meter, 'consumption', who.address, hour, amount), as(gateway))
  const balanced = async () => {
    const [minted, settled] = await read(e.totals())
    assert.equal(await read(t.total_supply()), minted - settled, 'supply == delivered - settled')
  }
  return { t, e, meters, reading, produce, consume, balanced }
}
const debt = async (e, a) => (await read(e.consumer(a.address))).debt

test('Energy used inside the ecosystem creates AVER for its producer, and the same debt for its consumer', async () => {
  const { t, e, produce, consume, balanced } = await setup()
  await produce(H, kWh(5))
  await consume(alice, H, kWh(3))
  assert.equal(await read(t.balance(producer.address)), kWh(3))
  assert.equal(await debt(e, alice), kWh(3))
  await balanced()
  // No more than was produced: bob used 4 kWh, only 2 kWh were left.
  await consume(bob, H, kWh(4))
  assert.equal(await read(t.balance(producer.address)), kWh(5))
  assert.equal(await debt(e, bob), kWh(2))
  // Energy produced but not used inside the ecosystem creates nothing.
  await produce(H + 1n, kWh(7))
  assert.equal(await read(t.total_supply()), kWh(5))
  await balanced()
})

test('Nothing else creates AVER: no unreported, unsigned, repeated or impossible energy', async () => {
  const { t, e, meters, reading, produce, consume, balanced } = await setup()
  await assert.rejects(consume(alice, H, kWh(1)), /NO_PRODUCTION_REPORTED/)
  await assert.rejects(produce(H, kWh(1), meters.producer, outsider), /FORBIDDEN/)            // not the gateway
  await assert.rejects(produce(H, kWh(1), meters.alice), /BAD_METER_SIGNATURE/)              // another meter's key
  const sigFor1 = await reading(meters.producer, 'production', producer.address, H, kWh(1))
  await assert.rejects(e.report_production(producer.address, H, kWh(9), sigFor1, as(gateway)), /BAD_METER_SIGNATURE/) // another amount
  await assert.rejects(produce(H, 10_000_001_000n), /OVER_CAPACITY/)                         // > 10 kW for an hour
  await produce(H, kWh(5))
  await assert.rejects(produce(H, kWh(5)), /ALREADY_REPORTED/)
  await consume(alice, H, kWh(1))
  await assert.rejects(consume(alice, H, kWh(1)), /ALREADY_REPORTED/)
  await assert.rejects(e.report_consumption(outsider.address, H, kWh(1),
    await reading(meters.alice, 'consumption', outsider.address, H, kWh(1)), as(gateway)), /UNKNOWN_CONSUMER/)
  await assert.rejects(t.mint_energy(producer.address, kWh(1), 'x', as(admin)), /FORBIDDEN/)  // not even the admin
  assert.equal(await read(t.total_supply()), kWh(1))
  await balanced()
})

test('Settling destroys the consumer\'s AVER; sellers keep their margin', async () => {
  const { t, e, produce, consume, balanced } = await setup()
  await produce(H, kWh(5))
  await consume(alice, H, kWh(3))
  // The producer buys alice's goods for 2.5 AVER (her prices, her margin).
  await t.transfer(alice.address, kWh(2.5), 'goods-1', as(producer))
  await assert.rejects(e.settle(kWh(3), 's', as(alice)), /INSUFFICIENT_BALANCE/)            // she must sell enough
  await e.settle(kWh(2.5), 'settle-1', as(alice))
  assert.equal(await debt(e, alice), kWh(0.5))
  assert.equal(await read(t.balance(alice.address)), 0n)
  assert.equal(await read(t.total_supply()), kWh(0.5))
  await balanced()
  await assert.rejects(e.settle(kWh(1), 's', as(alice)), /OVER_DEBT/)
  await assert.rejects(e.settle(1n, 's', as(outsider)), /NOT_A_CONSUMER/)
})

test('A consumer with debt from an earlier cycle gets no new deliveries until it settles', async () => {
  const { t, e, produce, consume, balanced } = await setup()
  await produce(H, kWh(5)); await produce(H + 10n, kWh(5)); await produce(H + CYCLE, kWh(5))
  await consume(alice, H, kWh(2))
  await consume(alice, H + 10n, kWh(1))                                    // same cycle: fine
  assert.equal(await debt(e, alice), kWh(3))
  assert.equal(await read(e.blocked(alice.address)), true)                // cycle 10 is long past
  await assert.rejects(consume(alice, H + CYCLE, kWh(1)), /UNSETTLED_DEBT/)
  await t.transfer(alice.address, kWh(3), 'goods', as(producer))
  await e.settle(kWh(3), 'settle', as(alice))
  assert.equal(await read(e.blocked(alice.address)), false)
  await consume(alice, H + CYCLE, kWh(1))
  assert.equal(await debt(e, alice), kWh(1))
  await balanced()
})

test('Paying the debt from earlier cycles lifts the restriction, while this cycle\'s debt stays open (oldest first)', async () => {
  const { t, e, produce, consume, balanced } = await setup()
  const now = BigInt(Math.floor(Date.now() / 3600000))
  const C0 = (now / CYCLE) * CYCLE                                         // the first hour of the current cycle
  await e.set_household(alice.address, true, as(admin))
  await produce(H, kWh(5)); await produce(C0, kWh(5))
  await consume(alice, H, kWh(2))                                          // an earlier cycle: overdue
  await consume(alice, C0, kWh(1))                                         // this cycle: not due yet (a household's readings go on, C8)
  assert.equal(await debt(e, alice), kWh(3))
  assert.equal(await read(e.overdue_of(alice.address)), kWh(2))
  assert.equal(await read(e.restricted(alice.address)), true)
  await t.transfer(alice.address, kWh(3), 'goods', as(producer))
  await e.settle(kWh(1), 's1', as(alice))                                  // part of the old debt: still restricted
  assert.equal(await read(e.overdue_of(alice.address)), kWh(1))
  assert.equal(await read(e.restricted(alice.address)), true)
  await e.settle(kWh(1), 's2', as(alice))                                  // the old debt paid: no longer restricted
  assert.equal(await read(e.overdue_of(alice.address)), 0n)
  assert.equal(await read(e.restricted(alice.address)), false)
  assert.equal(await debt(e, alice), kWh(1))                               // this cycle's 1 kWh is still owed
  assert.equal((await read(e.consumer(alice.address))).debt_cycle, C0 / CYCLE)   // and is due at the end of this cycle
  await e.settle(kWh(1), 's3', as(alice))
  assert.equal(await debt(e, alice), 0n)
  // A company: its old debt paid, it is supplied again, and this cycle's use is not overdue.
  await produce(H + 1n, kWh(5))
  await consume(bob, H + 1n, kWh(2))
  assert.equal(await read(e.blocked(bob.address)), true)
  await t.transfer(bob.address, kWh(2), 'goods-b', as(producer))
  await e.settle(kWh(2), 'sb', as(bob))
  assert.equal(await read(e.blocked(bob.address)), false)
  await consume(bob, C0, kWh(1))
  assert.equal(await read(e.restricted(bob.address)), false)
  assert.equal(await read(e.blocked(bob.address)), false)
  await balanced()
})

test('A household with debt from an earlier cycle keeps its electricity: restricted, never blocked (C8)', async () => {
  const { t, e, produce, consume, balanced } = await setup()
  await assert.rejects(e.set_household(outsider.address, true, as(admin)), /UNKNOWN_CONSUMER/)
  await assert.rejects(e.set_household(alice.address, true, as(alice)), /FORBIDDEN/)
  await e.set_household(alice.address, true, as(admin))
  assert.equal(await read(e.household(alice.address)), true)
  assert.equal(await read(e.household(bob.address)), false)
  await produce(H, kWh(5)); await produce(H + CYCLE, kWh(5))
  await consume(alice, H, kWh(2)); await consume(bob, H, kWh(2))
  // Both are overdue now (cycle 10 is long past); both are restricted.
  assert.equal(await read(e.restricted(alice.address)), true)
  assert.equal(await read(e.restricted(bob.address)), true)
  // The company is blocked and refused; the household is neither.
  assert.equal(await read(e.blocked(bob.address)), true)
  assert.equal(await read(e.blocked(alice.address)), false)
  await assert.rejects(consume(bob, H + CYCLE, kWh(1)), /UNSETTLED_DEBT/)
  await consume(alice, H + CYCLE, kWh(1))
  assert.equal(await debt(e, alice), kWh(3))
  // Settling lifts the restriction.
  await t.transfer(alice.address, kWh(3), 'goods', as(producer))
  await e.settle(kWh(3), 'settle', as(alice))
  assert.equal(await read(e.restricted(alice.address)), false)
  // Back to a company: the old rule applies again, the debt is kept.
  await e.set_household(alice.address, false, as(admin))
  assert.equal(await read(e.household(alice.address)), false)
  await balanced()
})

test('A company consumer settles only with its own wallet\'s signature (R7)', async () => {
  const { t, e, meters, reading, produce, balanced } = await setup()
  const wallet = Wallet.createRandom()
  const base = MemoryAccount.generate()
  await sdk.spend(10n ** 21n, base.address, as(admin))
  sdk.addAccount(base)
  const { gaContractId } = await sdk.createGeneralizedAccount('authorize', [getBytes(wallet.address), admin.address],
                                                              { onAccount: base, sourceCode: source('CompanyAuth') })
  sdk.removeAccount(base.address)
  const company = new AccountGeneralized(base.address)
  const auth = await Contract.initialize({ ...sdk.getContext(), sourceCode: source('CompanyAuth'), address: gaContractId })
  const meter = MemoryAccount.generate()
  await t.allow(company.address, as(registrar))
  await e.set_consumer(company.address, producer.address, meter.address, true, as(admin))
  await produce(H, kWh(5))
  await e.report_consumption(company.address, H, kWh(2),
    await reading(meter, 'consumption', company.address, H, kWh(2)), as(gateway))
  await t.transfer(company.address, kWh(2), 'goods', as(producer))
  const settle = async (signer, n) => {
    await e.settle(kWh(2), `company-settle-${n}`, {
      onAccount: company,
      authData: async (tx) => {
        const h = await buildAuthTxHash(tx, { fee: 10n ** 16n, gasPrice: MIN_GAS_PRICE, onNode: node })
        return { sourceCode: source('CompanyAuth'), args: [n, getBytes(await signer.signMessage(await read(auth.message_for(h))))],
                 fee: 10n ** 16n, gasPrice: MIN_GAS_PRICE }
      },
    }).catch(() => {})                       // the SDK cannot read a GA call's result; checked on state
  }
  await settle(Wallet.createRandom(), 1n)                                 // another wallet: nothing happens
  assert.equal(await (await read(e.consumer(company.address))).debt, kWh(2))
  await settle(wallet, 1n)
  assert.equal(await (await read(e.consumer(company.address))).debt, 0n)
  assert.equal(await read(t.balance(company.address)), 0n)
  await balanced()
})

test('A replacement EnergyMint takes over debts and totals; old hours cannot create AVER again; imports end when sealed', async () => {
  const { t, e: old, meters, reading, produce, consume, balanced } = await setup()
  await old.set_household(alice.address, true, as(admin))
  await produce(H, kWh(5)); await consume(alice, H, kWh(2)); await consume(bob, H, kWh(1))
  const [minted, settled] = await read(old.totals())
  // The new contract, with the old one's producer, consumers and totals.
  const e = await deploy('EnergyMint', [t.$options.address, admin.address, [gateway.address], CYCLE])
  await e.set_producer(producer.address, meters.producer.address, 10_000n, 'licence:ref-1', true, as(admin))
  await e.import_from_hour(producer.address, H + 1n, as(admin))
  for (const [who, hh] of [[alice, true], [bob, false]]) {
    const k = await read(old.consumer(who.address))
    await e.import_consumer(who.address, k.producer, k.meter, k.debt, k.debt_cycle, k.active, hh, as(admin))
  }
  await assert.rejects(e.import_totals(minted, settled, as(alice)), /FORBIDDEN/)
  await e.import_totals(minted, settled, as(admin))
  await t.set_role('minter', encode(decode(e.$options.address), Encoding.AccountAddress), as(admin))
  // Same debts, the household kept, the invariant against the new contract.
  assert.equal((await read(e.consumer(alice.address))).debt, kWh(2))
  assert.equal(await read(e.household(alice.address)), true)
  assert.equal(await read(t.total_supply()), (await read(e.totals()))[0] - (await read(e.totals()))[1])
  // An hour the old contract counted is refused; the old contract can no longer mint.
  const rd = async (m, kind, a, hour, amount) => m.unsafeSign(hash(await read(e.reading_text(kind, a, hour, amount))))
  await assert.rejects(e.report_production(producer.address, H, kWh(5), await rd(meters.producer, 'production', producer.address, H, kWh(5)), as(gateway)), /BEFORE_MIGRATION/)
  await assert.rejects(produce(H + 1n, kWh(5)).then(() => consume(alice, H + 1n, kWh(1))), /FORBIDDEN|minter/i)
  // A new hour works, and the first reading seals it.
  await e.report_production(producer.address, H + 2n, kWh(5), await rd(meters.producer, 'production', producer.address, H + 2n, kWh(5)), as(gateway))
  assert.equal(await read(e.is_sealed()), true)
  await assert.rejects(e.import_totals(0n, 0n, as(admin)), /SEALED/)
  await e.report_consumption(bob.address, H + 2n, kWh(1), await rd(meters.bob, 'consumption', bob.address, H + 2n, kWh(1)), as(gateway))
  assert.equal((await read(e.consumer(bob.address))).debt, kWh(2))
  const [m2, s2] = await read(e.totals())
  assert.equal(await read(t.total_supply()), m2 - s2)
})

test('No new credit while restricted, and a limit never below what is drawn (C8; Payment Rings §8, crisis rule)', async () => {
  const { t, e, produce, consume, balanced } = await setup()
  await e.set_line(bob.address, 'firm', kWh(5), as(admin))
  await e.draw(kWh(2), 'd1', as(bob))
  await assert.rejects(e.set_line(bob.address, 'firm', kWh(1), as(admin)), /BELOW_DRAWN/)   // 2 drawn: the limit stays >= 2
  await e.set_line(bob.address, 'firm', kWh(2), as(admin))                                  // down to what is drawn: allowed
  await e.set_line(bob.address, 'firm', kWh(5), as(admin))
  await produce(H, kWh(5))
  await consume(bob, H, kWh(1))                                                               // electricity from an earlier cycle, unpaid
  assert.equal(await read(e.restricted(bob.address)), true)
  await assert.rejects(e.draw(kWh(1), 'd2', as(bob)), /BLOCKED_UNSETTLED_DEBT/)              // no new credit while restricted
  await e.settle(kWh(1), 's', as(bob))                                                        // it pays from the AVER it drew
  assert.equal(await read(e.restricted(bob.address)), false)
  await e.draw(kWh(1), 'd3', as(bob))                                                         // and may draw again
  await e.repay(kWh(2), 'r', as(bob))
  await balanced()
})

test('Interest-free credit lines: a household settles partly from its essential line, a firm draws and repays; supply == debts + drawn', async () => {
  const { t, e, produce, consume, balanced } = await setup()
  const owed = async () => {
    let sum = 0n
    for (const w of [alice, bob]) sum += (await read(e.consumer(w.address))).debt
    for (const w of [alice, bob, outsider]) { const l = await read(e.line(w.address)); if (l) sum += l.drawn }
    return sum
  }
  const invariant = async () => { await balanced(); assert.equal(await read(t.total_supply()), await owed(), 'supply == debts + drawn') }
  // An essential line only for a household; kinds don't change.
  await assert.rejects(e.set_line(alice.address, 'essential', kWh(10), as(admin)), /NOT_A_HOUSEHOLD/)
  await e.set_household(alice.address, true, as(admin))
  await assert.rejects(e.set_line(alice.address, 'essential', kWh(10), as(alice)), /FORBIDDEN/)
  await e.set_line(alice.address, 'essential', kWh(2), as(admin))
  await assert.rejects(e.set_line(alice.address, 'firm', kWh(2), as(admin)), /OTHER_KIND/)
  // Alice owes 3 kWh from an old cycle, holds 1 AVER: 1 from her money, 2 from her line.
  await produce(H, kWh(5)); await consume(alice, H, kWh(3))
  await t.transfer(alice.address, kWh(1), 'goods', as(producer))
  assert.equal(await read(e.restricted(alice.address)), true)
  await assert.rejects(e.settle_with_credit(kWh(1), kWh(3), 's', as(alice)), /OVER_DEBT/)
  await assert.rejects(e.settle_with_credit(0n, kWh(3), 's', as(alice)), /CREDIT_LIMIT/)
  await assert.rejects(e.settle_with_credit(kWh(1), kWh(2), 's', as(bob)), /NO_LINE/)
  await e.settle_with_credit(kWh(1), kWh(2), 'settle-credit', as(alice))
  assert.equal((await read(e.consumer(alice.address))).debt, 0n)
  assert.equal((await read(e.line(alice.address))).drawn, kWh(2))
  assert.equal(await read(e.restricted(alice.address)), false)
  await invariant()
  // A firm's line: drawn as new AVER, repaid by burning it.
  await e.set_line(outsider.address, 'firm', kWh(4), as(admin))
  await assert.rejects(e.draw(kWh(5), 'd', as(outsider)), /CREDIT_LIMIT/)
  await e.draw(kWh(4), 'wages', as(outsider))
  assert.equal(await read(t.balance(outsider.address)), kWh(4))
  await invariant()
  await assert.rejects(e.repay(kWh(5), 'r', as(outsider)), /OVER_DRAWN/)
  await e.repay(kWh(3), 'repay', as(outsider))
  assert.equal((await read(e.line(outsider.address))).drawn, kWh(1))
  await invariant()
  // Alice repays her essential line from AVER she earns.
  await t.transfer(alice.address, kWh(2), 'goods', as(producer))
  await e.repay(kWh(2), 'repay-essential', as(alice))
  assert.equal((await read(e.line(alice.address))).drawn, 0n)
  await invariant()
})

test('The Agent Ring: a principal tops up its agent within its ceiling, the agent pays a provider in AT, AT comes back as CT; both supplies hold', async () => {
  const { t, e, produce, consume, balanced } = await setup()
  const ct = (x) => encode(decode(x.$options.address), Encoding.AccountAddress)
  const at = await deploy('AgentToken', [admin.address, ct(e), registrar.address, 'averato:test'])
  assert.deepEqual((await at.meta_info()).decodedResult, { name: 'AVERa', symbol: 'AVERa', decimals: 6n })   // OD-10
  await e.set_agent_token(at.$options.address, as(admin))
  const agent = MemoryAccount.generate()
  await sdk.spend(10n ** 19n, agent.address, as(admin)); sdk.addAccount(agent)
  await at.register_agent(agent.address, alice.address, false, as(registrar))      // its key held by the Ledger
  const own = MemoryAccount.generate()
  await sdk.spend(10n ** 19n, own.address, as(admin)); sdk.addAccount(own)
  await at.register_agent(own.address, alice.address, true, as(registrar))         // an own-key agent
  await at.allow_holder(producer.address, true, as(registrar))
  const atSupply = async () => {
    const [bin, bout] = await read(e.bridge_totals())
    assert.equal(await read(at.total_supply()), bin - bout, 'AT supply == bridged in - out')
    await balanced()
  }
  // Bob's electricity gives the producer AVER; Alice buys 3 AVER of goods' worth from it and owes nothing.
  await produce(H, kWh(5)); await consume(bob, H, kWh(4))
  await t.transfer(alice.address, kWh(3), 'goods', as(producer))
  await assert.rejects(e.bridge_in(agent.address, kWh(1), 'b', as(alice)), /CEILING_EXCEEDED/)        // no ceiling yet
  await e.set_ceiling(kWh(2), as(alice))
  await assert.rejects(e.bridge_in(agent.address, kWh(1), 'b', as(bob)), /NOT_YOUR_AGENT/)
  await assert.rejects(e.bridge_in(agent.address, kWh(3), 'b', as(alice)), /CEILING_EXCEEDED/)
  await e.bridge_in(agent.address, kWh(2), 'topup', as(alice))
  assert.equal(await read(t.balance(alice.address)), kWh(1))
  assert.equal(await read(at.balance(agent.address)), kWh(2))
  assert.equal(await read(e.bridged(alice.address)), kWh(2))
  await atSupply()
  // The agent pays the provider within the limits its principal sets.
  await assert.rejects(at.transfer(producer.address, kWh(0.5), 'p', as(agent)), /OVER_LIMIT_PER_TRANSFER/)
  await assert.rejects(at.set_limits(agent.address, kWh(1), kWh(1), kWh(2), as(bob)), /FORBIDDEN/)
  await at.set_limits(agent.address, kWh(1), kWh(1), kWh(2), as(alice))
  await at.transfer(producer.address, kWh(0.5), 'compute', as(agent))
  await assert.rejects(at.transfer(bob.address, kWh(0.1), 'p', as(agent)), /RECIPIENT_NOT_ALLOWED/)   // a person never holds AT
  // The provider brings its own AT out to its CT; the principal brings the rest back.
  const p0 = await read(t.balance(producer.address))
  await e.bridge_out(producer.address, kWh(0.5), 'provider-out', as(producer))
  assert.equal(await read(t.balance(producer.address)), p0 + kWh(0.5))
  await assert.rejects(e.bridge_out(agent.address, kWh(1), 'x', as(bob)), /NOT_SIGNED_BY_HOLDER/)
  await e.bridge_out(agent.address, kWh(1.5), 'bring-back', as(alice))
  assert.equal(await read(t.balance(alice.address)), kWh(2.5))
  assert.equal(await read(at.balance(agent.address)), 0n)
  assert.equal(await read(e.bridged(alice.address)), kWh(0.5))       // 0.5 AT went to the provider, not back to her
  await atSupply()
  // C8: while the principal owes electricity from an earlier cycle, it moves no AVER to its agents.
  await produce(H + 2n, kWh(1)); await consume(alice, H + 2n, kWh(1))
  assert.equal(await read(e.restricted(alice.address)), true)
  await assert.rejects(e.bridge_in(agent.address, kWh(0.5), 'b', as(alice)), /BLOCKED_UNSETTLED_DEBT/)
  await e.settle(kWh(1), 'settle-a', as(alice))
  assert.equal(await read(e.restricted(alice.address)), false)
  // An own-key agent's AT moves only with the agent's own signature, not its principal's.
  await e.bridge_in(own.address, kWh(0.5), 'topup-own', as(alice))
  await assert.rejects(e.bridge_out(own.address, kWh(0.5), 'x', as(alice)), /NOT_SIGNED_BY_HOLDER/)
  await e.bridge_out(own.address, kWh(0.5), 'own-out', as(own))
  assert.equal(await read(at.balance(own.address)), 0n)
  await atSupply()
  // A restricted principal (overdue electricity debt) can't top up.
  await consume(alice, H, kWh(1))
  await assert.rejects(e.bridge_in(agent.address, kWh(0.5), 'b', as(alice)), /BLOCKED_UNSETTLED_DEBT/)
})

test('The operator (D6, option D): routine registration and lines up to its cap; producers, roles and the operator stay with the admin', async () => {
  const { e } = await setup()
  const op = registrar                                              // any key; the platform's server holds it
  const m = MemoryAccount.generate()
  await assert.rejects(e.set_consumer(outsider.address, producer.address, m.address, true, as(op)), /FORBIDDEN/)   // no operator yet
  await assert.rejects(e.set_operator(op.address, 1000n, as(op)), /FORBIDDEN/)
  await e.set_operator(op.address, 1000n, as(admin))
  assert.deepEqual(await read(e.operator()), [op.address, 1000n])
  await e.set_consumer(outsider.address, producer.address, m.address, true, as(op))
  await e.set_household(outsider.address, true, as(op))
  await e.set_line(outsider.address, 'essential', 1000n, as(op))
  await assert.rejects(e.set_line(outsider.address, 'essential', 1001n, as(op)), /ABOVE_OPERATOR_CAP/)
  await e.set_line(outsider.address, 'essential', 5000n, as(admin))  // the admin may set any limit
  await e.set_line(outsider.address, 'essential', 3000n, as(op))     // lowering is always allowed
  await assert.rejects(e.set_line(outsider.address, 'essential', 4000n, as(op)), /ABOVE_OPERATOR_CAP/)
  await assert.rejects(e.set_producer(outsider.address, m.address, 1000n, 'licence:x', true, as(op)), /FORBIDDEN/)
  await assert.rejects(e.set_operator(undefined, 0n, as(op)), /FORBIDDEN/)
  await e.set_operator(undefined, 0n, as(admin))                    // withdrawn: the operator can do nothing
  await assert.rejects(e.set_household(outsider.address, false, as(op)), /FORBIDDEN/)
})

test('Automatic settlement (P-2): only within the holder\'s own standing instruction, the rest from a household\'s line only if it chose so; anyone may trigger it', async () => {
  const { t, e, produce, consume, balanced } = await setup()
  await e.set_household(alice.address, true, as(admin))
  await e.set_line(alice.address, 'essential', kWh(2), as(admin))
  // Alice owes 5 kWh from an old cycle and holds 2 AVER.
  await produce(H, kWh(6)); await consume(alice, H, kWh(5))
  await t.transfer(alice.address, kWh(2), 'goods', as(producer))
  await assert.rejects(e.autosettle(alice.address, 'c10', as(outsider)), /NOTHING_ALLOWED/)        // no instruction: nothing
  await t.set_autosettle(kWh(9), as(outsider))                                                  // only ever its own
  assert.equal(await read(t.autosettle_room(alice.address)), 0n)
  await t.set_autosettle(kWh(1.5), as(alice))                                                   // her own transaction
  assert.equal(await read(t.autosettle_room(alice.address)), kWh(1.5))
  await e.autosettle(alice.address, 'c10', as(outsider))                                        // anyone triggers it
  assert.equal((await read(e.consumer(alice.address))).debt, kWh(3.5))                          // only 1.5, her cap
  assert.equal(await read(t.balance(alice.address)), kWh(0.5))
  assert.equal(await read(t.autosettle_room(alice.address)), 0n)
  await assert.rejects(e.autosettle(alice.address, 'c10b', as(outsider)), /NOTHING_ALLOWED/)    // cap used this period
  // She lets the rest come from her essential line: 2 more, up to its limit; never more than the debt.
  await e.set_autosettle_line(true, as(alice))
  await e.autosettle(alice.address, 'c10c', as(outsider))
  assert.equal((await read(e.consumer(alice.address))).debt, kWh(1.5))
  assert.equal((await read(e.line(alice.address))).drawn, kWh(2))
  await assert.rejects(e.autosettle(alice.address, 'c10d', as(outsider)), /NOTHING_ALLOWED/)
  // Her own signed settlement is never limited by the instruction.
  await e.settle(kWh(0.5), 'own', as(alice))
  // Withdrawn: nothing more without her signature.
  await t.set_autosettle(0n, as(alice))
  assert.equal(await read(t.autosettle_of(alice.address)), undefined)
  // A consumer with nothing due (no debt from a closed cycle) is never touched.
  await assert.rejects(e.autosettle(bob.address, 'c', as(outsider)), /NOTHING_DUE/)
  await balanced()
})
