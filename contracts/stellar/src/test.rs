use super::*;
extern crate std;
use soroban_sdk::{
    testutils::{storage::Persistent as _, Address as _, EnvTestConfig, IssuerFlags, Ledger as _},
    vec,
};

const START: u64 = 1_000_000;
const DEADLINE: u64 = START + 60;
const REVIEW: u64 = 86_400;
const INITIAL_BALANCE: i128 = 10_000;

struct Fixture {
    env: Env,
    escrow: Address,
    asset: Address,
    buyer: Address,
    worker: Address,
    partner: Address,
    verifier: Address,
    panel: Vec<Address>,
    id: BytesN<32>,
    spec: BytesN<32>,
    proof: BytesN<32>,
}

impl Fixture {
    fn new() -> Self {
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.ledger().set_timestamp(START);
        env.ledger().set_sequence_number(1);
        env.mock_all_auths();
        let buyer = Address::generate(&env);
        let worker = Address::generate(&env);
        let partner = Address::generate(&env);
        let verifier = Address::generate(&env);
        let registrar = Address::generate(&env);
        let panel = vec![
            &env,
            Address::generate(&env),
            Address::generate(&env),
            Address::generate(&env),
        ];
        let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
        sac.issuer().set_flag(IssuerFlags::RevocableFlag);
        let asset = sac.address();
        let escrow = env.register(
            Escrow,
            (
                asset.clone(),
                registrar,
                BytesN::from_array(&env, &[0; 32]),
                verifier.clone(),
                (
                    vec![&env, buyer.clone()],
                    vec![&env, worker.clone(), partner.clone()],
                ),
                (panel.clone(), REVIEW),
            ),
        );
        token::StellarAssetClient::new(&env, &asset).mint(&buyer, &INITIAL_BALANCE);
        let id = BytesN::from_array(&env, &[1; 32]);
        let spec = BytesN::from_array(&env, &[2; 32]);
        let proof = BytesN::from_array(&env, &[3; 32]);
        Self {
            env,
            escrow,
            asset,
            buyer,
            worker,
            partner,
            verifier,
            panel,
            id,
            spec,
            proof,
        }
    }

    fn market(&self) -> EscrowClient<'_> {
        EscrowClient::new(&self.env, &self.escrow)
    }

    fn token(&self) -> token::Client<'_> {
        token::Client::new(&self.env, &self.asset)
    }

    fn post(&self, budget: i128) {
        self.token()
            .approve(&self.buyer, &self.escrow, &(budget * 10), &100);
        self.market()
            .post(&self.buyer, &self.id, &self.spec, &budget, &DEADLINE);
    }

    fn assign(&self, price: i128) {
        self.market().bid(&self.worker, &self.id, &price);
        self.market()
            .assign(&self.buyer, &self.id, &self.worker, &price);
    }

    fn status(&self) -> u32 {
        self.market().get_job(&self.id).unwrap().status
    }

    fn job_ttl(&self) -> u32 {
        self.env.as_contract(&self.escrow, || {
            self.env
                .storage()
                .persistent()
                .get_ttl(&Key::Job(self.id.clone()))
        })
    }

    fn age_job_storage(&self) -> u32 {
        self.env
            .ledger()
            .set_sequence_number(self.env.ledger().sequence() + self.job_ttl() * 3 / 4);
        self.job_ttl()
    }

    fn balances(&self) -> [i128; 4] {
        let token = self.token();
        [
            token.balance(&self.buyer),
            token.balance(&self.escrow),
            token.balance(&self.worker),
            token.balance(&self.partner),
        ]
    }

    fn finish_swarm(&self, fee: i128) {
        self.market()
            .offer_swarm(&self.worker, &self.id, &self.partner, &fee);
        self.market().accept_swarm(&self.partner, &self.id);
        self.market()
            .submit_swarm(&self.partner, &self.id, &self.proof);
        self.market().submit(&self.worker, &self.id, &self.proof);
    }
}

#[test]
fn verified_jobs_require_nonzero_report_commitment_before_payout() {
    let f = Fixture::new();
    let market = f.market();
    f.token().approve(&f.buyer, &f.escrow, &1000, &100);
    market.post_verified(&f.buyer, &f.id, &f.spec, &100, &DEADLINE);
    f.assign(80);
    market.submit(&f.worker, &f.id, &f.proof);
    let report = BytesN::from_array(&f.env, &[7; 32]);
    assert!(market.try_settle(&f.verifier, &f.id, &f.proof).is_err());
    assert!(market
        .try_settle_with_report(&f.verifier, &f.id, &f.proof, &zero(&f.env))
        .is_err());
    assert!(market
        .try_settle_with_report(&f.worker, &f.id, &f.proof, &report)
        .is_err());
    assert!(market
        .try_settle_with_report(&f.verifier, &f.id, &f.spec, &report)
        .is_err());
    market.settle_with_report(&f.verifier, &f.id, &f.proof, &report);
    assert_eq!(market.get_job(&f.id).unwrap().report_hash, report);
    assert_eq!(f.balances(), [9200, 0, 800, 0]);
    assert!(market
        .try_settle_with_report(&f.verifier, &f.id, &f.proof, &report)
        .is_err());
}

