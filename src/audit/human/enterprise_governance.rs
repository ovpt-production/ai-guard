//! Audited tenant-scoped persistence for Enterprise Governance (UX-26):
//! - AI providers inventory & write-only vault metadata (`enterprise.provider.upserted`)
//! - Tenant workspace lifecycle, storage MiB & model allowlist policy (`enterprise.workspace_policy.updated`)
//!
//! Security invariants:
//! - ZERO plaintext API key or secret material ever enters SQLite events, JSON, or logs.
//! - Every read revalidates the caller's live `Administration` scope inside a checked
//!   transaction and records a durable `control.identity.access` read receipt.
//! - Every mutation revalidates `Administration` + org-admin write capability inside a
//!   checked business transaction and commits hash-chained audit BEFORE any effect.

use super::*;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub(crate) const ENTERPRISE_PROVIDER_UPSERTED_KIND: &str = "enterprise.provider.upserted";
pub(crate) const ENTERPRISE_WORKSPACE_POLICY_UPDATED_KIND: &str =
    "enterprise.workspace_policy.updated";

pub(crate) const DEFAULT_WORKSPACE_LIFECYCLE_MODE: &str = "persistent";
pub(crate) const DEFAULT_WORKSPACE_STORAGE_MIB: u32 = 512;
pub(crate) const MIN_POLICY_STORAGE_MIB: u32 = 256;
pub(crate) const MAX_POLICY_STORAGE_MIB: u32 = 512;
pub(crate) const DEFAULT_WORKSPACE_IDLE_SLEEP_SECS: u32 = 3600;
pub(crate) const MIN_POLICY_IDLE_SLEEP_SECS: u32 = 900;
pub(crate) const MAX_POLICY_IDLE_SLEEP_SECS: u32 = 14_400;
pub(crate) const DEFAULT_ENTERPRISE_MODEL_ID: &str = "astra-6.3";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct EnterpriseProviderRecordV1 {
    pub id: String,
    pub display_name: String,
    pub provider_kind: String,
    pub endpoint: String,
    pub placement_class: String,
    pub enabled: bool,
    pub source: String,
    pub secret_status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_fingerprint: Option<String>,
    pub health: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_by: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct EnterpriseWorkspacePolicyV1 {
    pub instance_lifecycle_mode: String,
    pub default_storage_mib: u32,
    pub default_idle_sleep_secs: u32,
    pub allowed_model_ids: Vec<String>,
    pub default_model_id: String,
    pub aifm_skills_auto_sync: bool,
}

impl Default for EnterpriseWorkspacePolicyV1 {
    fn default() -> Self {
        Self {
            instance_lifecycle_mode: DEFAULT_WORKSPACE_LIFECYCLE_MODE.to_owned(),
            default_storage_mib: DEFAULT_WORKSPACE_STORAGE_MIB,
            default_idle_sleep_secs: DEFAULT_WORKSPACE_IDLE_SLEEP_SECS,
            allowed_model_ids: vec!["*".to_owned()],
            default_model_id: DEFAULT_ENTERPRISE_MODEL_ID.to_owned(),
            aifm_skills_auto_sync: true,
        }
    }
}

impl EnterpriseWorkspacePolicyV1 {
    pub(crate) fn allows_model(&self, model_id: &str) -> bool {
        self.allowed_model_ids
            .iter()
            .any(|allowed| allowed == "*" || allowed.eq_ignore_ascii_case(model_id))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredWorkspacePolicyEventDataV1 {
    policy: EnterpriseWorkspacePolicyV1,
    updated_at: String,
    updated_by: String,
}

#[derive(Debug, Clone)]
pub(crate) struct EnterpriseProvidersSnapshotV1 {
    pub tenant_id: String,
    pub can_manage: bool,
    pub items: Vec<EnterpriseProviderRecordV1>,
    pub read_receipt: HumanReadReceiptV1,
}

#[derive(Debug, Clone)]
pub(crate) struct EnterpriseWorkspacePolicySnapshotV1 {
    pub tenant_id: String,
    pub can_manage: bool,
    pub policy: EnterpriseWorkspacePolicyV1,
    pub updated_at: String,
    pub updated_by: Option<String>,
    pub read_receipt: HumanReadReceiptV1,
}

#[derive(Debug, Clone)]
pub(crate) struct StoredEnterpriseProviderWriteV1 {
    pub provider: EnterpriseProviderRecordV1,
    pub audit_event_id: String,
    pub audit_hash: String,
}

#[derive(Debug, Clone)]
pub(crate) struct StoredEnterpriseWorkspacePolicyWriteV1 {
    pub tenant_id: String,
    pub policy: EnterpriseWorkspacePolicyV1,
    pub updated_at: String,
    pub updated_by: String,
    pub audit_event_id: String,
    pub audit_hash: String,
}

pub(crate) fn has_enterprise_governance_write(scope: &AuthorizedScopeV1) -> bool {
    scope.mode() == ContextModeV1::Administration
        && (scope.has_capability(HumanCapabilityV1::ManageMemberships)
            || scope.has_capability(HumanCapabilityV1::ManageGrants))
}

fn prepare_enterprise_event(redactor: &Redactor, event: Event) -> anyhow::Result<(Event, String)> {
    let original = serde_json::to_value(&event)?;
    let (event, payload) = event_codec::prepare_event(redactor, event)?;
    anyhow::ensure!(
        serde_json::to_value(&event)? == original,
        "enterprise governance audit event requires redaction"
    );
    Ok((event, payload))
}

fn load_providers_map(
    tx: &Connection,
) -> anyhow::Result<BTreeMap<String, EnterpriseProviderRecordV1>> {
    let mut stmt = tx.prepare("SELECT payload FROM events WHERE kind = ?1 ORDER BY seq ASC")?;
    let rows = stmt.query_map([ENTERPRISE_PROVIDER_UPSERTED_KIND], |row| {
        row.get::<_, String>(0)
    })?;
    let mut map = BTreeMap::new();
    for row in rows {
        let payload = row?;
        let event: Event = serde_json::from_str(&payload)?;
        if let Ok(record) = serde_json::from_value::<EnterpriseProviderRecordV1>(event.data) {
            map.insert(record.id.clone(), record);
        }
    }
    Ok(map)
}

fn load_latest_workspace_policy(
    tx: &Connection,
) -> anyhow::Result<Option<(EnterpriseWorkspacePolicyV1, String, Option<String>)>> {
    let row: Option<String> = tx
        .query_row(
            "SELECT payload FROM events WHERE kind = ?1 ORDER BY seq DESC LIMIT 1",
            [ENTERPRISE_WORKSPACE_POLICY_UPDATED_KIND],
            |r| r.get(0),
        )
        .optional()?;
    let Some(payload) = row else {
        return Ok(None);
    };
    let event: Event = serde_json::from_str(&payload)?;
    let data: StoredWorkspacePolicyEventDataV1 = serde_json::from_value(event.data)?;
    Ok(Some((data.policy, data.updated_at, Some(data.updated_by))))
}

impl Store {
    pub(crate) fn modern_enterprise_providers_snapshot(
        &self,
        access: &HumanSourceAccess<'_>,
        scope: &AuthorizedScopeV1,
        redactor: &Redactor,
    ) -> anyhow::Result<EnterpriseProvidersSnapshotV1> {
        self.with_modern_read(access, |tx| {
            identity::require_human_read(tx)?;
            let current = identity::revalidate_scope_checked(tx, scope, &self.tenant_id)?;
            if current.mode() != ContextModeV1::Administration {
                return Err(IdentityFailureV1::PermissionDenied.into());
            }
            let items: Vec<EnterpriseProviderRecordV1> =
                load_providers_map(tx)?.into_values().collect();
            let read_receipt = self.record_human_read_checked(
                tx,
                current.principal(),
                Some(&current),
                "resources",
                items.len(),
                redactor,
            )?;
            Ok(EnterpriseProvidersSnapshotV1 {
                tenant_id: self.tenant_id.clone(),
                can_manage: has_enterprise_governance_write(&current),
                items,
                read_receipt,
            })
        })
    }

    pub(crate) fn modern_enterprise_workspace_policy_snapshot(
        &self,
        access: &HumanSourceAccess<'_>,
        scope: &AuthorizedScopeV1,
        redactor: &Redactor,
    ) -> anyhow::Result<EnterpriseWorkspacePolicySnapshotV1> {
        self.with_modern_read(access, |tx| {
            identity::require_human_read(tx)?;
            let current = identity::revalidate_scope_checked(tx, scope, &self.tenant_id)?;
            if current.mode() != ContextModeV1::Administration {
                return Err(IdentityFailureV1::PermissionDenied.into());
            }
            let (policy, updated_at, updated_by) = match load_latest_workspace_policy(tx)? {
                Some(loaded) => loaded,
                None => (
                    EnterpriseWorkspacePolicyV1::default(),
                    Utc::now().to_rfc3339(),
                    None,
                ),
            };
            let read_receipt = self.record_human_read_checked(
                tx,
                current.principal(),
                Some(&current),
                "resources",
                1,
                redactor,
            )?;
            Ok(EnterpriseWorkspacePolicySnapshotV1 {
                tenant_id: self.tenant_id.clone(),
                can_manage: has_enterprise_governance_write(&current),
                policy,
                updated_at,
                updated_by,
                read_receipt,
            })
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn enterprise_upsert_provider(
        &self,
        access: Option<&HumanSourceAccess<'_>>,
        scope: &AuthorizedScopeV1,
        record: EnterpriseProviderRecordV1,
        must_not_exist: bool,
        must_exist: bool,
        extra_redactor: &Redactor,
        before_commit: impl FnOnce() -> anyhow::Result<()>,
    ) -> anyhow::Result<StoredEnterpriseProviderWriteV1> {
        let mut db = self
            .db
            .lock()
            .map_err(|_| anyhow::anyhow!("audit lock poisoned"))?;
        let tx = match access {
            Some(a) => self.begin_checked_scoped(&mut db, a, StoreOperationClass::Business)?,
            None => self.begin_checked(&mut db)?,
        };
        let current = identity::revalidate_scope_checked(&tx, scope, &self.tenant_id)?;
        if !has_enterprise_governance_write(&current) {
            tx.rollback()?;
            return Err(IdentityFailureV1::PermissionDenied.into());
        }
        let existing_map = load_providers_map(&tx)?;
        let exists = existing_map.contains_key(&record.id);
        if must_not_exist && exists {
            tx.rollback()?;
            return Err(IdentityFailureV1::Conflict.into());
        }
        if must_exist && !exists {
            tx.rollback()?;
            return Err(IdentityFailureV1::NotFound.into());
        }
        let mut event = Event::new(ENTERPRISE_PROVIDER_UPSERTED_KIND);
        event.source = "ai-guard-gateway".into();
        event.provenance = "observed".into();
        event.coverage = "native".into();
        event.data = serde_json::to_value(&record)?;
        let audit_event_id = event.id.to_string();
        let combined_redactor = self.redactor.union(extra_redactor);
        let (event, payload) = prepare_enterprise_event(&combined_redactor, event)?;
        let stored = self.append_in_transaction(&tx, event, payload)?;
        self.commit_checked_guarded(tx, |_| before_commit())?;
        Ok(StoredEnterpriseProviderWriteV1 {
            provider: record,
            audit_event_id,
            audit_hash: stored.hash,
        })
    }

    pub(crate) fn enterprise_update_workspace_policy(
        &self,
        access: Option<&HumanSourceAccess<'_>>,
        scope: &AuthorizedScopeV1,
        policy: EnterpriseWorkspacePolicyV1,
        actor_display_name: &str,
        extra_redactor: &Redactor,
        before_commit: impl FnOnce() -> anyhow::Result<()>,
    ) -> anyhow::Result<StoredEnterpriseWorkspacePolicyWriteV1> {
        let mut db = self
            .db
            .lock()
            .map_err(|_| anyhow::anyhow!("audit lock poisoned"))?;
        let tx = match access {
            Some(a) => self.begin_checked_scoped(&mut db, a, StoreOperationClass::Business)?,
            None => self.begin_checked(&mut db)?,
        };
        let current = identity::revalidate_scope_checked(&tx, scope, &self.tenant_id)?;
        if !has_enterprise_governance_write(&current) {
            tx.rollback()?;
            return Err(IdentityFailureV1::PermissionDenied.into());
        }
        let updated_at = Utc::now().to_rfc3339();
        let data = StoredWorkspacePolicyEventDataV1 {
            policy: policy.clone(),
            updated_at: updated_at.clone(),
            updated_by: actor_display_name.to_owned(),
        };
        let mut event = Event::new(ENTERPRISE_WORKSPACE_POLICY_UPDATED_KIND);
        event.source = "ai-guard-gateway".into();
        event.provenance = "observed".into();
        event.coverage = "native".into();
        event.data = serde_json::to_value(&data)?;
        let audit_event_id = event.id.to_string();
        let combined_redactor = self.redactor.union(extra_redactor);
        let (event, payload) = prepare_enterprise_event(&combined_redactor, event)?;
        let stored = self.append_in_transaction(&tx, event, payload)?;
        self.commit_checked_guarded(tx, |_| before_commit())?;
        Ok(StoredEnterpriseWorkspacePolicyWriteV1 {
            tenant_id: self.tenant_id.clone(),
            policy,
            updated_at,
            updated_by: actor_display_name.to_owned(),
            audit_event_id,
            audit_hash: stored.hash,
        })
    }
}

#[cfg(test)]
mod enterprise_governance_write_auth_tests {
    use super::*;
    use crate::identity::{MembershipV1, PrincipalRefV1, authorize_context};
    use std::collections::BTreeSet;

    fn administration_scope(capabilities: &[HumanCapabilityV1]) -> AuthorizedScopeV1 {
        let principal = PrincipalRefV1::HumanLocal {
            installation_id: "909d9572-f1a2-4a53-ad8b-a741030a2b18".into(),
            account_id: "290a1a3b-8538-49ef-a830-25df6fa19030".into(),
        };
        let membership = MembershipV1 {
            version: 1,
            membership_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa".into(),
            principal: principal.clone(),
            tenant_id: "tenant-gov".into(),
            organization_scope: "org-gov".into(),
            revision: 1,
            active: true,
            capabilities: capabilities.iter().copied().collect::<BTreeSet<_>>(),
        };
        authorize_context(&principal, &membership, ContextModeV1::Administration, 1)
            .expect("administration context")
    }

    #[test]
    fn delegated_approve_egress_or_settle_execution_do_not_confer_governance_write() {
        assert!(
            !has_enterprise_governance_write(&administration_scope(&[
                HumanCapabilityV1::ApproveEgress
            ])),
            "ApproveEgress must stay limited to egress grant routes"
        );
        assert!(
            !has_enterprise_governance_write(&administration_scope(&[
                HumanCapabilityV1::SettleExecution
            ])),
            "SettleExecution must stay limited to execution settlement"
        );
        assert!(has_enterprise_governance_write(&administration_scope(&[
            HumanCapabilityV1::ManageMemberships
        ])));
        assert!(has_enterprise_governance_write(&administration_scope(&[
            HumanCapabilityV1::ManageGrants
        ])));
    }
}
