# 외상 장부 (가칭) 빌드 브리프

HSK Chain Horizon Hackathon · Seoul, 트랙 2 (Agent Payments & A2A Settlement) 출품작의 구현 사양이다.
이 문서와 `reference/credit_sim.py`만 보고 구현할 수 있게 썼다. 수치가 서로 다르면 `credit_sim.py`가 기준이다.

## 1. 무엇을 만드는가

AI 에이전트 사이의 후불(외상) 거래를 가능하게 하는 공용 장부와, 그 장부를 쓰는 판매·구매 에이전트.

- 장부 컨트랙트가 결제 완료, 외상, 연체, 부도, 보증을 기록하고 에이전트마다 신용 점수(0~1000)를 계산한다.
- 판매 에이전트는 자기가 신뢰하는 거래 상대의 기록으로 계산한 점수와 자기 기준으로 외상 한도와 기한을 정한다.
- 이력이 없는 에이전트는 선불로 시작하거나, 이력 있는 에이전트의 보증으로 외상을 받는다.
- 실제 돈은 HSP(HashKey Settlement Platform)로 움직인다. 장부는 자금을 보관하지 않는다.

기존 출품작과의 차별점은 세 가지다. 구현에서 이 셋이 빠지면 안 된다.

1. 보증: 신규 에이전트가 보증으로 외상을 받고, 부도 시 보증인이 대납한다.
2. 총 미결제 잔액: 다른 판매자에게 진 외상과 보증 중인 금액까지 합쳐서 한도를 판단한다.
3. 판매자 기준 점수: 가점은 판매자가 신뢰하는 거래 상대의 기록만 반영한다. 가짜 판매자의 기록은 통하지 않는다.

## 2. 마감과 제출 요건

- 제출 마감: 2026-12-03 13:00 KST. 목표는 11:00까지 제출.
- 제출물: 데모 영상, Git 링크(공개 저장소), DoraHacks 제출 글.
- HSP 사용이 필수다.
- 해커톤 기간에 만든 결과물이어야 한다. 다른 팀 코드를 복사하지 않는다.
- 메인넷 배포는 데모에 선발된 팀의 요건이다(선발 발표 12/4, 데모데이 12/5). 배포 스크립트는 미리 준비한다.

## 3. 지켜야 할 원칙

- 승인 여부, 한도, 점수는 코드가 계산한다. LLM은 협상 문장과 근거 설명만 만든다. LLM 출력이 결정을 바꾸면 안 된다.
- HSP 실행 결과를 지어내지 않는다. 실제 실행과 모의 실행을 로그, 화면, README에서 구분해 표시한다.
- HSP 도구는 실제 입력 스키마를 먼저 조회하고 그에 맞춰 호출한다. 인자를 추측하지 않는다.
- 서명 전과 제출 전에 사람의 승인을 받는다(터미널 프롬프트). 자동 승인 옵션은 모의 모드에서만 허용한다.
- 비밀키는 `.env`에만 둔다. 저장소에 커밋하지 않는다. 테스트 전용 지갑만 쓴다.
- 단계마다 테스트가 통과한 뒤 커밋하고 다음 단계로 간다.

## 4. 기술 스택 (권장, 필요하면 바꿔도 됨)

- 컨트랙트: Solidity 0.8.x, Foundry (`forge test`, `anvil`)
- 에이전트와 스크립트: TypeScript, Node 20 이상, viem
- HSP 클라이언트: `@modelcontextprotocol/sdk`의 Streamable HTTP 클라이언트
- LLM: Anthropic SDK (선택). API 키가 없으면 고정 문장 템플릿으로 동작해야 한다
- 화면: 단일 페이지. 컨트랙트를 읽기만 한다

## 5. 저장소 구조

```
contracts/
  src/CreditLedger.sol
  test/CreditLedger.t.sol
  script/Deploy.s.sol
agents/
  src/hsp/client.ts      # HspClient 인터페이스
  src/hsp/live.ts        # 실제 HSP MCP 서버 연결
  src/hsp/mock.ts        # 모의 구현
  src/ledger.ts          # 컨트랙트 읽기/쓰기
  src/policy.ts          # 판매자 심사 규칙 (순수 함수)
  src/seller.ts          # 판매 에이전트 (HTTP 서버)
  src/buyer.ts           # 구매 에이전트
  src/llm.ts             # 협상 문장, 근거 설명
scripts/
  seed.ts                # 사전 준비: A의 선불 3건
  scene1.ts ... scene5.ts
  demo.ts                # 장면 1~5 연속 실행
web/                     # 장부 화면
reference/credit_sim.py  # 기준 시뮬레이션
.env.example
README.md
```

