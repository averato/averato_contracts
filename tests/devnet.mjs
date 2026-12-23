// A local development chain for the tests: an æternity node in development mode (blocks on demand, network ae_dev)
// and a Sophia compiler, in Docker, on this machine only.
//
//   node devnet.mjs start      make the test accounts, write the node's configuration, start both, wait until they answer
//   node devnet.mjs stop       remove both containers (the chain's data goes with them)
//   node devnet.mjs status     what is running, and where
//
// The test accounts (admin, minter, registrar, pool, alice, bob, outsider, gabase) are new keys made here, funded in
// the chain's genesis; they are written to .devnet/keys.json (mode 0600), which the tests read. They are test keys
// for a throwaway chain: never use them anywhere else.
//
// Env: AVER_DEVNET_DIR (default ./.devnet), AVER_DEVNET_NAME (container prefix, default aver),
//      AVER_NODE_PORT (3013), AVER_COMPILER_PORT (3080),
//      AVER_NODE_IMAGE (aeternity/aeternity:v7.3.0), AVER_COMPILER_IMAGE (aeternity/aesophia_http:v8.0.0).
// A container of the same name that is already there is never replaced: stop it first.
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { MemoryAccount } from '@aeternity/aepp-sdk'

const DIR = path.resolve(process.env.AVER_DEVNET_DIR || new URL('./.devnet/', import.meta.url).pathname)
const NAME = process.env.AVER_DEVNET_NAME || 'aver'
const NODE_PORT = process.env.AVER_NODE_PORT || '3013'
const COMPILER_PORT = process.env.AVER_COMPILER_PORT || '3080'
const NODE_IMAGE = process.env.AVER_NODE_IMAGE || 'aeternity/aeternity:v7.3.0'
const COMPILER_IMAGE = process.env.AVER_COMPILER_IMAGE || 'aeternity/aesophia_http:v8.0.0'
const ACCOUNTS = ['admin', 'minter', 'registrar', 'pool', 'alice', 'bob', 'outsider', 'gabase']
const FUNDS = '999999999999999983222784'
const node = `${NAME}-devnet`, compiler = `${NAME}-compiler`

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const exists = (c) => docker('ps', '-a', '--filter', `name=^${c}$`, '--format', '{{.Names}}') === c
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(url, what, seconds = 120) {
  for (let i = 0; i < seconds; i++) {
    try { if ((await fetch(url)).ok) return } catch { /* not yet */ }
    await sleep(1000)
  }
  throw new Error(`${what} did not answer at ${url} within ${seconds} s (docker logs ${what === 'the node' ? node : compiler})`)
}

async function start() {
  for (const c of [node, compiler])
    if (exists(c)) throw new Error(`a container named ${c} is already there; run "node devnet.mjs stop" or set AVER_DEVNET_NAME`)
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 })
  const keys = Object.fromEntries(ACCOUNTS.map((n) => {
    const a = MemoryAccount.generate()
    return [n, { address: a.address, secretKey: a.secretKey }]
  }))
  const keysFile = path.join(DIR, 'keys.json')
  fs.writeFileSync(keysFile, JSON.stringify(keys, null, 2) + '\n', { mode: 0o600 })
  fs.chmodSync(keysFile, 0o600)
  const config = [
    'system:', '  dev_mode: true', '  plugins: []',
    'dev_mode:', '  auto_emit_microblocks: true',
    'fork_management:', '  network_id: ae_dev',
    'chain:', '  persist: false', '  hard_forks:', '    "1": 0', '    "7": 1',
    '  genesis_accounts:', ...ACCOUNTS.map((n) => `    ${keys[n].address}: ${FUNDS}`),
    'mining:', `  beneficiary: ${keys.admin.address}`,
    'http:', '  external:', '    port: 3013', '    listen_address: 0.0.0.0',
    '  internal:', '    port: 3113', '    listen_address: 0.0.0.0', '    debug_endpoints: true',
    '  endpoints:', '    dry-run: true',
    'websocket:', '  channel:', '    port: 3014', '    listen_address: 0.0.0.0', '',
  ].join('\n')
  const configFile = path.join(DIR, 'aeternity.yaml')
  fs.writeFileSync(configFile, config, { mode: 0o644 })
  fs.chmodSync(configFile, 0o644)          // the node reads it as its own user
  docker('run', '-d', '--name', node, '-p', `127.0.0.1:${NODE_PORT}:3013`,
         '-v', `${configFile}:/home/aeternity/node/aeternity.yaml:ro`, NODE_IMAGE, 'bin/aeternity', 'console', '-noinput')
  docker('run', '-d', '--name', compiler, '-p', `127.0.0.1:${COMPILER_PORT}:3080`, COMPILER_IMAGE)
  await waitFor(`http://127.0.0.1:${NODE_PORT}/v3/status`, 'the node')
  await waitFor(`http://127.0.0.1:${COMPILER_PORT}/version`, 'the compiler')
  console.log(`devnet up: node http://127.0.0.1:${NODE_PORT} (ae_dev), compiler http://127.0.0.1:${COMPILER_PORT}`)
  console.log(`test accounts: ${keysFile} (${ACCOUNTS.join(', ')})`)
  if (NODE_PORT !== '3013' || COMPILER_PORT !== '3080')
    console.log(`for the tests: AVER_NODE_URL=http://127.0.0.1:${NODE_PORT} AVER_COMPILER_URL=http://127.0.0.1:${COMPILER_PORT}`)
}

function stop() {
  for (const c of [node, compiler]) if (exists(c)) { docker('rm', '-f', c); console.log(`removed ${c}`) }
}

function status() {
  for (const c of [node, compiler])
    console.log(`${c}: ${exists(c) ? docker('ps', '-a', '--filter', `name=^${c}$`, '--format', '{{.Status}} {{.Ports}}') : 'not there'}`)
}

const cmd = process.argv[2]
if (cmd === 'start') await start()
else if (cmd === 'stop') stop()
else if (cmd === 'status') status()
else { console.error('usage: node devnet.mjs start | stop | status'); process.exit(2) }
