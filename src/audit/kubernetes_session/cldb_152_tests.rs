//! CLDB-152: pure in-memory verification (no `control_fs`) using the real
//! `MysqlKubernetesSessionLedger` projection and `audit::kubernetes_session::effects::admit_order`.
//! A failed ExportPod (non-zero container exit or missing broker `declared_exit_code == Some(0)`)
//! must NOT unlock `WorkspaceClaim` deletion and MUST allow retrying `ExportPod` once deleted.
use super::*;
use crate::{
    control::{
        QuotaPolicyV1,
        kubernetes_session::{
            KubernetesSessionReservationApprovalV2, KubernetesSessionReservationPolicyV2,
            effects::KubernetesSessionStoragePolicyV2,
        },
    },
    model::{Event, StoredEvent},
    mysql_storage::kubernetes_session::{
        ClaimPlan, EffectStatePlan, MysqlKubernetesSessionLedger, ReservePlan,
    },
    provider::{
        AuthMode, ChoiceSource, ClientKind, ClientTransport, ProviderChoiceProvenanceV1,
        ProviderResolutionV1,
    },
    runtime::kubernetes::{
        KubernetesAuthorityV1, session_claim::KubernetesSessionStorageRequestV2, session_profile::*,
    },
};
use chrono::{DateTime, SecondsFormat, Utc};
use uuid::Uuid;

const TENANT: &str = "tenant-a";
const CLAIM_UID: &str = "55555555-5555-4555-8555-555555555555";
const POD_UID: &str = "33333333-3333-4333-8333-333333333333";
const EXPORT_UID_1: &str = "77777777-7777-4777-8777-777777777777";
const EXPORT_UID_2: &str = "88888888-8888-4888-8888-888888888888";
const STAMP: &str = "2026-11-21T19:00:00.000Z";

fn stored(seq: i64, event: Event) -> StoredEvent {
    StoredEvent {
        seq,
        event,
        received_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
        prev_hash: "0".repeat(64),
        hash: format!("{seq:064x}"),
    }
}

struct PureChain {
    ns_id: Uuid,
    intent: KubernetesSessionReservationIntentV2,
    effect_policy: KubernetesSessionEffectPolicyV2,
    ledger: MysqlKubernetesSessionLedger,
    steps: Vec<Step>,
    seq: i64,
    step: u32,
    now: DateTime<Utc>,
}

