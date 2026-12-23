// Shared set-up for the L1 chain tests: the local development node
// (aver-devnet, 127.0.0.1:3013) and Averato's own Sophia compiler
// (aver-compiler, 127.0.0.1:3080). Nothing here reaches outside the host.
import fs from 'node:fs'
import { AeSdk, Node, MemoryAccount, CompilerHttp, Contract } from '@aeternity/aepp-sdk'

export const NODE_URL = process.env.AVER_NODE_URL || 'http://127.0.0.1:3013'
export const COMPILER_URL = process.env.AVER_COMPILER_URL || 'http://127.0.0.1:3080'

const keys = JSON.parse(fs.readFileSync(process.env.AVER_DEVNET_KEYS || new URL('./.devnet/keys.json', import.meta.url)))
export const acc = Object.fromEntries(Object.entries(keys).map(([n, k]) => [n, new MemoryAccount(k.secretKey)]))

export const node = new Node(NODE_URL)
export const sdk = new AeSdk({
  nodes: [{ name: 'devnet', instance: node }],
  accounts: Object.values(acc),
  onCompiler: new CompilerHttp(COMPILER_URL),
})

export const source = (name) => fs.readFileSync(new URL(`../contracts/${name}.aes`, import.meta.url), 'utf8')

export async function deploy(name, args, onAccount = acc.admin) {
  // omitUnknown: a call into another contract (EnergyMint -> AverToken)
  // returns that contract's events too, which this one's interface lacks.
  const c = await Contract.initialize({ ...sdk.getContext(), sourceCode: source(name), onAccount, omitUnknown: true })
  await c.$deploy(args)
  return c
}

// A fresh AverToken with the test roles: admin, minter, registrar.
export async function aver() {
  return deploy('AverToken', [acc.admin.address, acc.minter.address, acc.registrar.address])
}

export const read = async (p) => (await p).decodedResult
