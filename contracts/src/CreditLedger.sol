// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title CreditLedger (the OpenTab ledger)
/// @notice Records prepayments, IOUs, late repayments, defaults and guarantees between AI agents and computes
///         credit scores. Holds no funds. The actual payments happen on HSP, and only their results are recorded
///         here. The party that submits a record (msg.sender) is the creditor. Anyone can be a creditor, and
///         the party that queries chooses which creditors' records to trust.
contract CreditLedger {
    // ---------------------------------------------------------------- Constants

    uint256 public constant MIN_AMOUNT = 1_000_000; // 1 USDC (6 decimals)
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

    /// @notice Length of one day in seconds. The real value is 86400; the demo uses 60-120.
    uint256 public immutable dayLength;

    // ---------------------------------------------------------------- Types

    enum Status {
        None,
        Open, // not yet repaid
        Repaid, // repaid by the buyer (on time or within the grace period)
        Defaulted, // buyer defaulted, no guarantor (closed)
        GuarantorDue, // buyer defaulted, the debt passes to the guarantor
        GuarantorPaid, // the guarantor paid the debt
        GuarantorDefaulted // the guarantor defaulted too
    }

    struct Terms {
        address buyer;
        address creditor;
        uint256 amount;
        uint256 termDays;
        address guarantor; // zero address if none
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

    /// @dev Bonus record accumulated per (agent, creditor) pair.
    struct PairRecord {
        uint32 qualified; // number of on-time payments of at least MIN_AMOUNT
        uint32 paidCount; // number of completed payments (prepayments and repayments)
        uint32 guaranteeSuccess; // number of guaranteed IOUs repaid on time
        bool listed;
        uint256 paidTotal; // total paid
    }

    /// @dev All-records data accumulated per agent. Penalties and the outstanding balance.
    struct GlobalRecord {
        uint32 late; // late repayments
        uint32 guarantorPaid; // guarantor payments
        uint32 defaults; // defaults
        uint256 outstanding; // outstanding balance
    }

    struct Stats {
        uint256 qualifiedCount; // number of qualified payments (up to 3 per creditor)
        uint256 creditorCount; // number of creditors with a qualified payment
        uint256 paidTotal; // total paid
        uint256 paidCount; // number of payments
        uint256 guaranteeSuccess; // successful guarantees
        uint256 late; // late repayments (all records)
        uint256 guarantorPaid; // guarantor payments (all records)
        uint256 defaults; // defaults (all records)
        uint256 outstanding; // outstanding balance (all records)
    }

    // ---------------------------------------------------------------- Storage

    uint256 public iouCount;
    mapping(uint256 => IOU) internal _ious;
    mapping(address => mapping(address => PairRecord)) internal _pair; // agent => creditor
    mapping(address => GlobalRecord) internal _global;
    mapping(address => address[]) internal _creditorsOf; // list of creditors the agent has a record with
    mapping(bytes32 => bool) public usedPaymentRef;
    mapping(bytes32 => bool) public usedTermsDigest;

    // ---------------------------------------------------------------- Events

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

    // ---------------------------------------------------------------- Errors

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

    // ---------------------------------------------------------------- Recording functions

    /// @notice Records a completed prepayment. Counts as an on-time payment. The caller is the creditor.
    function recordPrepaid(address buyer, uint256 amount, bytes32 paymentRef) external {
        if (buyer == address(0)) revert ZeroAddress();
        if (buyer == msg.sender) revert SelfDealing();
        if (amount == 0) revert ZeroAmount();
        _usePaymentRef(paymentRef);
        _addPayment(buyer, msg.sender, amount, true);
        emit PrepaidRecorded(buyer, msg.sender, amount, paymentRef);
    }

    /// @notice Opens an IOU. Verifies the buyer's (and guarantor's) EIP-712 signature. Caller must be terms.creditor.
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

    /// @notice Records a repayment. On time: a qualified payment. Within the grace period: one late repayment and a
    ///         completed payment (not on time). After the grace period no repayment can be recorded, only a default.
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

    /// @notice Marks an unrepaid IOU past its due date and grace period as defaulted. Anyone can call it.
    ///         If there is a guarantor, the debt passes to the guarantor.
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
            // The guarantor's outstanding balance stays as it is (the debt it took over).
        }

        emit Defaulted(iouId, iou.buyer, iou.creditor, iou.guarantor, gDue);
    }

    /// @notice Records a guarantor payment: one guarantor payment (penalty), not added to the completed-payment bonus.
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

    /// @notice Marks the guarantor as defaulted once the guarantor payment due date has passed. Anyone can call it.
    function markGuarantorDefault(uint256 iouId) external {
        IOU storage iou = _ious[iouId];
        if (iou.status != Status.GuarantorDue) revert WrongStatus();
        if (block.timestamp <= iou.guarantorDueAt) revert NotYetDefaultable();

        iou.status = Status.GuarantorDefaulted;
        _global[iou.guarantor].outstanding -= iou.amount;
        _global[iou.guarantor].defaults += 1;

        emit GuarantorDefaulted(iouId, iou.guarantor, iou.creditor);
    }

    // ---------------------------------------------------------------- Views

    function getIOU(uint256 iouId) external view returns (IOU memory) {
        return _ious[iouId];
    }

    /// @notice The agent's own unrepaid IOUs + unrepaid IOUs it guarantees + debts it took over and has not yet paid.
    function outstandingOf(address agent) external view returns (uint256) {
        return _global[agent].outstanding;
    }

    /// @notice All creditors the agent has a record with (a completed payment or a successful guarantee).
    function creditorsOf(address agent) external view returns (address[] memory) {
        return _creditorsOf[agent];
    }

    /// @notice Values a seller's assessment needs. Bonus items: within creditors. Penalties and balance: all records.
    function statsOf(address agent, address[] memory creditors) public view returns (Stats memory s) {
        uint256 n = creditors.length;
        for (uint256 i = 0; i < n; i++) {
            address c = creditors[i];
            if (_seenBefore(creditors, i)) continue; // do not count the same creditor twice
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

    /// @notice Seller-view score. Bonuses: only records of the creditors in creditors. Penalties: all records.
    function scoreOf(address agent, address[] calldata creditors) external view returns (uint256) {
        return _score(statsOf(agent, creditors));
    }

    /// @notice All-records score. For on-screen comparison. If used for assessment, a fake creditor's records count.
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

    /// @notice EIP-712 digest signed by the buyer and the guarantor.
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

    // ---------------------------------------------------------------- Internal

    function _score(Stats memory s) internal pure returns (uint256) {
        uint256 plus = BASE_SCORE;
        plus += _min(300, 50 * s.qualifiedCount);
        plus += _min(150, 50 * s.creditorCount);
        plus += _min(150, 30 * s.guaranteeSuccess);

        uint256 minus = 60 * s.late + 80 * s.guarantorPaid + 300 * s.defaults;
        if (2 * s.outstanding > s.paidTotal) minus += 50; // outstanding balance > total paid / 2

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

    /// @dev Recovers the signer from a 65-byte (r, s, v) signature. Zero address on failure.
    function _recover(bytes32 digest, bytes calldata sig) internal pure returns (address) {
        if (sig.length != 65) return address(0);
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        // reject malleable signatures (s in the upper half)
        if (uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) return address(0);
        if (v != 27 && v != 28) return address(0);
        return ecrecover(digest, v, r, s);
    }

    function _min(uint256 a, uint256 b) internal pure returns (uint256) {
        return a < b ? a : b;
    }
}
