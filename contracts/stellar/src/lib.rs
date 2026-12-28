#![no_std]
use soroban_sdk::{
    contract, contractevent, contractimpl, contracttype, token, xdr::ToXdr, Address, BytesN, Env,
    Vec,
};

#[cfg(test)]
mod test;

const BUYER: u32 = 1;
const WORKER: u32 = 2;
const EXTERNAL: u32 = 4;
const PAUSED: u32 = 8;
const OPEN: u32 = 1;
const ASSIGNED: u32 = 2;
const SUBMITTED: u32 = 3;
const SETTLED: u32 = 4;
const REFUNDED: u32 = 5;
const DISPUTED: u32 = 6;
const BLOCKED: u32 = 7;
const PAY: u32 = 1;
const RETURN: u32 = 2;
const STORAGE_TTL_LIMIT: u32 = 518_400;
// Persistent job entries live at most STORAGE_TTL_LIMIT ledgers (~5s each on
// Stellar). A job with no activity between post and deadline must still have a
// live record when the deadline passes so refund_expired can return its funds.
// Derive a conservative deadline window from that TTL, leaving 25% headroom.
const LEDGER_SECONDS: u64 = 5;
const MAX_DEADLINE_WINDOW: u64 = (STORAGE_TTL_LIMIT as u64) * LEDGER_SECONDS * 3 / 4;

#[contracttype]
#[derive(Clone)]
pub struct Job {
    pub buyer: Address,
    pub worker: Option<Address>,
    pub budget: i128,
    pub price: i128,
    pub deadline: u64,
    pub status: u32,
    pub spec_hash: BytesN<32>,
    pub proof: BytesN<32>,
    pub external: bool,
    pub review_deadline: u64,
    pub pay_votes: u32,
    pub refund_votes: u32,
    pub resolution_ledger: u32,
    pub report_required: bool,
    pub report_hash: BytesN<32>,
    pub evidence: Vec<DisputeEvidence>,
    pub partial_votes: Vec<PartialVote>,
    pub partial_resolution: Vec<PartialResolution>,
    pub project: BytesN<32>,
    pub dependencies: Vec<BytesN<32>>,
}
#[contracttype]
#[derive(Clone)]
pub struct DisputeEvidence {
    pub actor: Address,
    pub hash: BytesN<32>,
}
#[contracttype]
#[derive(Clone)]
pub struct PartialVote {
    pub index: u32,
    pub worker_amount: i128,
    pub reason_hash: BytesN<32>,
}
#[contracttype]
#[derive(Clone)]
pub struct PartialResolution {
    pub worker_amount: i128,
    pub buyer_amount: i128,
    pub reason_hash: BytesN<32>,
}
#[contractevent(topics = ["ds_final"], data_format = "single-value")]
pub struct DisputeResolved {
    #[topic]
    pub job: BytesN<32>,
    pub verdict: u32,
}
#[contracttype]
#[derive(Clone)]
pub struct Swarm {
    pub partner: Address,
    pub fee: i128,
    pub accepted: bool,
    pub proof: BytesN<32>,
    pub cutoff: u64,
}
#[contracttype]
enum Key {
    Token,
    Registrar,
    // The variant name is serialized in existing contract state.
    #[allow(clippy::enum_variant_names)]
    RegistrarKey,
    Verifier,
    Panel,
    ReviewPeriod,
    Role(Address),
    Job(BytesN<32>),
    Bid(BytesN<32>, Address),
    Swarm(BytesN<32>),
    Project(BytesN<32>),
}