## 6. 컨트랙트: CreditLedger

### 공통

- 금액 단위는 USDC 6자리 정수다. 1 USDC = 1_000_000. `MIN_AMOUNT = 1_000_000`.
- 생성자 인자 `dayLength`(초)로 하루의 길이를 정한다. 실제 값은 86400, 시연은 60~120.
- `GRACE_DAYS = 1`, `GUARANTOR_PAY_DAYS = 3`, `GUARANTEED_TERM_DAYS = 1`.
- 자금을 보관하지 않는다. payable 함수와 토큰 전송이 없다.
- 기록을 올리는 쪽(`msg.sender`)이 채권자(creditor), 즉 판매자 지갑이다. 누구나 채권자가 될 수 있다. 신뢰 여부는 조회하는 쪽이 고른다.

### 기록 함수

| 함수 | 호출자 | 동작 |
| --- | --- | --- |
| `recordPrepaid(buyer, amount, paymentRef)` | 채권자 | 선불 결제 완료를 기록한다. 기한 내 결제로 센다 |
| `openIOU(terms, buyerSig, guarantorSig)` | 채권자 (`terms.creditor`) | 외상을 연다. 구매자의 EIP-712 서명을 검증한다. 보증인이 있으면 보증인 서명도 검증한다. `dueAt = now + termDays * dayLength` |
| `recordRepayment(iouId, paymentRef)` | 그 외상의 채권자 | 상환을 기록한다. `now <= dueAt`이면 기한 내 결제 완료. 그 뒤 유예 안이면 연체 1건과 결제 완료(기한 내 아님). 보증인이 있고 기한 내면 보증 성공 1건 |
| `markDefault(iouId)` | 누구나 | `now > dueAt + GRACE_DAYS * dayLength`이고 미상환일 때만. 구매자 부도 1건. 보증인이 없으면 종료. 보증인이 있으면 채무를 보증인에게 넘기고 `guarantorDueAt = now + GUARANTOR_PAY_DAYS * dayLength` |
| `recordGuarantorPayment(iouId, paymentRef)` | 그 외상의 채권자 | 보증인의 대납을 기록한다. 보증인의 대납 1건. 결제 완료 가점에는 넣지 않는다 |
| `markGuarantorDefault(iouId)` | 누구나 | `now > guarantorDueAt`이고 대납 전일 때만. 보증인 부도 1건 |

`terms`의 필드: `buyer, creditor, amount, termDays, guarantor(없으면 0 주소), nonce, sigDeadline`.
EIP-712 도메인: `name "CreditLedger", version "1", chainId, verifyingContract`. 같은 서명을 두 번 쓸 수 없어야 한다.
`paymentRef`는 HSP 결제 참조(flow_id 또는 거래 해시의 해시)다. 같은 `paymentRef`를 두 번 기록할 수 없어야 한다.

### 미결제 잔액

`outstandingOf(agent)` = 본인이 연 미상환 외상 합 + 보증 중인 미상환 외상 합 + 넘겨받고 아직 대납하지 않은 채무 합.
구매자가 부도 처리되면 그 금액은 구매자의 잔액에서 빠진다(부도 기록으로 남는다).

### 신용 점수

`scoreOf(agent, creditors[])`: 가점은 `creditors`에 든 채권자의 기록만, 감점은 전체 기록을 반영한다.
`scoreAll(agent)`: 전체 기록 점수. 화면 비교용이다.

```
점수 = 400
  + min(300, 50 * 인정 결제 건수)        # 기한 내, 건당 MIN_AMOUNT 이상, 채권자 1곳당 3건까지
  + min(150, 50 * 인정 결제가 있는 채권자 수)
  + min(150, 30 * 보증 성공 건수)        # 그 외상의 채권자가 creditors에 있을 때만
  - 60  * 연체 건수                      # 전체 기록
  - 80  * 보증 대납 건수                 # 전체 기록
  - 300 * 부도 건수                      # 전체 기록
  - 50  (미결제 잔액 > 누적 결제액 / 2 일 때)   # 잔액은 전체, 누적 결제액은 creditors 범위
결과는 0~1000으로 자른다.
```