impl PureChain {
    fn new() -> Self {
        let ns_id = Uuid::new_v4();
        let authority = KubernetesAuthorityV1::new(
            Uuid::new_v4(),
            "https://127.0.0.1:6443",
            "11111111-1111-4111-8111-111111111111",
            TENANT,
            "22222222-2222-4222-8222-222222222222",
            &"a".repeat(64),
        )
        .unwrap();
        let binding = KubernetesSessionBindingV2::new(
            &authority,
            KubernetesSessionIdsV2 {
                installation_id: Uuid::new_v4(),
                control_namespace_uuid: ns_id,
                broker_id: Uuid::new_v4(),
                incarnation_id: Uuid::new_v4(),
                session_id: Uuid::new_v4(),
                attempt_id: Uuid::new_v4(),
            },
        )
        .unwrap();
        let provider = ProviderResolutionV1 {
            version: 1,
            client: ClientKind::Codex,
            auth_mode: AuthMode::Api,
            transport: ClientTransport::Batch,
            profile_id: "default".into(),
            profile_revision: 1,
            model: None,
            credential_binding_id: Uuid::new_v4(),
            credential_names: vec![crate::provider::BOOTSTRAP_ENV.into()],
            invocation_preset_version: 1,
            provenance: ProviderChoiceProvenanceV1 {
                client: ChoiceSource::Cli,
                auth_mode: ChoiceSource::Cli,
                profile: ChoiceSource::Cli,
                model: ChoiceSource::Cli,
            },
        };
        let args = [
            "exec",
            "--client",
            "codex",
            "--auth-mode",
            "api",
            "--transport",
            "batch",
            "--preset-version",
            "1",
            "--prompt",
            "public cldb-152 pure fixture",
        ]
        .map(str::to_owned);
        let image = format!("worker@sha256:{}", "b".repeat(64));
        let profile = KubernetesSessionProfileV2::build(
            &authority,
            &binding,
            &image,
            KubernetesSessionResourcesV2 {
                cpu_millis: 500,
                memory_mib: 128,
                temporary_mib: 8,
                home_mib: 8,
                deadline_seconds: 60,
            },
            &provider,
            KubernetesSessionInvocationV2::new(crate::provider::BOOTSTRAP_PROGRAM, &args).unwrap(),
            &crate::workspace::Manifest::new(),
        )
        .unwrap();
        let intent = KubernetesSessionReservationIntentV2::new(
            &Uuid::new_v4().to_string(),
            &Uuid::new_v4().to_string(),
            &authority,
            &profile,
        )
        .unwrap();
        let rp = intent.profile().retained_provider().unwrap();
        let policy = KubernetesSessionReservationPolicyV2 {
            version: 2,
            decision_ttl_seconds: 30,
            approvals: vec![KubernetesSessionReservationApprovalV2 {
                authority_id: authority.authority_id().to_string(),
                authority_fingerprint: authority.fingerprint(),
                image,
                client: rp.client,
                auth_mode: rp.auth_mode,
                transport: rp.transport,
                profile_id: rp.profile_id.clone(),
                profile_revision: rp.profile_revision,
            }],
        };
        let effect_policy = KubernetesSessionEffectPolicyV2 {
            version: 1,
            claim_window_seconds: 30,
            storage: KubernetesSessionStoragePolicyV2 {
                version: 1,
                allowed_storage_classes: vec!["ai-guard-rwop".into()],
                max_capacity_mib: 4096,
            },
            authorities: vec![authority],
        };
        let quota = QuotaPolicyV1 {
            max_active_workers: 1,
            ..QuotaPolicyV1::default()
        };
        let mut ledger = MysqlKubernetesSessionLedger::default();
        let ReservePlan::Append { event, .. } = ledger
            .plan_reserve(TENANT, ns_id, &intent, &policy, &quota)
            .unwrap()
        else {
            panic!("expected reserve");
        };
        ledger.apply(TENANT, &stored(1, *event)).unwrap();
        Self {
            ns_id,
            intent,
            effect_policy,
            ledger,
            steps: Vec::new(),
            seq: 2,
            step: 0,
            now: DateTime::parse_from_rfc3339("2026-12-25T12:00:00.000Z")
                .unwrap()
                .with_timezone(&Utc),
        }
    }

    fn state(&self) -> KubernetesSessionEffectStateV2 {
        self.ledger
            .effect_state(self.intent.reservation_id())
            .unwrap()
    }

    fn req(
        &self,
        subject: Subject,
        action: Action,
        uid: Option<&str>,
    ) -> KubernetesSessionEffectRequestV2 {
        let storage = (subject == Subject::WorkspaceClaim && action == Action::Create).then(|| {
            KubernetesSessionStorageRequestV2 {
                version: 1,
                storage_class_name: "ai-guard-rwop".into(),
                capacity_mib: 1024,
            }
        });
        let deadline = (action == Action::ReleaseGate).then(|| KubernetesSessionDeadlineArmV2 {
            version: 1,
            arm_id: Uuid::new_v4().to_string(),
            deadline_at: "2099-11-21T19:10:00.000Z".into(),
            enforcer_receipt_sha256: "c".repeat(64),
        });
        KubernetesSessionEffectRequestV2 {
            version: 1,
            operation_id: Uuid::new_v4().to_string(),
            reservation_id: self.intent.reservation_id().into(),
            reservation_input_hash: self.intent.input_hash(TENANT).unwrap(),
            step: self.step + 1,
            subject,
            action,
            request_sha256: "d".repeat(64),
            object_uid: uid.map(str::to_owned),
            object_resource_version: (action == Action::ReleaseGate).then(|| "44".into()),
            storage,
            deadline,
        }
    }