fn zero(e: &Env) -> BytesN<32> {
    BytesN::from_array(e, &[0; 32])
}
fn role(e: &Env, a: &Address) -> u32 {
    e.storage()
        .persistent()
        .get(&Key::Role(a.clone()))
        .unwrap_or(0)
}
fn refresh(e: &Env, key: &Key) {
    let ttl = e.storage().max_ttl().min(STORAGE_TTL_LIMIT);
    e.storage().persistent().extend_ttl(key, ttl / 2, ttl);
}
fn save<T: soroban_sdk::IntoVal<Env, soroban_sdk::Val>>(e: &Env, key: &Key, val: &T) {
    e.storage().persistent().set(key, val);
    refresh(e, key);
}
fn job(e: &Env, id: &BytesN<32>) -> Job {
    e.storage()
        .persistent()
        .get(&Key::Job(id.clone()))
        .expect("unknown job")
}
fn swarm(e: &Env, id: &BytesN<32>) -> Option<Swarm> {
    e.storage().persistent().get(&Key::Swarm(id.clone()))
}
fn live(e: &Env, j: &Job, status: u32) {
    assert!(
        j.status == status && e.ledger().timestamp() < j.deadline,
        "invalid job state"
    );
}
fn token_addr(e: &Env) -> Address {
    e.storage().instance().get(&Key::Token).unwrap()
}
fn verifier(e: &Env) -> Address {
    e.storage().instance().get(&Key::Verifier).unwrap()
}
fn panel(e: &Env) -> Vec<Address> {
    e.storage().instance().get(&Key::Panel).unwrap()
}
fn review_period(e: &Env) -> u64 {
    e.storage().instance().get(&Key::ReviewPeriod).unwrap()
}
fn touch(e: &Env) {
    let ttl = e.storage().max_ttl().min(STORAGE_TTL_LIMIT);
    e.storage().instance().extend_ttl(ttl / 2, ttl);
}
// The market uses six-decimal amounts; Stellar USDC's SEP-41 contract uses seven.
fn units(amount: i128) -> i128 {
    assert!(amount >= 0, "negative escrow amount");
    amount
        .checked_mul(10)
        .expect("escrow amount exceeds asset precision")
}
fn payout(e: &Env, to: &Address, amount: i128) {
    let value = units(amount);
    if value != 0 {
        token::Client::new(e, &token_addr(e)).transfer(&e.current_contract_address(), to, &value);
    }
}
fn pay_worker(e: &Env, id: &BytesN<32>, j: &Job) {
    let worker = j.worker.clone().unwrap();
    if let Some(s) = swarm(e, id) {
        assert!(s.accepted && s.proof != zero(e));
        payout(e, &worker, j.price - s.fee);
        payout(e, &s.partner, s.fee);
    } else {
        payout(e, &worker, j.price);
    }
}

fn settle_job(e: &Env, actor: Address, id: BytesN<32>, proof: BytesN<32>, report: BytesN<32>) {
    touch(e);
    actor.require_auth();
    assert!(actor == verifier(e));
    let mut j = job(e, &id);
    assert!(
        j.status == SUBMITTED && proof == j.proof && e.ledger().timestamp() < j.review_deadline
    );
    assert!(
        !j.report_required || report != zero(e),
        "signed verification commitment required"
    );
    j.report_hash = report;
    j.status = SETTLED;
    save(e, &Key::Job(id.clone()), &j);
    pay_worker(e, &id, &j);
}

#[contract]
pub struct Escrow;

