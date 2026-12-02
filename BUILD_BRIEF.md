# OpenTab build brief

This is the implementation specification for an entry in HSK Chain Horizon Hackathon · Seoul, Track 2 (Agent Payments & A2A Settlement).
It is written so that the entry can be implemented from this document and `reference/credit_sim.py` alone. If numbers disagree, `credit_sim.py` is the reference.

## 1. What to build

A shared ledger that makes pay-later (credit) trades between AI agents possible, and the seller and buyer agents that use that ledger.

- The ledger contract records completed payments, IOUs, late repayments, defaults and guarantees, and computes a credit score (0–1000) for each agent.
- A seller agent sets the credit limit and the term from its own criteria and a score computed from the records of the counterparties it trusts.
- An agent with no history starts with prepayment, or gets credit on the guarantee of an agent that has a history.
- Real money moves through HSP (HashKey Settlement Platform). The ledger holds no funds.

Three things set it apart from existing entries. The implementation must not leave any of the three out.

1. Guarantee: a new agent gets credit on a guarantee, and on default the guarantor pays the debt.
2. Total outstanding balance: the limit is judged against a total that includes IOUs owed to other sellers and amounts under guarantee.
3. Seller-view score: bonuses count only records from counterparties the seller trusts. Records from a fake seller do not count.

## 2. Deadline and submission requirements

- Submission deadline: 2026-12-03 13:00 KST. The target is to submit by 11:00.
- Deliverables: demo video, Git link (public repository), DoraHacks submission post.
- Using HSP is mandatory.
- The work must be made during the hackathon period. Do not copy another team's code.
- Mainnet deployment is a requirement for teams selected for the demo (selection announced 12/4, demo day 12/5). Prepare the deployment script in advance.

## 3. Principles to follow

- Code computes the approval decision, the limit and the score. The LLM only writes the negotiation sentences and the explanation of the reasons. LLM output must not change a decision.
- Do not make up HSP results. Mark live runs and mock runs as distinct in the logs, on screen and in the README.
- For HSP tools, look up the actual input schema first and call them accordingly. Do not guess arguments.
- Get human approval before signing and before submitting (terminal prompt). The auto-approve option is allowed only in mock mode.
- Keep private keys only in `.env`. Do not commit them to the repository. Use test-only wallets only.
- At each stage, commit after the tests pass, then move to the next stage.

## 4. Tech stack (recommended; may be changed if needed)

- Contract: Solidity 0.8.x, Foundry (`forge test`, `anvil`)
- Agents and scripts: TypeScript, Node 20 or later, viem
- HSP client: the Streamable HTTP client from `@modelcontextprotocol/sdk`
- LLM: Anthropic SDK (optional). Without an API key it must work with fixed sentence templates
- UI: a single page. It only reads the contract

## 5. Repository layout

```
contracts/
  src/CreditLedger.sol
  test/CreditLedger.t.sol
  script/Deploy.s.sol
agents/
  src/hsp/client.ts      # HspClient interface
  src/hsp/live.ts        # connection to the live HSP MCP server
  src/hsp/mock.ts        # mock implementation
  src/ledger.ts          # contract reads/writes
  src/policy.ts          # seller assessment rules (pure functions)
  src/seller.ts          # seller agent (HTTP server)
  src/buyer.ts           # buyer agent
  src/llm.ts             # negotiation sentences, explanation of reasons
scripts/
  seed.ts                # seed: A's 3 prepayments
  scene1.ts ... scene5.ts
  demo.ts                # runs scenes 1–5 in sequence
web/                     # ledger view
reference/credit_sim.py  # reference simulation
.env.example
README.md
```

## 6. Contract: CreditLedger

### Common

- Amounts are integers in USDC with 6 decimals. 1 USDC = 1_000_000. `MIN_AMOUNT = 1_000_000`.
- The constructor argument `dayLength` (seconds) sets the length of one day. The real value is 86400; the demo uses 60–120.
- `GRACE_DAYS = 1`, `GUARANTOR_PAY_DAYS = 3`, `GUARANTEED_TERM_DAYS = 1`.
- It holds no funds. There are no payable functions and no token transfers.
- The party that writes a record (`msg.sender`) is the creditor, that is, the seller's wallet. Anyone can be a creditor. The party that queries chooses whether to trust a creditor.

### Record functions

