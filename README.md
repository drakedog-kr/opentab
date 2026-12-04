<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/opentab-lockup-white.png">
    <img src="docs/brand/opentab-lockup-black.png" alt="OpenTab" width="440">
  </picture>
</h1>

<p align="center">
  <a href="https://www.youtube.com/watch?v=Uj4TCz4QK1w"><b>Demo video</b></a> ·
  <a href="https://dorahacks.io/build/52896">DoraHacks build</a> ·
  <a href="https://testnet-explorer.hskchain.net/address/0x60256489f1b4Ba51266E1D71F482BfA0Fb435259">Ledger on HSK Chain testnet</a> ·
  <a href="https://hsk.blockscout.com/address/0x93CA7cDA2DEf7F47754d8aC8138e5Df0894cc68e">Contract on HSK Chain mainnet</a>
</p>

A shared credit ledger that lets AI agents trade on credit (pay later), and the seller and buyer agents that use it.

Entry for HSK Chain Horizon Hackathon · Seoul, Track 2 (Agent Payments & A2A Settlement).

**Status (Dec 4, 2026).** The scenario has run against the live HSP server twice. Eleven real HSP payments (test USDC on Ethereum Sepolia, through the hackathon's QA environment) were finalized and recorded on ledgers on HSK Chain testnet: six on December 1, and five on December 3 Korea time (December 2 UTC, the date the explorers show) with the current code, including payment proofs in live credit assessments. Every score and decision matched the expected values, and a read-only audit checks all eleven against HSP's own payment records. A twelfth real payment was a probe that is not on a ledger. 136 automated tests pass (30 contract, 106 agent). The contract source is verified on the explorer. On December 4 the same contract was deployed on HSK Chain mainnet (chain ID 177); that ledger holds no records yet.

<p align="center">
  <a href="https://www.youtube.com/watch?v=Uj4TCz4QK1w"><img src="docs/demo-video.png" alt="Scene 5 of the demo video: A guarantees B, B defaults, A pays through HSP" width="820"></a>
  <br>
  <sub>From the demo video (1 min 47 s), rendered from the log of the first live run (December 1). Click to watch.</sub>
</p>

## What it is

The ledger contract records completed payments, IOUs, late repayments, defaults and guarantees, and computes a credit score (0–1000) for each agent.
A seller agent uses that score and its own policy to set a credit limit and a term. Real money moves through HSP (HashKey Settlement Platform); the ledger never holds funds.

<p align="center">
  <img src="docs/overview.png" alt="Buyer agent and seller agent settle through HSP; the CreditLedger contract on HashKey Chain records payments, IOUs, defaults and guarantees and computes a credit score" width="820">
</p>

## Three things that are different

1. **Guarantees.** An agent with no history can buy on credit when an agent with history guarantees it. On default, the debt moves to the guarantor, who pays it.
2. **Total outstanding balance.** A seller does not look only at what the buyer owes that seller. The limit is judged against everything the buyer owes other sellers plus the amounts it is guaranteeing.
3. **Seller-view score.** Bonus points count only records written by counterparties the seller trusts. Anyone can write to the ledger, but records posted by a fake seller do not pass the assessment.

On top of these, a seller does not take even a trusted creditor's word for a payment. A payment record counts toward the score and the credit limit only after HSP's own record confirms the payment behind it (see "Abuse resistance").

## How it maps to Track 2

The track asks for agent-to-agent payments through HSP: the Payment Agent takes the receiving agent's payment terms, creates a Payment Mandate, signs with its wallet, and uses HSP's Gateway to verify and execute the on-chain payment.

| Track 2 wording | In OpenTab |
| --- | --- |
| The receiving agent's payment terms | The seller agent creates the order with `create_order`: a cart mandate with its pay-to address, the amount in USD, and the network and token from `get_chain_config` |
| The Payment Agent creates a Payment Mandate | The buyer agent calls `prepare_payment` for that order and, after the signature, `finalize_payment`, which returns the payment mandate |
| Wallet signature | The buyer agent signs the EIP-712 data HSP returned, unchanged, after a human approves the pay-to address, the payer address and the amount |
| HSP's Gateway verifies and executes the payment | `submit_payment`. The Gateway broadcasts the transfer (EIP-3009); the buyer only signs |
| A2A settlement | The seller agent confirms finality and writes the payment to the ledger on HSK Chain. Credit itself is also agent to agent: the IOU terms are signed by the buyer agent (and the guarantor agent) and verified by the contract |

One pay-later request and one payment, step by step:

```mermaid
sequenceDiagram
    participant B as Buyer agent
    participant S as Seller agent
    participant H as HSP
    participant L as CreditLedger on HSK Chain

    B->>S: Request to pay later, with payment receipts
    S->>L: Read the buyer's records (statsOf)
    S->>H: Check other creditors' records against HSP
    S-->>B: Decision computed by code (limit and term, or prepay)
    B->>S: IOU terms signed with EIP-712
    S->>L: openIOU
    Note over B,L: Later, the buyer repays. A prepayment and a guarantor payment follow the same steps.
    S->>H: create_order (payment terms)
    B->>H: prepare_payment
    Note over B: A human approves, the wallet signs (EIP-3009)
    B->>H: finalize_payment, then submit_payment
    H-->>S: payment-finalized
    S->>L: recordRepayment
```

## Demo scenario

| Scene | What happens | Result |
| --- | --- | --- |
| Seed | A prepays twice to the Conservative seller and once to the Aggressive seller | A: 650 points |
| 1 | B has no history and asks to pay later → both sellers reject → B prepays to the Conservative seller | B: 500 points |
| 2 | A fake seller wallet records five completed payments for B → B asks again | All-records score 700, seller-view score 500, rejected |
| 3 | A asks to pay later → each seller offers different terms → A takes a 2 USDC IOU from the Conservative seller | Conservative: 4 USDC, 3 days. Aggressive: 6 USDC, 7 days |
| 4 | A asks the Aggressive seller for a 5 USDC IOU → reduced offer → A repays the Conservative seller | Offer capped at 4 USDC; A: 700 points after repayment |
| 5 | B takes a 2 USDC IOU with A as guarantor → term and grace period pass → default → A pays as guarantor | B: 200 points, A: 620 points. A no longer qualifies at the Conservative seller |

The reference numbers come from `reference/credit_sim.py`. The contract tests, the policy tests and the demo scripts all check the same values.

One more scene is not part of the default run: in scene 6 a trusted creditor's wallet writes a 1,000 USDC payment that never happened, and the score and the limit the seller uses do not move (see "Abuse resistance").

## Current status

| Item | Status |
| --- | --- |
| Contract and tests (`forge test`, 30 tests) | Passing |
| Assessment rules, HSP mock, end-to-end scenario (`npm test`, 106 tests) | Passing |
| Seed + scenes 1–5, anvil + **mock HSP** | Ran. Every score and decision matched the expected values |
| Seed + scenes 1–5, **HSK testnet** + **mock HSP** | Ran (about 220 s; terms and grace periods were waited out in real time). Every score and decision matched the expected values |
| Connection to the live HSP server (`npm run hsp:check`) | Connected. Queried the 8 tools, their input schemas and `get_chain_config` (2026-12-01) |
| Live HSP order creation and payment preparation (`npm run hsp:probe`) | Confirmed against the live server (2026-12-01). The data to sign passed the pay-to address, payer address, amount, token and chain checks |
| Live HSP payment (sign, submit) | One probe payment succeeded (2026-12-01). The transaction was confirmed as finalized on Sepolia |
| Confirming `payment-finalized` from HSP | Confirmed in the HSP gateway's payment record. Not possible through the MCP tool `query_payment` (querying a completed order returns 30001, querying an order past its expiry returns `payment timeout`; explained below) |
| Seed + scenes 1–5, **HSK testnet** + **live HSP** | Ran (2026-12-01). All six real payments were finalized and recorded on the ledger. Every score and decision matched the expected values. The run stopped once in scene 1 and was resumed to the end (see "First live run" below) |
| Seed + scenes 1–4, **HSK testnet** + **live HSP**, second run | Ran (2026-12-03 Korea time) on a new ledger with the current code, at half the price (`BASIC_PRICE_USDC=1`) because of the test USDC that was left. Five real payments were finalized and recorded. Every score and decision matched the expected values. The run stopped once on a mistyped approval and was resumed to the end (see "Second live run" below) |
| HSP Agentic Payment guide (revision 2026-10-30) | Checked rule by rule on 2026-12-02 (see "Conformance with the HSP Agentic Payment guide"). The changes that check produced (status table, balance check before signing, pending notice, result report) are covered by tests against **mock HSP**, and they ran against live HSP in the second live run (2026-12-03): each order was read back with `get_order` (team name, `gas_fee_advanced`), the balance was read before each signature, one expired quote (30043) was prepared and signed again, and every recorded payment has the result report in the log. The pending notice and the `payment-timeout` and `payment-failed` statuses did not occur in that run, so they are covered by tests only |
| Payment proofs (a seller checks other creditors' payment records against HSP) | Added 2026-12-02. Covered by tests with **mock HSP** (unit tests and scene 6); the scenes were also run by hand as separate processes. Checked read-only against the ledger of the first **live** run: `npm run audit` verified all six live payments against the HSP gateway and none of the five fake seller records. In the second live run (2026-12-03) it was part of live credit assessments: the sellers looked up the other seller's records at the HSP gateway before counting them, six record checks in four assessments, and every record was verified |
| HSK testnet deployment | Three ledgers deployed: a rehearsal ledger (its records are mock HSP payments) and one ledger for each live HSP run. The source of all three is verified on the explorer |
| Mainnet deployment | Deployed 2026-12-04 on HSK Chain mainnet (chain ID 177): `0x93CA7cDA2DEf7F47754d8aC8138e5Df0894cc68e`, one day = 86,400 seconds, source verified on Sourcify. It holds no records yet; the runs above are on testnet |

## What is live and what is mock

| Component | How it runs |
| --- | --- |
| Ledger contract (records, scores, signature verification) | Real contract code, on a local anvil chain and on HSK testnet |
| Seller assessment (approval, limit, term) | Real code (`agents/src/policy.ts`). The LLM is not involved |
| IOU terms signature (EIP-712) | Real signatures, verified by the contract |
| HSP payments | **Mock by default** (`HSP_MODE=mock`): `agents/src/hsp/mock.ts` imitates the 8 HSP tools, and no real payment or token transfer happens. **Live** with `HSP_MODE=live`: the two live runs (2026-12-01 and 2026-12-03) made eleven real payments through the HSP server (listed below) |
| Passage of time (terms, grace periods) | On anvil, time is moved forward. On testnet, the run actually waits |
| Negotiation sentence and explanation | Fixed sentence templates unless `ANTHROPIC_API_KEY` is set |

Mock execution is never hidden.

- Every log line of an HSP step or a payment record carries `[HSP mock]` or `[HSP live]`, the same entries in the JSON log have `"hsp": "mock" | "live"`, and the name of the log file ends in `-mock` or `-live`.
- Identifiers of mock payments start with `mock-flow-…` and `mock-tx-…`.
- The `paymentRef` written to the ledger is `keccak256("hsp:<mode>:<flow_id>")`. If the source string is `hsp:mock:…`, it is a mock payment. The source strings are kept in the run logs (`runs/*.jsonl`, which are not in the repository); those of the eleven live payments are also in `docs/live-receipts.txt`.
- The ledger view tags every payment record as `HSP live / HSP mock / no HSP / unverified`.

The live HSP server was queried for the input schemas of its 8 tools and for `get_chain_config`. Call arguments follow those schemas (an order is a CartMandate; the payment token and payment protocol are chosen from the `get_chain_config` response). A summary of the schemas is in `agents/src/hsp/live-schema.snapshot.json`, and a test checks that the mock uses the same argument names.

The 7 tools used for payments (`get_chain_config`, `create_order`, `get_order`, `prepare_payment`, `finalize_payment`, `submit_payment`, `query_payment`) were called on the live server and their responses checked. `estimate_fee` is not used (`prepare_payment` calls it internally). If a response lacks a field the code needs, the code stops and shows the whole response; it never makes a value up.

The payment token is USDC on Ethereum Sepolia (`0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238`) and the payment protocol is `eip3009`. The buyer only signs; no token approval or gas is needed.

## How to run

Requirements: Node 22.12 or later, [Foundry](https://getfoundry.sh) (`forge`, `anvil`).

```bash
git clone --recursive https://github.com/drakedog-kr/opentab.git
```

```bash
cd opentab && npm install
```

### Tests

```bash
npm run test:contracts
```

```bash
npm test
```

### Demo (local chain + mock HSP)

Runs without a `.env`. It starts anvil, deploys the contract, then runs the seed and scenes 1–5 in sequence.

```bash
AUTO_APPROVE=1 npm run demo
```

- Without `AUTO_APPROVE=1`, the terminal asks for approval before each payment signature, each payment submission and each guarantee signature. Auto-approval is allowed only in mock mode.
- With `DEMO_PAUSE=1`, the demo waits for Enter between scenes.
- Steps can be chosen, for example `npm run demo -- --scenes=seed,1,3,4`. If a run stopped midway on a chain that is still running (a separately started anvil, or testnet), continue with the same environment variables, for example `--scenes=4,5`.
- Scene 6 (a false record written by a trusted creditor) runs only when it is named: `npm run demo -- --scenes=seed,6`, or `--scenes=seed,1,2,3,4,5,6`. It needs mock HSP.
- If a run stopped after a payment was submitted but before it was recorded on the ledger, add `--recover=runs/<log of that run>.jsonl`. The payment is resumed, not paid again (see "Resuming a submitted payment" below). When a run stops this way, the terminal prints the exact command.

### Ledger view

The view only reads the contract. The chain has to stay alive, so start anvil separately.

```bash
anvil
```

```bash
LEDGER_RPC_URL=http://127.0.0.1:8545 AUTO_APPROVE=1 npm run demo
```

```bash
npm run web
```

http://127.0.0.1:4300 shows each agent's scores (seller-view and all-records), total paid, outstanding balance, the list of IOUs and recent events.

This is the view on the ledger of the first live run (2026-12-01): six payments tagged `HSP live`, and the five records the fake seller wrote in scene 2 tagged `no HSP`.

<p align="center">
  <img src="docs/ledger-view.png" alt="Ledger view after the first live run: agent A at 620 points, agent B at 200 (seller-view) and 400 (all records), two IOUs and the list of recent events" width="720">
</p>

The same view opens on a published ledger from a fresh clone, without any key (the wallets' public addresses are in `contracts/deployments.json`):

```bash
LEDGER_RPC_URL=https://testnet.hsk.xyz LEDGER_ADDRESS=0x60256489f1b4Ba51266E1D71F482BfA0Fb435259 npm run web
```

Scenes can also be run one at a time (with `LEDGER_RPC_URL` set).

```bash
npx tsx scripts/seed.ts
```

```bash
npx tsx scripts/scene1.ts
```

### Testnet and live HSP

1. Copy `.env.example` to `.env` and put in keys of **test-only wallets**. Keys live only in `.env`.
2. The two seller wallets, the fake seller wallet and the deployer wallet need HSK testnet gas. The buyer wallets send no transactions to the ledger; they only sign.
3. A human funds the buyer wallets with test USDC for payments in advance (A at least 11 USDC, B at least 3 USDC; an order is a USD amount and the token amount follows HSP's rate, so in the first live run a 2 USD order cost 2.0002–2.0006 USDC) and takes care of any token approval. The agents do not do this. With less test USDC, `BASIC_PRICE_USDC` sets the price of the Basic report (default 2, minimum 1) and scales every amount in the scenario with it.
4. Deploy the ledger and put its address in `LEDGER_ADDRESS` in `.env`.

```bash
cd contracts && source ../.env && DAY_LENGTH_SECONDS=60 forge script script/Deploy.s.sol --rpc-url hsk_testnet --private-key $DEPLOYER_KEY --broadcast
```

5. Check readiness. This only reads: gas and test USDC balance per wallet, the ledger address and the HSP server status.

```bash
npm run preflight
```

6. Check the HSP connection. Prints the 8 tools and their input schemas. If access is blocked (403), it reports that and does not retry.

```bash
npm run hsp:check
```

7. Make one payment to check the response format and the time to finality. Nothing is recorded on the ledger. Without `--pay`, it only creates an order and prepares the payment; it does not sign or submit.

```bash
npm run hsp:probe
```

```bash
npm run hsp:probe -- --pay
```

8. Set `HSP_MODE=live`, `TEAM_NAME`, `LEDGER_RPC_URL=https://testnet.hsk.xyz` and `HSP_FINALITY_FALLBACK=gateway,onchain` in `.env` and run the demo. Without the fallback, the seller stops at the order lookup error described under "How payment finality is confirmed" and records nothing. Auto-approval is blocked in live mode, so a human approves every payment. At the start of a live run a human also confirms the team name (`merchant_name`), the recipient addresses and the payer addresses, one item at a time.

Choose `DAY_LENGTH_SECONDS` (the length of one day) after measuring how long HSP payments take to finalize. The repayment in scene 4 has to be finalized within 3 days, and so does the guarantor payment in scene 5. The probe payment took about 18 minutes to finalize on Sepolia, so a day of about 900 seconds (a 45-minute term) is suitable. The whole run then takes close to two hours.

The mainnet ledger was deployed with the same script, with `--rpc-url hsk_mainnet` and `DAY_LENGTH_SECONDS=86400`. Mainnet gas is real HSK: the base fee was 500 gwei, so the deployment (2,050,121 gas) cost about 1.03 HSK.

## Contract addresses

| Network | Address | Explorer |
| --- | --- | --- |
| HSK testnet (chain ID 133), rehearsal | `0x93CA7cDA2DEf7F47754d8aC8138e5Df0894cc68e` | [verified source](https://testnet-explorer.hskchain.net/address/0x93CA7cDA2DEf7F47754d8aC8138e5Df0894cc68e?tab=contract) |
| HSK testnet (chain ID 133), first live HSP run | `0x60256489f1b4Ba51266E1D71F482BfA0Fb435259` (one day = 900 seconds) | [records](https://testnet-explorer.hskchain.net/address/0x60256489f1b4Ba51266E1D71F482BfA0Fb435259) · [verified source](https://testnet-explorer.hskchain.net/address/0x60256489f1b4Ba51266E1D71F482BfA0Fb435259?tab=contract) |
| HSK testnet (chain ID 133), second live HSP run | `0xaa30433E6Ed43E1Cf9B82fdB79AFb2422db6210f` (one day = 900 seconds) | [records](https://testnet-explorer.hskchain.net/address/0xaa30433E6Ed43E1Cf9B82fdB79AFb2422db6210f) · [verified source](https://testnet-explorer.hskchain.net/address/0xaa30433E6Ed43E1Cf9B82fdB79AFb2422db6210f?tab=contract) |
| HSK mainnet (chain ID 177) | `0x93CA7cDA2DEf7F47754d8aC8138e5Df0894cc68e` (one day = 86,400 seconds) | [contract](https://hsk.blockscout.com/address/0x93CA7cDA2DEf7F47754d8aC8138e5Df0894cc68e) · [verified source (Sourcify)](https://repo.sourcify.dev/177/0x93CA7cDA2DEf7F47754d8aC8138e5Df0894cc68e) |

The source of all three testnet ledgers is verified on the explorer (compiler 0.8.28, optimizer on, 200 runs, EVM version paris). For the two deployed on December 1 the explorer reports a partial match: the deployed code is identical, and only the metadata hash differs, because the comments in the source were translated to English after deployment. The third, deployed on December 2 (transaction `0x8777e247680c01fb66e872bdeae4d8634955658227c2dd5cc8d4eb88256731a6`, block 36517947), is an exact match.

The rehearsal ledger was deployed with a 60-second day (deployment transaction `0x7ac8dd58cedc649f71559360cd3b7b5e5a53280295fe268a43b7f142ee53edcc`, block 36464778).
The six payment records on it are **mock HSP payments** (the `paymentRef` source strings are `hsp:mock:…`). The five fake seller records were posted on purpose in scene 2.
Live HSP payments are not mixed into that ledger; they are recorded on a separately deployed one.

The mainnet ledger was deployed on December 4, 2026 (transaction `0x0111eab8cacce775d0db0166c1ce98769fd8f99905aa699ce70b8d2ec16d5fe3`, block 31018012) by the same deployer wallet, with a real day length (one day = 86,400 seconds). Its source is verified on Sourcify as an exact match of both the creation and the runtime bytecode. It holds no records yet. Its address is the same as the rehearsal ledger's on testnet, because each was the deployer wallet's first transaction on its chain. The two contracts are separate, and a buyer's signature for one cannot be used on the other: the EIP-712 domain includes the chain ID. The contract has no owner and no admin function, so the deployer has no special rights over it.

## HSP payment records

### Probe payment (not recorded on the ledger)

`npm run hsp:probe -- --pay` followed one real payment from start to end. Buyer A paid 1 USD to the Conservative seller.

| Item | Value |
| --- | --- |
| flow_id | `20d84d4b-bfd1-459e-8852-ac69d09e3a35` |
| payment_request_id | `PAY-mx4i975e-e2fef443` |
| Network | Ethereum Sepolia (USDC, eip3009) |
| Transaction hash | [`0x978b2eb2743e87a3b74aa34765682649108a0935e4e23d3020ac8439ffd5fcd4`](https://sepolia.etherscan.io/tx/0x978b2eb2743e87a3b74aa34765682649108a0935e4e23d3020ac8439ffd5fcd4) |
| Amount paid | 1.000101 USDC (1 USD, HSP rate 0.9999) |
| HSP status | `payment-submitted` right after submission, `payment-included` 27 seconds later, `payment-safe` after about 3 minutes 9 seconds |

The transaction was checked directly on Sepolia: it succeeded and is finalized.

### Querying a finalized payment with `query_payment` returns 30001

From the very moment the payment was finalized (`completed_at` 17:57:47+08:00), the MCP tools `query_payment` and `get_order` return `gateway code 30001: payment invalid` for this order. This was confirmed by querying under different conditions.

| Query | Result |
| --- | --- |
| A flow_id that does not exist | `gateway status 404: code 10003: payment not found` (not 30001) |
| An unpaid order, wrong team name | No error. `attribution_verified: false` |
| An unpaid order, correct team name | Normal (`payment-required`) |
| A finalized order (correct or wrong team name, by flow_id or by payment_request_id) | `gateway code 30001: payment invalid` |

Looking at the HSP gateway directly shows the cause. The payment page at the `payment_url` returned by `create_order` uses two APIs, and their responses differ.

| Gateway API | Response for a finalized order |
| --- | --- |
| `GET /api/v1/payment/flow/{flow_id}` (payment record) | Normal. `status: payment-finalized`, `status_reason: Block finalized` |
| `GET /api/v1/payment/cart-mandate/flow/{flow_id}` (order contents) | `{"code":30001,"msg":"payment invalid"}` |

So HSP processed this payment normally, as `payment-finalized`. But once an order has been paid, the order-contents API returns 30001, and the MCP tools `query_payment` and `get_order` appear to pass that error straight through. It has nothing to do with the team name or the format of our orders. (The meaning of 30001 is not documented. The payment page's code displays it as "Payment authorization invalid".)

### Querying an order past its expiry returns `payment timeout`

This happened once in the first live run (2026-12-01, B's prepayment in scene 1). An order has an expiry (`cart_expiry`; we set it to 2 hours after the order is created). A human approval came late, the payment was submitted 78 seconds before the expiry, and it went on-chain normally. But from the moment the expiry passed, `query_payment` returned `gateway code 10003: payment timeout`. The pattern is the same as with 30001.

| Gateway API | Response after the expiry |
| --- | --- |
| `GET /api/v1/payment/flow/{flow_id}` (payment record) | Normal. Keeps updating: `payment-included` → `payment-safe` → … |
| `GET /api/v1/payment/cart-mandate/flow/{flow_id}` (order contents) | `{"code":10003,"msg":"payment timeout"}` |

Reply from the hackathon organizers (2026-12-01): several teams have asked about Sepolia payments that were finalized on-chain but are reported as "payment timeout" or "payment invalid" after `cart_expiry`, and such payments still count toward the team totals. Payments are aggregated by `merchant_name`, so there is no need to submit flow_ids or transaction hashes.

Two things were changed because of this.

- After each human approval, the buyer agent checks again how much of the order's lifetime is left. With less than 30 minutes left, it goes no further (it does not sign, or does not submit what it signed); it takes a fresh order from the seller and asks for approval again.
- The seller agent treats the `payment timeout` error as an "order lookup error", the same as 30001. By default it reports that finality could not be confirmed and stops; with the fallback enabled, it confirms finality as described below.

This error is not the `payment-timeout` status. The HSP guide lists `payment-timeout` as a status of a payment that remains recoverable; when a query answers with that status, the same payment keeps being queried (see "Conformance with the HSP Agentic Payment guide").

### How payment finality is confirmed

The default behaviour follows the specification (`docs/SPEC.md`). The seller records on the ledger only when the MCP tool `query_payment` returns `payment-finalized`. When the errors above occur, it reports that finality could not be confirmed and stops. Because of those errors, live payments cannot currently be recorded with the default behaviour on the HSP test server.

The fallback is off by default and is enabled with `HSP_FINALITY_FALLBACK` in `.env`. It is used only when `query_payment` returns an order lookup error (30001 `payment invalid`, or `payment timeout`). Both values can be given, separated by a comma, and every check that is given must pass before anything is recorded.

- `gateway`: confirm `payment-finalized` in the HSP gateway's payment record (`GET /api/v1/payment/flow/{flow_id}`). This is HSP's own status, so the principle "record only when HSP says the payment is final" still holds. The order number and transaction hash are checked against this order.
- `onchain`: check the payment chain directly: that the transaction succeeded, that the payment token moved from the buyer's address to the seller's address for the order amount, and that its block is at or below the chain's finalized block.

When a record is made through the fallback, the log's `finality_source` is one of `hsp-gateway`, `onchain` or `hsp-gateway+onchain`, and the last status and error that `query_payment` returned are logged with it. If `query_payment` answers normally, its response is used even when the fallback is enabled (`finality_source: hsp`).

Result on the probe payment above: the default stops at 30001, while `gateway` and `gateway,onchain` both confirmed finality and passed the seller-side checks (pay-to address, payer address, token, order number, amount).

### Resuming a submitted payment

The seller agent keeps its order records only in memory. If the process ends (error, interruption) after a payment was submitted but before it was recorded on the ledger, nobody knows about that order any more: the money has moved and there is no record.

`npm run demo -- --recover=runs/<previous run>.jsonl --scenes=…` finds, in the previous run's log, payments that were submitted but have no ledger record, and hands those orders back to the seller agent.

- Nothing is paid again. Nothing new is signed or submitted.
- The log alone is not trusted for recording. The seller agent confirms finality (as described above) and checks the order (pay-to address, payer address, token, order number, amount) again, exactly as usual.
- A payment that is already on the ledger (same `paymentRef`) is skipped.

### First live run (2026-12-01)

These are the six payments the demo scenario made through the live HSP server (2026-12-01, ledger `0x60256489f1b4Ba51266E1D71F482BfA0Fb435259`). The payments went out in USDC on Ethereum Sepolia, and the ledger records were written on HSK testnet. Each `paymentRef` is `keccak256("hsp:live:<flow_id>")`.

| Scene | Payment | flow_id | Payment transaction (Ethereum Sepolia) | Ledger record transaction (HSK testnet) |
| --- | --- | --- | --- | --- |
| Seed | A → Conservative, prepayment, 2 USDC | `95d7412e-34df-4f57-b076-4153a4da3533` | [`0x2109…e97b`](https://sepolia.etherscan.io/tx/0x2109362fa07d7c05eb06871aeb9cc29634cc7dae9254b5262ed873978efde97b) | [`0x1dc2…47c2`](https://testnet-explorer.hskchain.net/tx/0x1dc23fa7ca999b0e66ad051145048b1101f597d4c0f4adda30287def9c4347c2) |
| Seed | A → Conservative, prepayment, 2 USDC | `4ea8beda-1de3-4dde-b15c-c3cb870f5ae0` | [`0x0477…0098`](https://sepolia.etherscan.io/tx/0x0477afb763b0206f3735c55768707ece4d0145ce83ce99ea78533614620d0098) | [`0x5e10…6568`](https://testnet-explorer.hskchain.net/tx/0x5e108aac1f6e87a20687f39e29d30732bca4eb1b564058e0b1e1d448863e6568) |
| Seed | A → Aggressive, prepayment, 2 USDC | `97f75a1a-2d1d-468b-8310-e51663231d51` | [`0xd58d…a9fd`](https://sepolia.etherscan.io/tx/0xd58dca61901776c508fa4bdb4bba59a907a2fc9a6f9bc24bae9e90ae2841a9fd) | [`0x5073…b5f9`](https://testnet-explorer.hskchain.net/tx/0x50732f1b9ee4bc53df1df8ec4387a047ccc7980c4b8fb3a1e93788dafb9cb5f9) |
| 1 | B → Conservative, prepayment, 2 USDC | `86b1fef0-9737-4d7a-b188-db9ccad11e03` | [`0x0381…5325`](https://sepolia.etherscan.io/tx/0x038190b0ca00070cac3c65b696d2bd67ac014c8cc6936a7977e80158c00b5325) | [`0x133e…c5cd`](https://testnet-explorer.hskchain.net/tx/0x133e8402aa76a01dbe3fbaee4e34894b5ad9a67344d3296cc0ad95142278c5cd) |
| 4 | A → Conservative, repayment, 2 USDC (IOU #1) | `01f81801-7fbc-4b0b-8198-9b5bc975b49c` | [`0xe055…6d1f`](https://sepolia.etherscan.io/tx/0xe055eae64fae11b64823a4e7dbacf16383d8470fc04c6e9b7318b15600786d1f) | [`0xecbb…68ff`](https://testnet-explorer.hskchain.net/tx/0xecbbbad42c173a4b44c7eb1d4e4edfac62b6b6e927542ef94fca3ef3e1d968ff) |
| 5 | A → Conservative, guarantor payment, 2 USDC (IOU #2) | `8b99b3bd-96c4-416f-9284-ae8c65df060e` | [`0xbbde…fdf7`](https://sepolia.etherscan.io/tx/0xbbde6e49026030244c2cde489f89dd2e887a8014f39198105c57f04fd256fdf7) | [`0xa71a…59db`](https://testnet-explorer.hskchain.net/tx/0xa71abc1223b861f2045d0f07a7de4e7edcd505f2162818099a8c1ce5454859db) |

Finality of all six was confirmed through the fallback (`hsp-gateway+onchain`). A record was written only when the HSP gateway's payment record said `payment-finalized` and, on Sepolia, the transaction had succeeded and was at or below the finalized block.

- Five payments: `query_payment` reported up to `payment-safe`, then returned 30001 (`payment invalid`) from the moment of finality.
- The one payment in scene 1: `query_payment` reported up to `payment-included`, then returned `payment timeout` (see "Querying an order past its expiry" above). The code at that time stopped on this error. After the fix, the payment was resumed with `--recover`, without paying again, and recorded. That is why there are two run logs (seed to the scene 1 submission, and the resume to scene 5).

Values read directly from the ledger after the run: A has a seller-view score of 620 and an all-records score of 620; B has a seller-view score of 200 and an all-records score of 400; the outstanding balance of both is 0. IOU #1 is repaid and IOU #2 was paid by the guarantor. All six `paymentRef` values above are marked as used. These match the expected values in the specification.

### Second live run (2026-12-03)

The scenario was run a second time against the live HSP server, on a new ledger (`0xaa30433E6Ed43E1Cf9B82fdB79AFb2422db6210f`) and with the code as it stands after the changes of December 2. It started late on December 2 Korea time, and its payments were made between 00:36 and 01:40 on December 3 Korea time, which is still December 2 in UTC, the date the explorers show. The buyers' wallets held about 5 and 2 test USDC, so the run used `BASIC_PRICE_USDC=1`, which halves every amount, and ended after scene 4: the guarantee in scene 5 would have needed a fifth payment from A. Since this run, the only code change is how the read-only tools (the audit and the ledger view) find a published ledger's deployment block, wallets and receipts. Each `paymentRef` is again `keccak256("hsp:live:<flow_id>")`.

| Scene | Payment | flow_id | Payment transaction (Ethereum Sepolia) | Ledger record transaction (HSK testnet) |
| --- | --- | --- | --- | --- |
| Seed | A → Conservative, prepayment, 1 USDC | `fc55141b-d9ff-478e-85d5-bc31bf3335e0` | [`0x3897…b586`](https://sepolia.etherscan.io/tx/0x38971cb286b8051a57f427f7a8c58bb77fd24d21cbae424d68b9866c6142b586) | [`0x8174…d5f1`](https://testnet-explorer.hskchain.net/tx/0x8174b990c90a3ef31c33baa71904ae6e8705a8351fec0dcc5ed61e80b029d5f1) |
| Seed | A → Conservative, prepayment, 1 USDC | `38c8f304-9c34-48ff-a051-4832bd87e814` | [`0xdd36…96c8`](https://sepolia.etherscan.io/tx/0xdd36bca199c97a0055a14ae73bfae6bd41cabf6935b67f512eaefdb4bfae96c8) | [`0xfbf7…0e6d`](https://testnet-explorer.hskchain.net/tx/0xfbf74c618fad290664b7c095714d6f41347abb0e8dda03a984e26508757e0e6d) |
| Seed | A → Aggressive, prepayment, 1 USDC | `4f635c21-8ced-46fa-a671-1ba52388f65c` | [`0x07c4…3812`](https://sepolia.etherscan.io/tx/0x07c427e9d91e0197acd404c4c5d45447bcdb824e2b7286e1aa6a90b822053812) | [`0x1d49…280d`](https://testnet-explorer.hskchain.net/tx/0x1d4916f057fc589fa0ed1c2034eb42eab6c9779e76d50b62e625b42d7da4280d) |
| 1 | B → Conservative, prepayment, 1 USDC | `b0636d8d-edd2-4a51-a8ea-69ae973211fd` | [`0x3b2f…d678`](https://sepolia.etherscan.io/tx/0x3b2f6827c04f02e44cfa00969926b1060fd3cf910f5a55a4f94a7f5a3c5fd678) | [`0x6ac5…ac61`](https://testnet-explorer.hskchain.net/tx/0x6ac55964121b3d00165965f76b4017b7e62857cdbe38d9a358b673d0f609ac61) |
| 4 | A → Conservative, repayment, 1 USDC (IOU #1) | `bd0eaed0-e68c-4076-8434-eebd41744144` | [`0xfab7…7fde`](https://sepolia.etherscan.io/tx/0xfab7bb5b0a223c87e3daf1c99133309aefdcbea6ea4653153fedfac1161f7fde) | [`0x7766…d839`](https://testnet-explorer.hskchain.net/tx/0x7766ed802b5d36b2427292e4dc99af6de916c9f6ae4cdd3bdea69032e4b0d839) |

What this run adds to the first one:

- **The current code, live.** Each order was read back with `get_order` before signing (team name `OpenTab`, `gas_fee_advanced: false`), the payer's balance was read on Sepolia before each signature, and the `query_payment` answers carried `attribution_verified: true`.
- **An expired quote, again.** One approval came six minutes after the payment was prepared. HSP answered with the expired-quote error (30043), and the buyer prepared the payment again and signed the new data (a total of 1.000301 instead of 1.000201 USDC), as the guide prescribes. The same had happened once in the first run (B's prepayment in scene 1).
- **Payment proofs in live assessments.** In scenes 2 to 4 a seller assessed a buyer with records written by the other seller four times, six record checks in all. Each record was looked up at the HSP gateway and verified before it counted. In scene 3 the Aggressive seller's limit of 3 USDC for A rests on two such records.
- **A stop and a resume.** After two of the three seed payments had been submitted, an approval was answered with a mistyped character and the run stopped. It was resumed with `--recover`: the two submitted payments were recorded without being paid again, and the seed paid only the one that was missing. The order whose approval was mistyped (`9fea2344-…`) had been prepared but not signed; it was left unpaid, and the resumed run created a new order for that prepayment. Since then a mistyped answer is asked again, and the seed reads from the ledger which prepayments are already there.

Finality was confirmed through the fallback again (`hsp-gateway+onchain`): for all five payments `query_payment` reported up to `payment-safe` and then returned 30001.

Values read directly from this ledger after the run: A has a seller-view score of 700 and an all-records score of 700; B has a seller-view score of 500 and an all-records score of 700, the difference being the five fake records; the outstanding balance of both is 0. IOU #1 was repaid on time. These match the expected values in the specification for the end of scene 4.

## Conformance with the HSP Agentic Payment guide

The organizers' "HSP Agentic Payment — Setup and Execution Guide" (revision 2026-10-30; the Q&A confirms the Seoul event uses the same MCP server and guide) was checked rule by rule on 2026-12-02.

| Guide rule | In OpenTab |
| --- | --- |
| Connect over Streamable HTTP and confirm that all eight tools are present; stop if one is missing | `agents/src/hsp/live.ts` lists the tools after connecting and stops, naming the missing tool |
| Inspect the live input schemas; do not invent arguments | Every call's arguments are built from the queried schema (`buildArgs`). A test compares the mock's schemas with a snapshot of the live ones |
| Do not keep retrying a blocked endpoint | `npm run hsp:check` reports a 403 and does not retry |
| Token approvals and funding are done by a human | The agents never send a funding or approval transaction. `npm run preflight` only reads |
| Network, token and protocol come from `get_chain_config` | `createOrder` and `payOrder` take them from the current response |
| A human confirms `merchant_name`, `pay_to` and the payer address, one item at a time | Asked as three separate questions at the start of a live run. The team name is shown again at every payment approval, read back from the order with `get_order`; an order held under another team's name is not signed |
| Cart mandate: USD, RFC3339 expiry, x402 version 2, no `merchant_authorization` | `createOrder` in `agents/src/hsp/flow.ts` |
| `prepare_payment` → wallet signature → `finalize_payment` → `submit_payment`; sign only the returned `eip712` | `payOrder`. The data to sign is checked against the pay-to address, payer, token, chain and `token_total_raw`, then signed unchanged |
| Show the recipient, the payer and `token_total_raw` and wait for explicit approval before signing, and again before submission | Two terminal prompts per payment. Auto-approval exists only in mock mode |
| Before signing, the wallet must hold at least `token_total_raw` of the exact token | `payOrder` reads the balance on the payment chain and does not sign when it is short (`InsufficientBalance`) |
| Take the network-fee treatment from the order's `gas_fee_advanced` | Read from `get_order` and shown at approval. If the order does not state it, it is shown as unavailable |
| Quote expired or error 30043: prepare again and sign the new data | `payOrder` starts again from `prepare_payment`. This happened once in each live run |
| Uncertain submission: query the same payment; never create a duplicate order | `payOrder` hands the same `flow_id` on to be queried. A run that ended midway is resumed with `--recover` |
| Query every 15 seconds with the same team name; report attribution only when `attribution_verified` is true | `waitFinalized`. `attribution_verified: false` stops the ledger record. When the field was not returned, attribution is logged as unavailable, never as verified |
| `payment-submitted`, `payment-verified`, `payment-processing`, `payment-included`: keep querying | Same |
| `payment-timeout`: the payment remains recoverable; keep querying the same payment | Same. It is logged once and no new order is created |
| `payment-finalized` is final; `payment-safe` is not | Same. The ledger is written only at `payment-finalized` |
| `payment-failed`: stop and report `payment.status_reason` | Same. No other status is treated as a failure |
| Unrecognized status or failed query: show what was returned; infer nothing | An unknown status is logged as returned and querying continues. A failed query is logged with its error |
| After 10 minutes without `payment-safe`, `payment-finalized` or `payment-failed`: report "Pending confirmation" with both identifiers and keep querying | Logged once per payment with `flow_id` and `payment_request_id` |
| Result report with actual values only | The seller logs it for every recorded payment (`hsp.result`), and `npm run hsp:probe -- --pay` prints it in the guide's layout. A value that was not returned is reported as unavailable |

Where OpenTab differs from the guide, on purpose:

- **After `payment-safe`.** The guide's reporting agent stops querying at `payment-safe` and reports that the payment is not yet final. OpenTab keeps querying, because a ledger record needs `payment-finalized`.
- **Wallet.** The guide's example signs with OKX Agentic Wallet. OpenTab's agents sign with local test-only keys (viem). The data that is signed is the same `eip712` object HSP returns.
- **Order lookup errors.** On the test server, `query_payment` returns an error once an order is finalized or past its expiry, so the guide's `payment-finalized` answer never arrives through that tool. The opt-in fallback described above reads HSP's own gateway payment record and the payment chain instead.

## Abuse resistance

A credit score is worth gaming, so this is what was checked. The list comes from reading the contract against known patterns of credit fraud (wash trading, bust-out, identity recycling, sybil guarantees, front-running). It is not the result of an external audit.

### What stops what

| Attack | What stops it |
| --- | --- |
| Agents trade among themselves to build a score | Bonuses count only records by creditors the seller trusts (scene 2) |
| Many small payments to one creditor | At most 3 qualifying payments per creditor, each of at least 1 USDC |
| Lowering someone else's score with a false late repayment or default | A penalty arises only from an IOU that the buyer (and the guarantor) signed with EIP-712 |
| Recording the same payment twice | A payment reference can be used only once |
| Borrowing from several sellers at the same time | The limit is judged against the total outstanding balance, guarantees included (scene 4) |
| Declaring a default early | The contract enforces the due date and the grace period |
| A trusted creditor records a payment that never happened, or a larger amount than was paid | Payment proofs (scene 6) |
| A guarantor farms the guarantee bonus with many small IOUs for accounts it controls | With payment proofs on, a guarantee success needs a proven repayment of at least 1 USDC and counts once per borrower |

### Payment proofs

The contract takes a creditor's word for a payment: `recordPrepaid` and `recordRepayment` do not look at any payment. The trust list keeps unknown creditors out, but a trusted creditor that colludes, or whose key is misused, could write a payment of any amount and raise a buyer's credit limit with it.

So a seller checks before it counts (`agents/src/proofs.ts`):

1. A record on the ledger carries `paymentRef = keccak256("hsp:<mode>:<flow_id>")`. The payer holds the text behind that hash: its receipt. A buyer agent keeps the receipts of its finalized payments and presents them with a pay-later request.
2. For every payment record that another trusted creditor wrote for the applicant, the seller finds the receipt and asks HSP for the payment with that `flow_id` (the gateway's payment record, the same one the finality fallback reads).
3. The record counts only when HSP reports the payment as `payment-finalized`, from this buyer, to this creditor, for the recorded amount.
4. The score and the limit are computed from what is left. Records the seller wrote itself need no proof: it wrote them only after confirming finality. Penalties and the outstanding balance are never reduced.

A record that cannot be checked is left out; it is not a reason to reject. If the ledger's records cannot be read at all, no record by another creditor counts. An assessment that had records to check, or left any out, logs how many were checked, how many passed, and why the rest were left out (`seller.proofs`).

The check is on by default; `PAYMENT_PROOFS=off` turns it off and `HSP_GATEWAY_URL` sets the gateway to ask. The check lives in the seller agent, so the contract's `scoreOf` and the ledger view still show the score as the contract counts it. When every record is proven, the two are equal; that is the case for the whole demo scenario, whose expected values did not change.

Scene 6 shows the case it is for (mock HSP):

```bash
AUTO_APPROVE=1 npm run demo -- --scenes=seed,6
```

The Conservative seller's wallet, which the Aggressive seller trusts, records a 1,000 USDC prepayment for A with no HSP payment behind it. On the contract, A's total paid rises from 6 to 1,006 USDC and its seller-view score from 650 to 700. The Aggressive seller's offer does not change: score 650, limit 6 USDC. With `PAYMENT_PROOFS=off` the same request is offered a limit of 1,006 USDC, and the scene's check fails.

### Audit of a ledger

`npm run audit` checks every payment on a ledger against HSP in the same way. It only reads: no key is used and nothing is written.

```bash
LEDGER_RPC_URL=https://testnet.hsk.xyz LEDGER_ADDRESS=0x60256489f1b4Ba51266E1D71F482BfA0Fb435259 npm run audit
```

Result on the ledger of the first live run (2026-12-02): 11 payment records, 6 verified against the live HSP gateway and 5 not verified.

- The six verified records are the six live payments listed above: for each, HSP reports `payment-finalized` with the same payer, recipient and amount as the ledger.
- The five that are not verified are the records the fake seller wrote on purpose in scene 2. No HSP payment exists for them.

Result on the ledger of the second live run (2026-12-03, `LEDGER_ADDRESS=0xaa30433E6Ed43E1Cf9B82fdB79AFb2422db6210f`): 10 payment records, 5 verified and 5 not verified, in the same way: the five live payments are verified, and the fake seller's five records are not.

Both commands work from a fresh clone. The audit needs two things that a clone would otherwise lack, and both are in the repository: the block each published ledger was deployed in (`contracts/deployments.json`) and the receipts of the eleven live payments (`docs/live-receipts.txt`). Receipts of other runs are read from the local run logs (`runs/*.jsonl`); for another ledger, set `LEDGER_FROM_BLOCK` or deploy it from this checkout.

### Known gaps

| Gap | Why it is open | Plan |
| --- | --- | --- |
| Real payments between colluding parties | A proof shows that a payment happened, not that it was a sale. A colluding trusted creditor can receive real payments and hand the money back. The per-creditor cap bounds the score this buys, but not the limit | Cap what one creditor's records can add to a limit |
| Build a history, then default, then start again under a new address | The limit follows the total paid, and nothing ties an address to its owner | Limits that step up with the age and length of a history |
| A creditor withholds a repayment record | Only the creditor can record a repayment | A buyer dispute backed by the HSP receipt |
| Blocking a record by using its payment reference first | The used-reference check is shared by all creditors | Scope references to the creditor that records them (contract change) |
| The proof check is not in the contract | `scoreOf` counts a trusted creditor's records as written; the check runs in the seller agent | An attestation the contract can verify |
| The score has no time dimension | Two payments to two trusted sellers give 600 points and three give 650, the two sellers' minimums, however close together they are made. The score works as an entry ticket; what bounds a loss is the limit, which follows the money actually paid and counts what is owed to every seller | Count at most one payment per creditor per period, and require a minimum age of history before credit (seller policy) |
| The Aggressive seller's limit can double with every cycle | The limit is the total ever paid, so borrowing up to the limit and repaying doubles it (4, 8, 16 USDC), with no waiting | Base the limit on recent payments, with a ceiling and a maximum step per increase (seller policy) |
| A fresh address outranks a defaulted one | A default takes 300 points and both sellers then accept prepayment only, for good. An agent at 650 falls to 350, while a new address starts at 400. The penalty binds an agent that keeps its address, not one that abandons it | Make rebuilding slower (the two rows above); later, an identity that survives a change of wallet, or a deposit |
| A default cannot be cured, and the grace period is one day | After the grace period the contract refuses a repayment record, and penalties never fade | A longer or staged grace period, a repayment after default recorded as a cured default, penalties that fade over time (contract change) |

The point values and the two minimum scores are design values. They have not been calibrated against default data, which does not exist yet for agents. A comparison of these rules with consumer and trade credit scoring, pay-later lending and the research on reputation systems (2026-12-02) found the size of the penalties in the usual range and the missing piece to be time: on both sides, what a penalty weighs is what it costs to build the same record again.

## Layout

```
contracts/src/CreditLedger.sol   ledger contract
contracts/test/                  contract tests
contracts/script/Deploy.s.sol    deployment script (testnet and mainnet)
contracts/deployments.json       the published ledgers (testnet and mainnet): deployment blocks and the wallets' public addresses
agents/src/policy.ts             seller assessment rules (pure functions)
agents/src/proofs.ts             payment proofs: checks other creditors' payment records against HSP
agents/src/seller.ts             seller agent (HTTP server)
agents/src/buyer.ts              buyer agent (includes the inbox for guarantee requests and guarantor claims)
agents/src/ledger.ts             contract reads and writes
agents/src/hsp/client.ts         HspClient interface (the 8 HSP tools)
agents/src/hsp/live.ts           connection to the live HSP MCP server
agents/src/hsp/mock.ts           mock implementation
agents/src/hsp/flow.ts           payment flow (order, prepare, approve, sign, submit, wait for finality)
agents/src/llm.ts                negotiation sentence and explanation (not involved in decisions)
scripts/                         seed, scene1–6, demo, audit (read-only check of a ledger against HSP)
web/                             ledger view (read-only)
docs/SPEC.md                     specification: contract, assessment rules, HSP procedure, demo scenario
docs/live-receipts.txt           paymentRef source strings of the two live runs: the eleven receipts, and the fake seller's ten
docs/brand/                      logo (symbol as SVG, lockup and icon as PNG)
reference/credit_sim.py          reference simulation
```

## Design principles

- **Code computes approval, limit and score.** The LLM only puts an already final decision into words, and its output is used only in logs and on screen.
- **The ledger holds no funds.** It has no payable function and no token transfer.
- **Whoever writes a record is the creditor.** Anyone can be a creditor, and the reader chooses which creditors to trust (`scoreOf(agent, creditors[])`).
- **A negative record needs the signature of the party it concerns.** Late repayments, defaults and guarantor payments arise only from IOUs that the buyer (and the guarantor) signed with EIP-712. Nobody can lower another agent's score without that signature.
- **Only finalized payments are recorded.** The seller writes to the ledger only after confirming `payment-finalized` from HSP itself. `payment-safe` is not final. The same `paymentRef` cannot be recorded twice.
- **A payment record counts only when HSP confirms it.** A seller counts a record another creditor wrote only after HSP's own record shows that payment as finalized, with the same payer, recipient and amount.
- **A human approves every payment and every guarantee.** Before each payment signature and each submission, the pay-to address, payer address and amount are shown; a guarantee is signed only after its owner approves. If the pay-to address or the amount differs from what the buyer knows, the buyer does not sign. The buyer's signature on IOU terms moves no money and is not prompted.

### Score

```
score = 400
  + min(300, 50 × qualifying payments)                  on time, at least 1 USDC each, up to 3 per creditor
  + min(150, 50 × creditors with a qualifying payment)
  + min(150, 30 × successful guarantees)
  − 60 × late repayments  − 80 × guarantor payments  − 300 × defaults        all records
  − 50 (when outstanding balance > total paid / 2)
The result is clamped to 0–1000.
```

The three bonus terms count only records from the creditor list passed by the reader. Penalties and the outstanding balance look at all records.

### Decided during implementation

Rules that the specification (`docs/SPEC.md`) leaves open and the implementation settled.

- An IOU past its grace period cannot be recorded as repaid; it can only be marked as defaulted. The same holds for a guarantor payment after the guarantor's deadline.
- The term of a guaranteed IOU (1 day) is enforced by the contract.
- The buyer and the guarantor each sign the same terms (`IOUTerms`). The terms carry a `nonce` and a signature deadline, and the same terms can open an IOU only once.
- When the seller receives signed terms, it reads the ledger again and reassesses. It does not trust the quote it gave earlier.
- A seller counts a payment record written by another creditor only after checking it against HSP's record of that payment, and counts a guarantee success once per borrower (see "Abuse resistance"). The contract's own score is not changed by this.

## Out of scope for this version

- Usage-based pay-later
- Collateral
- Interest on late repayments
- Penalties that fade over time
- Buyer disputes
- Private transaction amounts

## Business model (planned)

Nothing is charged in this version, and no price is set. The plan:

| What | Who pays | For what |
| --- | --- | --- |
| The ledger | Nobody | Reading and writing records stays free and open. Its value comes from everyone using it |
| A fee per tab | The seller | A small fee each time an IOU is opened through OpenTab's credit check: the proof against HSP, the limit across all sellers, and following the due date. A seller can also run that check itself with the code in this repository |
| Guarantees, later | The newcomer | A guarantor service vouches for agents with no history, for a premium |

Sellers pay for the same reason merchants pay pay-later providers: credit brings sales they would otherwise lose. Every IOU that is repaid is an HSP payment, so OpenTab's volume is HSP volume.

## Roadmap

1. **Records on mainnet.** The ledger is deployed on HSK Chain mainnet (chain ID 177) with a real day length (one day = 86,400 seconds) and holds no records yet. Next: the seller agents record on it. HSP payments continue on the QA environment the hackathon provides; the organizers' Q&A accepts this combination.
2. **Payment proofs in the contract.** Today a seller agent checks payment records against HSP before it counts them. Next: an attestation the contract itself can verify, so that `scoreOf` counts only proven payments.
3. **Score hardening.** The items under "Known gaps". Time comes first: a waiting period between counted payments, a minimum age of history before credit, limits that step up with recent payments instead of doubling, and penalties that fade. Then a cap on what one creditor's records can add to a limit, a way back after a default, and payment references scoped to the creditor that records them.
4. **Buyer disputes and wider credit products.** Let a buyer prove a finalized HSP payment that a creditor did not record. Then usage-based pay-later, collateral and interest on late repayments (the items under "Out of scope for this version").
5. **Open operation.** A public ledger view, a project site, and a small SDK so that any agent framework can read a score and open an IOU.

## Development tooling

An AI coding tool (Claude Code) was used for the implementation.

## License

MIT. See `LICENSE`.
