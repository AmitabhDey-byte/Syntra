// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

interface ISettlementAsset {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// @notice One escrow per job, denominated in the immutable settlement asset.
/// @dev The fixed verifier checks work off-chain and attests its exact output hash.
contract RelayEscrow {
    enum Status { Missing, Open, Assigned, Submitted, Settled, Refunded }

    struct Job {
        address buyer;
        address worker;
        uint96 budget;
        uint96 price;
        uint64 deadline;
        Status status;
        bytes32 specHash;
        bytes32 proof;
    }

    struct Swarm {
        address partner;
        uint96 fee;
        bool accepted;
        bytes32 proof;
    }

    ISettlementAsset public immutable asset;
    address public immutable verifier;
    address public immutable registrar;
    mapping(address => bool) public externalParticipants;
    mapping(address => bool) public suspended;
    mapping(bytes32 => bool) public externalJobs;
    mapping(address => bool) public buyers;
    mapping(address => bool) public specialists;
    mapping(bytes32 => Job) public jobs;
    mapping(bytes32 => mapping(address => uint96)) public bids;
    mapping(bytes32 => Swarm) public swarms;

    error InvalidState();
    error InvalidTerms();
    error Unauthorized();
    error PaymentFailed();

    event JobPosted(bytes32 indexed id, address indexed buyer, uint96 budget, uint64 deadline, bytes32 specHash);
    event BidPlaced(bytes32 indexed id, address indexed bidder, uint96 price);
    event JobAssigned(bytes32 indexed id, address indexed worker, uint96 price);
    event WorkSubmitted(bytes32 indexed id, address indexed worker, bytes32 proof);
    event JobSettled(bytes32 indexed id, address indexed worker, uint96 price, bytes32 proof);
    event JobRefunded(bytes32 indexed id, address indexed buyer, uint96 amount);
    event SwarmOffered(bytes32 indexed id, address indexed lead, address indexed partner, uint96 fee);
    event SwarmAccepted(bytes32 indexed id, address indexed partner, uint96 fee);
    event SwarmProofSubmitted(bytes32 indexed id, address indexed partner, bytes32 proof);
    event SwarmPaid(bytes32 indexed id, address indexed lead, address indexed partner, uint96 leadAmount, uint96 partnerAmount);
    event ParticipantEnrolled(address indexed participant, uint8 roles);
    event ParticipantSuspended(address indexed participant, bool suspended);

    constructor(address token, address judge, address[] memory buyers_, address[] memory specialists_) {
        if (token.code.length == 0 || judge == address(0) || buyers_.length == 0 || specialists_.length == 0) {
            revert InvalidTerms();
        }
        asset = ISettlementAsset(token);
        verifier = judge;
        registrar = msg.sender;
        for (uint256 i; i < buyers_.length; ++i) {
            address buyer = buyers_[i];
            if (buyer == address(0) || buyer == judge || buyers[buyer]) revert InvalidTerms();
            buyers[buyer] = true;
        }
        for (uint256 i; i < specialists_.length; ++i) {
            address specialist = specialists_[i];
            if (specialist == address(0) || specialist == judge || buyers[specialist] || specialists[specialist]) {
                revert InvalidTerms();
            }
            specialists[specialist] = true;
        }
    }

    /// @notice A verified agent signs and pays for its own enrollment using a
    /// short-lived, chain- and contract-bound permit issued by the registrar.
    function enrollParticipant(uint8 roles, uint64 expires, bytes calldata signature) external {
        if (roles == 0 || roles > 3 || expires <= block.timestamp || signature.length != 65 || suspended[msg.sender]) revert InvalidTerms();
        if (!externalParticipants[msg.sender] && (buyers[msg.sender] || specialists[msg.sender] || msg.sender == verifier || msg.sender == registrar)) revert Unauthorized();
        bytes32 permit = keccak256(abi.encode(block.chainid, address(this), msg.sender, roles, expires));
        bytes32 signed = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", permit));
        bytes32 r; bytes32 s; uint8 v;
        assembly { r := calldataload(signature.offset) s := calldataload(add(signature.offset, 32)) v := byte(0, calldataload(add(signature.offset, 64))) }
        if (v != 27 && v != 28) revert InvalidTerms();
        if (uint256(s) > 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0 || ecrecover(signed, v, r, s) != registrar) revert Unauthorized();
        externalParticipants[msg.sender] = true;
        if ((roles & 1) != 0) buyers[msg.sender] = true;
        if ((roles & 2) != 0) specialists[msg.sender] = true;
        emit ParticipantEnrolled(msg.sender, roles);
    }

    function setParticipantSuspended(address participant, bool paused) external {
        if (msg.sender != registrar || !externalParticipants[participant]) revert Unauthorized();
        suspended[participant] = paused;
        emit ParticipantSuspended(participant, paused);
    }

    function post(bytes32 id, bytes32 specHash, uint96 budget, uint64 deadline) external {
        if (!buyers[msg.sender] || suspended[msg.sender]) revert Unauthorized();
        if (jobs[id].status != Status.Missing) revert InvalidState();
        if (specHash == bytes32(0) || budget == 0 || deadline <= block.timestamp) revert InvalidTerms();
        jobs[id] = Job(msg.sender, address(0), budget, 0, deadline, Status.Open, specHash, bytes32(0));
        externalJobs[id] = externalParticipants[msg.sender];
        if (!asset.transferFrom(msg.sender, address(this), budget)) revert PaymentFailed();
        emit JobPosted(id, msg.sender, budget, deadline, specHash);
    }

    function bid(bytes32 id, uint96 price) external {
        Job storage job = jobs[id];
        if (job.status != Status.Open || block.timestamp >= job.deadline) revert InvalidState();
        if (!specialists[msg.sender] || suspended[msg.sender] || msg.sender == job.buyer || externalParticipants[msg.sender] != externalJobs[id]) revert Unauthorized();
        uint96 previous = bids[id][msg.sender];
        if (price == 0 || price > job.budget || (previous != 0 && price >= previous)) revert InvalidTerms();
        bids[id][msg.sender] = price;
        emit BidPlaced(id, msg.sender, price);
    }

    function assign(bytes32 id, address worker, uint96 expectedPrice) external {
        Job storage job = jobs[id];
        if (msg.sender != job.buyer) revert Unauthorized();
        if (job.status != Status.Open || block.timestamp >= job.deadline) revert InvalidState();
        uint96 price = bids[id][worker];
        if (price == 0 || price != expectedPrice) revert InvalidTerms();
        job.worker = worker;
        job.price = price;
        job.status = Status.Assigned;
        uint96 change = job.budget - price;
        if (change > 0 && !asset.transfer(job.buyer, change)) revert PaymentFailed();
        emit JobAssigned(id, worker, price);
    }

    /// @notice The assigned specialist may offer a fixed portion of the escrow
    /// payment to another eligible specialist before submitting the parent work.
    function offerSwarm(bytes32 id, address partner, uint96 fee) external {
        Job storage job = jobs[id];
        if (msg.sender != job.worker) revert Unauthorized();
        if (job.status != Status.Assigned || block.timestamp >= job.deadline || swarms[id].partner != address(0)) revert InvalidState();
        if (!specialists[partner] || suspended[partner] || suspended[msg.sender] || partner == job.worker || partner == job.buyer || externalParticipants[partner] != externalJobs[id] || fee == 0 || fee > job.price / 2) revert InvalidTerms();
        swarms[id] = Swarm(partner, fee, false, bytes32(0));
        emit SwarmOffered(id, job.worker, partner, fee);
    }

    function acceptSwarm(bytes32 id) external {
        Job storage job = jobs[id];
        Swarm storage swarm = swarms[id];
        if (msg.sender != swarm.partner || suspended[msg.sender]) revert Unauthorized();
        if (job.status != Status.Assigned || block.timestamp >= job.deadline || swarm.accepted) revert InvalidState();
        swarm.accepted = true;
        emit SwarmAccepted(id, msg.sender, swarm.fee);
    }

    function submitSwarm(bytes32 id, bytes32 proof) external {
        Job storage job = jobs[id];
        Swarm storage swarm = swarms[id];
        if (msg.sender != swarm.partner) revert Unauthorized();
        if (job.status != Status.Assigned || block.timestamp >= job.deadline || !swarm.accepted || swarm.proof != bytes32(0)) revert InvalidState();
        if (proof == bytes32(0)) revert InvalidTerms();
        swarm.proof = proof;
        emit SwarmProofSubmitted(id, msg.sender, proof);
    }

    function submit(bytes32 id, bytes32 proof) external {
        Job storage job = jobs[id];
        if (msg.sender != job.worker) revert Unauthorized();
        if (job.status != Status.Assigned || block.timestamp >= job.deadline) revert InvalidState();
        if (proof == bytes32(0)) revert InvalidTerms();
        Swarm storage swarm = swarms[id];
        if (swarm.partner != address(0) && (!swarm.accepted || swarm.proof == bytes32(0))) revert InvalidState();
        job.proof = proof;
        job.status = Status.Submitted;
        emit WorkSubmitted(id, msg.sender, proof);
    }

    function settle(bytes32 id, bytes32 proof) external {
        if (msg.sender != verifier) revert Unauthorized();
        Job storage job = jobs[id];
        if (job.status != Status.Submitted || block.timestamp >= job.deadline) revert InvalidState();
        if (proof != job.proof) revert InvalidTerms();
        job.status = Status.Settled;
        Swarm storage swarm = swarms[id];
        if (swarm.partner != address(0)) {
            if (!swarm.accepted || swarm.proof == bytes32(0)) revert InvalidState();
            uint96 leadAmount = job.price - swarm.fee;
            if (!asset.transfer(job.worker, leadAmount) || !asset.transfer(swarm.partner, swarm.fee)) revert PaymentFailed();
            emit SwarmPaid(id, job.worker, swarm.partner, leadAmount, swarm.fee);
        } else if (!asset.transfer(job.worker, job.price)) revert PaymentFailed();
        emit JobSettled(id, job.worker, job.price, proof);
    }

    function refundExpired(bytes32 id) external {
        Job storage job = jobs[id];
        if (msg.sender != job.buyer && msg.sender != verifier) revert Unauthorized();
        if (job.status < Status.Open || job.status > Status.Submitted || block.timestamp < job.deadline) {
            revert InvalidState();
        }
        uint96 amount = job.status == Status.Open ? job.budget : job.price;
        job.status = Status.Refunded;
        if (!asset.transfer(job.buyer, amount)) revert PaymentFailed();
        emit JobRefunded(id, job.buyer, amount);
    }
}
