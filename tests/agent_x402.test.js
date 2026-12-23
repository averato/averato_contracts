// AVERa paid by the agent's signed authorization (x402 `exact' for AVERa, FVLLMP 17 Dec 2026): ed25519 by the agent's
// key over SHA-256("averato-x402-v1:" ++ JCS(authorization)); submitted by anyone; each nonce once; before validBefore;
// within the agent's limits. The JCS here is built independently (sorted members, JSON.stringify), as eagent does.
// Also: a replacement AgentToken imports agents, holders, balances and spending once, then seals on first use.
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { MemoryAccount, verify } from '@aeternity/aepp-sdk'
import { acc, sdk, node, deploy, read } from './common.js'

const { admin, registrar, pool: seller, alice, outsider } = acc
const as = (a) => ({ onAccount: a })
const NET = 'averato:test'

const jcs = (o) => `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${JSON.stringify(o[k])}`).join(',')}}`
const nonce = () => crypto.randomBytes(32).toString('hex')
const authorize = async (agent, a) => {
  const input = Buffer.concat([Buffer.from('averato-x402-v1:'), Buffer.from(jcs(a))])
  return agent.unsafeSign(crypto.createHash('sha256').update(input).digest())
}
const later = async (s) => BigInt(Math.floor((await node.getTopHeader()).time / 1000) + s)

test('An agent pays by its signed authorization: once per nonce, before it expires, within its limits; nothing else moves it', async () => {
  const at = await deploy('AgentToken', [admin.address, admin.address, registrar.address, NET])
  const agent = MemoryAccount.generate(), other = MemoryAccount.generate()
  await at.register_agent(agent.address, alice.address, true, as(registrar))
  await at.set_limits(agent.address, 5_000_000n, 8_000_000n, 20_000_000n, as(alice))
  await at.allow_holder(seller.address, true, as(registrar))
  await at.mint(agent.address, 10_000_000n, 'test', as(admin))

  const vb = await later(600)
  const a = { from: agent.address, to: seller.address, amount: '4000000', asset: 'AVERa', network: NET,
              reference: 'https://shop/orders?id=7', validBefore: String(vb), nonce: nonce() }
  assert.equal(await read(at.authorization_text(a.from, a.to, 4_000_000n, a.reference, vb, a.nonce)), jcs(a))
  const sig = await authorize(agent, a)
  const pay = (x, s = sig, amount = BigInt(x.amount)) =>
    at.transfer_with_authorization(x.from, x.to, amount, x.reference, BigInt(x.validBefore), x.nonce, s, as(outsider))

  await assert.rejects(pay(a, sig, 4_000_001n), /BAD_SIGNATURE/)                                        // amount altered
  await assert.rejects(pay({ ...a, to: alice.address }), /BAD_SIGNATURE/)                                 // payee altered
  await assert.rejects(pay(a, await authorize(other, a)), /BAD_SIGNATURE/)                               // not the agent's key
  await pay(a)                                                                                             // anyone submits it
  assert.equal(await read(at.balance(seller.address)), 4_000_000n)
  assert.equal(await read(at.is_authorization_used(agent.address, a.nonce)), true)
  await assert.rejects(pay(a), /AUTHORIZATION_USED/)

  const b = { ...a, amount: '4500000', nonce: nonce() }                                                   // 8.5 > 8 a day
  await assert.rejects(pay(b, await authorize(agent, b)), /OVER_LIMIT_PER_DAY/)
  const c = { ...a, amount: '1000000', validBefore: String(await later(-60)), nonce: nonce() }
  await assert.rejects(pay(c, await authorize(agent, c)), /AUTHORIZATION_EXPIRED/)
  const d = { ...a, amount: '1000000', reference: 'say "hi"', nonce: nonce() }
  await assert.rejects(pay(d, await authorize(agent, d)), /BAD_REFERENCE/)
  const f = { ...a, amount: '1000000', nonce: 'ABC' }
  await assert.rejects(pay(f, await authorize(agent, f)), /BAD_NONCE/)
  const g = { ...a, from: seller.address, amount: '1000000', nonce: nonce() }                             // not an agent
  await assert.rejects(pay(g, await authorize(seller, g)), /NOT_AN_AGENT/)
  assert.equal(await read(at.balance(agent.address)), 6_000_000n)
})

test('A replacement AgentToken imports agents, holders, balances and spending once, then seals on its first use', async () => {
  const at = await deploy('AgentToken', [admin.address, admin.address, registrar.address, NET])
  const agent = MemoryAccount.generate()
  await assert.rejects(at.import_agent(agent.address, alice.address, 1n, 2n, 3n, true, 0n, as(registrar)), /FORBIDDEN/)
  await at.import_agent(agent.address, alice.address, 5_000_000n, 8_000_000n, 20_000_000n, true, 0n, as(admin))
  await at.import_holder(seller.address, as(admin))
  await at.import_balance(agent.address, 7_000_000n, as(admin))
  await assert.rejects(at.import_balance(agent.address, 1n, as(admin)), /ALREADY_IMPORTED/)
  await at.import_spent(agent.address, 0n, 0n, 0n, 0n, as(admin))
  assert.equal(await read(at.total_supply()), 7_000_000n)
  assert.equal((await read(at.agent(agent.address))).principal, alice.address)
  await at.mint(seller.address, 1n, 'first use', as(admin))
  assert.equal(await read(at.sealed()), true)
  await assert.rejects(at.import_holder(outsider.address, as(admin)), /SEALED/)
  void sdk
})

test("FVLLMP's vector (AVERA_X402_VECTOR_v1.json, JCS): the contract's text is their signing input, and their signature verifies", async () => {
  const v = JSON.parse(fs.readFileSync(new URL('./vectors/AVERA_X402_VECTOR_v1.json', import.meta.url)))
  const at = await deploy('AgentToken', [admin.address, admin.address, registrar.address, v.authorization.network])
  const a = v.authorization
  const text = 'averato-x402-v1:' + await read(at.authorization_text(a.from, a.to, BigInt(a.amount), a.reference, BigInt(a.validBefore), a.nonce))
  assert.equal(text, v.signing_input)
  assert.equal(jcs(a), v.signing_input.slice('averato-x402-v1:'.length))
  const digest = crypto.createHash('sha256').update(text).digest()
  assert.equal(digest.toString('hex'), v.sha256_hex)
  assert.equal(verify(digest, Buffer.from(v.signature_base64url, 'base64url'), a.from), true)
})
