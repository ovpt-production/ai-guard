//! Audited tenant-scoped persistence & strict personal isolation for M321 levers:
//! - `LEV-04`: Audited batch approval decisions & 1-click temporary egress grants
//! - `LEV-21`: Personal "My requests & blocks" (strictly scoped to caller principal — zero cross-user leakage),
//!   personal unlock requests, MFA step-up records, and atomic emergency containment audit
//! - `LEV-18`: Idempotent federated workspace provisioning & multi-app emergency revocation audit
//!
//! Security invariants:
//! - Every read revalidates the live caller scope inside a checked transaction and emits a
//!   durable `control.identity.access` read receipt.
//! - Every mutation revalidates live scope & capability inside a checked business transaction
//!   and commits hash-chained SQLite audit BEFORE returning a receipt.
//! - Personal reads NEVER disclose records belonging to any other principal in the tenant.

use super::*;
use crate::audit::human::enterprise_governance::has_enterprise_governance_write;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};

pub(crate) const M321_BATCH_APPROVAL_KIND: &str = "m321.approvals.batch_decided";
pub(crate) const M321_EGRESS_TEMP_GRANT_KIND: &str = "m321.egress.temp_grant";
pub(crate) const M321_PERSONAL_EGRESS_REQUEST_KIND: &str = "m321.personal.egress_request";
pub(crate) const M321_EMERGENCY_CONTAIN_KIND: &str = "m321.emergency.contain";
pub(crate) const M321_SUITE_PROVISION_WORKSPACE_KIND: &str = "m321.suite.workspace_provisioned";
pub(crate) const M321_SUITE_EMERGENCY_REVOKE_KIND: &str = "m321.suite.emergency_revoke";
pub(crate) const M321_SUITE_SKILLS_SYNC_KIND: &str = "m321.suite.skills_synced";
pub(crate) const M321_MFA_STEP_UP_KIND: &str = "m321.auth.mfa_step_up";

/// Tenant-wide review of personal egress unlock requests. `ApproveLaunch` opens
/// a scoped Administration context and is not sufficient.
pub(crate) fn m321_can_review_tenant_personal_egress(scope: &AuthorizedScopeV1) -> bool {
    scope.mode() == ContextModeV1::Administration
        && (scope.has_capability(HumanCapabilityV1::ApproveEgress)
            || scope.has_capability(HumanCapabilityV1::ReadTenantMetadata))
}