#[test]
fn dispute_evidence_and_partial_award_require_exact_two_member_quorum() {
    let f = Fixture::new();
    let market = f.market();
    f.post(100);
    f.assign(80);
    market.submit(&f.worker, &f.id, &f.proof);
    market.open_dispute(&f.buyer, &f.id, &f.proof);
    let reason = BytesN::from_array(&f.env, &[8; 32]);
    let a = f.panel.get(0).unwrap();
    let b = f.panel.get(1).unwrap();
    let c = f.panel.get(2).unwrap();
    assert!(market
        .try_submit_dispute_evidence(&a, &f.id, &f.proof, &reason)
        .is_err());
    market.submit_dispute_evidence(&f.buyer, &f.id, &f.proof, &reason);
    market.submit_dispute_evidence(&f.worker, &f.id, &f.proof, &f.spec);
    assert!(market
        .try_submit_dispute_evidence(&f.buyer, &f.id, &f.proof, &reason)
        .is_err());
    assert_eq!(market.get_job(&f.id).unwrap().evidence.len(), 2);
    assert!(market
        .try_vote_dispute_partial(&f.buyer, &f.id, &f.proof, &40, &reason)
        .is_err());
    assert!(market
        .try_vote_dispute_partial(&a, &f.id, &f.proof, &80, &reason)
        .is_err());
    market.vote_dispute_partial(&a, &f.id, &f.proof, &40, &reason);
    assert!(market
        .try_vote_dispute(&a, &f.id, &f.proof, &RETURN)
        .is_err());
    market.vote_dispute_partial(&b, &f.id, &f.proof, &39, &reason);
    assert_eq!(f.status(), DISPUTED);
    assert_eq!(f.balances(), [9200, 800, 0, 0]);
    market.vote_dispute_partial(&c, &f.id, &f.proof, &40, &reason);
    assert_eq!(f.status(), SETTLED);
    assert_eq!(f.balances(), [9600, 0, 400, 0]);
    let resolution = market
        .get_job(&f.id)
        .unwrap()
        .partial_resolution
        .get(0)
        .unwrap();
    assert_eq!(resolution.worker_amount, 40);
    assert_eq!(resolution.buyer_amount, 40);
    assert!(market
        .try_vote_dispute_partial(&b, &f.id, &f.proof, &40, &reason)
        .is_err());
    assert!(market.try_refund_expired(&f.buyer, &f.id).is_err());
}

#[test]
fn project_funding_is_atomic_and_dependencies_require_a_verified_settlement() {
    let f = Fixture::new();
    let market = f.market();
    let project = BytesN::from_array(&f.env, &[10; 32]);
    let child = BytesN::from_array(&f.env, &[11; 32]);
    let plan = vec![
        &f.env,
        (f.id.clone(), f.spec.clone(), 40, DEADLINE, Vec::new(&f.env)),
        (
            child.clone(),
            f.spec.clone(),
            60,
            DEADLINE + 60,
            vec![&f.env, 0],
        ),
    ];
    f.token().approve(&f.buyer, &f.escrow, &1000, &100);
    assert!(market
        .try_post_project(&f.buyer, &project, &99, &plan)
        .is_err());
    assert_eq!(f.balances(), [INITIAL_BALANCE, 0, 0, 0]);
    assert!(market.get_project(&project).is_none());
    market.post_project(&f.buyer, &project, &100, &plan);
    assert_eq!(f.balances(), [9000, 1000, 0, 0]);
    assert!(market
        .try_post_project(&f.buyer, &project, &100, &plan)
        .is_err());
    assert_eq!(f.status(), BLOCKED);
    assert!(market.try_bid(&f.worker, &f.id, &40).is_err());
    assert!(market.try_activate_milestone(&f.buyer, &child).is_err());
    market.activate_milestone(&f.buyer, &f.id);
    f.assign(30);
    market.submit(&f.worker, &f.id, &f.proof);
    assert!(market.try_activate_milestone(&f.buyer, &child).is_err());
    market.settle_with_report(&f.verifier, &f.id, &f.proof, &f.spec);
    assert_eq!(f.balances(), [9100, 600, 300, 0]);
    market.activate_milestone(&f.buyer, &child);
    market.bid(&f.partner, &child, &50);
    market.assign(&f.buyer, &child, &f.partner, &50);
    market.submit(&f.partner, &child, &f.proof);
    market.settle_with_report(&f.verifier, &child, &f.proof, &f.spec);
    assert_eq!(f.balances(), [9200, 0, 300, 500]);
}

