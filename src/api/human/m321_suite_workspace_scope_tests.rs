//! Regression tests for `personal_request_workspace_allowed` and OIDC
//! data-workspace scoping on BOTH `Administration` and `Personal` branches
//! of `build_local_pending_summary` (UUIDs and workspace slugs such as `"ws-alice-001"`).

use super::{build_local_pending_summary, personal_request_workspace_allowed};
use crate::{
    api::{GatewayState, TenantGateway, human::VerifiedHuman, oidc::AuthorizedDataWorkspacesV1},
    audit::Store,
    identity::{
        ContextModeV1, HumanAccountV1, HumanCapabilityV1, IdentityChangeV1, IdentityMutationV1,
        LegacyControlRoleV1, MembershipV1, PrincipalRefV1,
    },
    model::Event,
    policy::Policy,
    redaction::Redactor,
};
use serde_json::json;
use std::{collections::BTreeSet, path::Path, sync::Arc};
use uuid::Uuid;

fn scope(slugs: &[&str], ids: &[Uuid]) -> AuthorizedDataWorkspacesV1 {
    AuthorizedDataWorkspacesV1 {
        allowed_slugs: slugs
            .iter()
            .map(|s| (*s).to_owned())
            .collect::<BTreeSet<_>>(),
        allowed_ids: ids.iter().copied().collect::<BTreeSet<_>>(),
        matched_claim_paths: vec!["groups".to_owned()],
    }
}

#[test]
fn personal_request_workspace_allowed_supports_canonical_uuids_and_rejects_nil_or_unknown() {
    let allowed_id = Uuid::new_v4();
    let other_id = Uuid::new_v4();
    let ws = scope(&["ws-alice-001"], &[allowed_id]);

    assert!(personal_request_workspace_allowed(
        &ws,
        Some(&allowed_id.to_string())
    ));
    assert!(personal_request_workspace_allowed(
        &ws,
        Some(&format!("  {allowed_id}  "))
    ));
    assert!(!personal_request_workspace_allowed(
        &ws,
        Some(&other_id.to_string())
    ));
    assert!(!personal_request_workspace_allowed(
        &ws,
        Some(&Uuid::nil().to_string())
    ));
}

#[test]
fn personal_request_workspace_allowed_supports_slugs_and_normalization_and_fails_closed() {
    let ws = scope(&["ws-alice-001", "finance"], &[]);

    assert!(personal_request_workspace_allowed(
        &ws,
        Some("ws-alice-001")
    ));
    assert!(personal_request_workspace_allowed(
        &ws,
        Some("WS-Alice-001")
    ));
    assert!(personal_request_workspace_allowed(
        &ws,
        Some("/ovpt/org/ws-alice-001")
    ));
    assert!(personal_request_workspace_allowed(&ws, Some("finance")));

    assert!(!personal_request_workspace_allowed(&ws, Some("ws-bob-002")));
    assert!(!personal_request_workspace_allowed(&ws, Some("!!!")));
    assert!(!personal_request_workspace_allowed(
        &ws,
        Some("ws-alice-001\n")
    ));
}

#[test]
fn personal_request_workspace_allowed_handles_unscoped_requests_via_public_slug() {
    let without_public = scope(&["ws-alice-001"], &[]);
    assert!(!personal_request_workspace_allowed(&without_public, None));
    assert!(!personal_request_workspace_allowed(
        &without_public,
        Some("")
    ));
    assert!(!personal_request_workspace_allowed(
        &without_public,
        Some("   ")
    ));

    let with_public = scope(&["public", "ws-alice-001"], &[]);
    assert!(personal_request_workspace_allowed(&with_public, None));
    assert!(personal_request_workspace_allowed(&with_public, Some("")));
    assert!(personal_request_workspace_allowed(
        &with_public,
        Some("   ")
    ));
}

fn private_tempdir() -> tempfile::TempDir {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tempfile::Builder::new()
            .permissions(std::fs::Permissions::from_mode(0o700))
            .tempdir()
            .unwrap()
    }
    #[cfg(not(unix))]
    {
        tempfile::tempdir().unwrap()
    }
}

fn open_migrated_store(path: &Path, tenant: &str) -> Arc<Store> {
    let store = Store::open_for_tenant(path, tenant, Redactor::new(vec![]), 10_000).unwrap();
    store
        .migrate_control_v3(&path.with_extension("before-v3"))
        .unwrap();
    store
        .migrate_identity_v4(&path.with_extension("before-v4"))
        .unwrap();
    store
        .migrate_human_access_v5(&path.with_extension("before-v5"))
        .unwrap();
    store
        .migrate_workload_v6(&path.with_extension("before-v6"))
        .unwrap();
    store
        .migrate_human_brokers_v7(&path.with_extension("before-v7"))
        .unwrap();
    store
        .migrate_kubernetes_create_v8(&path.with_extension("before-v8"))
        .unwrap();
    store
        .migrate_kubernetes_policy_v9(&path.with_extension("before-v9"))
        .unwrap();
    store
        .migrate_human_workers_v10(&path.with_extension("before-v10"))
        .unwrap();
    store
        .migrate_human_rights_v2(&path.with_extension("before-rights"))
        .unwrap();
    Arc::new(store)
}