#[contractimpl]
impl Escrow {
    pub fn __constructor(
        e: Env,
        asset: Address,
        registrar: Address,
        registrar_key: BytesN<32>,
        judge: Address,
        traders: (Vec<Address>, Vec<Address>),
        review: (Vec<Address>, u64),
    ) {
        let (buyers, specialists) = traders;
        let (dispute_panel, review_seconds) = review;
        assert!(
            token::Client::new(&e, &asset).decimals() == 7,
            "expected seven decimals"
        );
        e.storage().instance().set(&Key::Token, &asset);
        e.storage().instance().set(&Key::Registrar, &registrar);
        e.storage()
            .instance()
            .set(&Key::RegistrarKey, &registrar_key);
        e.storage().instance().set(&Key::Verifier, &judge);
        assert!(dispute_panel.len() == 3 && (3_600..=604_800).contains(&review_seconds));
        let mut seen = Vec::new(&e);
        for member in dispute_panel.iter() {
            assert!(member != judge && member != registrar && !seen.contains(&member));
            seen.push_back(member);
        }
        e.storage().instance().set(&Key::Panel, &dispute_panel);
        e.storage()
            .instance()
            .set(&Key::ReviewPeriod, &review_seconds);
        for buyer in buyers {
            assert!(
                role(&e, &buyer) == 0
                    && buyer != judge
                    && buyer != registrar
                    && !seen.contains(&buyer)
            );
            save(&e, &Key::Role(buyer), &BUYER);
        }
        for worker in specialists {
            assert!(
                role(&e, &worker) == 0
                    && worker != judge
                    && worker != registrar
                    && !seen.contains(&worker)
            );
            save(&e, &Key::Role(worker), &WORKER);
        }
        touch(&e);
    }
    pub fn get_role(e: Env, actor: Address) -> u32 {
        role(&e, &actor)
    }
    pub fn get_job(e: Env, id: BytesN<32>) -> Option<Job> {
        e.storage().persistent().get(&Key::Job(id))
    }
    pub fn get_swarm(e: Env, id: BytesN<32>) -> Option<Swarm> {
        swarm(&e, &id)
    }
    pub fn get_review_policy(e: Env) -> (Vec<Address>, u64) {
        (panel(&e), review_period(&e))
    }
    pub fn get_trust_version() -> u32 {
        2
    }
    pub fn get_verifier(e: Env) -> Address {
        verifier(&e)
    }
    pub fn enroll(e: Env, actor: Address, roles: u32, expires: u64, signature: BytesN<64>) {
        touch(&e);
        actor.require_auth();
        let current = role(&e, &actor);
        let registrar: Address = e.storage().instance().get(&Key::Registrar).unwrap();
        assert!(
            actor != registrar
                && actor != verifier(&e)
                && !panel(&e).contains(&actor)
                && (current == 0 || current & EXTERNAL != 0)
                && current & PAUSED == 0
        );
        assert!(roles > 0 && roles <= 3 && expires > e.ledger().timestamp());
        let pk: BytesN<32> = e.storage().instance().get(&Key::RegistrarKey).unwrap();
        let permit = (e.current_contract_address(), actor.clone(), roles, expires).to_xdr(&e);
        e.crypto().ed25519_verify(&pk, &permit, &signature);
        save(&e, &Key::Role(actor), &(current | roles | EXTERNAL));
    }
    pub fn set_paused(e: Env, actor: Address, paused: bool) {
        touch(&e);
        let registrar: Address = e.storage().instance().get(&Key::Registrar).unwrap();
        registrar.require_auth();
        let current = role(&e, &actor);
        assert!(current & EXTERNAL != 0);
        save(
            &e,
            &Key::Role(actor),
            &(if paused {
                current | PAUSED
            } else {
                current & !PAUSED
            }),
        );
    }
    pub fn post(
        e: Env,
        actor: Address,
        id: BytesN<32>,
        spec: BytesN<32>,
        budget: i128,
        deadline: u64,
    ) {
        Self::post_job(e, actor, id, spec, budget, deadline, false);
    }
    pub fn post_verified(
        e: Env,
        actor: Address,
        id: BytesN<32>,
        spec: BytesN<32>,
        budget: i128,
        deadline: u64,
    ) {
        Self::post_job(e, actor, id, spec, budget, deadline, true);
    }
    fn post_job(
        e: Env,
        actor: Address,
        id: BytesN<32>,
        spec: BytesN<32>,
        budget: i128,
        deadline: u64,
        report_required: bool,
    ) {
        touch(&e);
        actor.require_auth();
        let r = role(&e, &actor);
        let now = e.ledger().timestamp();
        assert!(
            r & BUYER != 0
                && r & PAUSED == 0
                && spec != zero(&e)
                && budget > 0
                && deadline > now
                && deadline - now <= MAX_DEADLINE_WINDOW
        );
        assert!(!e.storage().persistent().has(&Key::Job(id.clone())));
        let current = e.current_contract_address();
        token::Client::new(&e, &token_addr(&e)).transfer_from(
            &current,
            &actor,
            &current,
            &units(budget),
        );
        save(
            &e,
            &Key::Job(id),
            &Job {
                buyer: actor,
                worker: None,
                budget,
                price: 0,
                deadline,
                status: OPEN,
                spec_hash: spec,
                proof: zero(&e),
                external: r & EXTERNAL != 0,
                review_deadline: 0,
                pay_votes: 0,
                refund_votes: 0,
                resolution_ledger: 0,
                report_required,
                report_hash: zero(&e),
                evidence: Vec::new(&e),
                partial_votes: Vec::new(&e),
                partial_resolution: Vec::new(&e),
                project: zero(&e),
                dependencies: Vec::new(&e),
            },
        );
    }