`statsOf(agent, creditors[])`는 판매자 심사에 필요한 값을 돌려준다: 인정 결제 건수, 채권자 수, 누적 결제액, 결제 건수, 보증 성공, 연체, 대납, 부도, 미결제 잔액.
누적 결제액과 결제 건수는 `creditors` 범위의 모든 결제 완료 기록(선불과 상환)을 센다.

### 테스트 기대값 (credit_sim.py와 동일)

상품 가격: 기본 리포트 2 USDC, 심화 리포트 5 USDC. 신뢰 채권자는 보수형과 공격형 두 판매자다.

| 시점 | A 점수 | B 점수 |
| --- | --- | --- |
| 사전 준비 후 (A가 보수형 2건, 공격형 1건 선불) | 650 | 400 |
| 장면 1 후 (B가 보수형에게 선불 1건) | 650 | 500 |
| 장면 2 후 (가짜 판매자가 B의 결제 5건 기록) | 650 | 판매자 기준 500, 전체 기록 700 |
| 장면 3 후 (A가 보수형에게 2 USDC 외상) | 650 | 500 |
| 장면 4 후 (A가 기한 내 상환) | 700 | 500 |
| 장면 5 외상 개설 후 (B가 A 보증으로 2 USDC 외상) | 700 | 판매자 기준 450 |
| 장면 5 대납 후 | 620 | 200 |

추가로 확인할 것: 위조 서명 거부, 기한 전 `markDefault` 거부, 채권자가 아닌 주소의 `recordRepayment` 거부, 0.01 USDC 결제 50건은 점수 400 그대로, 한 채권자와의 결제는 3건까지만 가점, 가짜 채권자의 보증 성공은 판매자 기준 점수에 가점 없음, 만점은 1000.

## 7. 판매자 심사 규칙 (agents/src/policy.ts)

순수 함수로 구현하고, `credit_sim.py`의 `assess` 결과와 같은지 단위 테스트한다.

| 판매자 | 최소 점수 | 추가 조건 | 한도 | 기한 |
| --- | --- | --- | --- | --- |
| 보수형 | 650 | 연체 0건 | 평균 결제액의 2배 | 3일 |
| 공격형 | 600 | 없음 | 누적 결제액 | 7일 |

- 점수와 평균·누적 결제액은 판매자가 신뢰하는 채권자 목록으로 계산한 값이다.
- 부도 이력이 있으면 선불만 가능하다.
- 자격이 되고 `요청액 + 미결제 잔액 <= 한도`이면 승인한다.
- 자격은 되지만 한도를 넘으면 가용액(`한도 - 미결제 잔액`)까지만 제시한다.
- 자격이 안 되면 선불을 요구한다. 보증인이 있으면 보증 심사로 넘어간다.
- 보증 심사: 보증인이 부도 0건이고 그 판매자의 최소 점수와 추가 조건을 충족해야 한다. 보증 가능액은 `min(보증인 한도의 50%, 보증인 한도 - 보증인 미결제 잔액)`이다. 보증 외상의 기한은 1일이다.

기대 결과: 장면 3에서 보수형은 한도 4 USDC에 3일, 공격형은 한도 6 USDC에 7일. 장면 4에서 공격형은 5 USDC 요청에 4 USDC까지만 제시. 장면 5에서 A의 보증 가능액은 2 USDC. 장면 5 이후 A는 보수형에서 자격 상실(620 < 650), 공격형에서는 유지.

## 8. HSP 연동

### 인터페이스

`HspClient`는 HSP의 8개 도구를 그대로 감싼다: `get_chain_config, create_order, get_order, estimate_fee, prepare_payment, finalize_payment, submit_payment, query_payment`.
`HSP_MODE=live | mock`으로 구현을 고른다.

### live

- MCP 서버: `https://mcp-qa.hashkeymerchant.com/` (Streamable HTTP). 상태 확인은 `GET /health`.
- 접속하려면 실행 환경의 공인 IP가 HSP 허용 목록에 있어야 한다. 차단되면(403 등) 반복 재시도하지 말고 사용자에게 알린다.
- 접속 후 도구 목록과 입력 스키마를 조회해서 8개가 모두 있는지 확인하고, 그 스키마대로 호출한다.

### mock