#[test]
fn failed_project_prerequisite_refunds_blocked_dependents_once() {
    let f = Fixture::new();
    let market = f.market();
    let project = BytesN::from_array(&f.env, &[12; 32]);
    let child = BytesN::from_array(&f.env, &[13; 32]);
    let plan = vec![
        &f.env,
        (f.id.clone(), f.spec.clone(), 40, DEADLINE, Vec::new(&f.env)),
        (
            child.clone(),
            f.spec.clone(),
            60,
            DEADLINE + 60,
            vec![&f.env, 0],
        ),
    ];
    f.token().approve(&f.buyer, &f.escrow, &1000, &100);
    market.post_project(&f.buyer, &project, &100, &plan);
    assert!(market.try_cancel_blocked(&f.verifier, &child).is_err());
    market.cancel_blocked(&f.buyer, &f.id);
    assert!(market.try_activate_milestone(&f.buyer, &child).is_err());
    market.cancel_blocked(&f.verifier, &child);
    assert!(market.try_cancel_blocked(&f.verifier, &child).is_err());
    assert_eq!(f.balances(), [INITIAL_BALANCE, 0, 0, 0]);
}

#[test]
fn lead_can_cancel_unaccepted_or_overdue_subcontract_but_not_delivered_work() {
    let f = Fixture::new();
    let market = f.market();
    f.post(100);
    f.assign(80);
    market.offer_swarm(&f.worker, &f.id, &f.partner, &30);
    assert!(market.try_cancel_swarm(&f.partner, &f.id).is_err());
    market.cancel_swarm(&f.worker, &f.id);
    assert!(market.get_swarm(&f.id).is_none());
    market.offer_swarm(&f.worker, &f.id, &f.partner, &30);
    market.accept_swarm(&f.partner, &f.id);
    let cutoff = market.get_swarm(&f.id).unwrap().cutoff;
    assert!(market.try_cancel_swarm(&f.worker, &f.id).is_err());
    f.env.ledger().set_timestamp(cutoff);
    assert!(market
        .try_submit_swarm(&f.partner, &f.id, &f.proof)
        .is_err());
    market.cancel_swarm(&f.worker, &f.id);
    market.submit(&f.worker, &f.id, &f.proof);
    market.settle(&f.verifier, &f.id, &f.proof);
    assert_eq!(f.balances(), [9200, 0, 800, 0]);
    let delivered = Fixture::new();
    delivered.post(100);
    delivered.assign(80);
    let market = delivered.market();
    market.offer_swarm(&delivered.worker, &delivered.id, &delivered.partner, &30);
    market.accept_swarm(&delivered.partner, &delivered.id);
    market.submit_swarm(&delivered.partner, &delivered.id, &delivered.proof);
    assert!(market
        .try_cancel_swarm(&delivered.worker, &delivered.id)
        .is_err());
}

#[test]
fn partial_award_rolls_back_both_transfers_and_vote_if_asset_transfer_fails() {
    let f = Fixture::new();
    let market = f.market();
    f.post(100);
    f.assign(80);
    market.submit(&f.worker, &f.id, &f.proof);
    market.open_dispute(&f.buyer, &f.id, &f.proof);
    let a = f.panel.get(0).unwrap();
    let b = f.panel.get(1).unwrap();
    let reason = BytesN::from_array(&f.env, &[16; 32]);
    market.vote_dispute_partial(&a, &f.id, &f.proof, &40, &reason);
    let asset = token::StellarAssetClient::new(&f.env, &f.asset);
    asset.set_authorized(&f.buyer, &false);
    assert!(market
        .try_vote_dispute_partial(&b, &f.id, &f.proof, &40, &reason)
        .is_err());
    assert_eq!(f.status(), DISPUTED);
    assert_eq!(market.get_job(&f.id).unwrap().partial_votes.len(), 1);
    assert_eq!(f.balances(), [9200, 800, 0, 0]);
    asset.set_authorized(&f.buyer, &true);
    market.vote_dispute_partial(&b, &f.id, &f.proof, &40, &reason);
    assert_eq!(f.balances(), [9600, 0, 400, 0]);
}

#[test]
fn bidding_requires_a_role_and_assignment_requires_the_current_exact_offer() {
    let f = Fixture::new();
    let market = f.market();
    f.post(101);
    assert_eq!(f.balances(), [8_990, 1_010, 0, 0]);
    assert!(market
        .try_post(&f.buyer, &f.id, &f.spec, &101, &DEADLINE)
        .is_err());
    assert!(market.try_bid(&f.buyer, &f.id, &90).is_err());
    assert!(market.try_bid(&f.worker, &f.id, &0).is_err());
    assert!(market.try_bid(&f.worker, &f.id, &-1).is_err());
    assert!(market.try_bid(&f.worker, &f.id, &102).is_err());

    market.bid(&f.worker, &f.id, &90);
    market.bid(&f.partner, &f.id, &80);
    assert!(market.try_bid(&f.worker, &f.id, &90).is_err());
    assert!(market.try_bid(&f.worker, &f.id, &91).is_err());
    market.bid(&f.worker, &f.id, &81);
    assert!(market.try_assign(&f.buyer, &f.id, &f.worker, &90).is_err());
    assert!(market.try_assign(&f.buyer, &f.id, &f.partner, &81).is_err());
    assert!(market
        .try_assign(&f.partner, &f.id, &f.worker, &81)
        .is_err());

    market.assign(&f.buyer, &f.id, &f.worker, &81);
    let job = market.get_job(&f.id).unwrap();
    assert_eq!(job.worker, Some(f.worker.clone()));
    assert_eq!(job.price, 81);
    assert_eq!(job.status, ASSIGNED);
    assert!(market.try_bid(&f.partner, &f.id, &79).is_err());
    assert!(market.try_assign(&f.buyer, &f.id, &f.partner, &80).is_err());
    assert_eq!(f.balances(), [9_190, 810, 0, 0]);
}