    fn apply_step(&mut self, req: KubernetesSessionEffectRequestV2, applied_uid: &str) {
        let state = self.state();
        admit_order(&state, &self.steps, &req).expect("admit_order should accept valid step");
        let ClaimPlan::Append { event, .. } = self
            .ledger
            .plan_claim_effect(
                TENANT,
                self.ns_id,
                &req,
                Some(&self.effect_policy),
                self.now,
            )
            .unwrap()
        else {
            panic!("expected claim append");
        };
        self.ledger
            .apply(TENANT, &stored(self.seq, *event))
            .unwrap();
        self.seq += 1;
        let outcome = KubernetesSessionEffectOutcomeV2::Applied {
            object_uid: applied_uid.into(),
            resource_version: Some("45".into()),
        };
        let res = KubernetesSessionEffectResultV2 {
            version: 1,
            operation_id: Uuid::new_v4().to_string(),
            reservation_id: self.intent.reservation_id().into(),
            step: req.step,
            claim_operation_id: req.operation_id.clone(),
            request_sha256: req.request_sha256.clone(),
            outcome: outcome.clone(),
            observed_at: STAMP.into(),
        };
        let EffectStatePlan::Append { event } =
            self.ledger.plan_effect_result(TENANT, &res).unwrap()
        else {
            panic!("expected result append");
        };
        self.ledger
            .apply(TENANT, &stored(self.seq, *event))
            .unwrap();
        self.seq += 1;
        self.step = req.step;
        self.steps.push(Step {
            step: req.step,
            subject: req.subject,
            action: req.action,
            request_sha256: req.request_sha256,
            object_uid: req.object_uid,
            outcome: Some(outcome),
        });
    }

    fn record_terminal(
        &mut self,
        subject: Subject,
        uid: &str,
        container_exit: i32,
        declared_exit: Option<i32>,
    ) {
        let term = KubernetesSessionTerminalV2 {
            version: 1,
            operation_id: Uuid::new_v4().to_string(),
            reservation_id: self.intent.reservation_id().into(),
            subject,
            pod_uid: uid.into(),
            end: KubernetesSessionPodEndV2::Terminated {
                container_id: "containerd://0123".into(),
                exit_code: Some(container_exit),
                oom_killed: Some(false),
                started_at: Some(STAMP.into()),
                finished_at: Some("2026-11-21T19:05:00.000Z".into()),
            },
            observed_at: "2026-11-21T19:05:01.000Z".into(),
            declared_exit_code: declared_exit,
        };
        let EffectStatePlan::Append { event } = self.ledger.plan_terminal(TENANT, &term).unwrap()
        else {
            panic!("expected terminal append");
        };
        self.ledger
            .apply(TENANT, &stored(self.seq, *event))
            .unwrap();
        self.seq += 1;
    }

    fn finish_session(&mut self) {
        let r = self.req(Subject::WorkspaceClaim, Action::Create, None);
        self.apply_step(r, CLAIM_UID);
        let r = self.req(Subject::SessionPod, Action::Create, None);
        self.apply_step(r, POD_UID);
        let r = self.req(Subject::SessionPod, Action::ReleaseGate, Some(POD_UID));
        self.apply_step(r, POD_UID);
        let r = self.req(Subject::SessionPod, Action::Attach, Some(POD_UID));
        self.apply_step(r, POD_UID);
        self.record_terminal(Subject::SessionPod, POD_UID, 0, Some(0));
        let r = self.req(Subject::SessionPod, Action::ReleaseFinalizer, Some(POD_UID));
        self.apply_step(r, POD_UID);
    }
}

#[test]
fn cldb_152_export_rate_refuse_suppression_volume_et_permet_relance() {
    let mut c = PureChain::new();
    c.finish_session();

    let r = c.req(Subject::ExportPod, Action::Create, None);
    c.apply_step(r, EXPORT_UID_1);
    let r = c.req(Subject::ExportPod, Action::ReleaseGate, Some(EXPORT_UID_1));
    c.apply_step(r, EXPORT_UID_1);
    let r = c.req(Subject::ExportPod, Action::Attach, Some(EXPORT_UID_1));
    c.apply_step(r, EXPORT_UID_1);
    c.record_terminal(Subject::ExportPod, EXPORT_UID_1, 67, None);
    let r = c.req(
        Subject::ExportPod,
        Action::ReleaseFinalizer,
        Some(EXPORT_UID_1),
    );
    c.apply_step(r, EXPORT_UID_1);
    let r = c.req(Subject::ExportPod, Action::Delete, Some(EXPORT_UID_1));
    c.apply_step(r, EXPORT_UID_1);

    let del_claim = c.req(Subject::WorkspaceClaim, Action::Delete, Some(CLAIM_UID));
    assert!(
        admit_order(&c.state(), &c.steps, &del_claim).is_err(),
        "suppression du volume jamais exporté acceptée après un export en échec"
    );

    let retry_create = c.req(Subject::ExportPod, Action::Create, None);
    let retry_check = admit_order(&c.state(), &c.steps, &retry_create);
    assert!(
        retry_check.is_ok(),
        "second export refusé après un premier export en échec : {retry_check:?}"
    );
    c.apply_step(retry_create, EXPORT_UID_2);
    let r = c.req(Subject::ExportPod, Action::ReleaseGate, Some(EXPORT_UID_2));
    c.apply_step(r, EXPORT_UID_2);
    let r = c.req(Subject::ExportPod, Action::Attach, Some(EXPORT_UID_2));
    c.apply_step(r, EXPORT_UID_2);

    c.record_terminal(Subject::ExportPod, EXPORT_UID_2, 0, Some(0));
    let r = c.req(
        Subject::ExportPod,
        Action::ReleaseFinalizer,
        Some(EXPORT_UID_2),
    );
    c.apply_step(r, EXPORT_UID_2);
    let r = c.req(Subject::ExportPod, Action::Delete, Some(EXPORT_UID_2));
    c.apply_step(r, EXPORT_UID_2);
    let del_after_ok = c.req(Subject::WorkspaceClaim, Action::Delete, Some(CLAIM_UID));
    assert!(
        admit_order(&c.state(), &c.steps, &del_after_ok).is_ok(),
        "témoin : suppression du volume après export réussi doit passer"
    );
}

