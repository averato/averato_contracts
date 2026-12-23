// SessionEscrow (M-6, metered sessions): an agent pays for compute in AVERa as one held amount per session,
// settled once by the provider with the agent's signed running total. On the development chain.
import test from 'node:test'
import assert from 'node:assert/strict'
import { MemoryAccount, encode, decode, Encoding, hash } from '@aeternity/aepp-sdk'
import { acc, sdk, node, deploy, read } from './common.js'

const { admin, registrar, pool: provider, alice } = acc
const as = (a) => ({ onAccount: a })
const kWh = (x) => BigInt(Math.round(x * 1e6))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const acct = (c) => encode(decode(c.$options.address), Encoding.AccountAddress)

test('A metered session: held, closed with the agent-signed total, the rest back; vouchers bound to their session; abandoned sessions reclaimed together', async () => {
  const { networkId } = await node.getStatus()
  // AVERa with the admin as its minter (the bridge is tested with EnergyMint elsewhere)
  const at = await deploy('AgentToken', [admin.address, admin.address, registrar.address, 'averato:test'])
  const agent = MemoryAccount.generate()
  await sdk.spend(10n ** 19n, agent.address, as(admin)); sdk.addAccount(agent)
  await at.register_agent(agent.address, alice.address, false, as(registrar))
  await at.set_limits(agent.address, kWh(5), kWh(10), kWh(20), as(alice))
  await at.mint(agent.address, kWh(6), 'test', as(admin))
  const esc = await deploy('SessionEscrow', [at.$options.address, networkId, 3600000n, 2000n])   // sessions ≤ 1 h; grace ≤ 2 s
  await at.allow_holder(acct(esc), true, as(registrar))
  await at.allow_holder(provider.address, true, as(registrar))
  const sign = async (ref, total, who = agent) =>
    Buffer.from(await who.unsafeSign(hash(await read(esc.voucher_text(ref, total))))).toString('hex')

  // Open and pay in exactly max.
  await assert.rejects(esc.open('s1', provider.address, kWh(2), 7200000n, 1000n, kWh(0.5), as(agent)), /BAD_DURATION/)
  await assert.rejects(esc.open('s1', provider.address, kWh(2), 60000n, 5000n, kWh(0.5), as(agent)), /BAD_GRACE/)
  await esc.open('s1', provider.address, kWh(2), 60000n, 1000n, kWh(0.5), as(agent))
  await assert.rejects(at.transfer_call(esc.$options.address, kWh(1), 's1', as(agent)), /WRONG_AMOUNT/)
  await at.transfer_call(esc.$options.address, kWh(2), 's1', as(agent))
  assert.equal((await read(esc.session('s1'))).state, 'held')
  assert.equal(await read(esc.held()), kWh(2))
  assert.equal(await read(at.balance(agent.address)), kWh(4))

  // The provider closes with the latest voucher: 1.25 to it, 0.75 back to the agent.
  const v = await sign('s1', kWh(1.25))
  await assert.rejects(esc.close('s1', kWh(1.25), Buffer.from(await sign('s1', kWh(1.25), alice), 'hex'), as(provider)), /BAD_VOUCHER/)   // not the agent's key
  await assert.rejects(esc.close('s1', kWh(1.5), Buffer.from(v, 'hex'), as(provider)), /BAD_VOUCHER/)        // a total it did not sign
  await assert.rejects(esc.close('s1', kWh(3), Buffer.from(await sign('s1', kWh(3)), 'hex'), as(provider)), /BAD_TOTAL/)  // above max
  await assert.rejects(esc.close('s1', kWh(1.25), Buffer.from(v, 'hex'), as(alice)), /NOT_THE_PROVIDER/)
  const p0 = await read(at.balance(provider.address))
  await esc.close('s1', kWh(1.25), Buffer.from(v, 'hex'), as(provider))
  assert.equal(await read(at.balance(provider.address)), p0 + kWh(1.25))
  assert.equal(await read(at.balance(agent.address)), kWh(4.75))
  assert.equal(await read(esc.held()), 0n)
  assert.equal((await read(esc.session('s1'))).total, kWh(1.25))
  await assert.rejects(esc.close('s1', kWh(1.25), Buffer.from(v, 'hex'), as(provider)), /NOT_HELD/)          // closed once only

  // A voucher is bound to its session: s1's voucher does not close s2.
  await esc.open('s2', provider.address, kWh(1), 1000n, 1000n, 0n, as(agent))
  await at.transfer_call(esc.$options.address, kWh(1), 's2', as(agent))
  await assert.rejects(esc.close('s2', kWh(1.25), Buffer.from(v, 'hex'), as(provider)), /BAD_TOTAL|BAD_VOUCHER/)
  // An abandoned session, and a second one: both reclaimed in one transaction once until + grace has passed.
  await esc.open('s3', provider.address, kWh(1), 1000n, 1000n, 0n, as(agent))
  await at.transfer_call(esc.$options.address, kWh(1), 's3', as(agent))
  await assert.rejects(esc.reclaim(['s2', 's3'], as(agent)), /NOT_YET/)
  await assert.rejects(esc.reclaim(['s2'], as(provider)), /NOT_THE_AGENT/)
  // the chain's time moves with its blocks: try until until + grace has passed there (at most a minute)
  for (let i = 0; ; i++) {
    try { await esc.reclaim(['s2', 's3'], as(agent)); break } catch (e) {
      if (!/NOT_YET/.test(e.message) || i >= 30) throw e
      await sleep(1000)
      await sdk.spend(1n, registrar.address, as(admin))          // a block, so the chain's time moves
    }
  }
  assert.equal(await read(at.balance(agent.address)), kWh(4.75))
  assert.equal(await read(esc.held()), 0n)
  assert.equal((await read(esc.session('s3'))).state, 'reclaimed')
  await assert.rejects(esc.close('s2', 0n, Buffer.from(await sign('s2', 0n), 'hex'), as(provider)), /NOT_HELD/)

  // A session never paid in: the agent cancels it.
  await esc.open('s4', provider.address, kWh(1), 60000n, 1000n, 0n, as(agent))
  await esc.cancel('s4', as(agent))
  assert.equal((await read(esc.session('s4'))).state, 'cancelled')
})