#[test]
fn verifier_can_settle_once_and_the_exact_recipients_receive_the_allocation() {
    let f = Fixture::new();
    let market = f.market();
    f.post(101);
    f.assign(81);
    assert!(market.try_submit(&f.partner, &f.id, &f.proof).is_err());
    assert!(market.try_submit(&f.worker, &f.id, &zero(&f.env)).is_err());
    market.submit(&f.worker, &f.id, &f.proof);
    assert!(market.try_settle(&f.worker, &f.id, &f.proof).is_err());
    assert!(market.try_settle(&f.verifier, &f.id, &f.spec).is_err());
    f.env.mock_auths(&[]);
    assert!(market.try_settle(&f.verifier, &f.id, &f.proof).is_err());
    assert_eq!(f.status(), SUBMITTED);
    assert_eq!(f.balances(), [9_190, 810, 0, 0]);

    f.env.mock_all_auths();
    market.settle(&f.verifier, &f.id, &f.proof);
    assert!(market.try_settle(&f.verifier, &f.id, &f.proof).is_err());
    f.env.ledger().set_timestamp(DEADLINE);
    assert!(market.try_refund_expired(&f.buyer, &f.id).is_err());
    assert_eq!(f.status(), SETTLED);
    assert_eq!(f.balances(), [9_190, 0, 810, 0]);
}

#[test]
fn review_expiry_prevents_an_unilateral_verifier_payment_without_releasing_escrow() {
    let f = Fixture::new();
    f.post(101);
    f.assign(81);
    f.market().submit(&f.worker, &f.id, &f.proof);
    f.env.ledger().set_timestamp(DEADLINE + 86_400);
    assert!(f.market().try_settle(&f.verifier, &f.id, &f.proof).is_err());
    assert!(f.market().try_refund_expired(&f.buyer, &f.id).is_err());
    assert_eq!(f.balances(), [9_190, 810, 0, 0]);
}

#[test]
fn timely_work_cannot_expire_at_the_deadline_or_during_a_long_review() {
    for decision_time in [DEADLINE, DEADLINE + REVIEW - 2] {
        let f = Fixture::new();
        let market = f.market();
        f.post(101);
        f.assign(81);
        f.env.ledger().set_timestamp(DEADLINE - 1);
        market.submit(&f.worker, &f.id, &f.proof);
        assert!(market.try_refund_expired(&f.verifier, &f.id).is_err());

        f.env.ledger().set_timestamp(decision_time);
        assert!(market.try_refund_expired(&f.buyer, &f.id).is_err());
        assert!(market.try_refund_expired(&f.verifier, &f.id).is_err());
        assert_eq!(f.status(), SUBMITTED);
        assert_eq!(f.balances(), [9_190, 810, 0, 0]);

        market.settle(&f.verifier, &f.id, &f.proof);
        assert!(market
            .try_open_dispute(&f.verifier, &f.id, &f.proof)
            .is_err());
        assert!(market.try_refund_expired(&f.buyer, &f.id).is_err());
        assert!(market.try_settle(&f.verifier, &f.id, &f.proof).is_err());
        assert_eq!(f.status(), SETTLED);
        assert_eq!(f.balances(), [9_190, 0, 810, 0]);
    }
}

#[test]
fn stale_dispute_remains_funded_until_panel_quorum() {
    let f = Fixture::new();
    let market = f.market();
    f.post(101);
    f.assign(81);
    market.submit(&f.worker, &f.id, &f.proof);
    market.open_dispute(&f.verifier, &f.id, &f.proof);
    let a = f.panel.get(0).unwrap();
    market.vote_dispute(&a, &f.id, &f.proof, &RETURN);
    f.env
        .ledger()
        .set_timestamp(START + REVIEW + 30 * 24 * 3600 - 1);
    assert!(market.try_refund_expired(&f.buyer, &f.id).is_err());
    f.env
        .ledger()
        .set_timestamp(START + REVIEW + 30 * 24 * 3600);
    assert!(market.try_refund_expired(&f.buyer, &f.id).is_err());
    assert!(market.try_settle(&f.verifier, &f.id, &f.proof).is_err());
    assert_eq!(f.status(), DISPUTED);
    assert_eq!(f.balances(), [9_190, 810, 0, 0]);
    let b = f.panel.get(1).unwrap();
    market.vote_dispute(&b, &f.id, &f.proof, &RETURN);
    assert_eq!(f.status(), REFUNDED);
    assert_eq!(f.balances(), [10_000, 0, 0, 0]);
    assert!(market.try_refund_expired(&f.buyer, &f.id).is_err());
}

