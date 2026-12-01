"""외상 장부 신용 점수와 데모 시나리오 검증용 시뮬레이션.

컨트랙트 테스트의 기준값이다. 같은 시나리오에서 컨트랙트가 같은 점수와 한도를 내야 한다.

점수 규칙
- 시작 400점, 결과는 0~1000으로 자른다.
- 가점은 평가자가 신뢰하는 거래 상대(creditor)의 기록만 반영한다.
  - 기한 내 결제 완료: 1건당 +50, 최대 +300. 건당 1 USDC 이상, 상대 1곳당 3건까지.
  - 서로 다른 거래 상대: 1곳당 +50, 최대 +150.
  - 보증한 외상이 정상 상환됨: 1건당 +30, 최대 +150.
- 감점은 전체 기록을 반영한다.
  - 연체 1건당 -60, 보증한 외상을 대납 1건당 -80, 부도 1건당 -300.
  - 미결제 잔액(보증 중인 금액 포함)이 누적 결제액의 절반을 넘으면 -50.
"""
from dataclasses import dataclass, field

MIN_AMOUNT = 1.0          # 점수에 반영되는 결제의 최소 금액 (USDC)
PER_PARTY_CAP = 3         # 거래 상대 1곳당 인정 건수 상한
BASE = 400


@dataclass
class Agent:
    name: str
    payments: list = field(default_factory=list)    # (creditor, amount, on_time)
    g_success: list = field(default_factory=list)   # 보증한 외상이 정상 상환된 건의 creditor
    late: int = 0          # 연체 건수 (전체 기록)
    defaults: int = 0      # 부도 건수 (전체 기록)
    g_called: int = 0      # 보증한 외상을 대납한 건수 (전체 기록)
    own_debt: float = 0.0  # 본인 외상 미결제 잔액
    g_debt: float = 0.0    # 보증 중인 금액

    def outstanding(self):
        return self.own_debt + self.g_debt

    def _payments(self, trusted):
        return [p for p in self.payments if trusted is None or p[0] in trusted]

    def cum_paid(self, trusted=None):
        return sum(a for _, a, _ in self._payments(trusted))

    def avg_paid(self, trusted=None):
        ps = self._payments(trusted)
        return self.cum_paid(trusted) / len(ps) if ps else 0.0

    def score(self, trusted=None):
        """trusted: 가점에 반영할 거래 상대 집합. None이면 전체 기록."""
        ps = self._payments(trusted)
        per = {}
        for c, amount, on_time in ps:
            if on_time and amount >= MIN_AMOUNT:
                per[c] = per.get(c, 0) + 1
        counted = sum(min(PER_PARTY_CAP, n) for n in per.values())
        gs = [c for c in self.g_success if trusted is None or c in trusted]
        s = BASE
        s += min(300, 50 * counted)
        s += min(150, 50 * len(per))
        s += min(150, 30 * len(gs))
        s -= 60 * self.late
        s -= 80 * self.g_called
        s -= 300 * self.defaults
        if self.outstanding() > 0.5 * self.cum_paid(trusted):
            s -= 50
        return max(0, min(1000, s))


SELLERS = {
    "보수형": dict(min_score=650, need_no_late=True,
                 limit=lambda a, t: 2 * a.avg_paid(t), days=3),
    "공격형": dict(min_score=600, need_no_late=False,
                 limit=lambda a, t: a.cum_paid(t), days=7),
}
TRUSTED = {"보수형", "공격형"}
GUARANTEE_RATIO = 0.5


def assess(seller, agent, request, guarantor=None):
    p = SELLERS[seller]
    sc = agent.score(TRUSTED)
    if agent.defaults > 0:
        return f"거절(부도 이력), 점수 {sc}"
    eligible = sc >= p["min_score"] and not (p["need_no_late"] and agent.late > 0)
    if eligible:
        limit = p["limit"](agent, TRUSTED)
        avail = limit - agent.outstanding()
        if request <= avail:
            return f"승인 {request}, 점수 {sc}, 한도 {limit}, 가용 {avail}, 기한 {p['days']}일"
        return f"축소 제시 {avail} (요청 {request}), 점수 {sc}, 한도 {limit}, 미결제 {agent.outstanding()}"
    if guarantor is not None:
        gsc = guarantor.score(TRUSTED)
        g_ok = (guarantor.defaults == 0 and gsc >= p["min_score"]
                and not (p["need_no_late"] and guarantor.late > 0))
        g_limit = p["limit"](guarantor, TRUSTED)
        g_cap = GUARANTEE_RATIO * g_limit
        g_avail = min(g_cap, g_limit - guarantor.outstanding())
        if g_ok and request <= g_avail:
            return (f"보증 승인 {request}, 본인 점수 {sc}, 보증인 점수 {gsc}, "
                    f"보증인 한도 {g_limit}, 보증 가능 {g_cap}, 기한 1일")
        return f"보증 거절, 보증인 점수 {gsc}, 보증 가능 {g_avail}"
    return f"거절(점수 미달), 점수 {sc} < {p['min_score']}"


