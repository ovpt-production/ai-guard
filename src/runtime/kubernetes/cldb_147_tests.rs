//! CLDB-147: pure in-memory proof covering parse_session_observation,
//! container_state, pod_end and KubernetesSessionTerminalV2::validate for Pods
//! that fail before starting their `worker` container (zero control_fs / DYLD).
use super::*;
use crate::audit::kubernetes_session::owned_tests as k8s_fixture;
use crate::control::kubernetes_session::effects::KubernetesSessionEffectSubjectV2;
use crate::runtime::kubernetes::{
    KubernetesAuthorityV1,
    session::SessionBootstrapBindingV2,
    session_instance::{
        parse_session_observation,
        tests::{CLAIM_UID, bound_claim},
        validate_declared_admitted_session_pod,
    },
    session_pod::{
        KubernetesSessionPodRequestV2,
        tests::{POD_UID, admitted},
    },
};

fn released_instance() -> (KubernetesAuthorityV1, SessionInstanceV2, Value) {
    let authority = k8s_fixture::authority("https://127.0.0.1:6443", &"a".repeat(64)).unwrap();
    let broker = k8s_fixture::Broker {
        broker_id: Uuid::new_v4(),
        incarnation_id: Uuid::new_v4(),
        credential_id: Uuid::new_v4().to_string(),
        authority: authority.clone(),
    };
    let intent = k8s_fixture::intent(Uuid::new_v4(), Uuid::new_v4(), &broker)
        .unwrap()
        .0;
    let ids = intent.ids().unwrap();
    let binding = SessionBootstrapBindingV2 {
        version: 2,
        installation_id: ids.installation_id,
        control_namespace_uuid: ids.control_namespace_uuid,
        broker_id: ids.broker_id,
        incarnation_id: ids.incarnation_id,
        session_id: ids.session_id,
        attempt_id: ids.attempt_id,
        reservation_id: intent.reservation_id().into(),
        reservation_input_hash: intent.input_hash("tenant-a").unwrap(),
        authority_fingerprint: authority.fingerprint(),
        profile_hash: intent.profile_hash().unwrap(),
        preparation_sha256: "b".repeat(64),
    };
    let claim = bound_claim(&intent, CLAIM_UID);
    let request = KubernetesSessionPodRequestV2::render(&intent, &binding, &claim).unwrap();
    let held = admitted(&request);
    let instance =
        validate_declared_admitted_session_pod(&request, &serde_json::to_vec(&held).unwrap())
            .unwrap();
    (authority, instance, held)
}

fn failed_pod(held: &Value, node: Option<&str>, status: Value) -> Value {
    let mut pod = held.clone();
    pod["spec"]
        .as_object_mut()
        .unwrap()
        .remove("schedulingGates");
    pod["metadata"]["resourceVersion"] = json!("44");
    if let Some(node_name) = node {
        pod["spec"]["nodeName"] = json!(node_name);
    }
    pod["status"] = status;
    pod
}

#[test]
fn cldb_147_pod_echoue_avant_demarrage_enregistre_sa_fin_et_rend_le_quota() {
    let (authority, instance, held) = released_instance();
    let cases = [
        (
            "evicted",
            Some("node-a"),
            json!({"phase": "Failed", "reason": "Evicted"}),
            Some("Evicted"),
        ),
        (
            "node_rejection",
            None,
            json!({"phase": "Failed", "reason": "UnexpectedAdmissionError"}),
            Some("UnexpectedAdmissionError"),
        ),
        (
            "terminated_without_container_id",
            Some("node-a"),
            json!({
                "phase": "Failed",
                "containerStatuses": [{
                    "name": "worker",
                    "restartCount": 0,
                    "state": {
                        "terminated": {
                            "exitCode": 128,
                            "reason": "StartError",
                            "finishedAt": "2026-11-21T19:02:00Z"
                        }
                    }
                }]
            }),
            None,
        ),
    ];
    let mut failures = Vec::new();
    for (label, node, status, expected_reason) in cases {
        let pod = failed_pod(&held, node, status);
        match parse_session_observation(&authority, &instance, pod) {
            Ok(observed) => match pod_end(&observed) {
                Some(end) => {
                    let encoded = serde_json::to_value(&end).unwrap();
                    assert_eq!(encoded["kind"], "failed_before_start", "{label}: {encoded}");
                    assert_eq!(
                        encoded["reason"].as_str(),
                        expected_reason,
                        "{label}: {encoded}"
                    );
                    let terminal = KubernetesSessionTerminalV2 {
                        version: 1,
                        operation_id: "11111111-1111-4111-8111-111111111111".into(),
                        reservation_id: "22222222-2222-4222-8222-222222222222".into(),
                        subject: KubernetesSessionEffectSubjectV2::SessionPod,
                        pod_uid: POD_UID.into(),
                        end,
                        observed_at: "2026-11-21T19:02:05.000Z".into(),
                        declared_exit_code: None,
                    };
                    terminal
                        .validate()
                        .unwrap_or_else(|e| panic!("{label}: validate failed: {e}"));
                }
                None => failures.push(format!("{label}: pod_end returned None")),
            },
            Err(err) => failures.push(format!("{label}: parse failed: {err:?}")),
        }
    }
    assert!(
        failures.is_empty(),
        "fin non reconnue pour un Pod échoué avant démarrage : {failures:#?}"
    );
}

