<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/opentab-lockup-white.png">
    <img src="docs/brand/opentab-lockup-black.png" alt="OpenTab" width="440">
  </picture>
</h1>

A shared credit ledger that lets AI agents trade on credit (pay later), and the seller and buyer agents that use it.

Entry for HSK Chain Horizon Hackathon · Seoul, Track 2 (Agent Payments & A2A Settlement).

The ledger contract records completed payments, IOUs, late repayments, defaults and guarantees, and computes a credit score (0–1000) for each agent.
A seller agent uses that score and its own policy to set a credit limit and a term. Real money moves through HSP (HashKey Settlement Platform); the ledger never holds funds.

## Three things that are different

1. **Guarantees.** An agent with no history can buy on credit when an agent with history guarantees it. On default, the debt moves to the guarantor, who pays it.
2. **Total outstanding balance.** A seller does not look only at what the buyer owes that seller. The limit is judged against everything the buyer owes other sellers plus the amounts it is guaranteeing.
3. **Seller-view score.** Bonus points count only records written by counterparties the seller trusts. Anyone can write to the ledger, but records posted by a fake seller do not pass the assessment.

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

## Current status

| Item | Status |
| --- | --- |
| Contract and tests (`forge test`, 30 tests) | Passing |
| Assessment rules, HSP mock, end-to-end scenario (`npm test`, 75 tests) | Passing |
| Seed + scenes 1–5, anvil + **mock HSP** | Ran. Every score and decision matched the expected values |
| Seed + scenes 1–5, **HSK testnet** + **mock HSP** | Ran (221 s; terms and grace periods were waited out in real time). Every score and decision matched the expected values |
| Connection to the live HSP server (`npm run hsp:check`) | Connected. Queried the 8 tools, their input schemas and `get_chain_config` (2026-12-01) |
| Live HSP order creation and payment preparation (`npm run hsp:probe`) | Confirmed against the live server (2026-12-01). The data to sign passed the pay-to address, payer address, amount, token and chain checks |
| Live HSP payment (sign, submit) | One probe payment succeeded (2026-12-01). The transaction was confirmed as finalized on Sepolia |
| Confirming `payment-finalized` from HSP | Confirmed in the HSP gateway's payment record. Not possible through the MCP tool `query_payment` (querying a completed order returns 30001, querying an order past its expiry returns `payment timeout`; explained below) |
| Seed + scenes 1–5, **HSK testnet** + **live HSP** | Ran (2026-12-01). All six real payments were finalized and recorded on the ledger. Every score and decision matched the expected values. The run stopped once in scene 1 and was resumed to the end (see "Payments in the demo scenario" below) |
| HSK testnet deployment | Two ledgers deployed: a rehearsal ledger (its records are mock HSP payments) and the ledger for the live HSP run |
| Mainnet deployment | Not deployed (only if selected for the demo; the script is ready) |

## What is live and what is mock

| Component | How it runs |
| --- | --- |
| Ledger contract (records, scores, signature verification) | Real contract code, on a local anvil chain and on HSK testnet |
| Seller assessment (approval, limit, term) | Real code (`agents/src/policy.ts`). The LLM is not involved |
| IOU terms signature (EIP-712) | Real signatures, verified by the contract |
| HSP payments | **Mock by default** (`HSP_MODE=mock`): `agents/src/hsp/mock.ts` imitates the 8 HSP tools, and no real payment or token transfer happens. **Live** with `HSP_MODE=live`: the 2026-12-01 run made six real payments through the HSP server (listed below) |
| Passage of time (terms, grace periods) | On anvil, time is moved forward. On testnet, the run actually waits |
| Negotiation sentence and explanation | Fixed sentence templates unless `ANTHROPIC_API_KEY` is set |

Mock execution is never hidden.

- Every log line carries `[HSP mock]` or `[HSP live]`, and the JSON log has `"hsp": "mock" | "live"`.
- Identifiers of mock payments start with `mock-flow-…` and `mock-tx-…`.
- The `paymentRef` written to the ledger is `keccak256("hsp:<mode>:<flow_id>")`. If the source string is `hsp:mock:…`, it is a mock payment. The source strings are kept in `runs/*.jsonl`.
- The ledger view tags every payment record as `HSP live / HSP mock / no HSP / unverified`.

