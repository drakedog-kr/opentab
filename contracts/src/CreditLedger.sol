// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title CreditLedger (외상 장부)
/// @notice AI 에이전트 사이의 선불 결제, 외상, 연체, 부도, 보증을 기록하고 신용 점수를 계산한다.
///         자금을 보관하지 않는다. 실제 결제는 HSP에서 일어나고, 여기에는 그 결과만 기록한다.
///         기록을 올리는 쪽(msg.sender)이 채권자다. 누구나 채권자가 될 수 있고,
///         어떤 채권자의 기록을 믿을지는 조회하는 쪽이 고른다.
contract CreditLedger {
    // ---------------------------------------------------------------- 상수

    uint256 public constant MIN_AMOUNT = 1_000_000; // 1 USDC (6자리)
    uint256 public constant GRACE_DAYS = 1;
    uint256 public constant GUARANTOR_PAY_DAYS = 3;
    uint256 public constant GUARANTEED_TERM_DAYS = 1;
    uint256 public constant MAX_TERM_DAYS = 365;

    uint256 internal constant BASE_SCORE = 400;
    uint256 internal constant PER_CREDITOR_CAP = 3;

    bytes32 internal constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 public constant TERMS_TYPEHASH = keccak256(
        "IOUTerms(address buyer,address creditor,uint256 amount,uint256 termDays,address guarantor,uint256 nonce,uint256 sigDeadline)"
    );

    /// @notice 하루의 길이(초). 실제 값은 86400, 시연은 60~120.
    uint256 public immutable dayLength;

    // ---------------------------------------------------------------- 자료형

    enum Status {
        None,
        Open, // 미상환
        Repaid, // 구매자가 상환 (기한 내 또는 유예 안)
        Defaulted, // 구매자 부도, 보증인 없음 (종료)
        GuarantorDue, // 구매자 부도, 채무가 보증인에게 넘어감
        GuarantorPaid, // 보증인이 대납
        GuarantorDefaulted // 보증인도 부도
    }

    struct Terms {
        address buyer;
        address creditor;
        uint256 amount;
        uint256 termDays;
        address guarantor; // 없으면 0 주소
        uint256 nonce;
        uint256 sigDeadline;
    }

    struct IOU {
        address buyer;
        address creditor;
        address guarantor;
        uint256 amount;
        uint64 openedAt;
        uint64 dueAt;
        uint64 guarantorDueAt;
        Status status;
    }

    /// @dev (에이전트, 채권자) 쌍마다 쌓이는 가점 기록.
    struct PairRecord {
        uint32 qualified; // 기한 내, MIN_AMOUNT 이상 결제 건수
        uint32 paidCount; // 결제 완료 건수 (선불과 상환)
        uint32 guaranteeSuccess; // 보증한 외상이 기한 내 상환된 건수
        bool listed;
        uint256 paidTotal; // 누적 결제액
    }

    /// @dev 에이전트마다 쌓이는 전체 기록. 감점과 미결제 잔액.
    struct GlobalRecord {
        uint32 late; // 연체
        uint32 guarantorPaid; // 보증 대납
        uint32 defaults; // 부도
        uint256 outstanding; // 미결제 잔액
    }

    struct Stats {
        uint256 qualifiedCount; // 인정 결제 건수 (채권자 1곳당 3건까지)
        uint256 creditorCount; // 인정 결제가 있는 채권자 수
        uint256 paidTotal; // 누적 결제액
        uint256 paidCount; // 결제 건수
        uint256 guaranteeSuccess; // 보증 성공
        uint256 late; // 연체 (전체 기록)
        uint256 guarantorPaid; // 대납 (전체 기록)
        uint256 defaults; // 부도 (전체 기록)
        uint256 outstanding; // 미결제 잔액 (전체 기록)
    }

    // ---------------------------------------------------------------- 저장소

    uint256 public iouCount;
    mapping(uint256 => IOU) internal _ious;
    mapping(address => mapping(address => PairRecord)) internal _pair; // agent => creditor
    mapping(address => GlobalRecord) internal _global;
    mapping(address => address[]) internal _creditorsOf; // agent가 기록을 가진 채권자 목록
    mapping(bytes32 => bool) public usedPaymentRef;
    mapping(bytes32 => bool) public usedTermsDigest;

    // ---------------------------------------------------------------- 이벤트

    event PrepaidRecorded(address indexed buyer, address indexed creditor, uint256 amount, bytes32 paymentRef);
    event IOUOpened(
        uint256 indexed iouId,
        address indexed buyer,
        address indexed creditor,
        address guarantor,
        uint256 amount,
        uint256 dueAt
    );
    event Repaid(
        uint256 indexed iouId,
        address indexed buyer,
        address indexed creditor,
        uint256 amount,
        bool onTime,
        bytes32 paymentRef
    );
    event Defaulted(
        uint256 indexed iouId,
        address indexed buyer,
        address indexed creditor,
        address guarantor,
        uint256 guarantorDueAt
    );
    event GuarantorPaid(
        uint256 indexed iouId, address indexed guarantor, address indexed creditor, uint256 amount, bytes32 paymentRef
    );
    event GuarantorDefaulted(uint256 indexed iouId, address indexed guarantor, address indexed creditor);

    // ---------------------------------------------------------------- 오류

    error ZeroAddress();
    error ZeroAmount();
    error ZeroPaymentRef();
    error PaymentRefUsed();
    error NotCreditor();
    error SelfDealing();
    error BadTermDays();
    error SignatureExpired();
    error TermsUsed();
    error BadBuyerSignature();
    error BadGuarantorSignature();
    error WrongStatus();
    error GracePassed();
    error NotYetDefaultable();
    error GuarantorDeadlinePassed();

    constructor(uint256 dayLength_) {
        require(dayLength_ > 0, "dayLength");
        dayLength = dayLength_;
    }

    // ---------------------------------------------------------------- 기록 함수

    /// @notice 선불 결제 완료를 기록한다. 기한 내 결제로 센다. 호출자가 채권자다.
    function recordPrepaid(address buyer, uint256 amount, bytes32 paymentRef) external {
        if (buyer == address(0)) revert ZeroAddress();
        if (buyer == msg.sender) revert SelfDealing();
        if (amount == 0) revert ZeroAmount();
        _usePaymentRef(paymentRef);
        _addPayment(buyer, msg.sender, amount, true);
        emit PrepaidRecorded(buyer, msg.sender, amount, paymentRef);
    }

    /// @notice 외상을 연다. 구매자(와 보증인)의 EIP-712 서명을 검증한다. 호출자는 terms.creditor여야 한다.
    function openIOU(Terms calldata terms, bytes calldata buyerSig, bytes calldata guarantorSig)
        external
        returns (uint256 iouId)
    {
        if (msg.sender != terms.creditor) revert NotCreditor();
        if (terms.buyer == address(0)) revert ZeroAddress();
        if (terms.amount == 0) revert ZeroAmount();
        if (terms.buyer == terms.creditor) revert SelfDealing();
        if (block.timestamp > terms.sigDeadline) revert SignatureExpired();

        bool guaranteed = terms.guarantor != address(0);
        if (guaranteed) {
            if (terms.guarantor == terms.buyer || terms.guarantor == terms.creditor) revert SelfDealing();
            if (terms.termDays != GUARANTEED_TERM_DAYS) revert BadTermDays();
        } else if (terms.termDays == 0 || terms.termDays > MAX_TERM_DAYS) {
            revert BadTermDays();
        }

        bytes32 digest = termsDigest(terms);
        if (usedTermsDigest[digest]) revert TermsUsed();
        usedTermsDigest[digest] = true;

        if (_recover(digest, buyerSig) != terms.buyer) revert BadBuyerSignature();
        if (guaranteed && _recover(digest, guarantorSig) != terms.guarantor) revert BadGuarantorSignature();

        iouId = ++iouCount;
        uint256 dueAt = block.timestamp + terms.termDays * dayLength;
        _ious[iouId] = IOU({
            buyer: terms.buyer,
            creditor: terms.creditor,
            guarantor: terms.guarantor,
            amount: terms.amount,
            openedAt: uint64(block.timestamp),
            dueAt: uint64(dueAt),
            guarantorDueAt: 0,
            status: Status.Open
        });

        _global[terms.buyer].outstanding += terms.amount;
        if (guaranteed) _global[terms.guarantor].outstanding += terms.amount;

        emit IOUOpened(iouId, terms.buyer, terms.creditor, terms.guarantor, terms.amount, dueAt);
    }

    /// @notice 상환을 기록한다. 기한 내면 인정 결제, 유예 안이면 연체 1건과 결제 완료(기한 내 아님).
    ///         유예가 지나면 상환으로 기록할 수 없고 부도 처리만 가능하다.
    function recordRepayment(uint256 iouId, bytes32 paymentRef) external {
        IOU storage iou = _ious[iouId];
        if (iou.status != Status.Open) revert WrongStatus();
        if (msg.sender != iou.creditor) revert NotCreditor();
        if (block.timestamp > uint256(iou.dueAt) + GRACE_DAYS * dayLength) revert GracePassed();
        _usePaymentRef(paymentRef);

        bool onTime = block.timestamp <= iou.dueAt;
        iou.status = Status.Repaid;

        _global[iou.buyer].outstanding -= iou.amount;
        if (!onTime) _global[iou.buyer].late += 1;
        _addPayment(iou.buyer, iou.creditor, iou.amount, onTime);

        if (iou.guarantor != address(0)) {
            _global[iou.guarantor].outstanding -= iou.amount;
            if (onTime) {
                _list(iou.guarantor, iou.creditor);
                _pair[iou.guarantor][iou.creditor].guaranteeSuccess += 1;
            }
        }

        emit Repaid(iouId, iou.buyer, iou.creditor, iou.amount, onTime, paymentRef);
    }

    /// @notice 기한과 유예가 지난 미상환 외상을 부도 처리한다. 누구나 호출할 수 있다.
    ///         보증인이 있으면 채무가 보증인에게 넘어간다.
    function markDefault(uint256 iouId) external {
        IOU storage iou = _ious[iouId];
        if (iou.status != Status.Open) revert WrongStatus();
        if (block.timestamp <= uint256(iou.dueAt) + GRACE_DAYS * dayLength) revert NotYetDefaultable();

        _global[iou.buyer].defaults += 1;
        _global[iou.buyer].outstanding -= iou.amount;

        uint256 gDue;
        if (iou.guarantor == address(0)) {
            iou.status = Status.Defaulted;
        } else {
            gDue = block.timestamp + GUARANTOR_PAY_DAYS * dayLength;
            iou.guarantorDueAt = uint64(gDue);
            iou.status = Status.GuarantorDue;
            // 보증인의 미결제 잔액은 그대로 남는다 (넘겨받은 채무).
        }

        emit Defaulted(iouId, iou.buyer, iou.creditor, iou.guarantor, gDue);
    }

    /// @notice 보증인의 대납을 기록한다. 대납 1건(감점). 결제 완료 가점에는 넣지 않는다.
    function recordGuarantorPayment(uint256 iouId, bytes32 paymentRef) external {
        IOU storage iou = _ious[iouId];
        if (iou.status != Status.GuarantorDue) revert WrongStatus();
        if (msg.sender != iou.creditor) revert NotCreditor();
        if (block.timestamp > iou.guarantorDueAt) revert GuarantorDeadlinePassed();
        _usePaymentRef(paymentRef);

        iou.status = Status.GuarantorPaid;
        _global[iou.guarantor].outstanding -= iou.amount;
        _global[iou.guarantor].guarantorPaid += 1;

        emit GuarantorPaid(iouId, iou.guarantor, iou.creditor, iou.amount, paymentRef);
    }

    /// @notice 보증인이 대납 기한을 넘기면 보증인을 부도 처리한다. 누구나 호출할 수 있다.
    function markGuarantorDefault(uint256 iouId) external {
        IOU storage iou = _ious[iouId];
        if (iou.status != Status.GuarantorDue) revert WrongStatus();
        if (block.timestamp <= iou.guarantorDueAt) revert NotYetDefaultable();

        iou.status = Status.GuarantorDefaulted;
        _global[iou.guarantor].outstanding -= iou.amount;
        _global[iou.guarantor].defaults += 1;

        emit GuarantorDefaulted(iouId, iou.guarantor, iou.creditor);
    }

    // ---------------------------------------------------------------- 조회

    function getIOU(uint256 iouId) external view returns (IOU memory) {
        return _ious[iouId];
    }

    /// @notice 본인 미상환 외상 + 보증 중인 미상환 외상 + 넘겨받고 대납하지 않은 채무.
    function outstandingOf(address agent) external view returns (uint256) {
        return _global[agent].outstanding;
    }

    /// @notice agent가 기록(결제 완료 또는 보증 성공)을 가진 모든 채권자.
    function creditorsOf(address agent) external view returns (address[] memory) {
        return _creditorsOf[agent];
    }

    /// @notice 판매자 심사에 필요한 값. 가점 항목은 creditors 범위, 감점과 잔액은 전체 기록.
    function statsOf(address agent, address[] memory creditors) public view returns (Stats memory s) {
        uint256 n = creditors.length;
        for (uint256 i = 0; i < n; i++) {
            address c = creditors[i];
            if (_seenBefore(creditors, i)) continue; // 같은 채권자를 두 번 세지 않는다
            PairRecord storage p = _pair[agent][c];
            if (p.qualified > 0) {
                s.qualifiedCount += p.qualified > PER_CREDITOR_CAP ? PER_CREDITOR_CAP : p.qualified;
                s.creditorCount += 1;
            }
            s.paidTotal += p.paidTotal;
            s.paidCount += p.paidCount;
            s.guaranteeSuccess += p.guaranteeSuccess;
        }
        GlobalRecord storage g = _global[agent];
        s.late = g.late;
        s.guarantorPaid = g.guarantorPaid;
        s.defaults = g.defaults;
        s.outstanding = g.outstanding;
    }

    /// @notice 판매자 기준 점수. 가점은 creditors에 든 채권자의 기록만, 감점은 전체 기록.
    function scoreOf(address agent, address[] calldata creditors) external view returns (uint256) {
        return _score(statsOf(agent, creditors));
    }

    /// @notice 전체 기록 점수. 화면 비교용이다. 심사에 쓰면 가짜 채권자의 기록이 통한다.
    function scoreAll(address agent) external view returns (uint256) {
        return _score(statsOf(agent, _creditorsOf[agent]));
    }

    function statsAll(address agent) external view returns (Stats memory) {
        return statsOf(agent, _creditorsOf[agent]);
    }

    function domainSeparator() public view returns (bytes32) {
        return
            keccak256(
                abi.encode(DOMAIN_TYPEHASH, keccak256("CreditLedger"), keccak256("1"), block.chainid, address(this))
            );
    }

    /// @notice 구매자와 보증인이 서명하는 EIP-712 다이제스트.
    function termsDigest(Terms calldata terms) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                TERMS_TYPEHASH,
                terms.buyer,
                terms.creditor,
                terms.amount,
                terms.termDays,
                terms.guarantor,
                terms.nonce,
                terms.sigDeadline
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
    }

    // ---------------------------------------------------------------- 내부

    function _score(Stats memory s) internal pure returns (uint256) {
        uint256 plus = BASE_SCORE;
        plus += _min(300, 50 * s.qualifiedCount);
        plus += _min(150, 50 * s.creditorCount);
        plus += _min(150, 30 * s.guaranteeSuccess);

        uint256 minus = 60 * s.late + 80 * s.guarantorPaid + 300 * s.defaults;
        if (2 * s.outstanding > s.paidTotal) minus += 50; // 미결제 잔액 > 누적 결제액 / 2

        if (minus >= plus) return 0;
        return _min(1000, plus - minus);
    }

    function _addPayment(address agent, address creditor, uint256 amount, bool onTime) internal {
        _list(agent, creditor);
        PairRecord storage p = _pair[agent][creditor];
        p.paidCount += 1;
        p.paidTotal += amount;
        if (onTime && amount >= MIN_AMOUNT) p.qualified += 1;
    }

    function _list(address agent, address creditor) internal {
        PairRecord storage p = _pair[agent][creditor];
        if (!p.listed) {
            p.listed = true;
            _creditorsOf[agent].push(creditor);
        }
    }

    function _usePaymentRef(bytes32 paymentRef) internal {
        if (paymentRef == bytes32(0)) revert ZeroPaymentRef();
        if (usedPaymentRef[paymentRef]) revert PaymentRefUsed();
        usedPaymentRef[paymentRef] = true;
    }

    function _seenBefore(address[] memory list, uint256 i) internal pure returns (bool) {
        address c = list[i];
        for (uint256 j = 0; j < i; j++) {
            if (list[j] == c) return true;
        }
        return false;
    }

    /// @dev 65바이트 (r, s, v) 서명에서 서명자를 복원한다. 실패하면 0 주소.
    function _recover(bytes32 digest, bytes calldata sig) internal pure returns (address) {
        if (sig.length != 65) return address(0);
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        // 가변 서명(s가 위쪽 절반) 거부
        if (uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) return address(0);
        if (v != 27 && v != 28) return address(0);
        return ecrecover(digest, v, r, s);
    }

    function _min(uint256 a, uint256 b) internal pure returns (uint256) {
        return a < b ? a : b;
    }
}