- 같은 인터페이스를 구현한다. 상태를 `payment-submitted → payment-verified → payment-included → payment-safe → payment-finalized` 순으로 바꾼다.
- 견적 만료(5분)와 실패 상태도 흉내 낸다.
- 모든 출력과 장부 기록의 `paymentRef` 원문에 mock임이 드러나게 한다.

### 결제 절차

1. 판매 측: `get_chain_config`로 네트워크와 토큰을 확인하고 `create_order`를 호출한다. `merchant_name`은 팀 이름(환경 변수), `pay_to`는 판매자 지갑, 금액 통화는 USD. `flow_id`와 `payment_request_id`를 보관한다.
2. 구매 측: `prepare_payment(flow_id, payer, protocol)`. 받은 `eip712` 데이터를 고치지 않고 그대로 서명한다.
3. 서명 전에 수취 주소, 지불 주소, `token_total_raw`를 보여주고 사람의 승인을 받는다.
4. `finalize_payment`에 서명과 `prepare_payment`가 준 값을 그대로 넘긴다. 받은 `payment_mandate_json`을 고치지 않는다.
5. 제출 전에 다시 승인을 받고 `submit_payment`를 호출한다.
6. `query_payment`를 15초 간격으로 조회한다. `expected_merchant_name`에 같은 팀 이름을 넣는다.
7. `payment-finalized`일 때만 장부에 기록한다. `payment-safe`는 확정이 아니다.
8. 견적이 만료됐거나 30043 오류가 나면 `prepare_payment`부터 다시 한다. 응답이 불확실하면 새 주문을 만들지 말고 같은 `flow_id`를 조회한다.

네트워크, 토큰 주소, 소수 자릿수, 결제 방식(eip3009 또는 permit2)은 `get_chain_config`가 돌려주는 값을 쓴다.
주최 측 안내의 결제용 테스트 토큰은 Ethereum Sepolia의 Circle 테스트 USDC(`0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238`)다.
토큰 승인과 지갑 충전은 사람이 미리 해 둔다. 에이전트가 대신 하지 않는다.

## 9. 에이전트

### 판매 에이전트 (보수형, 공격형)

- 같은 코드에 설정만 다르게 준다: 최소 점수, 추가 조건, 한도 공식, 기한, 신뢰 채권자 목록, 상품 가격.
- 구매 에이전트의 요청을 받아 장부를 조회하고 `policy.ts`로 판정한 뒤 조건을 돌려준다.
- 선불과 상환, 대납은 HSP 주문을 만들어 주고, 결제 확정을 직접 확인한 뒤 장부에 기록하고 상품을 준다.
- 외상은 구매자(와 보증인)의 서명을 받아 `openIOU`를 호출하고 상품을 먼저 준다.
- 기한이 지나면 `markDefault`를 호출하고, 보증인이 있으면 보증인 에이전트에게 대납을 청구한다.

### 구매 에이전트 (A, B)

- 상품을 요청하고, 받은 조건을 소유자가 정한 한도 안에서 수락하거나 다시 협상한다.
- 외상 약정에 EIP-712로 서명한다. 보증 요청을 받으면 소유자 승인 후 보증에 서명한다.
- 선불, 상환, 대납을 HSP로 결제한다.

### LLM

- 입력은 판정 결과 JSON이다. 출력은 상대 에이전트에게 보내는 한두 문장과 사람이 읽을 근거 설명이다.
- 예: "점수 650점, 미결제 2 USDC, 한도 6 USDC라서 4 USDC까지 외상이 가능합니다."

### 로그

모든 단계를 JSON 한 줄과 사람이 읽는 한 줄로 남긴다. 영상에서 이 로그가 보인다.

## 10. 데모 스크립트

`dayLength`는 HSP 결제 확정에 걸리는 시간을 먼저 재고 정한다(60~120초).

| 장면 | 동작 | 확인할 결과 |
| --- | --- | --- |
| 사전 | A가 보수형에 2건, 공격형에 1건 선불 (HSP 3건) | A 650점 |
| 1 | B가 기본 리포트를 후불로 요청 → 두 판매자 거절 → 보수형에 선불 (HSP 1건) | B 500점 |
| 2 | 가짜 판매자 지갑이 B의 결제 완료 5건을 기록 → B가 다시 요청 | 전체 기록 700점, 판매자 기준 500점, 거절 |
| 3 | A가 후불 요청 → 두 판매자가 서로 다른 조건 제시 → 보수형에 2 USDC 외상 | 보수형 4 USDC·3일, 공격형 6 USDC·7일 |
| 4 | A가 공격형에 심화 리포트(5 USDC) 외상 요청 → 축소 제시 → A가 보수형에 상환 (HSP 1건) | 4 USDC까지만 제시, 상환 후 A 700점 |
| 5 | B가 A 보증으로 보수형에 2 USDC 외상 → 기한과 유예 경과 → 부도 → A가 대납 (HSP 1건) | B 200점, A 620점, A는 보수형 자격 상실 |