#[test]
fn a_disputed_refund_requires_two_matching_authenticated_and_distinct_panel_votes() {
    let f = Fixture::new();
    let market = f.market();
    f.post(101);
    f.assign(81);
    assert!(market
        .try_open_dispute(&f.verifier, &f.id, &f.proof)
        .is_err());
    f.finish_swarm(40);
    let a = f.panel.get(0).unwrap();
    let b = f.panel.get(1).unwrap();
    let c = f.panel.get(2).unwrap();
    assert!(market
        .try_vote_dispute(&a, &f.id, &f.proof, &RETURN)
        .is_err());
    assert!(market
        .try_open_dispute(&f.verifier, &f.id, &f.spec)
        .is_err());
    market.open_dispute(&f.verifier, &f.id, &f.proof);
    assert!(market.try_settle(&f.verifier, &f.id, &f.proof).is_err());
    assert!(market
        .try_vote_dispute(&f.buyer, &f.id, &f.proof, &RETURN)
        .is_err());
    assert!(market
        .try_vote_dispute(&a, &f.id, &f.spec, &RETURN)
        .is_err());
    assert!(market.try_vote_dispute(&a, &f.id, &f.proof, &3).is_err());
    f.env.mock_auths(&[]);
    assert!(market
        .try_vote_dispute(&a, &f.id, &f.proof, &RETURN)
        .is_err());
    f.env.mock_all_auths();
    market.vote_dispute(&a, &f.id, &f.proof, &RETURN);
    assert!(market.try_vote_dispute(&a, &f.id, &f.proof, &PAY).is_err());
    market.vote_dispute(&b, &f.id, &f.proof, &PAY);
    f.env.ledger().set_timestamp(START + 7 * REVIEW);
    assert!(market.try_refund_expired(&f.buyer, &f.id).is_err());
    assert_eq!(f.status(), DISPUTED);
    assert_eq!(f.balances(), [9_190, 810, 0, 0]);
    market.vote_dispute(&c, &f.id, &f.proof, &RETURN);
    assert!(market
        .try_vote_dispute(&c, &f.id, &f.proof, &RETURN)
        .is_err());
    assert!(market.try_settle(&f.verifier, &f.id, &f.proof).is_err());
    assert!(market.try_refund_expired(&f.buyer, &f.id).is_err());
    assert_eq!(f.status(), REFUNDED);
    assert_eq!(f.balances(), [INITIAL_BALANCE, 0, 0, 0]);
}

#[test]
fn panel_can_resolve_at_exact_review_cutoff_without_vera_and_split_the_payout() {
    let f = Fixture::new();
    f.post(101);
    f.assign(81);
    let market = f.market();
    market.offer_swarm(&f.worker, &f.id, &f.partner, &40);
    market.accept_swarm(&f.partner, &f.id);
    market.submit_swarm(&f.partner, &f.id, &f.proof);
    f.env.ledger().set_timestamp(DEADLINE - 1);
    market.submit(&f.worker, &f.id, &f.proof);
    let a = f.panel.get(0).unwrap();
    let b = f.panel.get(1).unwrap();
    let at = DEADLINE - 1 + REVIEW;
    f.env.ledger().set_timestamp(at - 1);
    assert!(f
        .market()
        .try_vote_dispute(&a, &f.id, &f.proof, &PAY)
        .is_err());
    f.env.ledger().set_timestamp(at);
    assert!(f.market().try_settle(&f.verifier, &f.id, &f.proof).is_err());
    f.market().vote_dispute(&a, &f.id, &f.proof, &PAY);
    assert_eq!(f.status(), DISPUTED);
    assert_eq!(f.balances(), [9_190, 810, 0, 0]);
    f.market().vote_dispute(&b, &f.id, &f.proof, &PAY);
    assert_eq!(f.status(), SETTLED);
    assert_eq!(f.balances(), [9_190, 0, 410, 400]);
    assert_eq!(f.market().get_job(&f.id).unwrap().resolution_ledger, 1);
    assert!(f.market().try_refund_expired(&f.buyer, &f.id).is_err());
}

#[test]
fn unsubmitted_work_expires_at_the_deadline_and_refunds_only_once() {
    for refund_time in [DEADLINE, DEADLINE + 1] {
        let f = Fixture::new();
        let market = f.market();
        f.post(101);
        f.assign(81);
        f.env.ledger().set_timestamp(DEADLINE - 1);
        assert!(market.try_refund_expired(&f.buyer, &f.id).is_err());
        assert_eq!(f.balances(), [9_190, 810, 0, 0]);

        f.env.ledger().set_timestamp(refund_time);
        assert!(market.try_submit(&f.worker, &f.id, &f.proof).is_err());
        assert!(market.try_settle(&f.verifier, &f.id, &f.proof).is_err());
        assert!(market.try_refund_expired(&f.worker, &f.id).is_err());
        market.refund_expired(&f.buyer, &f.id);
        assert!(market.try_refund_expired(&f.verifier, &f.id).is_err());
        assert!(market.try_submit(&f.worker, &f.id, &f.proof).is_err());
        assert!(market.try_settle(&f.verifier, &f.id, &f.proof).is_err());
        assert_eq!(f.status(), REFUNDED);
        assert_eq!(f.balances(), [INITIAL_BALANCE, 0, 0, 0]);
    }
}

