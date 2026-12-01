# 외상 장부 (가칭)

AI 에이전트 사이의 후불(외상) 거래를 가능하게 하는 공용 신용 장부와, 그 장부를 쓰는 판매·구매 에이전트.

HSK Chain Horizon Hackathon · Seoul, 트랙 2 (Agent Payments & A2A Settlement) 출품작이다.

장부 컨트랙트가 결제 완료, 외상, 연체, 부도, 보증을 기록하고 에이전트마다 신용 점수(0~1000)를 계산한다.
판매 에이전트는 그 점수와 자기 기준으로 외상 한도와 기한을 정한다. 실제 돈은 HSP(HashKey Settlement Platform)로 움직이고, 장부는 자금을 보관하지 않는다.

## 차별점 세 가지

1. **보증.** 이력이 없는 에이전트가 이력 있는 에이전트의 보증으로 외상을 받는다. 부도가 나면 채무가 보증인에게 넘어가고 보증인이 대납한다.
2. **총 미결제 잔액.** 한 판매자에게 진 외상만 보지 않는다. 다른 판매자에게 진 외상과 보증 중인 금액까지 합쳐서 한도를 판단한다.
3. **판매자 기준 점수.** 가점은 판매자가 신뢰하는 거래 상대의 기록만 반영한다. 아무나 장부에 기록할 수 있지만, 가짜 판매자가 올린 기록은 심사에 통하지 않는다.

## 현재 상태

| 항목 | 상태 |
| --- | --- |
| 컨트랙트와 테스트 (`forge test`, 30개) | 통과 |
| 심사 규칙, HSP mock, 전 구간 시나리오 (`npm test`, 75개) | 통과 |
| 사전 준비 + 장면 1~5, anvil + **모의 HSP** | 실행 확인. 모든 점수와 판정이 기대값과 일치 |
| 사전 준비 + 장면 1~5, **HSK 테스트넷** + **모의 HSP** | 실행 확인 (221초, 기한과 유예는 실제로 기다림). 모든 점수와 판정이 기대값과 일치 |
| 실제 HSP 연결 (`npm run hsp:check`) | 접속 확인. 도구 8개와 입력 스키마, `get_chain_config`를 조회함 (2026-12-01) |
| 실제 HSP 주문 생성과 결제 준비 (`npm run hsp:probe`) | 실제 서버로 확인 (2026-12-01). 서명할 데이터의 수취·지불 주소, 금액, 토큰, 체인 검증 통과 |
| 실제 HSP 결제 (서명, 제출) | 점검용 1건 성공 (2026-12-01). Sepolia에서 거래 확정 확인 |
| HSP에서 `payment-finalized` 확인 | HSP 게이트웨이의 결제 기록에서는 확인됨. MCP 도구 `query_payment`로는 확인 불가 (완료된 주문을 조회하면 30001, 유효 기한이 지난 주문을 조회하면 `payment timeout`. 아래 설명) |
| 사전 준비 + 장면 1~5, **HSK 테스트넷** + **실제 HSP** | 실행 확인 (2026-12-01). 실제 결제 6건이 모두 확정되어 장부에 기록됨. 모든 점수와 판정이 기대값과 일치. 장면 1에서 한 번 멈췄고 이어받아 끝냄 (아래 "데모 시나리오의 결제") |
| HSK 테스트넷 배포 | 리허설용(기록은 모의 HSP 결제)과 실제 HSP 실행용, 두 장부를 배포함 |
| 메인넷 배포 | 미배포 (데모 선발 시. 스크립트는 준비됨) |

## 무엇이 실제 실행이고 무엇이 모의 실행인가

| 구성 요소 | 지금까지의 실행 |
| --- | --- |
| 장부 컨트랙트 (기록, 점수, 서명 검증) | 실제 컨트랙트 코드. 로컬 anvil 체인과 HSK 테스트넷에서 실행 |
| 판매자 심사 (승인, 한도, 기한) | 실제 코드 (`agents/src/policy.ts`). LLM은 관여하지 않음 |
| 외상 약정 서명 (EIP-712) | 실제 서명, 컨트랙트가 검증 |
| HSP 결제 | **모의 실행.** `agents/src/hsp/mock.ts`가 HSP 도구 8개를 흉내 낸다. 실제 결제와 토큰 이동은 없다 |
| 시간 경과 (기한, 유예) | anvil에서는 시간을 앞으로 돌린다. 테스트넷에서는 실제로 기다린다 |
| 협상 문장과 근거 설명 | `ANTHROPIC_API_KEY`가 없으면 고정 문장 템플릿 |

