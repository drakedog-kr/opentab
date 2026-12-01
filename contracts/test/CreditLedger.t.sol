// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {CreditLedger} from "../src/CreditLedger.sol";

/// 기대값은 reference/credit_sim.py와 같다.
contract CreditLedgerTest is Test {
    uint256 constant DAY = 60;
    uint256 constant USDC = 1_000_000;
    uint256 constant BASIC = 2 * USDC;

    CreditLedger ledger;

    address conservative = makeAddr("conservative"); // 보수형 판매자
    address aggressive = makeAddr("aggressive"); // 공격형 판매자
    address fake = makeAddr("fake"); // 가짜 판매자

    uint256 aKey = 0xA11CE;
    uint256 bKey = 0xB0B;
    address A;
    address B;

    address[] trusted;
    uint256 refSeq;
    uint256 nonceSeq;

    function setUp() public {
        vm.warp(1_800_000_000);
        ledger = new CreditLedger(DAY);
        A = vm.addr(aKey);
        B = vm.addr(bKey);
        trusted.push(conservative);
        trusted.push(aggressive);
    }

    // ------------------------------------------------------------ 도우미

    function _ref() internal returns (bytes32) {
        return keccak256(abi.encode("ref", ++refSeq));
    }

    function _prepaid(address creditor, address buyer, uint256 amount) internal {
        vm.prank(creditor);
        ledger.recordPrepaid(buyer, amount, _ref());
    }

    function _terms(address buyer, address creditor, uint256 amount, uint256 termDays, address guarantor)
        internal
        returns (CreditLedger.Terms memory)
    {
        return CreditLedger.Terms({
            buyer: buyer,
            creditor: creditor,
            amount: amount,
            termDays: termDays,
            guarantor: guarantor,
            nonce: ++nonceSeq,
            sigDeadline: block.timestamp + 600
        });
    }

    function _sign(uint256 key, CreditLedger.Terms memory t) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, ledger.termsDigest(t));
        return abi.encodePacked(r, s, v);
    }

    function _open(uint256 buyerKey, address creditor, uint256 amount, uint256 termDays) internal returns (uint256) {
        CreditLedger.Terms memory t = _terms(vm.addr(buyerKey), creditor, amount, termDays, address(0));
        bytes memory bs = _sign(buyerKey, t);
        vm.prank(creditor);
        return ledger.openIOU(t, bs, "");
    }

    function _openGuaranteed(uint256 buyerKey, uint256 guarantorKey, address creditor, uint256 amount)
        internal
        returns (uint256)
    {
        CreditLedger.Terms memory t = _terms(vm.addr(buyerKey), creditor, amount, 1, vm.addr(guarantorKey));
        bytes memory bs = _sign(buyerKey, t);
        bytes memory gs = _sign(guarantorKey, t);
        vm.prank(creditor);
        return ledger.openIOU(t, bs, gs);
    }

    function _score(address agent) internal view returns (uint256) {
        return ledger.scoreOf(agent, trusted);
    }

    function _seed() internal {
        _prepaid(conservative, A, BASIC);
        _prepaid(conservative, A, BASIC);
        _prepaid(aggressive, A, BASIC);
    }

    // ------------------------------------------------------------ 데모 시나리오 (6절 기대값 표)

    function test_Scenario() public {
        // 사전 준비: A가 보수형 2건, 공격형 1건 선불
        _seed();
        assertEq(_score(A), 650, "seed A");
        assertEq(_score(B), 400, "seed B");

        // 장면 1: B가 보수형에게 선불 1건
        _prepaid(conservative, B, BASIC);
        assertEq(_score(A), 650, "s1 A");
        assertEq(_score(B), 500, "s1 B");

        // 장면 2: 가짜 판매자가 B의 결제 5건 기록
        for (uint256 i = 0; i < 5; i++) {
            _prepaid(fake, B, BASIC);
        }
        assertEq(_score(A), 650, "s2 A");
        assertEq(_score(B), 500, "s2 B trusted");
        assertEq(ledger.scoreAll(B), 700, "s2 B all");

        // 장면 3: A가 보수형에게 2 USDC 외상 (3일)
        uint256 iouA = _open(aKey, conservative, BASIC, 3);
        assertEq(ledger.outstandingOf(A), BASIC, "s3 outstanding");
        assertEq(_score(A), 650, "s3 A");
        assertEq(_score(B), 500, "s3 B");

        // 장면 4: A가 기한 내 상환
        vm.warp(block.timestamp + DAY);
        vm.prank(conservative);
        ledger.recordRepayment(iouA, _ref());
        assertEq(ledger.outstandingOf(A), 0, "s4 outstanding");
        assertEq(_score(A), 700, "s4 A");
        assertEq(_score(B), 500, "s4 B");

        // 장면 5: B가 A 보증으로 보수형에게 2 USDC 외상
        uint256 iouB = _openGuaranteed(bKey, aKey, conservative, BASIC);
        assertEq(ledger.outstandingOf(A), BASIC, "s5 A outstanding (guarantee)");
        assertEq(ledger.outstandingOf(B), BASIC, "s5 B outstanding");
        assertEq(_score(A), 700, "s5 open A");
        assertEq(_score(B), 450, "s5 open B");

        // 기한(1일)과 유예(1일) 경과 -> 부도 -> 채무가 A에게 넘어감
        vm.warp(block.timestamp + 2 * DAY + 1);
        ledger.markDefault(iouB);
        assertEq(ledger.outstandingOf(B), 0, "s5 B outstanding after default");
        assertEq(ledger.outstandingOf(A), BASIC, "s5 A assumed debt");
        assertEq(uint8(ledger.getIOU(iouB).status), uint8(CreditLedger.Status.GuarantorDue));

        // A가 대납
        vm.prank(conservative);
        ledger.recordGuarantorPayment(iouB, _ref());
        assertEq(ledger.outstandingOf(A), 0, "s5 A outstanding after payment");
        assertEq(_score(A), 620, "s5 paid A");
        assertEq(_score(B), 200, "s5 paid B");
        assertEq(ledger.scoreAll(A), 620, "s5 paid A all");
        assertEq(ledger.scoreAll(B), 400, "s5 paid B all");

        // 대납은 결제 완료 가점에 들어가지 않는다
        CreditLedger.Stats memory sa = ledger.statsOf(A, trusted);
        assertEq(sa.paidTotal, 4 * BASIC, "A cum paid");
        assertEq(sa.paidCount, 4, "A paid count");
        assertEq(sa.guarantorPaid, 1);
        assertEq(sa.guaranteeSuccess, 0);
    }

    function test_StatsAfterSeed() public {
        _seed();
        CreditLedger.Stats memory s = ledger.statsOf(A, trusted);
        assertEq(s.qualifiedCount, 3);
        assertEq(s.creditorCount, 2);
        assertEq(s.paidTotal, 3 * BASIC);
        assertEq(s.paidCount, 3);
        assertEq(s.outstanding, 0);
    }

    // ------------------------------------------------------------ 점수 경계

    function test_SmallPaymentsDoNotScore() public {
        // 0.01 USDC 결제 50건은 점수 400 그대로
        for (uint256 i = 0; i < 50; i++) {
            _prepaid(conservative, B, 10_000);
        }
        assertEq(_score(B), 400);
        assertEq(ledger.statsOf(B, trusted).paidCount, 50);
    }

    function test_PerCreditorCapIsThree() public {
        for (uint256 i = 0; i < 10; i++) {
            _prepaid(conservative, B, BASIC);
        }
        // 3건 * 50 + 채권자 1곳 * 50
        assertEq(_score(B), 400 + 150 + 50);
    }

    function test_FakeGuaranteeSuccessGivesNoBonus() public {
        // 가짜 채권자가 연 외상을 B가 보증하고 기한 내 상환됨
        for (uint256 i = 0; i < 5; i++) {
            uint256 id = _openGuaranteed(aKey, bKey, fake, BASIC);
            vm.prank(fake);
            ledger.recordRepayment(id, _ref());
        }
        assertEq(_score(B), 400, "trusted view");
        assertEq(ledger.scoreAll(B), 550, "all view: +30 * 5");
    }

    function test_MaxScoreIs1000() public {
        address[3] memory sellers = [makeAddr("s0"), makeAddr("s1"), makeAddr("s2")];
        for (uint256 i = 0; i < 3; i++) {
            for (uint256 j = 0; j < 3; j++) {
                _prepaid(sellers[i], A, BASIC);
            }
        }
        for (uint256 i = 0; i < 5; i++) {
            uint256 id = _openGuaranteed(bKey, aKey, sellers[0], BASIC);
            vm.prank(sellers[0]);
            ledger.recordRepayment(id, _ref());
        }
        // 400 + 300 + 150 + 150
        assertEq(ledger.scoreAll(A), 1000);
        // 더 쌓아도 1000을 넘지 않는다
        _prepaid(makeAddr("s3"), A, BASIC);
        assertEq(ledger.scoreAll(A), 1000);
    }

    function test_ScoreFloorIsZero() public {
        for (uint256 i = 0; i < 2; i++) {
            uint256 id = _open(bKey, conservative, BASIC, 1);
            vm.warp(block.timestamp + 2 * DAY + 1);
            ledger.markDefault(id);
        }
        assertEq(_score(B), 0);
    }

    function test_DuplicateCreditorsCountedOnce() public {
        _seed();
        address[] memory dup = new address[](4);
        dup[0] = conservative;
        dup[1] = conservative;
        dup[2] = aggressive;
        dup[3] = conservative;
        assertEq(ledger.scoreOf(A, dup), 650);
        assertEq(ledger.statsOf(A, dup).paidTotal, 3 * BASIC);
    }

    function test_PenaltiesApplyRegardlessOfCreditorList() public {
        // 가짜 채권자와의 외상이라도 부도는 판매자 기준 점수에서 감점된다
        uint256 id = _open(bKey, fake, BASIC, 1);
        vm.warp(block.timestamp + 2 * DAY + 1);
        ledger.markDefault(id);
        assertEq(_score(B), 100);
    }

    // ------------------------------------------------------------ 상환, 연체, 부도

    function test_LateRepaymentInGrace() public {
        _seed();
        uint256 id = _open(aKey, conservative, BASIC, 3);
        vm.warp(block.timestamp + 3 * DAY + 1); // 기한 직후, 유예 안
        vm.prank(conservative);
        ledger.recordRepayment(id, _ref());

        CreditLedger.Stats memory s = ledger.statsOf(A, trusted);
        assertEq(s.late, 1);
        assertEq(s.qualifiedCount, 3, "late payment not qualified");
        assertEq(s.paidCount, 4, "late payment still counts as paid");
        assertEq(s.paidTotal, 4 * BASIC);
        assertEq(_score(A), 650 - 60);
    }

    function test_RepaymentExactlyAtDueIsOnTime() public {
        uint256 id = _open(aKey, conservative, BASIC, 3);
        vm.warp(ledger.getIOU(id).dueAt);
        vm.prank(conservative);
        ledger.recordRepayment(id, _ref());
        assertEq(ledger.statsOf(A, trusted).late, 0);
    }

    function test_RevertRepaymentAfterGrace() public {
        uint256 id = _open(aKey, conservative, BASIC, 3);
        vm.warp(block.timestamp + 4 * DAY + 1);
        vm.prank(conservative);
        vm.expectRevert(CreditLedger.GracePassed.selector);
        ledger.recordRepayment(id, bytes32(uint256(1)));
    }

    function test_RevertMarkDefaultBeforeDeadline() public {
        uint256 id = _open(aKey, conservative, BASIC, 3);
        vm.expectRevert(CreditLedger.NotYetDefaultable.selector);
        ledger.markDefault(id);

        // 기한은 지났지만 유예 안
        vm.warp(block.timestamp + 4 * DAY);
        vm.expectRevert(CreditLedger.NotYetDefaultable.selector);
        ledger.markDefault(id);

        vm.warp(block.timestamp + 1);
        ledger.markDefault(id);
        assertEq(uint8(ledger.getIOU(id).status), uint8(CreditLedger.Status.Defaulted));
        assertEq(ledger.outstandingOf(A), 0);
    }

    function test_RevertRepaymentByNonCreditor() public {
        uint256 id = _open(aKey, conservative, BASIC, 3);
        vm.prank(fake);
        vm.expectRevert(CreditLedger.NotCreditor.selector);
        ledger.recordRepayment(id, bytes32(uint256(1)));

        vm.prank(A);
        vm.expectRevert(CreditLedger.NotCreditor.selector);
        ledger.recordRepayment(id, bytes32(uint256(1)));
    }

    function test_RevertDoubleRepaymentAndDefaultAfterRepaid() public {
        uint256 id = _open(aKey, conservative, BASIC, 3);
        vm.prank(conservative);
        ledger.recordRepayment(id, _ref());

        vm.prank(conservative);
        vm.expectRevert(CreditLedger.WrongStatus.selector);
        ledger.recordRepayment(id, bytes32(uint256(1)));

        vm.warp(block.timestamp + 10 * DAY);
        vm.expectRevert(CreditLedger.WrongStatus.selector);
        ledger.markDefault(id);
    }

    // ------------------------------------------------------------ 보증

    function test_GuaranteeSuccess() public {
        _seed();
        uint256 id = _openGuaranteed(bKey, aKey, conservative, BASIC);
        vm.prank(conservative);
        ledger.recordRepayment(id, _ref());

        assertEq(ledger.outstandingOf(A), 0);
        assertEq(ledger.outstandingOf(B), 0);
        assertEq(ledger.statsOf(A, trusted).guaranteeSuccess, 1);
        assertEq(_score(A), 650 + 30);
    }

    function test_GuaranteeLateRepaymentGivesNoBonus() public {
        _seed();
        uint256 id = _openGuaranteed(bKey, aKey, conservative, BASIC);
        vm.warp(block.timestamp + DAY + 1);
        vm.prank(conservative);
        ledger.recordRepayment(id, _ref());

        assertEq(ledger.statsOf(A, trusted).guaranteeSuccess, 0);
        assertEq(ledger.outstandingOf(A), 0);
        assertEq(_score(A), 650);
        assertEq(ledger.statsOf(B, trusted).late, 1);
    }

    function test_GuarantorDefault() public {
        _seed();
        uint256 id = _openGuaranteed(bKey, aKey, conservative, BASIC);
        vm.warp(block.timestamp + 2 * DAY + 1);
        ledger.markDefault(id);

        // 대납 기한 전에는 보증인 부도 처리 불가
        vm.expectRevert(CreditLedger.NotYetDefaultable.selector);
        ledger.markGuarantorDefault(id);

        vm.warp(block.timestamp + 3 * DAY + 1);
        // 기한이 지나면 대납 기록 불가
        vm.prank(conservative);
        vm.expectRevert(CreditLedger.GuarantorDeadlinePassed.selector);
        ledger.recordGuarantorPayment(id, bytes32(uint256(1)));

        ledger.markGuarantorDefault(id);
        assertEq(ledger.outstandingOf(A), 0);
        assertEq(ledger.statsOf(A, trusted).defaults, 1);
        assertEq(_score(A), 650 - 300);
        assertEq(uint8(ledger.getIOU(id).status), uint8(CreditLedger.Status.GuarantorDefaulted));
    }

    function test_RevertGuarantorPaymentByNonCreditorOrWrongStatus() public {
        uint256 id = _openGuaranteed(bKey, aKey, conservative, BASIC);
        vm.prank(conservative);
        vm.expectRevert(CreditLedger.WrongStatus.selector);
        ledger.recordGuarantorPayment(id, bytes32(uint256(1)));

        vm.warp(block.timestamp + 2 * DAY + 1);
        ledger.markDefault(id);
        vm.prank(fake);
        vm.expectRevert(CreditLedger.NotCreditor.selector);
        ledger.recordGuarantorPayment(id, bytes32(uint256(1)));
    }

    function test_RevertGuaranteedTermMustBeOneDay() public {
        CreditLedger.Terms memory t = _terms(B, conservative, BASIC, 3, A);
        bytes memory bs = _sign(bKey, t);
        bytes memory gs = _sign(aKey, t);
        vm.prank(conservative);
        vm.expectRevert(CreditLedger.BadTermDays.selector);
        ledger.openIOU(t, bs, gs);
    }

    // ------------------------------------------------------------ 서명

    function test_RevertForgedBuyerSignature() public {
        CreditLedger.Terms memory t = _terms(A, conservative, BASIC, 3, address(0));
        bytes memory forged = _sign(bKey, t); // B가 A인 척 서명
        vm.prank(conservative);
        vm.expectRevert(CreditLedger.BadBuyerSignature.selector);
        ledger.openIOU(t, forged, "");
    }

    function test_RevertTamperedTerms() public {
        CreditLedger.Terms memory t = _terms(A, conservative, BASIC, 3, address(0));
        bytes memory sig = _sign(aKey, t);
        t.amount = 100 * USDC; // 서명 후 금액 변경
        vm.prank(conservative);
        vm.expectRevert(CreditLedger.BadBuyerSignature.selector);
        ledger.openIOU(t, sig, "");
    }

    function test_RevertForgedGuarantorSignature() public {
        CreditLedger.Terms memory t = _terms(B, conservative, BASIC, 1, A);
        bytes memory bs = _sign(bKey, t);
        vm.prank(conservative);
        vm.expectRevert(CreditLedger.BadGuarantorSignature.selector);
        ledger.openIOU(t, bs, bs); // 보증인 서명 자리에 구매자 서명

        vm.prank(conservative);
        vm.expectRevert(CreditLedger.BadGuarantorSignature.selector);
        ledger.openIOU(t, bs, "");
    }

    function test_RevertSignatureReplay() public {
        CreditLedger.Terms memory t = _terms(A, conservative, BASIC, 3, address(0));
        bytes memory sig = _sign(aKey, t);
        vm.prank(conservative);
        ledger.openIOU(t, sig, "");
        vm.prank(conservative);
        vm.expectRevert(CreditLedger.TermsUsed.selector);
        ledger.openIOU(t, sig, "");
        assertEq(ledger.outstandingOf(A), BASIC);
    }

    function test_RevertOpenByNonCreditor() public {
        CreditLedger.Terms memory t = _terms(A, conservative, BASIC, 3, address(0));
        bytes memory sig = _sign(aKey, t);
        vm.prank(fake);
        vm.expectRevert(CreditLedger.NotCreditor.selector);
        ledger.openIOU(t, sig, "");
    }

    function test_RevertExpiredSignature() public {
        CreditLedger.Terms memory t = _terms(A, conservative, BASIC, 3, address(0));
        bytes memory sig = _sign(aKey, t);
        vm.warp(t.sigDeadline + 1);
        vm.prank(conservative);
        vm.expectRevert(CreditLedger.SignatureExpired.selector);
        ledger.openIOU(t, sig, "");
    }

    function test_RevertSignatureFromOtherLedger() public {
        CreditLedger other = new CreditLedger(DAY);
        CreditLedger.Terms memory t = _terms(A, conservative, BASIC, 3, address(0));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(aKey, other.termsDigest(t));
        bytes memory sig = abi.encodePacked(r, s, v);
        vm.prank(conservative);
        vm.expectRevert(CreditLedger.BadBuyerSignature.selector);
        ledger.openIOU(t, sig, "");
    }

    // ------------------------------------------------------------ 결제 참조

    function test_RevertPaymentRefReuse() public {
        bytes32 ref = keccak256("flow-1");
        vm.prank(conservative);
        ledger.recordPrepaid(A, BASIC, ref);

        vm.prank(aggressive);
        vm.expectRevert(CreditLedger.PaymentRefUsed.selector);
        ledger.recordPrepaid(A, BASIC, ref);

        uint256 id = _open(aKey, conservative, BASIC, 3);
        vm.prank(conservative);
        vm.expectRevert(CreditLedger.PaymentRefUsed.selector);
        ledger.recordRepayment(id, ref);
    }

    function test_RevertZeroPaymentRefAndSelfDealing() public {
        vm.prank(conservative);
        vm.expectRevert(CreditLedger.ZeroPaymentRef.selector);
        ledger.recordPrepaid(A, BASIC, bytes32(0));

        vm.prank(A);
        vm.expectRevert(CreditLedger.SelfDealing.selector);
        ledger.recordPrepaid(A, BASIC, keccak256("x"));
    }

    function test_HoldsNoFunds() public {
        (bool ok,) = address(ledger).call{value: 1}("");
        assertFalse(ok, "must reject ether");
    }
}
