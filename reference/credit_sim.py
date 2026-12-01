"""Simulation that checks the OpenTab credit score and the demo scenario.

It is the reference for the contract tests. In the same scenario the contract must produce the same scores and limits.

Scoring rules
- Starts at 400 points; the result is clamped to 0 to 1000.
- Bonuses count only records from counterparties (creditors) the assessor trusts.
  - Payment completed on time: +50 each, up to +300. At least 1 USDC each, up to 3 per counterparty.
  - Distinct counterparties: +50 each, up to +150.
  - Guaranteed IOU repaid normally: +30 each, up to +150.
- Penalties count all records.
  - -60 per late repayment, -80 per guarantor payment on a guaranteed IOU, -300 per default.
  - -50 if the outstanding balance (including amounts under guarantee) exceeds half of the total paid.
"""
from dataclasses import dataclass, field

MIN_AMOUNT = 1.0          # minimum payment amount that counts toward the score (USDC)
PER_PARTY_CAP = 3         # cap on counted payments per counterparty
BASE = 400


@dataclass
class Agent:
    name: str
    payments: list = field(default_factory=list)    # (creditor, amount, on_time)
    g_success: list = field(default_factory=list)   # creditor of each guaranteed IOU that was repaid normally
    late: int = 0          # late repayments (all records)
    defaults: int = 0      # defaults (all records)
    g_called: int = 0      # guarantor payments made on guaranteed IOUs (all records)
    own_debt: float = 0.0  # outstanding balance of the agent's own IOUs
    g_debt: float = 0.0    # amount under guarantee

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
        """trusted: set of counterparties whose records earn bonuses. None means all records."""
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
    "Conservative": dict(min_score=650, need_no_late=True,
                 limit=lambda a, t: 2 * a.avg_paid(t), days=3),
    "Aggressive": dict(min_score=600, need_no_late=False,
                 limit=lambda a, t: a.cum_paid(t), days=7),
}
TRUSTED = {"Conservative", "Aggressive"}
GUARANTEE_RATIO = 0.5


def assess(seller, agent, request, guarantor=None):
    p = SELLERS[seller]
    sc = agent.score(TRUSTED)
    if agent.defaults > 0:
        return f"rejected (default on record), score {sc}"
    eligible = sc >= p["min_score"] and not (p["need_no_late"] and agent.late > 0)
    if eligible:
        limit = p["limit"](agent, TRUSTED)
        avail = limit - agent.outstanding()
        if request <= avail:
            return f"approved {request}, score {sc}, limit {limit}, available {avail}, term {p['days']} days"
        return f"reduced offer {avail} (requested {request}), score {sc}, limit {limit}, outstanding {agent.outstanding()}"
    if guarantor is not None:
        gsc = guarantor.score(TRUSTED)
        g_ok = (guarantor.defaults == 0 and gsc >= p["min_score"]
                and not (p["need_no_late"] and guarantor.late > 0))
        g_limit = p["limit"](guarantor, TRUSTED)
        g_cap = GUARANTEE_RATIO * g_limit
        g_avail = min(g_cap, g_limit - guarantor.outstanding())
        if g_ok and request <= g_avail:
            return (f"approved with a guarantee {request}, own score {sc}, guarantor score {gsc}, "
                    f"guarantor limit {g_limit}, can guarantee {g_cap}, term 1 day")
        return f"guarantee rejected, guarantor score {gsc}, can guarantee {g_avail}"
    return f"rejected (score too low), score {sc} < {p['min_score']}"


def show(tag, *agents):
    print(f"[{tag}]")
    for a in agents:
        print(f"   {a.name}: seller-view score {a.score(TRUSTED)}, all-records score {a.score()}, "
              f"total paid {a.cum_paid(TRUSTED)}, outstanding {a.outstanding()}")


def main():
    A, B = Agent("A"), Agent("B")
    BASIC, PREMIUM = 2.0, 5.0

    # Seed: A makes 3 prepayments (Conservative 2, Aggressive 1)
    A.payments += [("Conservative", BASIC, True), ("Conservative", BASIC, True), ("Aggressive", BASIC, True)]
    show("After seed", A, B)
    assert A.score(TRUSTED) == 650 and B.score(TRUSTED) == 400

    # Scene 1: B asks to pay later -> rejected -> prepays Conservative
    print("Scene 1 Conservative:", assess("Conservative", B, BASIC))
    print("Scene 1 Aggressive:", assess("Aggressive", B, BASIC))
    B.payments.append(("Conservative", BASIC, True))
    show("After scene 1", A, B)
    assert B.score(TRUSTED) == 500

    # Scene 2: a fake seller records 5 completed payments by B
    B.payments += [("Fake seller", BASIC, True)] * 5
    show("After scene 2, fake records", B)
    print("Scene 2 Conservative:", assess("Conservative", B, BASIC))
    print("Scene 2 Aggressive:", assess("Aggressive", B, BASIC))
    assert B.score() == 700 and B.score(TRUSTED) == 500

    # Scene 3: A asks to pay later, IOU of 2 with Conservative
    print("Scene 3 Conservative:", assess("Conservative", A, BASIC))
    print("Scene 3 Aggressive:", assess("Aggressive", A, BASIC))
    A.own_debt += BASIC
    show("After scene 3", A)

    # Scene 4: A requests 5 from Aggressive -> only up to 4. Then repays Conservative
    print("Scene 4 Aggressive:", assess("Aggressive", A, PREMIUM))
    A.own_debt -= BASIC
    A.payments.append(("Conservative", BASIC, True))
    show("After scene 4, repayment", A)
    assert A.score(TRUSTED) == 700

    # Scene 5: B takes an IOU of 2 with Conservative on A's guarantee -> default -> A pays as guarantor
    print("Scene 5 Conservative (no guarantee):", assess("Conservative", B, BASIC))
    print("Scene 5 Conservative (guaranteed by A):", assess("Conservative", B, BASIC, guarantor=A))
    B.own_debt += BASIC
    A.g_debt += BASIC
    show("After scene 5, IOU opened", A, B)
    B.defaults += 1
    B.own_debt -= BASIC
    A.g_debt -= BASIC
    A.g_called += 1
    show("After scene 5, guarantor payment", A, B)
    assert A.score(TRUSTED) == 620 and B.score(TRUSTED) == 200
    print("Afterwards A at Conservative:", assess("Conservative", A, BASIC))
    print("Afterwards A at Aggressive:", assess("Aggressive", A, BASIC))
    print("Afterwards B at Aggressive:", assess("Aggressive", B, BASIC))

    # Boundary checks
    M = Agent("Max score")
    M.payments = [(f"s{i}", 2.0, True) for i in range(3) for _ in range(3)]
    M.g_success = ["s0"] * 5
    assert M.score() == 1000
    S = Agent("Small payments")
    S.payments = [("Conservative", 0.01, True)] * 50
    assert S.score(TRUSTED) == 400          # many small payments do not count toward the score
    G = Agent("Fake guarantee")
    G.g_success = ["Fake seller"] * 5
    assert G.score(TRUSTED) == 400          # a successful guarantee with a fake seller earns no bonus
    print("Boundary checks passed: max score 1000, many small payments 400, no bonus for a fake guarantee")
    print("Test USDC needed: A", 3 * BASIC + BASIC + BASIC, "/ B", BASIC)


if __name__ == "__main__":
    main()