| Function | Caller | Behaviour |
| --- | --- | --- |
| `recordPrepaid(buyer, amount, paymentRef)` | Creditor | Records a completed prepayment. Counts as a payment made on time |
| `openIOU(terms, buyerSig, guarantorSig)` | Creditor (`terms.creditor`) | Opens an IOU. Verifies the buyer's EIP-712 signature. If there is a guarantor, verifies the guarantor's signature too. `dueAt = now + termDays * dayLength` |
| `recordRepayment(iouId, paymentRef)` | That IOU's creditor | Records a repayment. If `now <= dueAt`, a payment completed on time. After that but within the grace period, 1 late repayment and a completed payment (not on time). If there is a guarantor and the repayment is on time, 1 successful guarantee |
| `markDefault(iouId)` | Anyone | Only when `now > dueAt + GRACE_DAYS * dayLength` and the IOU is unrepaid. 1 default for the buyer. Without a guarantor, it ends there. With a guarantor, the debt passes to the guarantor and `guarantorDueAt = now + GUARANTOR_PAY_DAYS * dayLength` |
| `recordGuarantorPayment(iouId, paymentRef)` | That IOU's creditor | Records the guarantor's payment of the debt. 1 guarantor payment for the guarantor. It is not added to the completed-payment bonus |
| `markGuarantorDefault(iouId)` | Anyone | Only when `now > guarantorDueAt` and the guarantor has not yet paid. 1 default for the guarantor |

Fields of `terms`: `buyer, creditor, amount, termDays, guarantor (zero address if none), nonce, sigDeadline`.
EIP-712 domain: `name "CreditLedger", version "1", chainId, verifyingContract`. The same signature must not be usable twice.
`paymentRef` is the HSP payment reference (the hash of the flow_id or of the transaction hash). The same `paymentRef` must not be recordable twice.

### Outstanding balance

`outstandingOf(agent)` = sum of the unrepaid IOUs the agent itself opened + sum of the unrepaid IOUs it is guaranteeing + sum of the debts passed to it that it has not yet paid as guarantor.
When a buyer is marked as defaulted, that amount is removed from the buyer's balance (it remains as a default record).

### Credit score

`scoreOf(agent, creditors[])`: bonuses count only the records of the creditors in `creditors`; penalties count all records.
`scoreAll(agent)`: the all-records score. It is for comparison in the ledger view.

```
score = 400
  + min(300, 50 * qualifying payments)                  # on time, at least MIN_AMOUNT each, up to 3 per creditor
  + min(150, 50 * creditors with a qualifying payment)
  + min(150, 30 * successful guarantees)                # only when that IOU's creditor is in creditors
  - 60  * late repayments                               # all records
  - 80  * guarantor payments                            # all records
  - 300 * defaults                                      # all records
  - 50  (when outstanding balance > total paid / 2)     # balance: all records; total paid: within creditors
The result is clamped to 0–1000.
```

`statsOf(agent, creditors[])` returns the values a seller's assessment needs: qualifying payments, number of creditors, total paid, number of payments, successful guarantees, late repayments, guarantor payments, defaults, outstanding balance.
Total paid and the number of payments count every completed-payment record (prepayments and repayments) within `creditors`.

### Expected test values (same as credit_sim.py)

Product prices: Basic report 2 USDC, Premium report 5 USDC. The trusted creditors are the two sellers, Conservative and Aggressive.