#[test]
fn an_open_job_refunds_its_full_budget_and_incomplete_swarm_refunds_only_its_price() {
    let open = Fixture::new();
    open.post(101);
    open.env.ledger().set_timestamp(DEADLINE);
    open.market().refund_expired(&open.verifier, &open.id);
    assert_eq!(open.status(), REFUNDED);
    assert_eq!(open.balances(), [INITIAL_BALANCE, 0, 0, 0]);

    let f = Fixture::new();
    f.post(101);
    f.assign(81);
    f.market().offer_swarm(&f.worker, &f.id, &f.partner, &40);
    f.market().accept_swarm(&f.partner, &f.id);
    f.env.ledger().set_timestamp(DEADLINE);
    assert!(f
        .market()
        .try_submit_swarm(&f.partner, &f.id, &f.proof)
        .is_err());
    f.market().refund_expired(&f.buyer, &f.id);
    assert_eq!(f.status(), REFUNDED);
    assert_eq!(f.balances(), [INITIAL_BALANCE, 0, 0, 0]);
}

#[test]
fn a_terminal_job_cannot_spend_another_jobs_escrow_balance() {
    let f = Fixture::new();
    let market = f.market();
    f.post(101);
    let second_id = BytesN::from_array(&f.env, &[4; 32]);
    f.token().approve(&f.buyer, &f.escrow, &1_050, &100);
    market.post(&f.buyer, &second_id, &f.spec, &105, &DEADLINE);
    assert_eq!(f.balances(), [7_940, 2_060, 0, 0]);

    f.assign(81);
    market.submit(&f.worker, &f.id, &f.proof);
    market.settle(&f.verifier, &f.id, &f.proof);
    assert!(market.try_settle(&f.verifier, &f.id, &f.proof).is_err());
    assert_eq!(market.get_job(&second_id).unwrap().status, OPEN);
    assert_eq!(f.balances(), [8_140, 1_050, 810, 0]);

    f.env.ledger().set_timestamp(DEADLINE);
    assert!(market.try_refund_expired(&f.buyer, &f.id).is_err());
    market.refund_expired(&f.buyer, &second_id);
    assert_eq!(market.get_job(&second_id).unwrap().status, REFUNDED);
    assert_eq!(f.balances(), [9_190, 0, 810, 0]);
}

#[test]
fn release_rehearsal_replays_interleaved_escrow_liabilities() {
    let f = Fixture::new();
    let market = f.market();
    let asset = f.token();
    let mut expected = [INITIAL_BALANCE, 0, 0, 0];
    let mut jobs = std::vec::Vec::new();
    asset.approve(&f.buyer, &f.escrow, &6_000, &100);
    for index in 0u8..12 {
        let id = BytesN::from_array(&f.env, &[index + 10; 32]);
        let budget = 40 + i128::from(index);
        let price = budget - 7;
        market.post_verified(&f.buyer, &id, &f.spec, &budget, &DEADLINE);
        expected[0] -= budget * 10;
        expected[1] += budget * 10;
        assert_eq!(f.balances(), expected);
        jobs.push((id, budget, price, index % 6));
    }
    for (id, budget, price, outcome) in &jobs {
        if *outcome != 1 {
            market.bid(&f.worker, id, price);
            market.assign(&f.buyer, id, &f.worker, price);
            let change = (budget - price) * 10;
            expected[0] += change;
            expected[1] -= change;
            assert_eq!(f.balances(), expected);
        }
    }
    for (id, _, price, outcome) in &jobs {
        if *outcome == 1 || *outcome == 2 {
            continue;
        }
        if *outcome == 3 {
            market.offer_swarm(&f.worker, id, &f.partner, &(price / 3));
            market.accept_swarm(&f.partner, id);
            market.submit_swarm(&f.partner, id, &f.proof);
        }
        market.submit(&f.worker, id, &f.proof);
        if *outcome >= 4 {
            market.open_dispute(&f.buyer, id, &f.proof);
        }
        assert_eq!(f.balances(), expected);
    }
    f.env.ledger().set_timestamp(DEADLINE);
    let a = f.panel.get(0).unwrap();
    let b = f.panel.get(1).unwrap();
    let reason = BytesN::from_array(&f.env, &[7; 32]);
    for (id, budget, price, outcome) in &jobs {
        match outcome {
            0 | 3 => {
                let partner = if *outcome == 3 { price / 3 } else { 0 };
                market.settle_with_report(&f.verifier, id, &f.proof, &f.spec);
                expected[1] -= price * 10;
                expected[2] += (price - partner) * 10;
                expected[3] += partner * 10;
                assert_eq!(market.get_job(id).unwrap().status, SETTLED);
            }
            1 | 2 => {
                let refund = if *outcome == 1 { budget } else { price };
                market.refund_expired(&f.buyer, id);
                expected[0] += refund * 10;
                expected[1] -= refund * 10;
                assert_eq!(market.get_job(id).unwrap().status, REFUNDED);
            }
            4 => {
                let worker_award = price / 2;
                market.vote_dispute_partial(&a, id, &f.proof, &worker_award, &reason);
                assert_eq!(f.balances(), expected);
                market.vote_dispute_partial(&b, id, &f.proof, &worker_award, &reason);
                expected[0] += (price - worker_award) * 10;
                expected[1] -= price * 10;
                expected[2] += worker_award * 10;
                assert_eq!(market.get_job(id).unwrap().status, SETTLED);
            }
            _ => {
                assert_eq!(market.get_job(id).unwrap().status, DISPUTED);
                market.vote_dispute(&a, id, &f.proof, &RETURN);
                assert_eq!(market.get_job(id).unwrap().status, DISPUTED);
            }
        }
        // Replaying a terminal operation, or trying to refund disputed funds,
        // cannot consume the escrow reserved for another job.
        assert!(market.try_refund_expired(&f.buyer, id).is_err());
        assert!(market
            .try_settle_with_report(&f.verifier, id, &f.proof, &f.spec)
            .is_err());
        assert_eq!(f.balances(), expected);
    }
    let held: i128 = jobs
        .iter()
        .filter(|(_, _, _, outcome)| *outcome == 5)
        .map(|(_, _, price, _)| price * 10)
        .sum();
    assert_eq!(expected[1], held);
    assert_eq!(expected.iter().sum::<i128>(), INITIAL_BALANCE);
}