모의 실행은 감추지 않는다.

- 모든 로그 줄에 `[HSP mock]` 또는 `[HSP live]`가 붙고, JSON 로그에는 `"hsp": "mock" | "live"`가 들어간다.
- 모의 결제의 식별자는 `mock-flow-…`, `mock-tx-…`로 시작한다.
- 장부에 올리는 `paymentRef`는 `keccak256("hsp:<mode>:<flow_id>")`다. 원문이 `hsp:mock:…`이면 모의 결제다. 원문은 `runs/*.jsonl`에 남는다.
- 장부 화면은 결제 기록마다 `HSP 실제 / HSP 모의 / HSP 없음 / 확인 불가`를 표시한다.

실제 HSP 서버에는 접속해서 도구 8개의 입력 스키마와 `get_chain_config`를 조회했다. 호출 인자는 그 스키마에 맞췄다 (주문은 CartMandate, 결제 토큰과 결제 방식은 `get_chain_config` 응답에서 고른다). 스키마 요약은 `agents/src/hsp/live-schema.snapshot.json`에 있고, 모의 구현이 같은 인자 이름을 쓰는지 테스트가 비교한다.

결제에 쓰는 도구 7개(`get_chain_config`, `create_order`, `get_order`, `prepare_payment`, `finalize_payment`, `submit_payment`, `query_payment`)는 실제 서버에서 호출해 응답을 확인했다. `estimate_fee`는 쓰지 않는다 (`prepare_payment`가 안에서 부른다). 응답에 필요한 필드가 없으면 응답 전체를 보여주며 멈춘다(값을 지어내지 않는다).

결제 토큰은 Ethereum Sepolia의 USDC(`0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238`)이고 결제 방식은 `eip3009`다. 구매자는 서명만 하면 되고 토큰 승인과 가스가 필요 없다.

## 실행 방법