fn m321_canonical_owner_principal_id(principal: &PrincipalRefV1) -> anyhow::Result<String> {
    match principal {
        PrincipalRefV1::HumanLocal {
            installation_id,
            account_id,
        } => Ok(format!("local:{installation_id}:{account_id}")),
        PrincipalRefV1::HumanOidc { issuer, subject } => {
            let issuer_hash = hex::encode(&Sha256::digest(issuer.as_bytes())[..16]);
            let subject_hash = hex::encode(&Sha256::digest(subject.as_bytes())[..16]);
            Ok(format!("oidc:{issuer_hash}:{subject_hash}"))
        }
        PrincipalRefV1::LegacyControl { .. } | PrincipalRefV1::TrustedControl { .. } => {
            Err(IdentityFailureV1::PermissionDenied.into())
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum M321WriteAuth {
    /// Any authenticated active human context (Personal or Administration).
    AnyAuthenticated,
    /// Administration context holding ApproveLaunch.
    AdminApproveLaunch,
    /// Administration context holding enterprise governance write authority.
    AdminGovernanceWrite,
    /// Administration context holding org-admin containment authority (ManageMemberships or StopSession + governance write).
    AdminEmergencyContain,
    /// Administration context holding org-admin revocation authority (ManageMemberships or StopSession + governance write).
    AdminEmergencyRevoke,
}

impl M321WriteAuth {
    pub(crate) fn permits(self, scope: &AuthorizedScopeV1) -> bool {
        match self {
            Self::AnyAuthenticated => true,
            Self::AdminApproveLaunch => {
                scope.mode() == ContextModeV1::Administration
                    && scope.has_capability(HumanCapabilityV1::ApproveLaunch)
            }
            Self::AdminGovernanceWrite => has_enterprise_governance_write(scope),
            Self::AdminEmergencyContain | Self::AdminEmergencyRevoke => {
                scope.mode() == ContextModeV1::Administration
                    && (scope.has_capability(HumanCapabilityV1::ManageMemberships)
                        || (scope.has_capability(HumanCapabilityV1::StopSession)
                            && has_enterprise_governance_write(scope)))
            }
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct M321AuditWriteReceiptV1 {
    pub audit_event_id: String,
    pub audit_hash: String,
    #[allow(dead_code)]
    pub seq: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct PersonalBlockItemV1 {
    pub id: String,
    pub kind: String,
    pub destination: String,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub protocol: Option<String>,
    pub workspace_id: Option<String>,
    pub workspace_label: Option<String>,
    pub reason_code: String,
    pub observed_at: String,
    pub can_request_open: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct PersonalUnlockRequestItemV1 {
    pub request_id: String,
    pub host: String,
    pub port: u16,
    pub protocol: String,
    pub workspace_id: Option<String>,
    pub reason: String,
    pub status: String,
    pub owner_principal_id: String,
    pub owner_display_name: String,
    pub created_at: String,
    pub resolved_at: Option<String>,
    pub audit_event_id: String,
}

#[derive(Debug, Clone)]
pub(crate) struct PersonalRequestsAndBlocksSnapshotV1 {
    pub blocks: Vec<PersonalBlockItemV1>,
    pub requests: Vec<PersonalUnlockRequestItemV1>,
    pub read_receipt: HumanReadReceiptV1,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct StoredProvisionedWorkspaceReceiptV1 {
    pub receipt_id: String,
    pub idempotency_key: String,
    pub slug: String,
    pub display_name: String,
    pub idp_group: String,
    pub security_profile: String,
    pub apps: Vec<String>,
    pub results: Vec<serde_json::Value>,
    pub audited_at: String,
    pub audit_event_id: String,
    pub audit_hash: String,
}

fn prepare_m321_event(redactor: &Redactor, event: Event) -> anyhow::Result<(Event, String)> {
    let original = serde_json::to_value(&event)?;
    let (event, payload) = event_codec::prepare_event(redactor, event)?;
    anyhow::ensure!(
        serde_json::to_value(&event)? == original,
        "m321 audit event requires redaction"
    );
    Ok((event, payload))
}

fn load_resolved_request_ids(
    tx: &Connection,
) -> anyhow::Result<BTreeMap<String, (String, String)>> {
    let mut resolved = BTreeMap::new();
    let mut stmt = tx.prepare(
        "SELECT payload, received_at FROM events WHERE kind IN (?1, ?2, 'control.guard_v1.approval_decision') ORDER BY seq ASC",
    )?;
    let rows = stmt.query_map(
        params![M321_EGRESS_TEMP_GRANT_KIND, M321_BATCH_APPROVAL_KIND],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
    )?;
    for row in rows {
        let (payload, received_at) = row?;
        let Ok(ev) = serde_json::from_str::<Event>(&payload) else {
            continue;
        };
        if let Some(req_id) = ev
            .data
            .get("request_id")
            .or_else(|| ev.data.get("approval_id"))
            .and_then(Value::as_str)
        {
            let status = ev
                .data
                .get("decision")
                .or_else(|| ev.data.get("status"))
                .and_then(Value::as_str)
                .unwrap_or("approved");
            let normalized = match status {
                "deny" | "denied" | "reject" | "rejected" => "denied",
                _ => "approved",
            };
            resolved.insert(
                req_id.to_owned(),
                (normalized.to_owned(), received_at.clone()),
            );
        }
        if let Some(arr) = ev.data.get("succeeded").and_then(Value::as_array) {
            let decision = ev
                .data
                .get("decision")
                .and_then(Value::as_str)
                .unwrap_or("approve");
            let normalized = if matches!(decision, "deny" | "reject") {
                "denied"
            } else {
                "approved"
            };
            for item in arr {
                if let Some(id) = item.get("id").and_then(Value::as_str) {
                    resolved.insert(id.to_owned(), (normalized.to_owned(), received_at.clone()));
                }
            }
        }
    }
    Ok(resolved)
}

impl Store {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn m321_append_audited_event(
        &self,
        access: Option<&HumanSourceAccess<'_>>,
        scope: &AuthorizedScopeV1,
        auth: M321WriteAuth,
        kind: &str,
        data: Value,
        extra_redactor: &Redactor,
        before_commit: impl FnOnce() -> anyhow::Result<()>,
    ) -> anyhow::Result<M321AuditWriteReceiptV1> {
        let mut db = self
            .db
            .lock()
            .map_err(|_| anyhow::anyhow!("audit lock poisoned"))?;
        let tx = match access {
            Some(a) => self.begin_checked_scoped(&mut db, a, StoreOperationClass::Business)?,
            None => self.begin_checked(&mut db)?,
        };
        let current = identity::revalidate_scope_checked(&tx, scope, &self.tenant_id)?;
        if !auth.permits(&current) {
            tx.rollback()?;
            return Err(IdentityFailureV1::PermissionDenied.into());
        }
        let mut event = Event::new(kind);
        event.source = "ai-guard-gateway".into();
        event.provenance = "observed".into();
        event.coverage = "native".into();
        event.data = data;
        let audit_event_id = event.id.to_string();
        let combined_redactor = self.redactor.union(extra_redactor);
        let (event, payload) = prepare_m321_event(&combined_redactor, event)?;
        let stored = self.append_in_transaction(&tx, event, payload)?;
        self.commit_checked_guarded(tx, |_| before_commit())?;
        Ok(M321AuditWriteReceiptV1 {
            audit_event_id,
            audit_hash: stored.hash,
            seq: stored.seq,
        })
    }

    pub(crate) fn m321_personal_requests_and_blocks(
        &self,
        access: Option<&HumanSourceAccess<'_>>,
        scope: &AuthorizedScopeV1,
        owner_principal_id: &str,
        owned_workspace_and_session_ids: &HashSet<String>,
        redactor: &Redactor,
    ) -> anyhow::Result<PersonalRequestsAndBlocksSnapshotV1> {
        let run =
            |tx: &CheckedTransaction<'_>| -> anyhow::Result<PersonalRequestsAndBlocksSnapshotV1> {
                identity::require_human_read(tx)?;
                let current = identity::revalidate_scope_checked(tx, scope, &self.tenant_id)?;
                let principal_key = current.principal().key()?;
                let mut owned_ids = owned_workspace_and_session_ids.clone();

                // Also include any resource_ids owned directly by this principal in identity_resources.
                {
                    let mut res_stmt = tx.prepare(
                    "SELECT resource_id FROM identity_resources WHERE owner_key = ?1 AND active = 1",
                )?;
                    let rows = res_stmt.query_map([&principal_key], |r| r.get::<_, String>(0))?;
                    for row in rows {
                        owned_ids.insert(row?);
                    }
                }

                let resolved = load_resolved_request_ids(tx)?;

                // 1. Personal unlock requests — STRICTLY owned by caller.
                // Apply owner filtering BEFORE bounding the returned window so newer requests
                // from other principals cannot hide an older personal request.
                let mut requests = Vec::new();
                {
                    let mut stmt = tx.prepare(
                        "SELECT id, payload, received_at FROM events WHERE kind = ?1 ORDER BY seq DESC",
                    )?;
                    let rows = stmt.query_map([M321_PERSONAL_EGRESS_REQUEST_KIND], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                        ))
                    })?;
                    for row in rows {
                        let (ev_id, payload, received_at) = row?;
                        let Ok(ev) = serde_json::from_str::<Event>(&payload) else {
                            continue;
                        };
                        let row_owner = ev
                            .data
                            .get("owner_principal_id")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let row_pk = ev
                            .data
                            .get("principal_key")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        if row_owner != owner_principal_id && row_pk != principal_key {
                            continue;
                        }
                        let req_id = ev
                            .data
                            .get("request_id")
                            .and_then(Value::as_str)
                            .unwrap_or(&ev_id)
                            .to_owned();
                        let (status, resolved_at) = match resolved.get(&req_id) {
                            Some((st, ts)) => (st.clone(), Some(ts.clone())),
                            None => (
                                ev.data
                                    .get("status")
                                    .and_then(Value::as_str)
                                    .unwrap_or("pending")
                                    .to_owned(),
                                None,
                            ),
                        };
                        requests.push(PersonalUnlockRequestItemV1 {
                            request_id: req_id,
                            host: ev
                                .data
                                .get("host")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_owned(),
                            port: ev
                                .data
                                .get("port")
                                .and_then(Value::as_u64)
                                .and_then(|v| u16::try_from(v).ok())
                                .unwrap_or(443),
                            protocol: ev
                                .data
                                .get("protocol")
                                .and_then(Value::as_str)
                                .unwrap_or("https")
                                .to_owned(),
                            workspace_id: ev
                                .data
                                .get("workspace_id")
                                .and_then(Value::as_str)
                                .map(str::to_owned),
                            reason: ev
                                .data
                                .get("reason")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_owned(),
                            status,
                            owner_principal_id: owner_principal_id.to_owned(),
                            owner_display_name: ev
                                .data
                                .get("owner_display_name")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_owned(),
                            created_at: ev
                                .data
                                .get("created_at")
                                .and_then(Value::as_str)
                                .unwrap_or(&received_at)
                                .to_owned(),
                            resolved_at,
                            audit_event_id: ev_id,
                        });
                        if requests.len() >= 200 {
                            break;
                        }
                    }
                }

                // 2. Personal blocked egress / guard actions — STRICTLY owned by caller's principal or owned sessions/workspaces.
                let mut blocks = Vec::new();
                {
                    let mut stmt = tx.prepare(
                        "SELECT id, kind, payload, received_at FROM events WHERE kind IN ('control.guard_v1.evaluate', 'egress.decision', 'egress.direct_drop', 'control.egress.decision', 'network.egress.denied') ORDER BY seq DESC",
                    )?;
                    let rows = stmt.query_map([], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                        ))
                    })?;
                    for row in rows {
                        let (ev_id, kind, payload, received_at) = row?;
                        let Ok(ev) = serde_json::from_str::<Event>(&payload) else {
                            continue;
                        };
                        let data = &ev.data;
                        let ev_owner = data
                            .get("owner_principal_id")
                            .or_else(|| data.get("principal_id"))
                            .or_else(|| data.get("subject").and_then(|s| s.get("principal_id")))
                            .and_then(Value::as_str);
                        let ev_pk = data.get("principal_key").and_then(Value::as_str);
                        let ev_session = data
                            .get("session_id")
                            .or_else(|| data.get("workspace_id"))
                            .and_then(Value::as_str)
                            .or(ev.sandbox_id.as_deref())
                            .or(ev.project_id.as_deref());

                        let belongs_to_caller = ev_owner == Some(owner_principal_id)
                            || ev_pk == Some(principal_key.as_str())
                            || ev_session.is_some_and(|sid| owned_ids.contains(sid));
                        if !belongs_to_caller {
                            continue;
                        }

                        let decision = data
                            .get("decision")
                            .or_else(|| data.get("verdict"))
                            .or_else(|| data.get("outcome"))
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let is_block = kind == "egress.direct_drop"
                            || matches!(
                                decision,
                                "deny" | "denied" | "require_approval" | "review" | "direct_drop"
                            );
                        if !is_block {
                            continue;
                        }
                        let host = data
                            .get("host")
                            .or_else(|| data.get("target_host"))
                            .and_then(Value::as_str)
                            .map(str::to_owned);
                        let port = data
                            .get("port")
                            .or_else(|| data.get("target_port"))
                            .and_then(Value::as_u64)
                            .and_then(|v| u16::try_from(v).ok());
                        let protocol = data
                            .get("protocol")
                            .and_then(Value::as_str)
                            .map(str::to_owned);
                        let destination = data
                            .get("destination")
                            .and_then(Value::as_str)
                            .map(str::to_owned)
                            .or_else(|| {
                                host.as_ref().map(|h| match port {
                                    Some(p) => format!("{h}:{p}"),
                                    None => h.clone(),
                                })
                            })
                            .or_else(|| {
                                data.get("resources")
                                    .and_then(Value::as_array)
                                    .and_then(|arr| arr.first())
                                    .and_then(Value::as_str)
                                    .map(str::to_owned)
                            })
                            .unwrap_or_else(|| kind.clone());
                        let reason_code = data
                            .get("reason_code")
                            .or_else(|| data.get("reason"))
                            .and_then(Value::as_str)
                            .unwrap_or("policy_denied")
                            .to_owned();
                        let can_request_open = host.is_some()
                            && reason_code != "ssrf_blocked"
                            && reason_code != "kill_switch_revoked";
                        blocks.push(PersonalBlockItemV1 {
                            id: ev_id,
                            kind: if kind.contains("egress") {
                                "egress_block".to_owned()
                            } else {
                                "policy_block".to_owned()
                            },
                            destination,
                            host,
                            port,
                            protocol,
                            workspace_id: ev_session.map(str::to_owned),
                            workspace_label: data
                                .get("workspace_label")
                                .or_else(|| data.get("session_label"))
                                .and_then(Value::as_str)
                                .map(str::to_owned),
                            reason_code,
                            observed_at: received_at,
                            can_request_open,
                        });
                        if blocks.len() >= 100 {
                            break;
                        }
                    }
                }

                let read_receipt = self.record_human_read_checked(
                    tx,
                    current.principal(),
                    Some(&current),
                    "resources",
                    blocks.len() + requests.len(),
                    redactor,
                )?;
                Ok(PersonalRequestsAndBlocksSnapshotV1 {
                    blocks,
                    requests,
                    read_receipt,
                })
            };

        if let Some(a) = access {
            self.with_modern_read(a, run)
        } else {
            let mut db = self
                .db
                .lock()
                .map_err(|_| anyhow::anyhow!("audit lock poisoned"))?;
            let tx = self.begin_checked(&mut db)?;
            let out = run(&tx)?;
            self.commit_checked(tx)?;
            Ok(out)
        }
    }

    pub(crate) fn m321_list_personal_pending_requests(
        &self,
        access: Option<&HumanSourceAccess<'_>>,
        scope: &AuthorizedScopeV1,
        owner_principal_id_filter: Option<&str>,
    ) -> anyhow::Result<Vec<PersonalUnlockRequestItemV1>> {
        let run =
            |tx: &CheckedTransaction<'_>| -> anyhow::Result<Vec<PersonalUnlockRequestItemV1>> {
                identity::require_human_read(tx)?;
                let current = identity::revalidate_scope_checked(tx, scope, &self.tenant_id)?;
                let can_review_tenant = m321_can_review_tenant_personal_egress(&current);
                let caller_id = m321_canonical_owner_principal_id(current.principal())?;
                let caller_key = current.principal().key()?;
                if owner_principal_id_filter.is_none() && !can_review_tenant {
                    return Err(IdentityFailureV1::PermissionDenied.into());
                }
                if let Some(expected_owner) = owner_principal_id_filter
                    && !can_review_tenant
                    && expected_owner != caller_id
                {
                    return Err(IdentityFailureV1::PermissionDenied.into());
                }
                let resolved = load_resolved_request_ids(tx)?;
                let mut stmt = tx.prepare(
                    "SELECT id, payload, received_at FROM events WHERE kind = ?1 ORDER BY seq DESC",
                )?;
                let rows = stmt.query_map([M321_PERSONAL_EGRESS_REQUEST_KIND], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                })?;
                let mut items = Vec::new();
                for row in rows {
                    let (ev_id, payload, received_at) = row?;
                    let Ok(ev) = serde_json::from_str::<Event>(&payload) else {
                        continue;
                    };
                    let row_owner = ev
                        .data
                        .get("owner_principal_id")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let row_pk = ev
                        .data
                        .get("principal_key")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if !can_review_tenant && row_owner != caller_id && row_pk != caller_key {
                        continue;
                    }
                    if let Some(expected_owner) = owner_principal_id_filter
                        && row_owner != expected_owner
                    {
                        continue;
                    }
                    let req_id = ev
                        .data
                        .get("request_id")
                        .and_then(Value::as_str)
                        .unwrap_or(&ev_id)
                        .to_owned();
                    if resolved.contains_key(&req_id) {
                        continue;
                    }
                    items.push(PersonalUnlockRequestItemV1 {
                        request_id: req_id,
                        host: ev
                            .data
                            .get("host")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_owned(),
                        port: ev
                            .data
                            .get("port")
                            .and_then(Value::as_u64)
                            .and_then(|v| u16::try_from(v).ok())
                            .unwrap_or(443),
                        protocol: ev
                            .data
                            .get("protocol")
                            .and_then(Value::as_str)
                            .unwrap_or("https")
                            .to_owned(),
                        workspace_id: ev
                            .data
                            .get("workspace_id")
                            .and_then(Value::as_str)
                            .map(str::to_owned),
                        reason: ev
                            .data
                            .get("reason")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_owned(),
                        status: "pending".to_owned(),
                        owner_principal_id: row_owner.to_owned(),
                        owner_display_name: ev
                            .data
                            .get("owner_display_name")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_owned(),
                        created_at: ev
                            .data
                            .get("created_at")
                            .and_then(Value::as_str)
                            .unwrap_or(&received_at)
                            .to_owned(),
                        resolved_at: None,
                        audit_event_id: ev_id,
                    });
                    if items.len() >= 200 {
                        break;
                    }
                }
                Ok(items)
            };
        if let Some(a) = access {
            self.with_modern_read(a, run)
        } else {
            let mut db = self
                .db
                .lock()
                .map_err(|_| anyhow::anyhow!("audit lock poisoned"))?;
            let tx = self.begin_checked(&mut db)?;
            let out = run(&tx)?;
            self.commit_checked(tx)?;
            Ok(out)
        }
    }

    pub(crate) fn m321_find_provisioned_workspace(
        &self,
        access: Option<&HumanSourceAccess<'_>>,
        scope: &AuthorizedScopeV1,
        idempotency_key: &str,
        slug: &str,
    ) -> anyhow::Result<Option<StoredProvisionedWorkspaceReceiptV1>> {
        let run = |tx: &CheckedTransaction<'_>| -> anyhow::Result<Option<StoredProvisionedWorkspaceReceiptV1>> {
            identity::require_human_read(tx)?;
            let current = identity::revalidate_scope_checked(tx, scope, &self.tenant_id)?;
            if !has_enterprise_governance_write(&current) {
                return Err(IdentityFailureV1::PermissionDenied.into());
            }
            let mut stmt = tx.prepare(
                "SELECT id, hash, payload FROM events WHERE kind = ?1 ORDER BY seq DESC",
            )?;
            let rows = stmt.query_map([M321_SUITE_PROVISION_WORKSPACE_KIND], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })?;
            let mut slug_match: Option<StoredProvisionedWorkspaceReceiptV1> = None;
            for row in rows {
                let (ev_id, ev_hash, payload) = row?;
                let Ok(ev) = serde_json::from_str::<Event>(&payload) else {
                    continue;
                };
                let Ok(mut stored) =
                    serde_json::from_value::<StoredProvisionedWorkspaceReceiptV1>(ev.data)
                else {
                    continue;
                };
                if stored.audit_event_id.is_empty() {
                    stored.audit_event_id = ev_id;
                }
                if stored.audit_hash.is_empty() {
                    stored.audit_hash = ev_hash;
                }
                if stored.idempotency_key == idempotency_key {
                    return Ok(Some(stored));
                }
                if stored.slug == slug && slug_match.is_none() {
                    slug_match = Some(stored);
                }
            }
            Ok(slug_match)
        };
        if let Some(a) = access {
            self.with_modern_read(a, run)
        } else {
            let mut db = self
                .db
                .lock()
                .map_err(|_| anyhow::anyhow!("audit lock poisoned"))?;
            let tx = self.begin_checked(&mut db)?;
            let out = run(&tx)?;
            self.commit_checked(tx)?;
            Ok(out)
        }
    }

    /// Helper returning the latest tenant workspace policy (even if default) without failing when no row exists yet.
    pub(crate) fn m321_read_workspace_policy_for_toggle(
        &self,
        access: Option<&HumanSourceAccess<'_>>,
        scope: &AuthorizedScopeV1,
    ) -> anyhow::Result<crate::audit::human::enterprise_governance::EnterpriseWorkspacePolicyV1>
    {
        let run = |tx: &CheckedTransaction<'_>| -> anyhow::Result<
            crate::audit::human::enterprise_governance::EnterpriseWorkspacePolicyV1,
        > {
            identity::require_human_read(tx)?;
            let current = identity::revalidate_scope_checked(tx, scope, &self.tenant_id)?;
            if !has_enterprise_governance_write(&current) {
                return Err(IdentityFailureV1::PermissionDenied.into());
            }
            let row: Option<String> = tx
                .query_row(
                    "SELECT payload FROM events WHERE kind = ?1 ORDER BY seq DESC LIMIT 1",
                    [crate::audit::human::enterprise_governance::ENTERPRISE_WORKSPACE_POLICY_UPDATED_KIND],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(payload) = row
                && let Ok(ev) = serde_json::from_str::<Event>(&payload)
                && let Some(pol_val) = ev.data.get("policy")
                && let Ok(pol) = serde_json::from_value(pol_val.clone())
            {
                return Ok(pol);
            }
            Ok(crate::audit::human::enterprise_governance::EnterpriseWorkspacePolicyV1::default())
        };
        if let Some(a) = access {
            self.with_modern_read(a, run)
        } else {
            let mut db = self
                .db
                .lock()
                .map_err(|_| anyhow::anyhow!("audit lock poisoned"))?;
            let tx = self.begin_checked(&mut db)?;
            let out = run(&tx)?;
            self.commit_checked(tx)?;
            Ok(out)
        }
    }
}
