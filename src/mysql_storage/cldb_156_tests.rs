//! CLDB-156: in-memory ledger verification (no `control_fs`) that an expired
//! `deadline_at` is rejected on a new `ReleaseGate` claim, an honest arm without
//! fabricated receipt is accepted and omits `enforcer_receipt_sha256` from the
//! audit event, and an exact idempotent replay stays valid even past deadline.
use super::*;
use crate::{
    control::kubernetes_session::{
        KubernetesSessionReservationApprovalV2,
        effects::{KubernetesSessionDeadlineArmV2, KubernetesSessionStoragePolicyV2},
    },
    provider::{
        AuthMode, ChoiceSource, ClientKind, ClientTransport, ProviderChoiceProvenanceV1,
        ProviderResolutionV1,
    },
    runtime::kubernetes::{
        KubernetesAuthorityV1, session_claim::KubernetesSessionStorageRequestV2, session_profile::*,
    },
};

fn stored(seq: i64, event: Event) -> StoredEvent {
    StoredEvent {
        seq,
        event,
        received_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
        prev_hash: "0".repeat(64),
        hash: format!("{seq:064x}"),
    }
}

fn pure_intent() -> (
    KubernetesSessionReservationIntentV2,
    KubernetesSessionReservationPolicyV2,
    KubernetesSessionEffectPolicyV2,
) {
    let authority = KubernetesAuthorityV1::new(
        Uuid::new_v4(),
        "https://127.0.0.1:6443",
        "11111111-1111-4111-8111-111111111111",
        "tenant-a",
        "22222222-2222-4222-8222-222222222222",
        &"a".repeat(64),
    )
    .unwrap();
    let binding = KubernetesSessionBindingV2::new(
        &authority,
        KubernetesSessionIdsV2 {
            installation_id: Uuid::new_v4(),
            control_namespace_uuid: Uuid::new_v4(),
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
        "public cldb-156 pure fixture",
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
            max_capacity_mib: 1024,
        },
        authorities: vec![authority],
    };
    (intent, policy, effect_policy)
}