| Point in time | A's score | B's score |
| --- | --- | --- |
| After seed (A makes 2 prepayments to Conservative and 1 to Aggressive) | 650 | 400 |
| After scene 1 (B makes 1 prepayment to Conservative) | 650 | 500 |
| After scene 2 (a fake seller records 5 payments by B) | 650 | seller-view 500, all-records 700 |
| After scene 3 (A takes a 2 USDC IOU with Conservative) | 650 | 500 |
| After scene 4 (A repays on time) | 700 | 500 |
| After scene 5, IOU opened (B takes a 2 USDC IOU on A's guarantee) | 700 | seller-view 450 |
| After scene 5, guarantor payment | 620 | 200 |

Also check: a forged signature is rejected; `markDefault` before the due date is rejected; `recordRepayment` from an address that is not the creditor is rejected; 50 payments of 0.01 USDC leave the score at 400; payments with one creditor earn a bonus for only up to 3; a successful guarantee with a fake creditor adds no bonus to the seller-view score; the maximum score is 1000.

## 7. Seller assessment rules (agents/src/policy.ts)

Implement them as pure functions, and unit-test that the results equal those of `assess` in `credit_sim.py`.

| Seller | Minimum score | Extra condition | Limit | Term |
| --- | --- | --- | --- | --- |
| Conservative | 650 | 0 late repayments | 2 times the average payment amount | 3 days |
| Aggressive | 600 | None | Total paid | 7 days |

- The score, the average payment amount and the total paid are values computed with the seller's list of trusted creditors.
- With a default on record, only prepayment is possible.
- If the buyer is eligible and `requested amount + outstanding balance <= limit`, approve.
- If the buyer is eligible but the limit would be exceeded, offer only up to the available amount (`limit - outstanding balance`).
- If the buyer is not eligible, require prepayment. If there is a guarantor, move on to the guarantee assessment.
- Guarantee assessment: the guarantor must have 0 defaults and meet that seller's minimum score and extra condition. The amount that can be guaranteed is `min(50% of the guarantor's limit, guarantor's limit - guarantor's outstanding balance)`. The term of a guaranteed IOU is 1 day.

Expected results: in scene 3, Conservative gives a limit of 4 USDC for 3 days and Aggressive a limit of 6 USDC for 7 days. In scene 4, Aggressive offers only up to 4 USDC for a 5 USDC request. In scene 5, the amount A can guarantee is 2 USDC. After scene 5, A loses eligibility with Conservative (620 < 650) and keeps it with Aggressive.

## 8. HSP integration

### Interface

`HspClient` wraps the 8 HSP tools as they are: `get_chain_config, create_order, get_order, estimate_fee, prepare_payment, finalize_payment, submit_payment, query_payment`.
`HSP_MODE=live | mock` selects the implementation.

### live

- MCP server: `https://mcp-qa.hashkeymerchant.com/` (Streamable HTTP). The health check is `GET /health`.
- To connect, the public IP of the runtime environment must be on the HSP allowlist. If blocked (403 and the like), do not keep retrying; tell the user.
- After connecting, fetch the tool list and the input schemas, check that all 8 are present, and call them according to those schemas.

### mock

- Implements the same interface. It moves the status through `payment-submitted → payment-verified → payment-processing → payment-included → payment-safe → payment-finalized` in that order.
- It also imitates quote expiry (5 minutes) and the failed status.
- Every output and the raw text of `paymentRef` in every ledger record must make it evident that it is mock.

### Payment procedure

1. Seller side: check the network and the token with `get_chain_config` and call `create_order`. `merchant_name` is the team name (environment variable), `pay_to` is the seller's wallet, and the amount currency is USD. Keep the `flow_id` and the `payment_request_id`.
2. Buyer side: `prepare_payment(flow_id, payer, protocol)`. Sign the received `eip712` data as it is, without modifying it.
3. Before signing, show the pay-to address, the payer address and `token_total_raw`, and get human approval.
4. Pass the signature and the values `prepare_payment` returned to `finalize_payment` unchanged. Do not modify the received `payment_mandate_json`.
5. Before submitting, get approval again and call `submit_payment`.
6. Poll `query_payment` every 15 seconds. Put the same team name in `expected_merchant_name`.
7. Record on the ledger only when the status is `payment-finalized`. `payment-safe` is not final.
8. If the quote has expired or error 30043 occurs, start again from `prepare_payment`. If a response is uncertain, do not create a new order; query the same `flow_id`.

For the network, token address, decimals and payment method (eip3009 or permit2), use the values `get_chain_config` returns.
The test token for payments in the organizers' guide is Circle's test USDC on Ethereum Sepolia (`0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238`).
A human does the token approval and the wallet funding in advance. The agents do not do it on the human's behalf.

## 9. Agents

### Seller agents (Conservative, Aggressive)

- The same code with only the configuration differing: minimum score, extra condition, limit formula, term, trusted creditor list, product prices.
- Receives a buyer agent's request, queries the ledger, decides with `policy.ts`, and returns the conditions.
- For prepayments, repayments and guarantor payments, it creates the HSP order, confirms payment finality itself, then records on the ledger and delivers the product.
- For credit, it collects the signature of the buyer (and of the guarantor), calls `openIOU`, and delivers the product first.
- Once the due date has passed, it calls `markDefault` and, if there is a guarantor, bills the guarantor agent for the guarantor payment.

### Buyer agents (A, B)

- Requests a product, and accepts the conditions it receives or renegotiates, within the limits set by its owner.
- Signs the IOU terms with EIP-712. When it receives a guarantee request, it signs the guarantee after its owner approves.
- Pays prepayments, repayments and guarantor payments through HSP.

### LLM

- The input is the decision result as JSON. The output is one or two sentences to send to the other agent and an explanation of the reasons for a human to read.
- Example: "With a score of 650 points, 2 USDC outstanding and a limit of 6 USDC, credit is available up to 4 USDC."