필요한 것: Node 20 이상, [Foundry](https://getfoundry.sh) (`forge`, `anvil`).

```bash
git clone --recursive https://github.com/drakedog-kr/opentab.git
```

```bash
cd opentab && npm install
```

### 테스트

```bash
npm run test:contracts
```

```bash
npm test
```

### 데모 (로컬 체인 + 모의 HSP)

`.env` 없이 바로 돌아간다. anvil을 직접 띄우고 컨트랙트를 배포한 뒤 사전 준비와 장면 1~5를 연속 실행한다.

```bash
AUTO_APPROVE=1 npm run demo
```

- `AUTO_APPROVE=1`을 빼면 서명 전과 제출 전에 터미널에서 승인을 묻는다. 자동 승인은 모의 모드에서만 허용된다.
- `DEMO_PAUSE=1`을 주면 장면 사이에서 Enter를 기다린다.
- `npm run demo -- --scenes=seed,1,3,4`처럼 단계를 고를 수 있다. 중간에 멈췄으면 같은 환경 변수로 `--scenes=4,5`처럼 이어 한다.
- 결제를 제출한 뒤 장부에 기록하기 전에 멈췄으면 `--recover=runs/<그 실행의 로그>.jsonl`을 붙인다. 그 결제를 다시 내지 않고 이어받는다 (아래 "제출된 결제 이어받기"). 멈출 때 터미널에 이 명령이 그대로 나온다.

### 장부 화면

화면은 컨트랙트를 읽기만 한다. 체인이 살아 있어야 하므로 anvil을 따로 띄운다.

```bash
anvil
```

```bash
LEDGER_RPC_URL=http://127.0.0.1:8545 AUTO_APPROVE=1 npm run demo
```

```bash
npm run web
```

http://127.0.0.1:4300 에서 에이전트별 점수(판매자 기준, 전체 기록), 누적 결제액, 미결제 잔액, 외상 목록, 최근 이벤트를 본다.

장면을 하나씩 돌릴 수도 있다 (`LEDGER_RPC_URL`을 준 상태에서).

```bash
npx tsx scripts/seed.ts
```

```bash
npx tsx scripts/scene1.ts
```

### 테스트넷과 실제 HSP

1. `.env.example`을 `.env`로 복사하고 **테스트 전용 지갑** 키를 넣는다. 키는 `.env`에만 둔다.
2. 판매자 지갑 둘과 가짜 판매자 지갑, 배포 지갑에 HSK 테스트넷 가스가 필요하다. 구매자 지갑은 장부에 트랜잭션을 보내지 않고 서명만 한다.
3. 구매자 지갑의 결제용 테스트 USDC 충전(A 11 USDC 이상, B 3 USDC 이상. 주문은 USD 금액이고 토큰 수량은 HSP 환율로 정해져, 실제 실행에서는 2 USD 주문에 2.0002~2.0006 USDC가 나갔다)과 토큰 승인은 사람이 미리 해 둔다. 에이전트가 대신 하지 않는다.
4. 장부를 배포하고 주소를 `.env`의 `LEDGER_ADDRESS`에 넣는다.

```bash
cd contracts && source ../.env && DAY_LENGTH_SECONDS=60 forge script script/Deploy.s.sol --rpc-url hsk_testnet --private-key $DEPLOYER_KEY --broadcast
```

5. 준비 상태를 점검한다. 지갑별 가스와 테스트 USDC 잔액, 장부 주소, HSP 서버 상태를 읽기만 해서 보여 준다.

```bash
npm run preflight
```

6. HSP 연결을 확인한다. 도구 8개와 입력 스키마를 출력한다. 차단되면(403) 재시도하지 않고 알린다.

```bash
npm run hsp:check
```

7. 결제 한 건으로 응답 형식과 확정 시간을 확인한다. 장부에는 기록하지 않는다. `--pay` 없이 돌리면 주문 생성과 결제 준비까지만 하고 서명과 제출은 하지 않는다.

```bash
npm run hsp:probe
```

```bash
npm run hsp:probe -- --pay
```

8. `.env`에서 `HSP_MODE=live`, `TEAM_NAME`, `LEDGER_RPC_URL=https://testnet.hsk.xyz`를 채우고 데모를 돌린다. live에서는 자동 승인이 막혀 있어 매 결제마다 사람이 승인한다.

`DAY_LENGTH_SECONDS`(하루의 길이)는 HSP 결제 확정에 걸리는 시간을 먼저 재고 정한다. 장면 4의 상환은 3일 안에, 장면 5의 대납은 3일 안에 확정돼야 한다. 점검용 결제에서 Sepolia 확정까지 약 18분이 걸렸으므로 하루는 900초(기한 45분) 정도가 적당하다. 그러면 전체 실행에 2시간 가까이 걸린다.

메인넷 배포는 `--rpc-url hsk_mainnet`과 `DAY_LENGTH_SECONDS=86400`으로 같은 스크립트를 쓴다.

## 컨트랙트 주소

| 네트워크 | 주소 | 탐색기 |
| --- | --- | --- |
| HSK 테스트넷 (체인 ID 133), 리허설용 | `0x93CA7cDA2DEf7F47754d8aC8138e5Df0894cc68e` | https://testnet-explorer.hskchain.net/address/0x93CA7cDA2DEf7F47754d8aC8138e5Df0894cc68e |
| HSK 테스트넷 (체인 ID 133), 실제 HSP 실행용 | `0x60256489f1b4Ba51266E1D71F482BfA0Fb435259` (하루 = 900초) | https://testnet-explorer.hskchain.net/address/0x60256489f1b4Ba51266E1D71F482BfA0Fb435259 |
| HSK 메인넷 (체인 ID 177) | 미배포 | https://hsk.blockscout.com |

리허설용 장부는 하루를 60초로 배포했다 (배포 거래 `0x7ac8dd58cedc649f71559360cd3b7b5e5a53280295fe268a43b7f142ee53edcc`, 블록 36464778).
여기에 올라간 결제 기록 6건은 **모의 HSP 결제**다 (`paymentRef` 원문이 `hsp:mock:…`). 가짜 판매자의 기록 5건은 장면 2에서 일부러 올린 것이다.
실제 HSP 결제는 이 장부에 섞지 않고, 새로 배포한 장부에 기록한다.

## HSP 결제 기록

### 점검용 결제 (장부에 기록하지 않음)

`npm run hsp:probe -- --pay`로 실제 결제 한 건을 따라가 봤다. 구매자 A가 보수형 판매자에게 1 USD를 냈다.

| 항목 | 값 |
| --- | --- |
| flow_id | `20d84d4b-bfd1-459e-8852-ac69d09e3a35` |
| payment_request_id | `PAY-mx4i975e-e2fef443` |
| 실행 네트워크 | Ethereum Sepolia (USDC, eip3009) |
| 거래 해시 | `0x978b2eb2743e87a3b74aa34765682649108a0935e4e23d3020ac8439ffd5fcd4` |
| 낸 금액 | 1.000101 USDC (1 USD, HSP 환율 0.9999) |
| HSP 상태 | 제출 직후 `payment-submitted`, 27초 뒤 `payment-included`, 약 3분 9초 뒤 `payment-safe` |

Sepolia에서 이 거래가 성공했고 확정(finalized)된 것을 직접 확인했다.

### 확정된 결제를 `query_payment`로 조회하면 30001이 나온다

결제가 확정된 바로 그 시각(`completed_at` 17:57:47+08:00)부터, 이 주문에 대한 MCP 도구 `query_payment`와 `get_order`가 `gateway code 30001: payment invalid`를 돌려준다. 조건을 바꿔 가며 조회해서 확인한 내용이다.

| 조회 | 결과 |
| --- | --- |
| 없는 flow_id | `gateway status 404: code 10003: payment not found` (30001이 아님) |
| 결제 안 한 주문, 틀린 팀 이름 | 오류 없음. `attribution_verified: false` |
| 결제 안 한 주문, 맞는 팀 이름 | 정상 (`payment-required`) |
| 확정된 주문 (팀 이름이 맞든 틀리든, flow_id로든 payment_request_id로든) | `gateway code 30001: payment invalid` |

HSP 게이트웨이를 직접 보면 원인이 드러난다. `create_order`가 돌려준 `payment_url`의 결제 페이지가 쓰는 두 API의 응답이 갈린다.

| 게이트웨이 API | 확정된 주문의 응답 |
| --- | --- |
| `GET /api/v1/payment/flow/{flow_id}` (결제 기록) | 정상. `status: payment-finalized`, `status_reason: Block finalized` |
| `GET /api/v1/payment/cart-mandate/flow/{flow_id}` (주문 내용) | `{"code":30001,"msg":"payment invalid"}` |

즉 HSP는 이 결제를 `payment-finalized`로 정상 처리했다. 다만 한 번 결제가 끝난 주문은 주문 내용 API가 30001을 돌려주고, MCP의 `query_payment`와 `get_order`가 그 오류를 그대로 내보내는 것으로 보인다. 팀 이름이나 우리 주문 형식과는 무관하다. (30001의 뜻은 문서에 없다. 결제 페이지의 코드는 이 코드를 "Payment authorization invalid"로 표시한다.)

### 유효 기한이 지난 주문을 조회하면 `payment timeout`이 나온다

실제 실행에서 한 번 겪었다 (2026-12-01, 장면 1의 B 선불). 주문에는 유효 기한(`cart_expiry`, 우리는 주문 생성 후 2시간으로 준다)이 있다. 사람의 승인이 늦어져 기한이 끝나기 78초 전에 결제가 제출됐고, 결제는 체인에 정상으로 들어갔다. 그런데 기한이 지난 순간부터 `query_payment`가 `gateway code 10003: payment timeout`을 돌려줬다. 30001 때와 같은 모양이다.

| 게이트웨이 API | 기한이 지난 뒤의 응답 |
| --- | --- |
| `GET /api/v1/payment/flow/{flow_id}` (결제 기록) | 정상. `payment-included` → `payment-safe` → … 로 계속 갱신됨 |
| `GET /api/v1/payment/cart-mandate/flow/{flow_id}` (주문 내용) | `{"code":10003,"msg":"payment timeout"}` |

해커톤 운영팀에 문의해 받은 답(2026-12-01): 체인에서 확정된 Sepolia 결제가 `cart_expiry` 뒤에 "payment timeout"이나 "payment invalid"로 조회되는 문의를 여러 팀에게서 받았고, 이런 결제도 팀 실적에 그대로 들어간다. 집계는 `merchant_name` 기준이라 flow_id나 거래 해시를 따로 낼 필요가 없다.

이 일을 계기로 두 가지를 바꿨다.

- 구매 에이전트는 사람의 승인을 받은 뒤 주문의 남은 유효 시간을 다시 본다. 30분이 안 남았으면 서명도 제출도 하지 않고 판매자에게 새 주문을 받아 다시 승인을 묻는다.
- 판매 에이전트는 `payment timeout`을 30001과 같은 "주문 조회 오류"로 다룬다. 기본 동작에서는 확정을 확인하지 못했다고 알리고 멈추고, 대체 경로가 켜져 있으면 아래 방법으로 확정을 확인한다.

### 결제 확정을 확인하는 방법

기본 동작은 브리프대로다. 판매자는 MCP 도구 `query_payment`가 `payment-finalized`를 돌려줄 때만 장부에 기록한다. 위 오류가 나면 "확정을 확인하지 못했다"고 알리고 멈춘다. 위 현상 때문에 지금의 HSP 테스트 서버에서는 기본 동작으로 실제 결제를 기록할 수 없다.

대체 경로는 기본으로 꺼져 있고 `.env`의 `HSP_FINALITY_FALLBACK`으로 켠다. `query_payment`가 주문 조회 오류(30001 `payment invalid`, `payment timeout`)를 낼 때만 쓰인다. 값은 쉼표로 둘 다 줄 수 있고, 준 항목은 모두 통과해야 기록한다.

- `gateway`: HSP 게이트웨이의 결제 기록(`GET /api/v1/payment/flow/{flow_id}`)에서 `payment-finalized`를 확인한다. HSP 자신의 상태이므로 "HSP가 확정이라고 할 때만 기록"이라는 원칙은 그대로다. 주문 번호와 거래 해시가 이 주문의 것인지 대조한다.
- `onchain`: 결제 체인에서 직접 확인한다. 그 거래가 성공했는지, 결제 토큰이 구매자 주소에서 판매자 주소로 주문 금액만큼 옮겨졌는지, 그 블록이 체인의 확정(finalized) 블록 이하인지.

대체 경로로 기록하면 로그의 `finality_source`에 `hsp-gateway`, `onchain`, `hsp-gateway+onchain` 중 하나가 남고, `query_payment`가 마지막으로 준 상태와 오류도 함께 남는다. `query_payment`가 정상으로 돌아오면 대체 경로가 켜져 있어도 그 응답을 쓴다 (`finality_source: hsp`).

위 점검용 결제에 돌려 본 결과: 기본은 30001로 멈추고, `gateway`와 `gateway,onchain`은 둘 다 확정을 확인하고 판매 측 검증(수취·지불 주소, 토큰, 주문 번호, 금액)을 통과했다.

### 제출된 결제 이어받기

판매 에이전트의 주문 기록은 메모리에만 있다. 결제가 제출된 뒤 장부에 기록되기 전에 프로세스가 끝나면(오류, 중단) 그 주문을 아는 쪽이 없어진다. 돈은 나갔는데 기록이 없는 상태다.

`npm run demo -- --recover=runs/<앞선 실행>.jsonl --scenes=…`은 앞선 실행의 로그에서 "제출됐지만 장부 기록이 없는 결제"를 찾아 그 주문을 판매 에이전트에게 다시 넘겨준다.

- 결제를 다시 내지 않는다. 새로 서명하거나 제출하는 것이 없다.
- 로그의 내용만 믿고 기록하지 않는다. 확정 확인(위 방법)과 주문 대조(수취·지불 주소, 토큰, 주문 번호, 금액)는 판매 에이전트가 평소와 똑같이 다시 한다.
- 이미 장부에 기록된 결제(같은 `paymentRef`)는 건너뛴다.

### 데모 시나리오의 결제

실제 HSP로 실행한 결제 6건이다 (2026-12-01, 장부 `0x60256489f1b4Ba51266E1D71F482BfA0Fb435259`). 결제는 Ethereum Sepolia의 USDC로 나갔고, 장부 기록은 HSK 테스트넷에 올라갔다. `paymentRef`는 `keccak256("hsp:live:<flow_id>")`다.

| 장면 | 내용 | flow_id | 결제 거래 (Ethereum Sepolia) | 장부 기록 거래 (HSK 테스트넷) |
| --- | --- | --- | --- | --- |
| 사전 | A → 보수형 선불 2 USDC | `95d7412e-34df-4f57-b076-4153a4da3533` | `0x2109362fa07d7c05eb06871aeb9cc29634cc7dae9254b5262ed873978efde97b` | `0x1dc23fa7ca999b0e66ad051145048b1101f597d4c0f4adda30287def9c4347c2` |
| 사전 | A → 보수형 선불 2 USDC | `4ea8beda-1de3-4dde-b15c-c3cb870f5ae0` | `0x0477afb763b0206f3735c55768707ece4d0145ce83ce99ea78533614620d0098` | `0x5e108aac1f6e87a20687f39e29d30732bca4eb1b564058e0b1e1d448863e6568` |
| 사전 | A → 공격형 선불 2 USDC | `97f75a1a-2d1d-468b-8310-e51663231d51` | `0xd58dca61901776c508fa4bdb4bba59a907a2fc9a6f9bc24bae9e90ae2841a9fd` | `0x50732f1b9ee4bc53df1df8ec4387a047ccc7980c4b8fb3a1e93788dafb9cb5f9` |
| 1 | B → 보수형 선불 2 USDC | `86b1fef0-9737-4d7a-b188-db9ccad11e03` | `0x038190b0ca00070cac3c65b696d2bd67ac014c8cc6936a7977e80158c00b5325` | `0x133e8402aa76a01dbe3fbaee4e34894b5ad9a67344d3296cc0ad95142278c5cd` |
| 4 | A → 보수형 상환 2 USDC (외상 #1) | `01f81801-7fbc-4b0b-8198-9b5bc975b49c` | `0xe055eae64fae11b64823a4e7dbacf16383d8470fc04c6e9b7318b15600786d1f` | `0xecbbbad42c173a4b44c7eb1d4e4edfac62b6b6e927542ef94fca3ef3e1d968ff` |
| 5 | A → 보수형 보증 대납 2 USDC (외상 #2) | `8b99b3bd-96c4-416f-9284-ae8c65df060e` | `0xbbde6e49026030244c2cde489f89dd2e887a8014f39198105c57f04fd256fdf7` | `0xa71abc1223b861f2045d0f07a7de4e7edcd505f2162818099a8c1ce5454859db` |

확정은 6건 모두 대체 경로(`hsp-gateway+onchain`)로 확인했다. HSP 게이트웨이의 결제 기록이 `payment-finalized`이고, Sepolia에서 그 거래가 성공했으며 확정 블록 이하일 때만 기록했다.

- 5건: `query_payment`가 `payment-safe`까지 알려 준 뒤, 확정 시점부터 30001(`payment invalid`)을 냈다.
- 장면 1의 1건: `query_payment`가 `payment-included`까지 알려 준 뒤 `payment timeout`을 냈다 (위 "유효 기한이 지난 주문"). 당시 코드는 이 오류에서 멈췄고, 고친 뒤 `--recover`로 이 결제를 다시 내지 않고 이어받아 기록했다. 그래서 실행 로그가 둘이다 (사전 준비~장면 1 제출, 이어받기~장면 5).

실행이 끝난 뒤 장부에서 직접 읽은 값: A는 판매자 기준 620점·전체 기록 620점, B는 판매자 기준 200점·전체 기록 400점, 미결제 잔액은 둘 다 0. 외상 #1은 상환 완료, 외상 #2는 보증인 대납 완료. 위 6개 `paymentRef`는 모두 사용된 것으로 표시된다. 브리프의 기대값과 같다.

## 데모 시나리오

| 장면 | 동작 | 결과 |
| --- | --- | --- |
| 사전 | A가 보수형에 2건, 공격형에 1건 선불 | A 650점 |
| 1 | 이력 없는 B가 후불 요청 → 두 판매자 거절 → 보수형에 선불 | B 500점 |
| 2 | 가짜 판매자 지갑이 B의 결제 완료 5건을 기록 → B가 다시 요청 | 전체 기록 700점, 판매자 기준 500점, 거절 |
| 3 | A가 후불 요청 → 판매자마다 다른 조건 → 보수형에 2 USDC 외상 | 보수형 4 USDC·3일, 공격형 6 USDC·7일 |
| 4 | A가 공격형에 5 USDC 외상 요청 → 축소 제시 → 보수형에 상환 | 4 USDC까지만 제시, 상환 후 A 700점 |
| 5 | B가 A 보증으로 2 USDC 외상 → 기한과 유예 경과 → 부도 → A가 대납 | B 200점, A 620점. A는 보수형 자격 상실 |

기준 수치는 `reference/credit_sim.py`다. 컨트랙트 테스트, 심사 규칙 테스트, 데모 스크립트가 모두 같은 값을 확인한다.

## 구조

```
contracts/src/CreditLedger.sol   장부 컨트랙트
contracts/test/                  컨트랙트 테스트
contracts/script/Deploy.s.sol    배포 스크립트 (테스트넷, 메인넷 공용)
agents/src/policy.ts             판매자 심사 규칙 (순수 함수)
agents/src/seller.ts             판매 에이전트 (HTTP 서버)
agents/src/buyer.ts              구매 에이전트 (보증 요청과 대납 청구를 받는 수신 서버 포함)
agents/src/ledger.ts             컨트랙트 읽기/쓰기
agents/src/hsp/client.ts         HspClient 인터페이스 (HSP 도구 8개)
agents/src/hsp/live.ts           실제 HSP MCP 서버 연결
agents/src/hsp/mock.ts           모의 구현
agents/src/hsp/flow.ts           결제 절차 (주문, 준비, 승인, 서명, 제출, 확정 대기)
agents/src/llm.ts                협상 문장과 근거 설명 (판정에는 관여하지 않음)
scripts/                         seed, scene1~5, demo
web/                             장부 화면 (읽기 전용)
reference/credit_sim.py          기준 시뮬레이션
```

## 설계 원칙

- **승인 여부, 한도, 점수는 코드가 계산한다.** LLM은 이미 확정된 판정을 문장으로 옮길 뿐이고, 그 출력은 로그와 화면에만 쓰인다.
- **장부는 자금을 보관하지 않는다.** payable 함수와 토큰 전송이 없다.
- **기록을 올리는 쪽이 채권자다.** 누구나 채권자가 될 수 있고, 어떤 채권자를 믿을지는 조회하는 쪽이 고른다(`scoreOf(agent, creditors[])`).
- **불리한 기록에는 당사자의 서명이 필요하다.** 연체, 부도, 대납은 구매자(와 보증인)가 EIP-712로 서명한 외상에서만 생긴다. 서명 없이 남의 점수를 깎을 수 없다.
- **확정된 결제만 기록한다.** 판매자가 HSP에서 `payment-finalized`를 직접 확인한 뒤에만 장부에 올린다. `payment-safe`는 확정이 아니다. 같은 `paymentRef`는 두 번 기록할 수 없다.
- **서명 전과 제출 전에 사람이 승인한다.** 수취 주소, 지불 주소, 금액을 보여 준다. 수취 주소나 금액이 구매자가 아는 값과 다르면 서명하지 않는다.

### 점수

```
점수 = 400
  + min(300, 50 × 인정 결제 건수)          기한 내, 건당 1 USDC 이상, 채권자 1곳당 3건까지
  + min(150, 50 × 인정 결제가 있는 채권자 수)
  + min(150, 30 × 보증 성공 건수)
  − 60 × 연체  − 80 × 보증 대납  − 300 × 부도        전체 기록
  − 50 (미결제 잔액 > 누적 결제액 / 2 일 때)
결과는 0~1000으로 자른다.
```

가점 세 항목은 조회자가 넘긴 채권자 목록의 기록만 센다. 감점과 미결제 잔액은 전체 기록을 본다.

### 구현하면서 정한 것

브리프에 명시되지 않아 구현에서 정한 규칙이다.

- 유예가 지난 외상은 상환으로 기록할 수 없다. 부도 처리만 가능하다. 보증인의 대납 기한이 지난 뒤의 대납도 마찬가지다.
- 보증 외상의 기한(1일)은 컨트랙트가 강제한다.
- 구매자와 보증인은 같은 약정(`IOUTerms`)에 각자 서명한다. 약정에는 `nonce`와 서명 유효 기한이 있고, 같은 약정으로는 외상을 한 번만 열 수 있다.
- 판매자는 서명된 약정을 받으면 장부를 다시 조회해 재심사한다. 이전에 준 견적을 믿지 않는다.

## 이번 범위에서 뺀 것

- 사용량 기반 후불
- 담보
- 연체 이자
- 시간 경과에 따른 감점 소멸
- 구매자의 이의 제기
- 거래 금액 비공개

## 개발 도구

구현에는 AI 코딩 도구(Claude Code)를 사용했다.
