//! CLDB-145: Kubernetes returns whole-GiB PVC storage requests in canonical `Gi`
//! form (`1Gi`, `2Gi`, `3Gi`, `4Gi`, `8Gi`). The claim renderer must emit the
//! same canonical form so 201 admission (`project_created_claim`) stays closed
//! without classifying valid creations as `OwnershipUnknown`.
use super::*;
use crate::audit::kubernetes_session::owned_tests as k8s_fixture;
use uuid::Uuid;

fn pure_intent() -> KubernetesSessionReservationIntentV2 {
    let authority = k8s_fixture::authority("https://127.0.0.1:6443", &"a".repeat(64)).unwrap();
    let broker = k8s_fixture::Broker {
        broker_id: Uuid::new_v4(),
        incarnation_id: Uuid::new_v4(),
        credential_id: Uuid::new_v4().to_string(),
        authority,
    };
    k8s_fixture::intent(Uuid::new_v4(), Uuid::new_v4(), &broker)
        .unwrap()
        .0
}

fn canonical_storage_reply(body: &[u8], expected_storage: &str) -> Vec<u8> {
    let mut claim = created(body);
    claim["spec"]["resources"]["requests"]["storage"] = json!(expected_storage);
    serde_json::to_vec(&claim).unwrap()
}

#[test]
fn cldb_145_les_tailles_en_gio_et_non_multiples_sont_reconnues_au_201() {
    let intent = pure_intent();
    let authority = intent.authority();
    let mut failed = Vec::new();
    for (capacity_mib, canonical) in [
        (1, "1Mi"),
        (512, "512Mi"),
        (1023, "1023Mi"),
        (1024, "1Gi"),
        (1025, "1025Mi"),
        (1536, "1536Mi"),
        (2048, "2Gi"),
        (3072, "3Gi"),
        (4096, "4Gi"),
        (8192, "8Gi"),
        (MAX_CAPACITY_MIB, "256Gi"),
    ] {
        let req = KubernetesSessionClaimRequestV2::render(
            &intent,
            &KubernetesSessionStorageRequestV2 {
                capacity_mib,
                ..storage()
            },
        )
        .unwrap();
        let reply = canonical_storage_reply(req.bytes(), canonical);
        if let Err(err) = project_created_claim(&req, authority, &reply) {
            failed.push(format!("{capacity_mib} MiB -> {canonical}: {err:?}"));
        }
    }
    assert!(
        failed.is_empty(),
        "création PVC classée incertaine sur taille canonique Kubernetes : {failed:#?}"
    );
}

#[test]
fn cldb_145_une_taille_differente_renvoyee_par_le_serveur_reste_refusee() {
    let intent = pure_intent();
    let authority = intent.authority();
    for (capacity_mib, altered) in [
        (1024, "2Gi"),
        (1024, "1024Mi"),
        (1536, "512Mi"),
        (2048, "1Gi"),
    ] {
        let req = KubernetesSessionClaimRequestV2::render(
            &intent,
            &KubernetesSessionStorageRequestV2 {
                capacity_mib,
                ..storage()
            },
        )
        .unwrap();
        let reply = canonical_storage_reply(req.bytes(), altered);
        assert_eq!(
            project_created_claim(&req, authority, &reply).err(),
            Some(KubernetesSessionRuntimeError::Kubernetes(
                KubernetesError::InvalidResponse
            )),
            "taille modifiée ({capacity_mib} MiB -> {altered}) acceptée à tort"
        );
    }
    let req = KubernetesSessionClaimRequestV2::render(&intent, &storage()).unwrap();
    let mut tampered = created(req.bytes());
    tampered["spec"]["accessModes"] = json!(["ReadWriteMany"]);
    let tampered_bytes = serde_json::to_vec(&tampered).unwrap();
    assert_eq!(
        project_created_claim(&req, authority, &tampered_bytes).err(),
        Some(KubernetesSessionRuntimeError::Kubernetes(
            KubernetesError::InvalidResponse
        )),
        "CLDB-145: accessModes altéré accepté à tort"
    );
}