#[test]
fn subcontract_requires_its_original_parties_and_splits_odd_prices_exactly() {
    let f = Fixture::new();
    let market = f.market();
    f.post(101);
    f.assign(81);
    assert!(market
        .try_offer_swarm(&f.buyer, &f.id, &f.partner, &40)
        .is_err());
    assert!(market
        .try_offer_swarm(&f.worker, &f.id, &f.worker, &40)
        .is_err());
    assert!(market
        .try_offer_swarm(&f.worker, &f.id, &f.partner, &41)
        .is_err());
    market.offer_swarm(&f.worker, &f.id, &f.partner, &40);
    assert!(market
        .try_offer_swarm(&f.worker, &f.id, &f.partner, &39)
        .is_err());
    assert!(market.try_accept_swarm(&f.worker, &f.id).is_err());
    assert!(market
        .try_submit_swarm(&f.partner, &f.id, &f.proof)
        .is_err());
    assert!(market.try_submit(&f.worker, &f.id, &f.proof).is_err());
    market.accept_swarm(&f.partner, &f.id);
    assert!(market.try_accept_swarm(&f.partner, &f.id).is_err());
    assert!(market.try_submit_swarm(&f.worker, &f.id, &f.proof).is_err());
    market.submit_swarm(&f.partner, &f.id, &f.proof);
    assert!(market.try_submit_swarm(&f.partner, &f.id, &f.spec).is_err());
    market.submit(&f.worker, &f.id, &f.proof);
    market.settle(&f.verifier, &f.id, &f.proof);
    assert_eq!(f.status(), SETTLED);
    assert_eq!(f.balances(), [9_190, 0, 410, 400]);
}

#[test]
fn failed_token_transfers_roll_back_state_and_the_entire_split() {
    let f = Fixture::new();
    let market = f.market();
    assert!(market
        .try_post(&f.buyer, &f.id, &f.spec, &101, &DEADLINE)
        .is_err());
    assert!(market.get_job(&f.id).is_none());
    assert_eq!(f.balances(), [INITIAL_BALANCE, 0, 0, 0]);

    f.post(101);
    f.assign(81);
    f.finish_swarm(40);
    let asset = token::StellarAssetClient::new(&f.env, &f.asset);
    asset.set_authorized(&f.partner, &false);
    assert!(market.try_settle(&f.verifier, &f.id, &f.proof).is_err());
    assert_eq!(f.status(), SUBMITTED);
    assert_eq!(f.balances(), [9_190, 810, 0, 0]);

    asset.set_authorized(&f.partner, &true);
    market.settle(&f.verifier, &f.id, &f.proof);
    assert_eq!(f.balances(), [9_190, 0, 410, 400]);
}

#[test]
fn zero_and_overflow_budgets_do_not_move_funds_one_unit_is_exact() {
    let f = Fixture::new();
    let market = f.market();
    for invalid in [0, -1, i128::MAX / 10 + 1, i128::MAX] {
        assert!(market
            .try_post(&f.buyer, &f.id, &f.spec, &invalid, &DEADLINE)
            .is_err());
        assert!(market.get_job(&f.id).is_none());
    }
    assert_eq!(f.balances(), [INITIAL_BALANCE, 0, 0, 0]);
    f.post(1);
    f.assign(1);
    market.submit(&f.worker, &f.id, &f.proof);
    market.settle(&f.verifier, &f.id, &f.proof);
    assert_eq!(f.balances(), [9_990, 0, 10, 0]);
}

