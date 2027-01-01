//! Persistent-session list and revoke stay owner-bound unless the caller holds
//! `ManageMemberships`. Administration mode plus personal `StopSession` is not
//! tenant-wide destroy.

#![cfg(unix)]

use crate::{
    api::{GatewayState, gateway_router},
    human_authority::native_fixture::NativeFixture,
    identity::{
        HumanAccountV1, HumanCapabilityV1, IdentityChangeV1, IdentityMutationV1, LocalCredentialV1,
        LocalHumanProvisionV1, MembershipV1, PrincipalRefV1, TrustedControlComponentV1,
        generate_local_credential,
    },
    persistent_session::{
        PersistentContainerRuntime, PersistentSessionCreateRequestV1, PersistentSessionError,
        PersistentSessionManager, PersistentSessionQuotaV1, runtime::RawExecOutput,
    },
    policy::Policy,
    redaction::Redactor,
};
use axum::{
    body::Body,
    http::{Method, StatusCode, header},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    os::unix::fs::PermissionsExt,
    path::Path,
    sync::{Arc, Mutex},
};
use tower::ServiceExt;
use uuid::Uuid;

const TENANT: &str = "A";
const ORGANIZATION: &str = "synthetic-org";

#[derive(Default)]
struct RecordingRuntime {
    containers: Mutex<BTreeSet<String>>,
    volumes: Mutex<BTreeSet<String>>,
    removed_volumes: Mutex<Vec<String>>,
}

impl PersistentContainerRuntime for RecordingRuntime {
    fn create_volume(
        &self,
        volume_name: &str,
        _: &BTreeMap<String, String>,
    ) -> Result<(), PersistentSessionError> {
        self.volumes.lock().unwrap().insert(volume_name.to_owned());
        Ok(())
    }
    fn verify_internal_network(&self, _: &str) -> Result<(), PersistentSessionError> {
        Ok(())
    }
    fn start_container(
        &self,
        container_name: &str,
        _: &str,
        _: &PersistentSessionCreateRequestV1,
        _: &BTreeMap<String, String>,
    ) -> Result<(), PersistentSessionError> {
        self.containers
            .lock()
            .unwrap()
            .insert(container_name.to_owned());
        Ok(())
    }
    fn exec_in_container(
        &self,
        _: &str,
        _: u32,
        _: u32,
        _: &[String],
        _: &str,
        _: u64,
    ) -> Result<RawExecOutput, PersistentSessionError> {
        Ok(RawExecOutput {
            exit_code: 0,
            stdout: String::new(),
            stderr: String::new(),
            stdout_truncated: false,
            stderr_truncated: false,
        })
    }
    fn snapshot_workspace(
        &self,
        _: &str,
        _: u32,
        _: u32,
        _: &Path,
    ) -> Result<(String, u64), PersistentSessionError> {
        Ok(("sha256:0".into(), 0))
    }
    fn is_container_running(&self, container_name: &str) -> Result<bool, PersistentSessionError> {
        Ok(self.containers.lock().unwrap().contains(container_name))
    }
    fn container_exists(&self, container_name: &str) -> Result<bool, PersistentSessionError> {
        Ok(self.containers.lock().unwrap().contains(container_name))
    }
    fn force_remove_container(&self, container_name: &str) -> Result<(), PersistentSessionError> {
        self.containers.lock().unwrap().remove(container_name);
        Ok(())
    }
    fn remove_volume(&self, volume_name: &str) -> Result<(), PersistentSessionError> {
        self.volumes.lock().unwrap().remove(volume_name);
        self.removed_volumes
            .lock()
            .unwrap()
            .push(volume_name.to_owned());
        Ok(())
    }
}

struct Human {
    bearer: String,
}

