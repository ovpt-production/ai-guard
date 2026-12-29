use super::*;
use crate::runtime::kubernetes::RuntimeClassObservation;
use std::{os::unix::fs::PermissionsExt, sync::Arc};
use uuid::Uuid;

fn bind_pod(
    wp: &WarmPoolManager,
    pod: &PodUidV1,
    name: &str,
    tenant: Uuid,
    mission: Uuid,
    dws: Option<Uuid>,
    now_ms: i64,
) {
    wp.register_cold_pod_binding(
        pod.clone(),
        name.to_owned(),
        "aifm-cldb173".into(),
        Some(&RuntimeClassObservation {
            name: "gvisor".into(),
            handler: "runsc".into(),
        }),
        PodResourceAllocationV1 {
            cpu_millicores: 500,
            memory_mib: 512,
        },
        AttemptBindingV1 {
            tenant_id: tenant,
            mission_id: mission,
            attempt_id: Uuid::new_v4(),
            generation: 1,
            mission_kind: CloudMissionKindV1::WorkflowRun,
            data_workspace_id: dws,
        },
        now_ms,
    )
    .unwrap();
}

#[test]
fn cldb_173_warm_pool_termination_failure_propagates_without_skipping_healthy_pods() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    let wp_db = dir.path().join("aifm_warm_pool.sqlite");
    let cfg = WarmPoolConfigV1 {
        enabled: true,
        max_virgin_pods: 4,
        isolation_profile: IsolationProfileV1::CloudMultiTenant,
        ..WarmPoolConfigV1::default()
    };
    let wp = Arc::new(WarmPoolManager::open_durable(&wp_db, cfg).unwrap());

    let tenant = Uuid::new_v4();
    let mission = Uuid::new_v4();
    let dws = Uuid::new_v4();
    let pod1 = PodUidV1::random();
    let pod2 = PodUidV1::random();
    bind_pod(
        &wp,
        &pod1,
        "worker-173-a",
        tenant,
        mission,
        Some(dws),
        1_000,
    );
    bind_pod(
        &wp,
        &pod2,
        "worker-173-b",
        tenant,
        mission,
        Some(dws),
        1_001,
    );

    // Inject durable store write failure ONLY on pod1 so we also prove pod2 is still terminated!
    let conn = rusqlite::Connection::open(&wp_db).unwrap();
    conn.execute_batch(&format!(
        "CREATE TRIGGER cldb173_fail_pod1 BEFORE UPDATE ON cloud_pod_bindings_v1 \
         WHEN NEW.pod_uid = '{}' \
         BEGIN SELECT RAISE(ABORT, 'disk full'); END;",
        pod1.as_str()
    ))
    .unwrap();

    // 1. terminate_pods_for_mission MUST return Err AND still terminate pod2!
    let err_m = wp.terminate_pods_for_mission(tenant, mission, 2_000);
    assert!(
        matches!(err_m, Err(WarmPoolError::DurableStoreFailure(_))),
        "CLDB-173: terminate_pods_for_mission avale l'echec d'ecriture et rend Ok ({err_m:?})"
    );
    assert!(
        matches!(
            wp.pod_state(&pod2).unwrap(),
            Some(WarmPodStateV1::Terminated { .. })
        ),
        "CLDB-173: les autres Pods sains doivent quand meme etre mis en destruction"
    );
    assert!(
        matches!(
            wp.pod_state(&pod1).unwrap(),
            Some(WarmPodStateV1::Bound { .. })
        ),
        "pod1 reste Bound tant que sa mise a jour echoue"
    );

    // 2. terminate_pods_for_data_workspace & terminate_pods_for_tenant MUST also return Err!
    let err_d = wp.terminate_pods_for_data_workspace(tenant, dws, 2_001);
    assert!(
        matches!(err_d, Err(WarmPoolError::DurableStoreFailure(_))),
        "CLDB-173: terminate_pods_for_data_workspace avale l'echec ({err_d:?})"
    );
    let err_t = wp.terminate_pods_for_tenant(tenant, 2_002);
    assert!(
        matches!(err_t, Err(WarmPoolError::DurableStoreFailure(_))),
        "CLDB-173: terminate_pods_for_tenant avale l'echec ({err_t:?})"
    );
}