#[test]
fn cldb_147_phase_non_echouee_ou_conteneur_demarre_sans_id_reste_refuse() {
    let (authority, instance, held) = released_instance();
    for (label, node, status) in [
        (
            "running_without_container",
            Some("node-a"),
            json!({"phase": "Running"}),
        ),
        (
            "unknown_without_container",
            Some("node-a"),
            json!({"phase": "Unknown"}),
        ),
        (
            "pending_without_container",
            None,
            json!({"phase": "Pending"}),
        ),
        (
            "started_without_container_id",
            Some("node-a"),
            json!({
                "phase": "Failed",
                "containerStatuses": [{
                    "name": "worker",
                    "restartCount": 0,
                    "state": {
                        "terminated": {
                            "exitCode": 1,
                            "startedAt": "2026-11-21T19:01:00Z",
                            "finishedAt": "2026-11-21T19:02:00Z"
                        }
                    }
                }]
            }),
        ),
        (
            "running_container_in_failed_phase",
            Some("node-a"),
            json!({
                "phase": "Failed",
                "containerStatuses": [{
                    "name": "worker",
                    "restartCount": 0,
                    "containerID": "containerd://0123456789abcdef",
                    "state": {
                        "running": {
                            "startedAt": "2026-11-21T19:01:00Z"
                        }
                    }
                }]
            }),
        ),
    ] {
        let pod = failed_pod(&held, node, status);
        let ended = parse_session_observation(&authority, &instance, pod)
            .ok()
            .and_then(|obs| pod_end(&obs));
        assert!(
            ended.is_none(),
            "{label} ne doit jamais enregistrer de fin : {ended:?}"
        );
    }

    let mut held_failed = held;
    held_failed["status"] = json!({"phase": "Failed", "reason": "Evicted"});
    let held_obs = parse_session_observation(&authority, &instance, held_failed).unwrap();
    assert!(
        pod_end(&held_obs).is_none(),
        "CLDB-147: Pod Held avec phase Failed ne doit pas donner de pod_end"
    );

    // Reject empty, >128, non-ASCII, or ASCII control chars in FailedBeforeStart reason (via JSON so RED compiles on base).
    for bad_reason in [
        "",
        &"a".repeat(129),
        "Éviction",
        "Evicted\nInjected",
        "Evicted\0",
    ] {
        if let Ok(end) = serde_json::from_value::<KubernetesSessionPodEndV2>(json!({
            "kind": "failed_before_start",
            "reason": bad_reason
        })) {
            let terminal = KubernetesSessionTerminalV2 {
                version: 1,
                operation_id: "11111111-1111-4111-8111-111111111111".into(),
                reservation_id: "22222222-2222-4222-8222-222222222222".into(),
                subject: KubernetesSessionEffectSubjectV2::SessionPod,
                pod_uid: POD_UID.into(),
                end,
                observed_at: "2026-11-21T19:02:05.000Z".into(),
                declared_exit_code: None,
            };
            assert!(
                terminal.validate().is_err(),
                "CLDB-147: invalid FailedBeforeStart reason {bad_reason:?} accepted by validate()"
            );
        }
    }

    let old_never: KubernetesSessionPodEndV2 =
        serde_json::from_str(r#"{"kind":"never_started"}"#).unwrap();
    assert_eq!(old_never, KubernetesSessionPodEndV2::NeverStarted);
    let old_term: KubernetesSessionPodEndV2 = serde_json::from_str(
        r#"{"kind":"terminated","container_id":"containerd://abc","exit_code":0,"oom_killed":false,"started_at":null,"finished_at":null}"#,
    )
    .unwrap();
    assert!(matches!(
        old_term,
        KubernetesSessionPodEndV2::Terminated { .. }
    ));
}
