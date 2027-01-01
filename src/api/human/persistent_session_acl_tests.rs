//! Persistent-session tenant listing/revocation and ephemeral sandbox kill require
//! `Administration` + `ManageMemberships` + `StopSession`. Personal `StopSession`
//! with another Administration opener, or `ManageMemberships` without `StopSession`,
//! must stay owner-bound and must not destroy another principal's session or kill
//! tenant ephemeral sandboxes.
use super::super::*;
use crate::{
    audit::Store,
    human_authority::{native_fixture::NativeFixture, startup::HumanOwnedStartupBundle},
    identity::{
        HumanAccountV1, HumanCapabilityV1, IdentityChangeV1, IdentityMutationV1, LocalCredentialV1,
        LocalHumanProvisionV1, MembershipV1, PrincipalRefV1, TrustedControlComponentV1,
    },
    persistent_session::{
        PersistentContainerRuntime, PersistentSessionError, PersistentSessionManager,
        PersistentSessionQuotaV1, runtime::RawExecOutput,
    },
};
use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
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

#[derive(Default)]
struct NoopPersistentRuntime {
    containers: Mutex<BTreeSet<String>>,
}

impl PersistentContainerRuntime for NoopPersistentRuntime {
    fn create_volume(
        &self,
        _: &str,
        _: &BTreeMap<String, String>,
    ) -> Result<(), PersistentSessionError> {
        Ok(())
    }
    fn start_container(
        &self,
        container_name: &str,
        _: &str,
        _: &crate::persistent_session::PersistentSessionCreateRequestV1,
        _: &BTreeMap<String, String>,
    ) -> Result<(), PersistentSessionError> {
        self.containers
            .lock()
            .unwrap()
            .insert(container_name.to_owned());
        Ok(())
    }
    fn verify_internal_network(&self, _: &str) -> Result<(), PersistentSessionError> {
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
    fn remove_volume(&self, _: &str) -> Result<(), PersistentSessionError> {
        Ok(())
    }
}

struct NamedHuman {
    bearer: String,
}

struct SessionAclPersonas {
    victim: NamedHuman,
    approver: NamedHuman,
    settler: NamedHuman,
    memberships_only: NamedHuman,
    tenant_admin: NamedHuman,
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
    bundle: &HumanOwnedStartupBundle,
    installation: Uuid,
    capabilities: &[HumanCapabilityV1],
) -> NamedHuman {
    let descriptor = bundle
        .owner
        .closure()
        .sources
        .iter()
        .find(|source| source.tenant_id.as_deref() == Some("A"))
        .expect("tenant A source");
    let source = bundle.owner.source_token(descriptor.source_id).unwrap();
    let store: &Store = bundle.stores.get(&descriptor.source_id).unwrap();
    let principal = PrincipalRefV1::HumanLocal {
        installation_id: installation.to_string(),
        account_id: Uuid::new_v4().to_string(),
    };
    let bearer = crate::identity::generate_local_credential().unwrap();
    let mutation = |change| installer_mutation(installation, change);
    let epoch = bundle.owner.try_write_epoch().unwrap();
    store
        .provision_local_human_scoped(
            &epoch,
            &source,
            &LocalHumanProvisionV1 {
                version: 1,
                mutations: [
                    mutation(IdentityChangeV1::Account {
                        expected_revision: 0,
                        account: HumanAccountV1 {
                            version: 1,
                            principal: principal.clone(),
                            display_name: "Persistent session ACL fixture".into(),
                            revision: 1,
                            active: true,
                        },
                    }),
                    mutation(IdentityChangeV1::Credential {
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
                    }),
                    mutation(IdentityChangeV1::Membership {
                        expected_revision: 0,
                        membership: MembershipV1 {
                            version: 1,
                            membership_id: Uuid::new_v4().to_string(),
                            principal,
                            tenant_id: "A".into(),
                            organization_scope: "synthetic-org".into(),
                            revision: 1,
                            active: true,
                            capabilities: capabilities.iter().copied().collect(),
                        },
                    }),
                ],
            },
        )
        .unwrap();
    NamedHuman { bearer }
}

fn provision_acl_personas(
    bundle: &HumanOwnedStartupBundle,
    installation: Uuid,
) -> SessionAclPersonas {
    SessionAclPersonas {
        victim: provision_human(
            bundle,
            installation,
            &[
                HumanCapabilityV1::ReadMetadata,
                HumanCapabilityV1::LaunchSession,
                HumanCapabilityV1::SendSessionMessage,
                HumanCapabilityV1::StopSession,
            ],
        ),
        approver: provision_human(
            bundle,
            installation,
            &[
                HumanCapabilityV1::ReadMetadata,
                HumanCapabilityV1::ApproveLaunch,
                HumanCapabilityV1::LaunchSession,
                HumanCapabilityV1::StopSession,
            ],
        ),
        settler: provision_human(
            bundle,
            installation,
            &[
                HumanCapabilityV1::ReadMetadata,
                HumanCapabilityV1::SettleExecution,
                HumanCapabilityV1::LaunchSession,
                HumanCapabilityV1::StopSession,
            ],
        ),
        memberships_only: provision_human(
            bundle,
            installation,
            &[
                HumanCapabilityV1::ReadMetadata,
                HumanCapabilityV1::ManageMemberships,
            ],
        ),
        tenant_admin: provision_human(
            bundle,
            installation,
            &[
                HumanCapabilityV1::ReadMetadata,
                HumanCapabilityV1::ManageMemberships,
                HumanCapabilityV1::LaunchSession,
                HumanCapabilityV1::StopSession,
            ],
        ),
    }
}

async fn call(
    router: &axum::Router,
    method: &str,
    path: &str,
    bearer: &str,
    context: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut request = Request::builder()
        .method(method)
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
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn context_id(router: &axum::Router, bearer: &str, mode: &str) -> String {
    let (status, identity) =
        call(router, "GET", "/api/v1/human/identity", bearer, None, None).await;
    assert_eq!(status, StatusCode::OK, "{identity}");
    identity["contexts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|context| context["tenant_id"] == "A" && context["mode"] == mode)
        .and_then(|context| context["id"].as_str())
        .unwrap_or_else(|| panic!("missing {mode} context: {identity}"))
        .to_owned()
}

fn session_ids(list: &Value) -> Vec<String> {
    list["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|session| session["session_id"].as_str().unwrap().to_owned())
        .collect()
}

fn paged_session_ids(paged: &Value) -> Vec<String> {
    paged["active"]["items"]
        .as_array()
        .into_iter()
        .flatten()
        .chain(paged["history"]["items"].as_array().into_iter().flatten())
        .filter_map(|session| session["session_id"].as_str().map(str::to_owned))
        .collect()
}

async fn assert_non_tenant_stopper_denied(
    router: &axum::Router,
    name: &str,
    human: &NamedHuman,
    victim_session: &str,
) {
    let admin = context_id(router, &human.bearer, "administration").await;
    let (status, listed) = call(
        router,
        "GET",
        "/api/v1/human/persistent-sessions",
        &human.bearer,
        Some(&admin),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{name} list: {listed}");
    assert!(
        !session_ids(&listed).contains(&victim_session.to_owned()),
        "{name} must not list another owner's session: {listed}"
    );

    let (status, paged) = call(
        router,
        "GET",
        "/api/v1/human/persistent-sessions/pages",
        &human.bearer,
        Some(&admin),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{name} pages: {paged}");
    assert!(
        !paged_session_ids(&paged).contains(&victim_session.to_owned()),
        "{name} must not page another owner's session: {paged}"
    );

    let (status, revoked) = call(
        router,
        "POST",
        &format!("/api/v1/human/persistent-sessions/{victim_session}/revoke"),
        &human.bearer,
        Some(&admin),
        Some(json!({
            "reason": "cross-owner wipe",
            "remove_workspace_volume": true
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "{name} must not revoke another owner's session: {revoked}"
    );

    let sandbox_id = Uuid::new_v4();
    let (status, killed) = call(
        router,
        "POST",
        &format!("/api/v1/human/ephemeral-sandboxes/{sandbox_id}/kill"),
        &human.bearer,
        Some(&admin),
        Some(json!({})),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "{name} must not kill tenant ephemeral sandboxes: {killed}"
    );
    assert_eq!(killed["error"]["code"], "permission_denied", "{killed}");
}

async fn assert_tenant_admin_with_stop_allowed(
    router: &axum::Router,
    tenant_admin: &NamedHuman,
    victim_session: &str,
) {
    let admin = context_id(router, &tenant_admin.bearer, "administration").await;
    let (status, listed) = call(
        router,
        "GET",
        "/api/v1/human/persistent-sessions",
        &tenant_admin.bearer,
        Some(&admin),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "tenant admin list: {listed}");
    assert!(
        session_ids(&listed).contains(&victim_session.to_owned()),
        "ManageMemberships+StopSession Administration must list tenant sessions: {listed}"
    );

    let sandbox_id = Uuid::new_v4();
    let (status, killed) = call(
        router,
        "POST",
        &format!("/api/v1/human/ephemeral-sandboxes/{sandbox_id}/kill"),
        &tenant_admin.bearer,
        Some(&admin),
        Some(json!({})),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "ManageMemberships+StopSession Administration must be admitted to ephemeral kill: {killed}"
    );

    let (status, revoked) = call(
        router,
        "POST",
        &format!("/api/v1/human/persistent-sessions/{victim_session}/revoke"),
        &tenant_admin.bearer,
        Some(&admin),
        Some(json!({
            "reason": "tenant admin revoke",
            "remove_workspace_volume": true
        })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "ManageMemberships+StopSession Administration must revoke another owner's session: {revoked}"
    );
}

#[tokio::test]
async fn administration_stop_session_cannot_list_or_revoke_another_owners_persistent_session() {
    let fixture = NativeFixture::new_owned_local();
    let installation = fixture.source("A").installation_id;
    let bundle = fixture.owned_startup();
    let personas = provision_acl_personas(&bundle, installation);

    let ps_dir = tempfile::Builder::new()
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempdir()
        .unwrap();
    let manager = Arc::new(
        PersistentSessionManager::open(
            ps_dir.path(),
            Arc::new(NoopPersistentRuntime::default()),
            PersistentSessionQuotaV1::default(),
        )
        .unwrap(),
    );
    let state = GatewayState::for_owned_human_sources(
        bundle,
        crate::policy::Policy::default(),
        None,
        crate::redaction::Redactor::new(vec![]),
    )
    .unwrap()
    .with_persistent_sessions(manager);
    let router = crate::api::gateway_router(state);

    let victim_personal = context_id(&router, &personas.victim.bearer, "personal").await;
    let (status, created) = call(
        &router,
        "POST",
        "/api/v1/human/persistent-sessions",
        &personas.victim.bearer,
        Some(&victim_personal),
        Some(json!({"image_ref": "agentsandbox-worker:local"})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let victim_session = created["session_id"].as_str().unwrap().to_owned();

    for (name, human) in [
        ("approver+stop", &personas.approver),
        ("settler+stop", &personas.settler),
        ("memberships-only", &personas.memberships_only),
    ] {
        assert_non_tenant_stopper_denied(&router, name, human, &victim_session).await;
    }

    let (status, still) = call(
        &router,
        "GET",
        &format!("/api/v1/human/persistent-sessions/{victim_session}"),
        &personas.victim.bearer,
        Some(&victim_personal),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{still}");
    assert_eq!(still["session_id"], victim_session);
    assert_ne!(still["state"], "revoked", "{still}");

    assert_tenant_admin_with_stop_allowed(&router, &personas.tenant_admin, &victim_session).await;
}
