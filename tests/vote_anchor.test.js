// VoteAnchor: one root per ring, proposal and version, written once by the Ledger's writer; nothing about a ballot.
import test from 'node:test'
import assert from 'node:assert/strict'
import { acc, deploy, read } from './common.js'

const { registrar, alice } = acc
const as = (a) => ({ onAccount: a })

test('A vote anchor: only the writer anchors, once; the root reads back; nothing else is stored', async () => {
  const va = await deploy('VoteAnchor', [registrar.address])
  const root = Buffer.from('14b2c2863f4f7a5f45746bdeefde3fb78b7652e4d726bf93a1b9574ac740f83f', 'hex')
  await assert.rejects(va.anchor('AVER', 'prop-1', 1n, root, as(alice)), /NOT_THE_WRITER/)
  await assert.rejects(va.anchor('AVER', 'prop-1', 0n, root, as(registrar)), /BAD_VERSION/)
  await va.anchor('AVER', 'prop-1', 1n, root, as(registrar))
  await assert.rejects(va.anchor('AVER', 'prop-1', 1n, Buffer.alloc(32), as(registrar)), /ALREADY_ANCHORED/)
  const a = await read(va.root('AVER', 'prop-1', 1n))
  assert.equal(Buffer.from(a.root).toString('hex'), root.toString('hex'))
  assert.ok(a.at > 0n)
  assert.equal(await read(va.root('AVER', 'prop-1', 2n)), undefined)          // a new version is a new vote
  await va.anchor('AVER', 'prop-1', 2n, Buffer.alloc(32, 1), as(registrar))
})