    /// Fund all milestone allocations in one atomic transfer. Each milestone
    /// owns its allocation and can only enter the existing auction after its
    /// committed prerequisites settle with a verification report.
    pub fn post_project(
        e: Env,
        actor: Address,
        project: BytesN<32>,
        budget: i128,
        milestones: Vec<(BytesN<32>, BytesN<32>, i128, u64, Vec<u32>)>,
    ) {
        touch(&e);
        actor.require_auth();
        let r = role(&e, &actor);
        let now = e.ledger().timestamp();
        assert!(r & BUYER != 0 && r & PAUSED == 0 && project != zero(&e));
        assert!(budget > 0 && !milestones.is_empty() && milestones.len() <= 8);
        assert!(!e.storage().persistent().has(&Key::Project(project.clone())));
        let mut ids = Vec::new(&e);
        let mut total = 0i128;
        for (id, spec, allocation, deadline, dependency_indexes) in milestones.iter() {
            assert!(
                id != zero(&e)
                    && spec != zero(&e)
                    && allocation > 0
                    && deadline > now
                    && deadline - now <= MAX_DEADLINE_WINDOW
            );
            assert!(!ids.contains(&id) && !e.storage().persistent().has(&Key::Job(id.clone())));
            total = total
                .checked_add(allocation)
                .expect("project budget overflow");
            assert!(total <= budget);
            let mut dependencies = Vec::new(&e);
            for index in dependency_indexes {
                let dependency = ids.get(index).expect("dependency must precede milestone");
                assert!(
                    !dependencies.contains(&dependency) && job(&e, &dependency).deadline < deadline
                );
                dependencies.push_back(dependency);
            }
            save(
                &e,
                &Key::Job(id.clone()),
                &Job {
                    buyer: actor.clone(),
                    worker: None,
                    budget: allocation,
                    price: 0,
                    deadline,
                    status: BLOCKED,
                    spec_hash: spec,
                    proof: zero(&e),
                    external: r & EXTERNAL != 0,
                    review_deadline: 0,
                    pay_votes: 0,
                    refund_votes: 0,
                    resolution_ledger: 0,
                    report_required: true,
                    report_hash: zero(&e),
                    evidence: Vec::new(&e),
                    partial_votes: Vec::new(&e),
                    partial_resolution: Vec::new(&e),
                    project: project.clone(),
                    dependencies,
                },
            );
            ids.push_back(id);
        }
        assert!(total == budget, "project budget must equal allocations");
        let current = e.current_contract_address();
        token::Client::new(&e, &token_addr(&e)).transfer_from(
            &current,
            &actor,
            &current,
            &units(budget),
        );
        save(&e, &Key::Project(project), &ids);
    }
    pub fn get_project(e: Env, project: BytesN<32>) -> Option<Vec<BytesN<32>>> {
        e.storage().persistent().get(&Key::Project(project))
    }
    pub fn activate_milestone(e: Env, actor: Address, id: BytesN<32>) {
        touch(&e);
        actor.require_auth();
        let mut j = job(&e, &id);
        live(&e, &j, BLOCKED);
        assert!(j.buyer == actor && role(&e, &actor) & PAUSED == 0);
        for dependency in j.dependencies.iter() {
            let prior = job(&e, &dependency);
            assert!(
                prior.status == SETTLED
                    && prior.report_hash != zero(&e)
                    && prior.resolution_ledger == 0,
                "prerequisite not verified"
            );
        }
        j.status = OPEN;
        save(&e, &Key::Job(id), &j);
    }
    pub fn cancel_blocked(e: Env, actor: Address, id: BytesN<32>) {
        touch(&e);
        actor.require_auth();
        let mut j = job(&e, &id);
        assert!(j.status == BLOCKED);
        assert!(
            actor == j.buyer
                || actor == verifier(&e)
                    && j.dependencies.iter().any(|dependency| {
                        let prior = job(&e, &dependency);
                        prior.status == REFUNDED
                            || prior.status == SETTLED && prior.report_hash == zero(&e)
                    })
        );
        j.status = REFUNDED;
        save(&e, &Key::Job(id), &j);
        payout(&e, &j.buyer, j.budget);
    }
    pub fn bid(e: Env, actor: Address, id: BytesN<32>, price: i128) {
        touch(&e);
        actor.require_auth();
        let j = job(&e, &id);
        live(&e, &j, OPEN);
        let r = role(&e, &actor);
        assert!(
            r & WORKER != 0
                && r & PAUSED == 0
                && actor != j.buyer
                && (r & EXTERNAL != 0) == j.external
        );
        let k = Key::Bid(id.clone(), actor);
        let prev: i128 = e.storage().persistent().get(&k).unwrap_or(0);
        assert!(price > 0 && price <= j.budget && (prev == 0 || price < prev));
        save(&e, &k, &price);
        refresh(&e, &Key::Job(id));
    }
    pub fn assign(e: Env, actor: Address, id: BytesN<32>, worker: Address, price: i128) {
        touch(&e);
        actor.require_auth();
        let mut j = job(&e, &id);
        live(&e, &j, OPEN);
        assert!(actor == j.buyer);
        let r = role(&e, &worker);
        assert!(r & WORKER != 0 && r & PAUSED == 0 && (r & EXTERNAL != 0) == j.external);
        let bid: i128 = e
            .storage()
            .persistent()
            .get(&Key::Bid(id.clone(), worker.clone()))
            .unwrap_or(0);
        assert!(bid > 0 && bid == price);
        j.worker = Some(worker);
        j.price = price;
        j.status = ASSIGNED;
        save(&e, &Key::Job(id), &j);
        payout(&e, &j.buyer, j.budget - price);
    }
    pub fn offer_swarm(e: Env, actor: Address, id: BytesN<32>, partner: Address, fee: i128) {
        touch(&e);
        actor.require_auth();
        let j = job(&e, &id);
        live(&e, &j, ASSIGNED);
        assert!(j.worker == Some(actor.clone()));
        let r = role(&e, &partner);
        assert!(
            r & WORKER != 0
                && r & PAUSED == 0
                && role(&e, &actor) & PAUSED == 0
                && partner != actor
                && partner != j.buyer
                && (r & EXTERNAL != 0) == j.external
        );
        assert!(swarm(&e, &id).is_none() && fee > 0 && fee <= j.price / 2);
        let now = e.ledger().timestamp();
        let remaining = j.deadline - now;
        assert!(remaining >= 3, "insufficient time for subcontract recovery");
        save(
            &e,
            &Key::Swarm(id.clone()),
            &Swarm {
                partner,
                fee,
                accepted: false,
                proof: zero(&e),
                cutoff: now + remaining * 2 / 3,
            },
        );
        refresh(&e, &Key::Job(id));
    }
    pub fn accept_swarm(e: Env, actor: Address, id: BytesN<32>) {
        touch(&e);
        actor.require_auth();
        live(&e, &job(&e, &id), ASSIGNED);
        let mut s = swarm(&e, &id).unwrap();
        assert!(
            actor == s.partner
                && !s.accepted
                && role(&e, &actor) & PAUSED == 0
                && e.ledger().timestamp() < s.cutoff
        );
        s.accepted = true;
        save(&e, &Key::Swarm(id.clone()), &s);
        refresh(&e, &Key::Job(id));
    }
    pub fn submit_swarm(e: Env, actor: Address, id: BytesN<32>, proof: BytesN<32>) {
        touch(&e);
        actor.require_auth();
        live(&e, &job(&e, &id), ASSIGNED);
        let mut s = swarm(&e, &id).unwrap();
        assert!(
            actor == s.partner
                && s.accepted
                && s.proof == zero(&e)
                && proof != zero(&e)
                && e.ledger().timestamp() < s.cutoff
        );
        s.proof = proof;
        save(&e, &Key::Swarm(id.clone()), &s);
        refresh(&e, &Key::Job(id));
    }
    pub fn cancel_swarm(e: Env, actor: Address, id: BytesN<32>) {
        touch(&e);
        actor.require_auth();
        let j = job(&e, &id);
        live(&e, &j, ASSIGNED);
        let partner = swarm(&e, &id).expect("no subcontract");
        assert!(
            j.worker == Some(actor)
                && partner.proof == zero(&e)
                && (!partner.accepted || e.ledger().timestamp() >= partner.cutoff)
        );
        e.storage().persistent().remove(&Key::Swarm(id.clone()));
        refresh(&e, &Key::Job(id));
    }
    pub fn submit(e: Env, actor: Address, id: BytesN<32>, proof: BytesN<32>) {
        touch(&e);
        actor.require_auth();
        let mut j = job(&e, &id);
        live(&e, &j, ASSIGNED);
        assert!(j.worker == Some(actor) && proof != zero(&e));
        if let Some(s) = swarm(&e, &id) {
            assert!(s.accepted && s.proof != zero(&e));
        }
        j.status = SUBMITTED;
        j.proof = proof;
        j.review_deadline = e
            .ledger()
            .timestamp()
            .checked_add(review_period(&e))
            .unwrap();
        save(&e, &Key::Job(id), &j);
    }
    pub fn settle(e: Env, actor: Address, id: BytesN<32>, proof: BytesN<32>) {
        let report = zero(&e);
        settle_job(&e, actor, id, proof, report);
    }
    pub fn settle_with_report(
        e: Env,
        actor: Address,
        id: BytesN<32>,
        proof: BytesN<32>,
        report: BytesN<32>,
    ) {
        assert!(report != zero(&e));
        settle_job(&e, actor, id, proof, report);
    }
    /// Opens a dispute on a specific proof. After expiry any signer can open it.
    pub fn open_dispute(e: Env, actor: Address, id: BytesN<32>, proof: BytesN<32>) {
        touch(&e);
        actor.require_auth();
        let mut j = job(&e, &id);
        assert!(j.status == SUBMITTED && proof == j.proof);
        assert!(
            e.ledger().timestamp() >= j.review_deadline
                || actor == j.buyer
                || j.worker.as_ref() == Some(&actor)
                || actor == verifier(&e)
                || swarm(&e, &id).is_some_and(|s| s.accepted && s.partner == actor)
        );
        j.status = DISPUTED;
        save(&e, &Key::Job(id), &j);
    }