### Logs

Log every step as one line of JSON and one human-readable line. These logs are visible in the video.

## 10. Demo script

Set `dayLength` after first measuring how long HSP payment finality takes (60–120 seconds).

| Scene | Action | Result to check |
| --- | --- | --- |
| Seed | A makes 2 prepayments to Conservative and 1 to Aggressive (3 HSP payments) | A 650 points |
| 1 | B requests the Basic report on credit → both sellers reject → B prepays Conservative (1 HSP payment) | B 500 points |
| 2 | A fake seller wallet records 5 completed payments by B → B requests again | All-records 700 points, seller-view 500 points, rejected |
| 3 | A requests pay-later → the two sellers offer different conditions → 2 USDC IOU with Conservative | Conservative 4 USDC · 3 days, Aggressive 6 USDC · 7 days |
| 4 | A requests the Premium report (5 USDC) on credit from Aggressive → reduced offer → A repays Conservative (1 HSP payment) | Offer only up to 4 USDC; A 700 points after repayment |
| 5 | B takes a 2 USDC IOU with Conservative on A's guarantee → the due date and the grace period pass → default → A pays as guarantor (1 HSP payment) | B 200 points, A 620 points, A loses eligibility with Conservative |

There are 6 HSP payments in total, 2 USDC each. A's wallet needs 10 USDC and B's wallet needs 2 USDC.

## 11. Ledger view

- Per agent: all-records score, seller-view score, total paid, outstanding balance
- IOU list: status, amount, due date, guarantor
- Recent events
- Whether the HSP run is live or mock

If the schedule slips, terminal output replaces the ledger view.

## 12. Stages and completion criteria

| Stage | Work | Done when |
| --- | --- | --- |
| 0 | Initialize the repository, check that the tools are installed, `.env.example` | `forge --version` and `node -v` checked |
| 1 | CreditLedger and its tests | The expected-values table in section 6 and every additional check pass |
| 2 | `policy.ts` and its unit tests | Matches the expected results in section 7 |
| 3 | HspClient interface, mock, live connection check | With mock, one payment proceeds to finalized. For live, as far as listing the 8 tools |
| 4 | Seller and buyer agents, scenes 1, 3, 4 (anvil + mock) | The scripts run to the end and the scores match the expected values |
| 5 | Scenes 2, 5 | Same as above |
| 6 | Deploy to HSK testnet; after IP approval, rerun with live HSP | Contract confirmed in the explorer; HSP payment records (flow_id, transaction hash) obtained |
| 7 | Ledger view, README, mainnet deployment script | Ready to record the video |

Up to stage 4 is the minimum scope for submission. If the schedule slips, the order in which to cut is ledger view → scene 2 → scene 5.

## 13. Environment variables (.env.example)

```
HSP_MODE=mock                 # mock | live
HSP_MCP_URL=https://mcp-qa.hashkeymerchant.com/
TEAM_NAME=                    # HSP merchant_name; same value for creating and querying
LEDGER_RPC_URL=               # anvil, HSK testnet or mainnet
LEDGER_ADDRESS=
DAY_LENGTH_SECONDS=60
SELLER_CONSERVATIVE_KEY=      # test-only wallet
SELLER_AGGRESSIVE_KEY=
BUYER_A_KEY=
BUYER_B_KEY=
FAKE_SELLER_KEY=              # for scene 2
ANTHROPIC_API_KEY=            # optional
```

## 14. Fixed information

| Item | Value |
| --- | --- |
| HSK mainnet | Chain ID 177, RPC https://mainnet.hsk.xyz, explorer https://hsk.blockscout.com |
| HSK testnet | Chain ID 133, RPC https://testnet.hsk.xyz, explorer https://testnet-explorer.hsk.xyz |
| HSP MCP | https://mcp-qa.hashkeymerchant.com/ , config key `hsp-agentic-payment` |
| HSP guide | https://dorahacks.io/hackathon/hskchainseoul/agentic-payment-guide |
| Test token guide | https://dorahacks.io/hackathon/hskchainseoul/testnet-faucet-&-tokens |
| HSP API docs | https://hashkey-merchant.github.io/#/ |

## 15. What the README must state

- A one-line introduction and the three differentiators
- How to run it
- Contract address and explorer link (testnet, and mainnet if deployed)
- HSP payment records: flow_id, transaction hash, network it ran on
- What is a live run and what is a mock run
- Left out of this scope: usage-based pay-later, collateral, interest on late repayments, penalties that fade over time, buyer disputes, private transaction amounts