HSP 결제는 모두 6건, 건당 2 USDC다. A 지갑에 10 USDC, B 지갑에 2 USDC가 필요하다.

## 11. 장부 화면

- 에이전트별: 전체 기록 점수, 판매자 기준 점수, 누적 결제액, 미결제 잔액
- 외상 목록: 상태, 금액, 기한, 보증인
- 최근 이벤트
- HSP 실행이 실제인지 모의인지 표시

일정이 밀리면 화면은 터미널 출력으로 대체한다.

## 12. 단계와 완료 기준

| 단계 | 작업 | 완료 기준 |
| --- | --- | --- |
| 0 | 저장소 초기화, 도구 설치 확인, `.env.example` | `forge --version`, `node -v` 확인 |
| 1 | CreditLedger와 테스트 | 6절 기대값 표와 추가 확인 항목 전부 통과 |
| 2 | `policy.ts`와 단위 테스트 | 7절 기대 결과와 일치 |
| 3 | HspClient 인터페이스, mock, live 연결 확인 | mock으로 결제 한 건이 finalized까지 진행. live는 도구 8개 조회까지 |
| 4 | 판매·구매 에이전트, 장면 1, 3, 4 (anvil + mock) | 스크립트가 끝까지 실행되고 점수가 기대값과 일치 |
| 5 | 장면 2, 5 | 위와 같음 |
| 6 | HSK 테스트넷 배포, IP 승인 후 live HSP로 재실행 | 탐색기에서 컨트랙트 확인, HSP 결제 기록(flow_id, 거래 해시) 확보 |
| 7 | 장부 화면, README, 메인넷 배포 스크립트 | 영상 녹화 가능한 상태 |

4단계까지가 최소 제출 범위다. 일정이 밀리면 빼는 순서는 장부 화면 → 장면 2 → 장면 5다.

## 13. 환경 변수 (.env.example)

```
HSP_MODE=mock                 # mock | live
HSP_MCP_URL=https://mcp-qa.hashkeymerchant.com/
TEAM_NAME=                    # HSP merchant_name, 생성과 조회에 같은 값
LEDGER_RPC_URL=               # anvil, HSK 테스트넷 또는 메인넷
LEDGER_ADDRESS=
DAY_LENGTH_SECONDS=60
SELLER_CONSERVATIVE_KEY=      # 테스트 전용 지갑
SELLER_AGGRESSIVE_KEY=
BUYER_A_KEY=
BUYER_B_KEY=
FAKE_SELLER_KEY=              # 장면 2용
ANTHROPIC_API_KEY=            # 선택
```

## 14. 고정 정보

| 항목 | 값 |
| --- | --- |
| HSK 메인넷 | 체인 ID 177, RPC https://mainnet.hsk.xyz, 탐색기 https://hsk.blockscout.com |
| HSK 테스트넷 | 체인 ID 133, RPC https://testnet.hsk.xyz, 탐색기 https://testnet-explorer.hsk.xyz |
| HSP MCP | https://mcp-qa.hashkeymerchant.com/ , 설정 키 `hsp-agentic-payment` |
| HSP 가이드 | https://dorahacks.io/hackathon/hskchainseoul/agentic-payment-guide |
| 테스트 토큰 안내 | https://dorahacks.io/hackathon/hskchainseoul/testnet-faucet-&-tokens |
| HSP API 문서 | https://hashkey-merchant.github.io/#/ |

## 15. README에 반드시 적을 것

- 한 줄 소개와 차별점 세 가지
- 실행 방법
- 컨트랙트 주소와 탐색기 링크 (테스트넷, 배포했으면 메인넷)
- HSP 결제 기록: flow_id, 거래 해시, 실행 네트워크
- 무엇이 실제 실행이고 무엇이 모의 실행인지
- 이번 범위에서 뺀 것: 사용량 기반 후불, 담보, 연체 이자, 시간 경과에 따른 감점 소멸, 구매자의 이의 제기, 거래 금액 비공개