#[test]
fn accepted_bidding_activity_refreshes_the_job_storage_ttl() {
    let f = Fixture::new();
    f.post(101);
    let aged_ttl = f.age_job_storage();
    f.market().bid(&f.worker, &f.id, &81);
    assert!(f.job_ttl() > aged_ttl);
    assert_eq!(f.status(), OPEN);
    assert_eq!(f.balances(), [8_990, 1_010, 0, 0]);
}

#[test]
fn subcontract_activity_keeps_the_parent_job_live_without_moving_funds() {
    for stage in 0..3 {
        let f = Fixture::new();
        let market = f.market();
        f.post(101);
        f.assign(81);
        if stage > 0 {
            market.offer_swarm(&f.worker, &f.id, &f.partner, &40);
        }
        if stage > 1 {
            market.accept_swarm(&f.partner, &f.id);
        }
        let aged_ttl = f.age_job_storage();
        match stage {
            0 => market.offer_swarm(&f.worker, &f.id, &f.partner, &40),
            1 => market.accept_swarm(&f.partner, &f.id),
            _ => market.submit_swarm(&f.partner, &f.id, &f.proof),
        }
        assert!(f.job_ttl() > aged_ttl, "subcontract stage {stage}");
        assert_eq!(f.status(), ASSIGNED);
        assert_eq!(f.balances(), [9_190, 810, 0, 0]);
    }
}

#[test]
#[should_panic(expected = "negative escrow amount")]
fn negative_payout_amount_is_rejected_instead_of_skipped() {
    let f = Fixture::new();
    f.env
        .as_contract(&f.escrow, || payout(&f.env, &f.worker, -1));
}
#[test]
fn deadlines_beyond_the_storage_lifetime_are_rejected() {
    let f = Fixture::new();
    let market = f.market();
    let too_far = START + MAX_DEADLINE_WINDOW + 1;
    f.token().approve(&f.buyer, &f.escrow, &2_020, &100);
    assert!(market
        .try_post(&f.buyer, &f.id, &f.spec, &101, &too_far)
        .is_err());
    assert!(market.get_job(&f.id).is_none());
    assert_eq!(f.balances(), [INITIAL_BALANCE, 0, 0, 0]);

    let at_limit = START + MAX_DEADLINE_WINDOW;
    market.post(&f.buyer, &f.id, &f.spec, &101, &at_limit);
    assert_eq!(market.get_job(&f.id).unwrap().deadline, at_limit);
    assert_eq!(f.balances(), [8_990, 1_010, 0, 0]);
}

#[test]
fn a_max_length_deadline_can_still_refund_after_the_storage_has_aged() {
    let f = Fixture::new();
    let deadline = START + MAX_DEADLINE_WINDOW;
    f.token().approve(&f.buyer, &f.escrow, &1_010, &100);
    f.market().post(&f.buyer, &f.id, &f.spec, &101, &deadline);
    // Advance ledgers to the deadline; the job record must remain live.
    let elapsed_ledgers = (MAX_DEADLINE_WINDOW / LEDGER_SECONDS) as u32;
    assert!(elapsed_ledgers < f.job_ttl());
    f.env
        .ledger()
        .set_sequence_number(f.env.ledger().sequence() + elapsed_ledgers);
    f.env.ledger().set_timestamp(deadline);
    assert_eq!(f.status(), OPEN);
    assert_eq!(f.balances(), [8_990, 1_010, 0, 0]);
    f.market().refund_expired(&f.buyer, &f.id);
    assert_eq!(f.status(), REFUNDED);
    assert_eq!(f.balances(), [INITIAL_BALANCE, 0, 0, 0]);
}

#[test]
fn timely_settlement_near_a_max_length_deadline_survives_storage_expiry() {
    let f = Fixture::new();
    let deadline = START + MAX_DEADLINE_WINDOW;
    f.token().approve(&f.buyer, &f.escrow, &1_010, &100);
    f.market().post(&f.buyer, &f.id, &f.spec, &101, &deadline);
    f.market().bid(&f.worker, &f.id, &81);
    f.market().assign(&f.buyer, &f.id, &f.worker, &81);
    // Work submitted just before the deadline refreshes the job TTL for review.
    f.env.ledger().set_timestamp(deadline - 1);
    f.market().submit(&f.worker, &f.id, &f.proof);
    f.env
        .ledger()
        .set_sequence_number(f.env.ledger().sequence() + (REVIEW / LEDGER_SECONDS) as u32);
    f.env.ledger().set_timestamp(deadline - 1 + REVIEW - 1);
    f.market().settle(&f.verifier, &f.id, &f.proof);
    assert_eq!(f.status(), SETTLED);
    assert_eq!(f.balances(), [9_190, 0, 810, 0]);
}