    /// Verdict 1 pays the recorded specialists. Verdict 2 refunds the buyer.
    pub fn vote_dispute(e: Env, actor: Address, id: BytesN<32>, proof: BytesN<32>, verdict: u32) {
        touch(&e);
        actor.require_auth();
        assert!(verdict == PAY || verdict == RETURN);
        let index = panel(&e)
            .first_index_of(&actor)
            .expect("panel member required");
        let bit = 1 << index;
        let mut j = job(&e, &id);
        assert!(
            j.proof == proof
                && (j.status == DISPUTED
                    || (j.status == SUBMITTED && e.ledger().timestamp() >= j.review_deadline))
        );
        assert!(
            (j.pay_votes | j.refund_votes) & bit == 0
                && !j.partial_votes.iter().any(|v| v.index == index),
            "vote already recorded"
        );
        j.status = DISPUTED;
        let votes = if verdict == PAY {
            &mut j.pay_votes
        } else {
            &mut j.refund_votes
        };
        *votes |= bit;
        let resolved = votes.count_ones() >= 2;
        if resolved {
            j.status = if verdict == PAY { SETTLED } else { REFUNDED };
            j.resolution_ledger = e.ledger().sequence();
        }
        save(&e, &Key::Job(id.clone()), &j);
        if resolved {
            if verdict == PAY {
                pay_worker(&e, &id, &j);
            } else {
                payout(&e, &j.buyer, j.price);
            }
            DisputeResolved { job: id, verdict }.publish(&e);
        }
    }