#[test]
fn cldb_152_export_sorti_en_zero_sans_declaration_complete_refuse_suppression_volume() {
    let mut c = PureChain::new();
    c.finish_session();

    let r = c.req(Subject::ExportPod, Action::Create, None);
    c.apply_step(r, EXPORT_UID_1);
    let r = c.req(Subject::ExportPod, Action::ReleaseGate, Some(EXPORT_UID_1));
    c.apply_step(r, EXPORT_UID_1);
    let r = c.req(Subject::ExportPod, Action::Attach, Some(EXPORT_UID_1));
    c.apply_step(r, EXPORT_UID_1);
    c.record_terminal(Subject::ExportPod, EXPORT_UID_1, 0, None);
    let r = c.req(
        Subject::ExportPod,
        Action::ReleaseFinalizer,
        Some(EXPORT_UID_1),
    );
    c.apply_step(r, EXPORT_UID_1);
    let r = c.req(Subject::ExportPod, Action::Delete, Some(EXPORT_UID_1));
    c.apply_step(r, EXPORT_UID_1);

    let del_claim = c.req(Subject::WorkspaceClaim, Action::Delete, Some(CLAIM_UID));
    assert!(
        admit_order(&c.state(), &c.steps, &del_claim).is_err(),
        "suppression du volume acceptée alors que le broker n’a pas déclaré l’export complet"
    );
}

#[test]
fn cldb_152_export_create_incertain_bloque_second_export() {
    let mut c = PureChain::new();
    c.finish_session();

    let create_req = c.req(Subject::ExportPod, Action::Create, None);
    admit_order(&c.state(), &c.steps, &create_req).unwrap();
    let ClaimPlan::Append { event, .. } = c
        .ledger
        .plan_claim_effect(TENANT, c.ns_id, &create_req, Some(&c.effect_policy), c.now)
        .unwrap()
    else {
        panic!("expected claim append");
    };
    c.ledger.apply(TENANT, &stored(c.seq, *event)).unwrap();
    c.seq += 1;
    let outcome = KubernetesSessionEffectOutcomeV2::Uncertain {
        http_status: Some(504),
    };
    let res = KubernetesSessionEffectResultV2 {
        version: 1,
        operation_id: Uuid::new_v4().to_string(),
        reservation_id: c.intent.reservation_id().into(),
        step: create_req.step,
        claim_operation_id: create_req.operation_id.clone(),
        request_sha256: create_req.request_sha256.clone(),
        outcome: outcome.clone(),
        observed_at: STAMP.into(),
    };
    let EffectStatePlan::Append { event } = c.ledger.plan_effect_result(TENANT, &res).unwrap()
    else {
        panic!("expected result append");
    };
    c.ledger.apply(TENANT, &stored(c.seq, *event)).unwrap();
    c.seq += 1;
    c.step = create_req.step;
    c.steps.push(Step {
        step: create_req.step,
        subject: create_req.subject,
        action: create_req.action,
        request_sha256: create_req.request_sha256,
        object_uid: create_req.object_uid,
        outcome: Some(outcome),
    });
    assert_eq!(c.state().unresolved_uncertain_steps, 1);

    let second_create = c.req(Subject::ExportPod, Action::Create, None);
    assert!(
        admit_order(&c.state(), &c.steps, &second_create).is_err(),
        "second ExportPod::Create accepté alors que la première création est Uncertain (R1)"
    );
}