#[test]
fn cldb_173_partial_failure_across_data_workspace_tenant_and_clean_recovery() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    let wp_db = dir.path().join("aifm_warm_pool_multi.sqlite");
    let cfg = WarmPoolConfigV1 {
        enabled: true,
        max_virgin_pods: 6,
        isolation_profile: IsolationProfileV1::CloudMultiTenant,
        ..WarmPoolConfigV1::default()
    };
    let wp = WarmPoolManager::open_durable(&wp_db, cfg).unwrap();

    let tenant = Uuid::new_v4();
    let dws_a = Uuid::new_v4();
    let dws_b = Uuid::new_v4();
    let m1 = Uuid::new_v4();
    let m2 = Uuid::new_v4();
    let m3 = Uuid::new_v4();
    let p_fail_1 = PodUidV1::random();
    let p_ok_dws = PodUidV1::random();
    let p_fail_2 = PodUidV1::random();
    let p_ok_tenant = PodUidV1::random();

    bind_pod(&wp, &p_fail_1, "w-fail-1", tenant, m1, Some(dws_a), 1_000);
    bind_pod(&wp, &p_ok_dws, "w-ok-dws", tenant, m2, Some(dws_a), 1_001);
    bind_pod(&wp, &p_fail_2, "w-fail-2", tenant, m2, Some(dws_a), 1_002);
    bind_pod(
        &wp,
        &p_ok_tenant,
        "w-ok-ten",
        tenant,
        m3,
        Some(dws_b),
        1_003,
    );

    let conn = rusqlite::Connection::open(&wp_db).unwrap();
    conn.execute_batch(&format!(
        "CREATE TRIGGER cldb173_fail_two BEFORE UPDATE ON cloud_pod_bindings_v1 \
         WHEN NEW.pod_uid IN ('{}', '{}') \
         BEGIN SELECT RAISE(ABORT, 'io error'); END;",
        p_fail_1.as_str(),
        p_fail_2.as_str()
    ))
    .unwrap();

    // Bypass 1: multiple failing pods in data_workspace still terminate healthy sibling and return Err.
    assert!(matches!(
        wp.terminate_pods_for_data_workspace(tenant, dws_a, 2_000),
        Err(WarmPoolError::DurableStoreFailure(_))
    ));
    assert!(matches!(
        wp.pod_state(&p_ok_dws).unwrap(),
        Some(WarmPodStateV1::Terminated { .. })
    ));
    assert!(matches!(
        wp.pod_state(&p_fail_1).unwrap(),
        Some(WarmPodStateV1::Bound { .. })
    ));
    assert!(matches!(
        wp.pod_state(&p_fail_2).unwrap(),
        Some(WarmPodStateV1::Bound { .. })
    ));

    // Tenant-wide kill-switch terminates healthy pod in dws_b even while dws_a pods still fail.
    assert!(matches!(
        wp.terminate_pods_for_tenant(tenant, 2_001),
        Err(WarmPoolError::DurableStoreFailure(_))
    ));
    assert!(matches!(
        wp.pod_state(&p_ok_tenant).unwrap(),
        Some(WarmPodStateV1::Terminated { .. })
    ));

    // Bypass 2: once storage recovers, retry cleanly terminates remaining Bound pods and returns Ok.
    conn.execute_batch("DROP TRIGGER cldb173_fail_two;")
        .unwrap();
    let recovered = wp.terminate_pods_for_tenant(tenant, 2_002).unwrap();
    assert_eq!(recovered.len(), 2);
    assert!(matches!(
        wp.pod_state(&p_fail_1).unwrap(),
        Some(WarmPodStateV1::Terminated { .. })
    ));
    assert!(matches!(
        wp.pod_state(&p_fail_2).unwrap(),
        Some(WarmPodStateV1::Terminated { .. })
    ));
}