The live HSP server was queried for the input schemas of its 8 tools and for `get_chain_config`. Call arguments follow those schemas (an order is a CartMandate; the payment token and payment protocol are chosen from the `get_chain_config` response). A summary of the schemas is in `agents/src/hsp/live-schema.snapshot.json`, and a test checks that the mock uses the same argument names.

The 7 tools used for payments (`get_chain_config`, `create_order`, `get_order`, `prepare_payment`, `finalize_payment`, `submit_payment`, `query_payment`) were called on the live server and their responses checked. `estimate_fee` is not used (`prepare_payment` calls it internally). If a response lacks a field the code needs, the code stops and shows the whole response; it never makes a value up.

The payment token is USDC on Ethereum Sepolia (`0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238`) and the payment protocol is `eip3009`. The buyer only signs; no token approval or gas is needed.

## How to run

Requirements: Node 20 or later, [Foundry](https://getfoundry.sh) (`forge`, `anvil`).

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

- Without `AUTO_APPROVE=1`, the terminal asks for approval before each signature and each submission. Auto-approval is allowed only in mock mode.
- With `DEMO_PAUSE=1`, the demo waits for Enter between scenes.
- Steps can be chosen, for example `npm run demo -- --scenes=seed,1,3,4`. If a run stopped midway, continue with the same environment variables, for example `--scenes=4,5`.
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
3. A human funds the buyer wallets with test USDC for payments in advance (A at least 11 USDC, B at least 3 USDC; an order is a USD amount and the token amount follows HSP's rate, so in the live run a 2 USD order cost 2.0002–2.0006 USDC) and takes care of any token approval. The agents do not do this.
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

8. Set `HSP_MODE=live`, `TEAM_NAME` and `LEDGER_RPC_URL=https://testnet.hsk.xyz` in `.env` and run the demo. Auto-approval is blocked in live mode, so a human approves every payment.

Choose `DAY_LENGTH_SECONDS` (the length of one day) after measuring how long HSP payments take to finalize. The repayment in scene 4 has to be finalized within 3 days, and so does the guarantor payment in scene 5. The probe payment took about 18 minutes to finalize on Sepolia, so a day of about 900 seconds (a 45-minute term) is suitable. The whole run then takes close to two hours.

For mainnet, the same script is used with `--rpc-url hsk_mainnet` and `DAY_LENGTH_SECONDS=86400`.

## Contract addresses

| Network | Address | Explorer |
| --- | --- | --- |
| HSK testnet (chain ID 133), rehearsal | `0x93CA7cDA2DEf7F47754d8aC8138e5Df0894cc68e` | https://testnet-explorer.hskchain.net/address/0x93CA7cDA2DEf7F47754d8aC8138e5Df0894cc68e |
| HSK testnet (chain ID 133), live HSP run | `0x60256489f1b4Ba51266E1D71F482BfA0Fb435259` (one day = 900 seconds) | https://testnet-explorer.hskchain.net/address/0x60256489f1b4Ba51266E1D71F482BfA0Fb435259 |
| HSK mainnet (chain ID 177) | Not deployed | https://hsk.blockscout.com |

The rehearsal ledger was deployed with a 60-second day (deployment transaction `0x7ac8dd58cedc649f71559360cd3b7b5e5a53280295fe268a43b7f142ee53edcc`, block 36464778).
The six payment records on it are **mock HSP payments** (the `paymentRef` source strings are `hsp:mock:…`). The five fake seller records were posted on purpose in scene 2.
Live HSP payments are not mixed into that ledger; they are recorded on a separately deployed one.

## HSP payment records

### Probe payment (not recorded on the ledger)

`npm run hsp:probe -- --pay` followed one real payment from start to end. Buyer A paid 1 USD to the Conservative seller.

| Item | Value |
| --- | --- |
| flow_id | `20d84d4b-bfd1-459e-8852-ac69d09e3a35` |
| payment_request_id | `PAY-mx4i975e-e2fef443` |
| Network | Ethereum Sepolia (USDC, eip3009) |
| Transaction hash | `0x978b2eb2743e87a3b74aa34765682649108a0935e4e23d3020ac8439ffd5fcd4` |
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

This happened once in the live run (2026-12-01, B's prepayment in scene 1). An order has an expiry (`cart_expiry`; we set it to 2 hours after the order is created). A human approval came late, the payment was submitted 78 seconds before the expiry, and it went on-chain normally. But from the moment the expiry passed, `query_payment` returned `gateway code 10003: payment timeout`. The pattern is the same as with 30001.

| Gateway API | Response after the expiry |
| --- | --- |
| `GET /api/v1/payment/flow/{flow_id}` (payment record) | Normal. Keeps updating: `payment-included` → `payment-safe` → … |
| `GET /api/v1/payment/cart-mandate/flow/{flow_id}` (order contents) | `{"code":10003,"msg":"payment timeout"}` |

Reply from the hackathon organizers (2026-12-01): several teams have asked about Sepolia payments that were finalized on-chain but are reported as "payment timeout" or "payment invalid" after `cart_expiry`, and such payments still count toward the team totals. Payments are aggregated by `merchant_name`, so there is no need to submit flow_ids or transaction hashes.

Two things were changed because of this.

- After a human approval, the buyer agent checks again how much of the order's lifetime is left. With less than 30 minutes left, it neither signs nor submits; it takes a fresh order from the seller and asks for approval again.
- The seller agent treats `payment timeout` as an "order lookup error", the same as 30001. By default it reports that finality could not be confirmed and stops; with the fallback enabled, it confirms finality as described below.

### How payment finality is confirmed

The default behaviour follows the build brief (`BUILD_BRIEF.md`). The seller records on the ledger only when the MCP tool `query_payment` returns `payment-finalized`. When the errors above occur, it reports that finality could not be confirmed and stops. Because of those errors, live payments cannot currently be recorded with the default behaviour on the HSP test server.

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

### Payments in the demo scenario

These are the six payments made through the live HSP server (2026-12-01, ledger `0x60256489f1b4Ba51266E1D71F482BfA0Fb435259`). The payments went out in USDC on Ethereum Sepolia, and the ledger records were written on HSK testnet. Each `paymentRef` is `keccak256("hsp:live:<flow_id>")`.

| Scene | Payment | flow_id | Payment transaction (Ethereum Sepolia) | Ledger record transaction (HSK testnet) |
| --- | --- | --- | --- | --- |
| Seed | A → Conservative, prepayment, 2 USDC | `95d7412e-34df-4f57-b076-4153a4da3533` | `0x2109362fa07d7c05eb06871aeb9cc29634cc7dae9254b5262ed873978efde97b` | `0x1dc23fa7ca999b0e66ad051145048b1101f597d4c0f4adda30287def9c4347c2` |
| Seed | A → Conservative, prepayment, 2 USDC | `4ea8beda-1de3-4dde-b15c-c3cb870f5ae0` | `0x0477afb763b0206f3735c55768707ece4d0145ce83ce99ea78533614620d0098` | `0x5e108aac1f6e87a20687f39e29d30732bca4eb1b564058e0b1e1d448863e6568` |
| Seed | A → Aggressive, prepayment, 2 USDC | `97f75a1a-2d1d-468b-8310-e51663231d51` | `0xd58dca61901776c508fa4bdb4bba59a907a2fc9a6f9bc24bae9e90ae2841a9fd` | `0x50732f1b9ee4bc53df1df8ec4387a047ccc7980c4b8fb3a1e93788dafb9cb5f9` |
| 1 | B → Conservative, prepayment, 2 USDC | `86b1fef0-9737-4d7a-b188-db9ccad11e03` | `0x038190b0ca00070cac3c65b696d2bd67ac014c8cc6936a7977e80158c00b5325` | `0x133e8402aa76a01dbe3fbaee4e34894b5ad9a67344d3296cc0ad95142278c5cd` |
| 4 | A → Conservative, repayment, 2 USDC (IOU #1) | `01f81801-7fbc-4b0b-8198-9b5bc975b49c` | `0xe055eae64fae11b64823a4e7dbacf16383d8470fc04c6e9b7318b15600786d1f` | `0xecbbbad42c173a4b44c7eb1d4e4edfac62b6b6e927542ef94fca3ef3e1d968ff` |
| 5 | A → Conservative, guarantor payment, 2 USDC (IOU #2) | `8b99b3bd-96c4-416f-9284-ae8c65df060e` | `0xbbde6e49026030244c2cde489f89dd2e887a8014f39198105c57f04fd256fdf7` | `0xa71abc1223b861f2045d0f07a7de4e7edcd505f2162818099a8c1ce5454859db` |

Finality of all six was confirmed through the fallback (`hsp-gateway+onchain`). A record was written only when the HSP gateway's payment record said `payment-finalized` and, on Sepolia, the transaction had succeeded and was at or below the finalized block.

- Five payments: `query_payment` reported up to `payment-safe`, then returned 30001 (`payment invalid`) from the moment of finality.
- The one payment in scene 1: `query_payment` reported up to `payment-included`, then returned `payment timeout` (see "Querying an order past its expiry" above). The code at that time stopped on this error. After the fix, the payment was resumed with `--recover`, without paying again, and recorded. That is why there are two run logs (seed to the scene 1 submission, and the resume to scene 5).

Values read directly from the ledger after the run: A has a seller-view score of 620 and an all-records score of 620; B has a seller-view score of 200 and an all-records score of 400; the outstanding balance of both is 0. IOU #1 is repaid and IOU #2 was paid by the guarantor. All six `paymentRef` values above are marked as used. These match the expected values in the build brief.

## Layout

```
contracts/src/CreditLedger.sol   ledger contract
contracts/test/                  contract tests
contracts/script/Deploy.s.sol    deployment script (testnet and mainnet)
agents/src/policy.ts             seller assessment rules (pure functions)
agents/src/seller.ts             seller agent (HTTP server)
agents/src/buyer.ts              buyer agent (includes the inbox for guarantee requests and guarantor claims)
agents/src/ledger.ts             contract reads and writes
agents/src/hsp/client.ts         HspClient interface (the 8 HSP tools)
agents/src/hsp/live.ts           connection to the live HSP MCP server
agents/src/hsp/mock.ts           mock implementation
agents/src/hsp/flow.ts           payment flow (order, prepare, approve, sign, submit, wait for finality)
agents/src/llm.ts                negotiation sentence and explanation (not involved in decisions)
scripts/                         seed, scene1–5, demo
web/                             ledger view (read-only)
docs/brand/                      logo (symbol as SVG, lockup and icon as PNG)
reference/credit_sim.py          reference simulation
```

## Design principles

- **Code computes approval, limit and score.** The LLM only puts an already final decision into words, and its output is used only in logs and on screen.
- **The ledger holds no funds.** It has no payable function and no token transfer.
- **Whoever writes a record is the creditor.** Anyone can be a creditor, and the reader chooses which creditors to trust (`scoreOf(agent, creditors[])`).
- **A negative record needs the signature of the party it concerns.** Late repayments, defaults and guarantor payments arise only from IOUs that the buyer (and the guarantor) signed with EIP-712. Nobody can lower another agent's score without that signature.
- **Only finalized payments are recorded.** The seller writes to the ledger only after confirming `payment-finalized` from HSP itself. `payment-safe` is not final. The same `paymentRef` cannot be recorded twice.
- **A human approves before each signature and each submission.** The pay-to address, payer address and amount are shown. If the pay-to address or the amount differs from what the buyer knows, the buyer does not sign.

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

Rules that the build brief does not specify and the implementation settled.

- An IOU past its grace period cannot be recorded as repaid; it can only be marked as defaulted. The same holds for a guarantor payment after the guarantor's deadline.
- The term of a guaranteed IOU (1 day) is enforced by the contract.
- The buyer and the guarantor each sign the same terms (`IOUTerms`). The terms carry a `nonce` and a signature deadline, and the same terms can open an IOU only once.
- When the seller receives signed terms, it reads the ledger again and reassesses. It does not trust the quote it gave earlier.

## Out of scope for this version

- Usage-based pay-later
- Collateral
- Interest on late repayments
- Penalties that fade over time
- Buyer disputes
- Private transaction amounts

## Development tooling

An AI coding tool (Claude Code) was used for the implementation.