fn seed_oidc_member(
    store: &Store,
    principal: &PrincipalRefV1,
    capabilities: BTreeSet<HumanCapabilityV1>,
) -> String {
    let actor = PrincipalRefV1::LegacyControl {
        credential_id: "oidc-ws-fixture-operator".to_owned(),
        role: LegacyControlRoleV1::Runner,
    };
    let membership_id = Uuid::new_v4().to_string();
    for change in [
        IdentityChangeV1::Account {
            expected_revision: 0,
            account: HumanAccountV1 {
                version: 1,
                principal: principal.clone(),
                display_name: "OIDC Reviewer".to_owned(),
                revision: 1,
                active: true,
            },
        },
        IdentityChangeV1::Membership {
            expected_revision: 0,
            membership: MembershipV1 {
                version: 1,
                membership_id: membership_id.clone(),
                principal: principal.clone(),
                tenant_id: "tenant-oidc-ws".to_owned(),
                organization_scope: "org-oidc".to_owned(),
                revision: 1,
                active: true,
                capabilities,
            },
        },
    ] {
        store
            .mutate_identity(&IdentityMutationV1 {
                version: 1,
                operation_id: Uuid::new_v4().to_string(),
                actor: actor.clone(),
                change,
            })
            .unwrap();
    }
    membership_id
}

fn seed_pending_egress(
    store: &Store,
    owner_id: &str,
    principal_key: &str,
    entries: &[(&str, &str)],
) {
    for (host, workspace_id) in entries {
        let mut ev = Event::new(crate::audit::human::m321_suite::M321_PERSONAL_EGRESS_REQUEST_KIND);
        ev.data = json!({
            "request_id": Uuid::new_v4().to_string(),
            "host": host,
            "port": 443,
            "protocol": "https",
            "workspace_id": workspace_id,
            "reason": "OIDC workspace scope regression",
            "owner_principal_id": owner_id,
            "principal_key": principal_key,
            "owner_display_name": "OIDC Reviewer",
            "created_at": "2027-01-01T00:00:00Z"
        });
        store.append(ev).unwrap();
    }
}

struct OidcPendingFixture {
    state: GatewayState,
    store: Arc<Store>,
    proof: VerifiedHuman,
    principal: PrincipalRefV1,
    membership_id: String,
    caps: BTreeSet<HumanCapabilityV1>,
    owner_id: String,
}

impl OidcPendingFixture {
    fn assert_mode_filtering(&self, mode: ContextModeV1) {
        let auth_scope = self
            .store
            .authorize_human_context(&self.principal, &self.membership_id, 1, mode)
            .unwrap()
            .restrict_capabilities(self.caps.clone())
            .unwrap();
        let owner_filter = (mode == ContextModeV1::Personal).then_some(self.owner_id.as_str());
        let raw_reqs = self
            .store
            .m321_list_personal_pending_requests(None, &auth_scope, owner_filter)
            .expect("m321_list_personal_pending_requests must succeed");
        assert_eq!(
            raw_reqs.len(),
            4,
            "{mode:?} must read all 4 seeded pending requests before OIDC filtering"
        );
        let summary = build_local_pending_summary(
            &self.state,
            &self.proof,
            &self.state.tenants[0],
            &auth_scope,
        )
        .unwrap();
        let titles: Vec<&str> = summary.items.iter().map(|i| i.title.as_str()).collect();
        assert!(
            titles.iter().any(|t| t.contains("uuid-ok.example")),
            "{mode:?} must keep allowed UUID request: {titles:?}"
        );
        assert!(
            titles.iter().any(|t| t.contains("slug-ok.example")),
            "{mode:?} must keep allowed slug request: {titles:?}"
        );
        assert!(
            !titles.iter().any(|t| t.contains("uuid-denied.example")),
            "{mode:?} must filter denied UUID request: {titles:?}"
        );
        assert!(
            !titles.iter().any(|t| t.contains("slug-denied.example")),
            "{mode:?} must filter denied slug request: {titles:?}"
        );
    }
}

#[test]
fn pending_summary_filters_oidc_workspaces_for_uuid_and_slug_on_both_admin_and_personal() {
    let dir = private_tempdir();
    let store = open_migrated_store(&dir.path().join("oidc-ws-scope.sqlite"), "tenant-oidc-ws");
    let principal = PrincipalRefV1::HumanOidc {
        issuer: "https://idp.example.test/realms/ovpt".to_owned(),
        subject: "alice-sub".to_owned(),
    };
    let caps = BTreeSet::from([
        HumanCapabilityV1::ReadMetadata,
        HumanCapabilityV1::ApproveEgress,
    ]);
    let membership_id = seed_oidc_member(&store, &principal, caps.clone());

    let allowed_uuid = Uuid::new_v4();
    let denied_uuid = Uuid::new_v4();
    let allowed_uuid_s = allowed_uuid.to_string();
    let denied_uuid_s = denied_uuid.to_string();
    let owner_id = super::canonical_principal_id(&principal).unwrap();
    let principal_key = principal.key().unwrap();
    seed_pending_egress(
        &store,
        &owner_id,
        &principal_key,
        &[
            ("uuid-ok.example", &allowed_uuid_s),
            ("uuid-denied.example", &denied_uuid_s),
            ("slug-ok.example", "ws-alice-001"),
            ("slug-denied.example", "ws-bob-002"),
        ],
    );

    let state = GatewayState::for_tenants(
        vec![TenantGateway {
            tenant_id: "tenant-oidc-ws".to_owned(),
            store: Arc::clone(&store),
            runner_token: crate::identity::generate_local_credential().unwrap(),
            viewer_token: "viewer-oidc-scope-0000000000000000001".to_owned(),
        }],
        Policy::default(),
        None,
        Redactor::new(vec![]),
    )
    .unwrap();
    let proof = VerifiedHuman::oidc_for_test(
        principal.clone(),
        Some(scope(&["ws-alice-001"], &[allowed_uuid])),
    );
    let fixture = OidcPendingFixture {
        state,
        store,
        proof,
        principal,
        membership_id,
        caps,
        owner_id,
    };
    fixture.assert_mode_filtering(ContextModeV1::Administration);
    fixture.assert_mode_filtering(ContextModeV1::Personal);
}