#[test]
fn cldb_156_registre_refuse_echeance_passee_et_garde_rejeu_valide() {
    let tenant = "tenant-a";
    let ns_id = Uuid::new_v4();
    let (intent, policy, effect_policy) = pure_intent();
    let quota = QuotaPolicyV1 {
        max_active_workers: 1,
        ..QuotaPolicyV1::default()
    };
    let mut ledger = MysqlKubernetesSessionLedger::default();
    let mut seq = 1_i64;
    let now = DateTime::parse_from_rfc3339("2026-12-25T12:00:00.000Z")
        .unwrap()
        .with_timezone(&Utc);

    let ReservePlan::Append { event, .. } = ledger
        .plan_reserve(tenant, ns_id, &intent, &policy, &quota)
        .unwrap()
    else {
        panic!("expected reserve");
    };
    ledger.apply(tenant, &stored(seq, *event)).unwrap();
    seq += 1;

    let pvc_req = KubernetesSessionEffectRequestV2 {
        version: 1,
        operation_id: Uuid::new_v4().to_string(),
        reservation_id: intent.reservation_id().into(),
        reservation_input_hash: intent.input_hash(tenant).unwrap(),
        step: 1,
        subject: Subject::WorkspaceClaim,
        action: Action::Create,
        request_sha256: "b".repeat(64),
        object_uid: None,
        object_resource_version: None,
        storage: Some(KubernetesSessionStorageRequestV2 {
            version: 1,
            storage_class_name: "ai-guard-rwop".into(),
            capacity_mib: 128,
        }),
        deadline: None,
    };
    let ClaimPlan::Append { event, .. } = ledger
        .plan_claim_effect(tenant, ns_id, &pvc_req, Some(&effect_policy), now)
        .unwrap()
    else {
        panic!("expected pvc claim");
    };
    ledger.apply(tenant, &stored(seq, *event)).unwrap();
    seq += 1;
    let pvc_res = KubernetesSessionEffectResultV2 {
        version: 1,
        operation_id: Uuid::new_v4().to_string(),
        reservation_id: intent.reservation_id().into(),
        step: 1,
        claim_operation_id: pvc_req.operation_id.clone(),
        request_sha256: pvc_req.request_sha256.clone(),
        outcome: Outcome::Applied {
            object_uid: Uuid::new_v4().to_string(),
            resource_version: Some("10".into()),
        },
        observed_at: "2026-12-25T12:00:01.000Z".into(),
    };
    let EffectStatePlan::Append { event } = ledger.plan_effect_result(tenant, &pvc_res).unwrap()
    else {
        panic!("expected pvc res");
    };
    ledger.apply(tenant, &stored(seq, *event)).unwrap();
    seq += 1;

    let pod_req = KubernetesSessionEffectRequestV2 {
        version: 1,
        operation_id: Uuid::new_v4().to_string(),
        reservation_id: intent.reservation_id().into(),
        reservation_input_hash: intent.input_hash(tenant).unwrap(),
        step: 2,
        subject: Subject::SessionPod,
        action: Action::Create,
        request_sha256: "c".repeat(64),
        object_uid: None,
        object_resource_version: None,
        storage: None,
        deadline: None,
    };
    let ClaimPlan::Append { event, .. } = ledger
        .plan_claim_effect(tenant, ns_id, &pod_req, Some(&effect_policy), now)
        .unwrap()
    else {
        panic!("expected pod claim");
    };
    ledger.apply(tenant, &stored(seq, *event)).unwrap();
    seq += 1;
    let pod_uid = Uuid::new_v4().to_string();
    let pod_res = KubernetesSessionEffectResultV2 {
        version: 1,
        operation_id: Uuid::new_v4().to_string(),
        reservation_id: intent.reservation_id().into(),
        step: 2,
        claim_operation_id: pod_req.operation_id.clone(),
        request_sha256: pod_req.request_sha256.clone(),
        outcome: Outcome::Applied {
            object_uid: pod_uid.clone(),
            resource_version: Some("11".into()),
        },
        observed_at: "2026-12-25T12:00:02.000Z".into(),
    };
    let EffectStatePlan::Append { event } = ledger.plan_effect_result(tenant, &pod_res).unwrap()
    else {
        panic!("expected pod res");
    };
    ledger.apply(tenant, &stored(seq, *event)).unwrap();
    seq += 1;

    let expired_req = KubernetesSessionEffectRequestV2 {
        version: 1,
        operation_id: Uuid::new_v4().to_string(),
        reservation_id: intent.reservation_id().into(),
        reservation_input_hash: intent.input_hash(tenant).unwrap(),
        step: 3,
        subject: Subject::SessionPod,
        action: Action::ReleaseGate,
        request_sha256: "d".repeat(64),
        object_uid: Some(pod_uid.clone()),
        object_resource_version: Some("11".into()),
        storage: None,
        deadline: Some(KubernetesSessionDeadlineArmV2 {
            version: 1,
            arm_id: Uuid::new_v4().to_string(),
            deadline_at: "2020-01-01T00:00:00.000Z".into(),
            enforcer_receipt_sha256: "e".repeat(64),
        }),
    };
    assert!(
        ledger
            .plan_claim_effect(tenant, ns_id, &expired_req, Some(&effect_policy), now)
            .is_err(),
        "échéance déjà dépassée acceptée par le registre sur une nouvelle demande"
    );

    let honest_req = KubernetesSessionEffectRequestV2 {
        operation_id: Uuid::new_v4().to_string(),
        deadline: Some(KubernetesSessionDeadlineArmV2 {
            version: 1,
            arm_id: Uuid::new_v4().to_string(),
            deadline_at: "2099-11-21T19:10:00.000Z".into(),
            enforcer_receipt_sha256: String::new(),
        }),
        ..expired_req
    };
    let plan = ledger.plan_claim_effect(tenant, ns_id, &honest_req, Some(&effect_policy), now);
    let Ok(ClaimPlan::Append { event, .. }) = plan else {
        panic!("levée honnête sans faux reçu refusée par le registre");
    };
    let deadline_json = event
        .data
        .pointer("/request/deadline")
        .expect("deadline in audit event");
    assert!(
        deadline_json.get("enforcer_receipt_sha256").is_none(),
        "événement d’audit contient un faux enforcer_receipt_sha256 : {deadline_json}"
    );
    ledger.apply(tenant, &stored(seq, *event)).unwrap();

    let later = DateTime::parse_from_rfc3339("2100-01-01T00:00:00.000Z")
        .unwrap()
        .with_timezone(&Utc);
    assert!(matches!(
        ledger
            .plan_claim_effect(tenant, ns_id, &honest_req, Some(&effect_policy), later)
            .unwrap(),
        ClaimPlan::Replay(ack) if ack.replayed && ack.request == honest_req
    ));
}