    pub fn submit_dispute_evidence(
        e: Env,
        actor: Address,
        id: BytesN<32>,
        proof: BytesN<32>,
        evidence: BytesN<32>,
    ) {
        touch(&e);
        actor.require_auth();
        let mut j = job(&e, &id);
        assert!(j.status == DISPUTED && j.proof == proof && evidence != zero(&e));
        assert!(
            actor == j.buyer
                || j.worker.as_ref() == Some(&actor)
                || swarm(&e, &id).is_some_and(|s| s.accepted && s.partner == actor)
        );
        assert!(j.evidence.iter().filter(|item| item.actor == actor).count() < 8);
        assert!(!j
            .evidence
            .iter()
            .any(|item| item.actor == actor && item.hash == evidence));
        j.evidence.push_back(DisputeEvidence {
            actor,
            hash: evidence,
        });
        save(&e, &Key::Job(id), &j);
    }

    /// Two distinct panel members must approve the exact same split and reason.
    /// Native subcontract splits require a separate signed arbitration policy.
    pub fn vote_dispute_partial(
        e: Env,
        actor: Address,
        id: BytesN<32>,
        proof: BytesN<32>,
        worker_amount: i128,
        reason_hash: BytesN<32>,
    ) {
        touch(&e);
        actor.require_auth();
        let index = panel(&e)
            .first_index_of(&actor)
            .expect("panel member required");
        let mut j = job(&e, &id);
        assert!(
            j.proof == proof
                && (j.status == DISPUTED
                    || (j.status == SUBMITTED && e.ledger().timestamp() >= j.review_deadline))
        );
        assert!(
            swarm(&e, &id).is_none()
                && worker_amount > 0
                && worker_amount < j.price
                && reason_hash != zero(&e)
        );
        assert!(
            (j.pay_votes | j.refund_votes) & (1 << index) == 0
                && !j.partial_votes.iter().any(|v| v.index == index)
        );
        j.status = DISPUTED;
        j.partial_votes.push_back(PartialVote {
            index,
            worker_amount,
            reason_hash: reason_hash.clone(),
        });
        let resolved = j
            .partial_votes
            .iter()
            .filter(|v| v.worker_amount == worker_amount && v.reason_hash == reason_hash)
            .count()
            >= 2;
        if resolved {
            j.status = SETTLED;
            j.resolution_ledger = e.ledger().sequence();
            j.partial_resolution.push_back(PartialResolution {
                worker_amount,
                buyer_amount: j.price - worker_amount,
                reason_hash,
            });
        }
        save(&e, &Key::Job(id.clone()), &j);
        if resolved {
            payout(&e, &j.worker.unwrap(), worker_amount);
            payout(&e, &j.buyer, j.price - worker_amount);
            DisputeResolved {
                job: id,
                verdict: 3,
            }
            .publish(&e);
        }
    }

    pub fn refund_expired(e: Env, actor: Address, id: BytesN<32>) {
        touch(&e);
        actor.require_auth();
        let mut j = job(&e, &id);
        assert!(actor == j.buyer || actor == verifier(&e));
        assert!(
            (j.status == OPEN || j.status == ASSIGNED || j.status == BLOCKED)
                && e.ledger().timestamp() >= j.deadline
        );
        let amount = if j.status == OPEN || j.status == BLOCKED {
            j.budget
        } else {
            j.price
        };
        j.status = REFUNDED;
        save(&e, &Key::Job(id), &j);
        payout(&e, &j.buyer, amount);
    }
}
