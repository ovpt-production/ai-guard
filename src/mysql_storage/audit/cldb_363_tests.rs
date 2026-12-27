//! CLDB-363: MySQL `Mutation::OwnedHumanIntegrity` must enforce the shared
//! `read_action_permitted("integrity", &current)` rule (`Administration` +
//! `ReadTenantMetadata`), matching SQLite and `build_human_read_event`.
use super::*;
use crate::audit::identity::projection::Projection;
use crate::identity::{
    HumanAccountV1, IdentityChangeV1, IdentityMutationV1, LegacyControlRoleV1, MembershipV1,
    authorize_context,
};

const TENANT: &str = "tenant-a";

fn seed_projection_and_scope(
    account_num: u128,
    membership_num: u128,
    mode: ContextModeV1,
    capabilities: &[HumanCapabilityV1],
) -> Result<(Projection, PrincipalRefV1, AuthorizedScopeV1)> {
    let mut projection = Projection::default();
    let actor = PrincipalRefV1::LegacyControl {
        role: LegacyControlRoleV1::Runner,
        credential_id: "seed".into(),
    };
    let principal = PrincipalRefV1::HumanLocal {
        installation_id: Uuid::from_u128(0x3630_0001).to_string(),
        account_id: Uuid::from_u128(account_num).to_string(),
    };
    let account = HumanAccountV1 {
        version: 1,
        principal: principal.clone(),
        display_name: "Auditeur".into(),
        revision: 1,
        active: true,
    };
    projection.apply(
        &IdentityMutationV1 {
            version: 1,
            operation_id: Uuid::from_u128(account_num + 0x100).to_string(),
            actor: actor.clone(),
            change: IdentityChangeV1::Account {
                expected_revision: 0,
                account,
            },
        },
        TENANT,
        1,
    )?;
    let membership = MembershipV1 {
        version: 1,
        membership_id: Uuid::from_u128(membership_num).to_string(),
        principal: principal.clone(),
        tenant_id: TENANT.into(),
        organization_scope: "org-a".into(),
        revision: 1,
        active: true,
        capabilities: capabilities.iter().copied().collect(),
    };
    projection.apply(
        &IdentityMutationV1 {
            version: 1,
            operation_id: Uuid::from_u128(membership_num + 0x200).to_string(),
            actor,
            change: IdentityChangeV1::Membership {
                expected_revision: 0,
                membership: membership.clone(),
            },
        },
        TENANT,
        2,
    )?;
    let scope = authorize_context(&principal, &membership, mode, 1)?;
    Ok((projection, principal, scope))
}

fn extract_owned_human_integrity_arm(source: &str) -> &str {
    let start = source
        .find("Mutation::OwnedHumanIntegrity {")
        .and_then(|first| {
            // Find the match arm inside prepare_transaction (has `=> {`), skipping the call site.
            source[first..]
                .match_indices("Mutation::OwnedHumanIntegrity {")
                .map(|(offset, _)| first + offset)
                .find(|&pos| {
                    let window = &source[pos..(pos + 400).min(source.len())];
                    window.contains("=> {")
                })
        })
        .expect("Mutation::OwnedHumanIntegrity match arm not found");
    let arrow = source[start..].find("=> {").expect("arm arrow missing") + start;
    let body_start = arrow + 3;
    let mut depth = 0usize;
    let mut body_end = body_start;
    for (idx, ch) in source[body_start..].char_indices() {
        match ch {
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    body_end = body_start + idx + 1;
                    break;
                }
            }
            _ => {}
        }
    }
    assert!(
        body_end > body_start,
        "unbalanced braces in OwnedHumanIntegrity arm"
    );
    &source[body_start..body_end]
}