def show(tag, *agents):
    print(f"[{tag}]")
    for a in agents:
        print(f"   {a.name}: 점수(판매자 기준) {a.score(TRUSTED)}, 점수(전체 기록) {a.score()}, "
              f"누적 결제 {a.cum_paid(TRUSTED)}, 미결제 {a.outstanding()}")


def main():
    A, B = Agent("A"), Agent("B")
    BASIC, PREMIUM = 2.0, 5.0

    # 사전: A가 선불 3건 (보수형 2, 공격형 1)
    A.payments += [("보수형", BASIC, True), ("보수형", BASIC, True), ("공격형", BASIC, True)]
    show("사전 준비 후", A, B)
    assert A.score(TRUSTED) == 650 and B.score(TRUSTED) == 400

    # 장면 1: B 후불 요청 -> 거절 -> 보수형에게 선불
    print("장면1 보수형:", assess("보수형", B, BASIC))
    print("장면1 공격형:", assess("공격형", B, BASIC))
    B.payments.append(("보수형", BASIC, True))
    show("장면 1 후", A, B)
    assert B.score(TRUSTED) == 500

    # 장면 2: 가짜 판매자가 B의 결제 완료 5건 기록
    B.payments += [("가짜판매자", BASIC, True)] * 5
    show("장면 2 가짜 기록 후", B)
    print("장면2 보수형:", assess("보수형", B, BASIC))
    print("장면2 공격형:", assess("공격형", B, BASIC))
    assert B.score() == 700 and B.score(TRUSTED) == 500

    # 장면 3: A 후불 요청, 보수형에게 외상 2
    print("장면3 보수형:", assess("보수형", A, BASIC))
    print("장면3 공격형:", assess("공격형", A, BASIC))
    A.own_debt += BASIC
    show("장면 3 후", A)

    # 장면 4: A가 공격형에게 5 요청 -> 4까지만. 이후 보수형에 상환
    print("장면4 공격형:", assess("공격형", A, PREMIUM))
    A.own_debt -= BASIC
    A.payments.append(("보수형", BASIC, True))
    show("장면 4 상환 후", A)
    assert A.score(TRUSTED) == 700

    # 장면 5: B가 A 보증으로 보수형에게 외상 2 -> 부도 -> A 대납
    print("장면5 보수형(보증 없음):", assess("보수형", B, BASIC))
    print("장면5 보수형(A 보증):", assess("보수형", B, BASIC, guarantor=A))
    B.own_debt += BASIC
    A.g_debt += BASIC
    show("장면 5 외상 개설 후", A, B)
    B.defaults += 1
    B.own_debt -= BASIC
    A.g_debt -= BASIC
    A.g_called += 1
    show("장면 5 대납 후", A, B)
    assert A.score(TRUSTED) == 620 and B.score(TRUSTED) == 200
    print("이후 A 보수형:", assess("보수형", A, BASIC))
    print("이후 A 공격형:", assess("공격형", A, BASIC))
    print("이후 B 공격형:", assess("공격형", B, BASIC))

    # 경계 확인
    M = Agent("만점")
    M.payments = [(f"s{i}", 2.0, True) for i in range(3) for _ in range(3)]
    M.g_success = ["s0"] * 5
    assert M.score() == 1000
    S = Agent("소액")
    S.payments = [("보수형", 0.01, True)] * 50
    assert S.score(TRUSTED) == 400          # 소액 다건은 점수에 반영되지 않음
    G = Agent("가짜보증")
    G.g_success = ["가짜판매자"] * 5
    assert G.score(TRUSTED) == 400          # 가짜 판매자와의 보증 성공은 가점 없음
    print("경계 확인 통과: 만점 1000, 소액 다건 400, 가짜 보증 가점 없음")
    print("필요한 테스트 USDC: A", 3 * BASIC + BASIC + BASIC, "/ B", BASIC)


if __name__ == "__main__":
    main()