async fn call(
    router: &axum::Router,
    method: &str,
    path: &str,
    bearer: &str,
    context: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut request = axum::http::Request::builder()
        .method(Method::from_bytes(method.as_bytes()).unwrap())
        .uri(path)
        .header(header::AUTHORIZATION, format!("Bearer {bearer}"));
    if let Some(context) = context {
        request = request.header("x-aiguard-context", context);
    }
    let body = match body {
        Some(body) => {
            request = request.header(header::CONTENT_TYPE, "application/json");
            Body::from(serde_json::to_vec(&body).unwrap())
        }
        None => Body::empty(),
    };
    let response = router
        .clone()
        .oneshot(request.body(body).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024)
        .await
        .unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn offered_context(router: &axum::Router, human: &Human, mode: &str) -> String {
    let (status, identity) = call(
        router,
        "GET",
        "/api/v1/human/identity",
        &human.bearer,
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{identity}");
    identity["contexts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|context| context["tenant_id"] == TENANT && context["mode"] == mode)
        .and_then(|context| context["id"].as_str())
        .unwrap_or_else(|| panic!("missing {mode} context: {identity}"))
        .to_owned()
}

fn installer_mutation(installation: Uuid, change: IdentityChangeV1) -> IdentityMutationV1 {
    IdentityMutationV1 {
        version: 1,
        operation_id: Uuid::new_v4().to_string(),
        actor: PrincipalRefV1::trusted_control(installation, TrustedControlComponentV1::Installer),
        change,
    }
}

fn provision_human(
    bundle: &crate::human_authority::startup::HumanOwnedStartupBundle,
    name: &str,
    capabilities: &[HumanCapabilityV1],
) -> Human {
    let descriptor = bundle
        .owner
        .closure()
        .sources
        .iter()
        .find(|source| source.tenant_id.as_deref() == Some(TENANT))
        .expect("tenant A source");
    let principal = PrincipalRefV1::HumanLocal {
        installation_id: descriptor.installation_id.to_string(),
        account_id: Uuid::new_v4().to_string(),
    };
    let bearer = generate_local_credential().unwrap();
    let source = bundle.owner.source_token(descriptor.source_id).unwrap();
    let store = bundle.stores.get(&descriptor.source_id).unwrap();
    let epoch = bundle.owner.try_write_epoch().unwrap();
    store
        .provision_local_human_scoped(
            &epoch,
            &source,
            &LocalHumanProvisionV1 {
                version: 1,
                mutations: [
                    installer_mutation(
                        descriptor.installation_id,
                        IdentityChangeV1::Account {
                            expected_revision: 0,
                            account: HumanAccountV1 {
                                version: 1,
                                principal: principal.clone(),
                                display_name: name.into(),
                                revision: 1,
                                active: true,
                            },
                        },
                    ),
                    installer_mutation(
                        descriptor.installation_id,
                        IdentityChangeV1::Credential {
                            expected_revision: 0,
                            binding: LocalCredentialV1 {
                                version: 1,
                                credential_id: Uuid::new_v4().to_string(),
                                principal: principal.clone(),
                                sha256_digest: hex::encode(Sha256::digest(bearer.as_bytes())),
                                revision: 1,
                                active: true,
                                expires_at: None,
                            },
                        },
                    ),
                    installer_mutation(
                        descriptor.installation_id,
                        IdentityChangeV1::Membership {
                            expected_revision: 0,
                            membership: MembershipV1 {
                                version: 1,
                                membership_id: Uuid::new_v4().to_string(),
                                principal,
                                tenant_id: TENANT.into(),
                                organization_scope: ORGANIZATION.into(),
                                revision: 1,
                                active: true,
                                capabilities: capabilities.iter().copied().collect(),
                            },
                        },
                    ),
                ],
            },
        )
        .unwrap();
    Human { bearer }
}

fn listed_session_ids(body: &Value) -> Vec<String> {
    body["sessions"]
        .as_array()
        .unwrap_or_else(|| panic!("list body: {body}"))
        .iter()
        .map(|session| session["session_id"].as_str().unwrap().to_owned())
        .collect()
}

fn paged_session_ids(body: &Value) -> Vec<String> {
    let mut ids = Vec::new();
    for segment in ["active", "history"] {
        for session in body[segment]["items"].as_array().unwrap() {
            ids.push(session["session_id"].as_str().unwrap().to_owned());
        }
    }
    ids
}

async fn assert_owner_bound_administration(
    router: &axum::Router,
    attacker: &Human,
    victim_session: &str,
    victim_owner: &str,
) {
    let admin = offered_context(router, attacker, "administration").await;
    let (list_status, list_body) = call(
        router,
        "GET",
        "/api/v1/human/persistent-sessions",
        &attacker.bearer,
        Some(&admin),
        None,
    )
    .await;
    assert_eq!(list_status, StatusCode::OK, "{list_body}");
    let listed = listed_session_ids(&list_body);
    assert!(
        !listed.iter().any(|id| id == victim_session),
        "Administration + personal StopSession must not list another owner's session: {list_body}"
    );
    assert!(
        list_body["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .all(|session| session["owner_principal_id"] != victim_owner),
        "owner principal ids of other operators must stay hidden: {list_body}"
    );

    let (page_status, page_body) = call(
        router,
        "GET",
        "/api/v1/human/persistent-sessions/pages",
        &attacker.bearer,
        Some(&admin),
        None,
    )
    .await;
    assert_eq!(page_status, StatusCode::OK, "{page_body}");
    assert!(
        !paged_session_ids(&page_body)
            .iter()
            .any(|id| id == victim_session),
        "paginated list must stay owner-filtered: {page_body}"
    );

    let (revoke_status, revoke_body) = call(
        router,
        "POST",
        &format!("/api/v1/human/persistent-sessions/{victim_session}/revoke"),
        &attacker.bearer,
        Some(&admin),
        Some(json!({
            "reason": "cross-owner-wipe",
            "remove_workspace_volume": true
        })),
    )
    .await;
    assert_eq!(
        revoke_status,
        StatusCode::FORBIDDEN,
        "cross-owner revoke with volume wipe must be forbidden: {revoke_body}"
    );
}

struct FixtureHumans {
    victim: Human,
    approver: Human,
    settler: Human,
    tenant_admin: Human,
}

fn provision_fixture_humans(
    bundle: &crate::human_authority::startup::HumanOwnedStartupBundle,
) -> FixtureHumans {
    FixtureHumans {
        victim: provision_human(
            bundle,
            "Victim launcher",
            &[
                HumanCapabilityV1::ReadMetadata,
                HumanCapabilityV1::LaunchSession,
                HumanCapabilityV1::StopSession,
            ],
        ),
        approver: provision_human(
            bundle,
            "Launch approver",
            &[
                HumanCapabilityV1::ReadMetadata,
                HumanCapabilityV1::ApproveLaunch,
                HumanCapabilityV1::StopSession,
            ],
        ),
        settler: provision_human(
            bundle,
            "Execution settler",
            &[
                HumanCapabilityV1::ReadMetadata,
                HumanCapabilityV1::SettleExecution,
                HumanCapabilityV1::StopSession,
            ],
        ),
        tenant_admin: provision_human(
            bundle,
            "Membership administrator",
            &[
                HumanCapabilityV1::ReadMetadata,
                HumanCapabilityV1::ManageMemberships,
                HumanCapabilityV1::StopSession,
            ],
        ),
    }
}

fn start_gateway(
    bundle: crate::human_authority::startup::HumanOwnedStartupBundle,
    runtime: Arc<RecordingRuntime>,
    state_dir: &Path,
) -> axum::Router {
    let manager = Arc::new(
        PersistentSessionManager::open(state_dir, runtime, PersistentSessionQuotaV1::default())
            .unwrap(),
    );
    let state = GatewayState::for_owned_human_sources(
        bundle,
        Policy::default(),
        None,
        Redactor::new(vec![]),
    )
    .unwrap()
    .with_persistent_sessions(manager);
    gateway_router(state)
}

async fn create_victim_session(router: &axum::Router, victim: &Human) -> (String, String, String) {
    let victim_personal = offered_context(router, victim, "personal").await;
    let (create_status, created) = call(
        router,
        "POST",
        "/api/v1/human/persistent-sessions",
        &victim.bearer,
        Some(&victim_personal),
        Some(json!({ "image_ref": "agentsandbox-worker:local" })),
    )
    .await;
    assert_eq!(create_status, StatusCode::CREATED, "{created}");
    (
        created["session_id"].as_str().unwrap().to_owned(),
        created["owner_principal_id"].as_str().unwrap().to_owned(),
        created["workspace_volume"].as_str().unwrap().to_owned(),
    )
}

async fn assert_owner_session_intact(
    router: &axum::Router,
    victim: &Human,
    session_id: &str,
    volume: &str,
    runtime: &RecordingRuntime,
) {
    let victim_personal = offered_context(router, victim, "personal").await;
    let (owner_status, owner_list) = call(
        router,
        "GET",
        "/api/v1/human/persistent-sessions",
        &victim.bearer,
        Some(&victim_personal),
        None,
    )
    .await;
    assert_eq!(owner_status, StatusCode::OK, "{owner_list}");
    assert!(
        listed_session_ids(&owner_list)
            .iter()
            .any(|id| id == session_id),
        "owner still sees the live session after refused cross-owner revokes: {owner_list}"
    );
    assert!(
        runtime.removed_volumes.lock().unwrap().is_empty(),
        "refused revoke must not wipe the victim workspace volume"
    );
    assert!(runtime.volumes.lock().unwrap().contains(volume));
}

async fn assert_tenant_admin_can_revoke(
    router: &axum::Router,
    tenant_admin: &Human,
    session_id: &str,
    volume: &str,
    runtime: &RecordingRuntime,
) {
    let admin = offered_context(router, tenant_admin, "administration").await;
    let (admin_list_status, admin_list) = call(
        router,
        "GET",
        "/api/v1/human/persistent-sessions",
        &tenant_admin.bearer,
        Some(&admin),
        None,
    )
    .await;
    assert_eq!(admin_list_status, StatusCode::OK, "{admin_list}");
    assert!(
        listed_session_ids(&admin_list)
            .iter()
            .any(|id| id == session_id),
        "ManageMemberships remains tenant-wide list: {admin_list}"
    );

    let (admin_revoke_status, admin_revoke) = call(
        router,
        "POST",
        &format!("/api/v1/human/persistent-sessions/{session_id}/revoke"),
        &tenant_admin.bearer,
        Some(&admin),
        Some(json!({
            "reason": "tenant-admin-containment",
            "remove_workspace_volume": true
        })),
    )
    .await;
    assert_eq!(
        admin_revoke_status,
        StatusCode::OK,
        "ManageMemberships may revoke another owner's session: {admin_revoke}"
    );
    assert!(
        runtime
            .removed_volumes
            .lock()
            .unwrap()
            .iter()
            .any(|removed| removed == volume),
        "tenant admin volume wipe is honored on the ManageMemberships path"
    );
}

#[tokio::test]
async fn administration_stop_session_does_not_grant_tenant_wide_persistent_sessions() {
    let fixture = NativeFixture::new_owned_local();
    let bundle = fixture.owned_startup();
    let humans = provision_fixture_humans(&bundle);
    let state_dir = tempfile::Builder::new()
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempdir()
        .unwrap();
    let runtime = Arc::new(RecordingRuntime::default());
    let router = start_gateway(bundle, runtime.clone(), state_dir.path());
    let (session_id, owner, volume) = create_victim_session(&router, &humans.victim).await;

    assert_owner_bound_administration(&router, &humans.approver, &session_id, &owner).await;
    assert_owner_bound_administration(&router, &humans.settler, &session_id, &owner).await;
    assert_owner_session_intact(
        &router,
        &humans.victim,
        &session_id,
        &volume,
        runtime.as_ref(),
    )
    .await;
    assert_tenant_admin_can_revoke(
        &router,
        &humans.tenant_admin,
        &session_id,
        &volume,
        runtime.as_ref(),
    )
    .await;
}