#[test]
fn cldb_363_mysql_owned_human_integrity_uses_shared_read_tenant_metadata_rule() -> Result<()> {
    let redactor = Redactor::new(Vec::new());

    // 1. Real execution of build_human_read_event (which calls Projection::verify_read_audit_with_rights
    //    -> human_rights::read_action_permitted("integrity", &scope)):
    //    - Administration + ReadTenantMetadata (without ReadConfiguration) MUST be allowed.
    let (proj_ok, principal_ok, scope_ok) = seed_projection_and_scope(
        0x3631,
        0x3632,
        ContextModeV1::Administration,
        &[HumanCapabilityV1::ReadTenantMetadata],
    )?;
    let (_, event) = build_human_read_event(
        &proj_ok,
        &principal_ok,
        Some(&scope_ok),
        "integrity",
        1,
        &redactor,
    )?;
    assert_eq!(event.kind, "control.identity.access");
    assert_eq!(event.data["action"].as_str(), Some("integrity"));

    //    - Administration + ReadConfiguration (without ReadTenantMetadata) MUST be refused.
    let (proj_cfg, principal_cfg, scope_cfg) = seed_projection_and_scope(
        0x3633,
        0x3634,
        ContextModeV1::Administration,
        &[HumanCapabilityV1::ReadConfiguration],
    )?;
    let err_cfg = build_human_read_event(
        &proj_cfg,
        &principal_cfg,
        Some(&scope_cfg),
        "integrity",
        1,
        &redactor,
    )
    .expect_err("ReadConfiguration alone must not be accepted for integrity audit read");
    assert_eq!(
        err_cfg.downcast_ref::<IdentityFailureV1>(),
        Some(&IdentityFailureV1::InvalidRequest)
    );

    //    - Personal + ReadTenantMetadata MUST be refused (Administration mode required).
    let (proj_pers, principal_pers, scope_pers) = seed_projection_and_scope(
        0x3635,
        0x3636,
        ContextModeV1::Personal,
        &[HumanCapabilityV1::ReadTenantMetadata],
    )?;
    let err_pers = build_human_read_event(
        &proj_pers,
        &principal_pers,
        Some(&scope_pers),
        "integrity",
        1,
        &redactor,
    )
    .expect_err("Personal context must not be accepted for integrity audit read");
    assert_eq!(
        err_pers.downcast_ref::<IdentityFailureV1>(),
        Some(&IdentityFailureV1::InvalidRequest)
    );

    //    - Administration + ReadConfiguration + ReadMetadata (without ReadTenantMetadata) MUST be refused.
    let (proj_meta, principal_meta, scope_meta) = seed_projection_and_scope(
        0x3637,
        0x3638,
        ContextModeV1::Administration,
        &[
            HumanCapabilityV1::ReadConfiguration,
            HumanCapabilityV1::ReadMetadata,
        ],
    )?;
    let err_meta = build_human_read_event(
        &proj_meta,
        &principal_meta,
        Some(&scope_meta),
        "integrity",
        1,
        &redactor,
    )
    .expect_err("ReadConfiguration + ReadMetadata without ReadTenantMetadata must be rejected");
    assert_eq!(
        err_meta.downcast_ref::<IdentityFailureV1>(),
        Some(&IdentityFailureV1::InvalidRequest)
    );

    //    - Administration + ReadTenantMetadata + ReadConfiguration (full admin) MUST still succeed.
    let (proj_full, principal_full, scope_full) = seed_projection_and_scope(
        0x3639,
        0x363a,
        ContextModeV1::Administration,
        &[
            HumanCapabilityV1::ReadTenantMetadata,
            HumanCapabilityV1::ReadConfiguration,
        ],
    )?;
    let (_, ev_full) = build_human_read_event(
        &proj_full,
        &principal_full,
        Some(&scope_full),
        "integrity",
        1,
        &redactor,
    )?;
    assert_eq!(ev_full.data["action"].as_str(), Some("integrity"));

    // 2. Verify the MySQL Mutation::OwnedHumanIntegrity guard delegates to the exact negated shared rule
    //    and fails closed with PermissionDenied rather than requiring HumanCapabilityV1::ReadConfiguration.
    let arm = extract_owned_human_integrity_arm(include_str!("../audit.rs"));
    let compact: String = arm.split_whitespace().collect::<Vec<_>>().join(" ");
    assert!(
        !arm.contains("HumanCapabilityV1::ReadConfiguration"),
        "CLDB-363: Mutation::OwnedHumanIntegrity gates integrity read on ReadConfiguration instead of read_action_permitted(\"integrity\", &current)"
    );
    assert!(
        compact.contains(
            "if !crate::audit::human_rights::read_action_permitted(\"integrity\", &current) { return Err(IdentityFailureV1::PermissionDenied.into()); }"
        ),
        "CLDB-363: Mutation::OwnedHumanIntegrity must fail closed on !read_action_permitted(\"integrity\", &current)"
    );
    Ok(())
}
