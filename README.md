# averato_contracts

The **Sophia** smart contracts of the Averato payment system on **Averato Chain** (an æternity hyperchain), with their
tests. Together they hold the three rings' money and its rules:

| Contract | What it does |
|---|---|
| `AverToken.aes` | AVER, the Consumer Ring's token (1 AVER = 1 kWh): internal to the Averato ecosystem, never sold or exchanged; transfers, debts and interest-free credit |
| `EnergyMint.aes` | creates AVER only from matched, metered energy (producers' output against consumers' use), with an operator key and a multisig for rare acts |
| `PersonAuth.aes`, `FirmAuth.aes` | accounts of people and firms: keys, several signers, recovery by trusted contacts after a waiting period |
| `MultisigAuth.aes` | the admin account (and the recovery role): acts only when enough of its keys sign, 2 of 3 by default |
| `AgentToken.aes` | AVERa, the Agent Ring: AI agents within their owner's limits, x402 payment authorisations |
| `AveriToken.aes` | AVERi, the Investor Ring: capacity series at a formula price, no speculation |
| `AverEscrow.aes` | selling AVER back to a licensed producer: the seller's AVER waits here, not in an account Averato controls, while the producer pays |
| `MarketEscrow.aes`, `SessionEscrow.aes` | escrow for market deals and metered sessions: open, pay, release, dispute, a time lock |
| `OfflinePurse.aes` | money set aside for payments without a network, as signed notes redeemed once |
| `BulkPay.aes` | payroll and bulk payments, all or none |
| `VoteAnchor.aes` | the public trace of a ring's vote; nothing readable about a ballot goes on the chain |
| `CompanyAuth.aes` | **retired** (a flaw let anyone replace an account key); kept for the record, never to be deployed |
| `vendor/HCElection.aes` | æternity's hyperchain election contract (ISC), read for finality |

**The rules the contracts enforce:** no interest, no fees taken by anyone, and no conversion between rings except
the defined bridges. Every amount is in µ-units. AVER is internal to the ecosystem: never money, never sold, never exchanged.

## Tests

`tests/`: one suite per contract, run against a local development node and the Sophia compiler:

```sh
cd tests && npm ci
node devnet.mjs start               # a local æternity node (development mode) and a Sophia compiler, in Docker,
                                    # with new test accounts funded in its genesis (written to .devnet/keys.json, 0600)
npm test                            # 54 tests
node devnet.mjs stop
```

`devnet.mjs` never replaces a running chain of the same name. Its ports, names and images can be changed (see the
top of the file). The test accounts are throwaway keys for this local chain only.

Licence: Apache-2.0 (LICENSE, NOTICE). Security: SECURITY.md (no external audit yet; flaws here can lose or create
money, so please report privately). Contributing: CONTRIBUTING.md. Contact: contact@averato.com.
