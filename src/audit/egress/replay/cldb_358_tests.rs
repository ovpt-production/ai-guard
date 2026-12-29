use super::*;
use crate::{
    audit::{BINDING_SCHEMA, EVENTS_SCHEMA, control, event_codec, review_authority},
    egress::{Authority, EgressPolicyV1, EgressTransport, PolicyLimits},
    human_authority::HumanSourceKindV1,
    identity::{
        HumanAccountV1, HumanCapabilityV1, IdentityChangeV1, IdentityMutationV1,
        LegacyControlRoleV1, MembershipV1, PrincipalRefV1, ResourceGrantV1, ResourceKindV1,
        ResourceRefV1,
    },
};
use rusqlite::{
    Connection, params,
    trace::{TraceEvent, TraceEventCodes},
};
use serde_json::json;
use std::{
    collections::BTreeSet,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};
use uuid::Uuid;

const TENANT: &str = "tenant-cldb-358";
const ORG: &str = "org-cldb-358";
const T_BASE_STR: &str = "2026-12-01T12:00:00Z";
const T_BASE_MS: u64 = 1_796_126_400_000;
const T_EXP_MS: u64 = 1_796_212_800_000;

struct InMemEgressDb {
    db: Connection,
    seq: i64,
    prev_hash: String,
    auth_rev: u64,
    source_id: Uuid,
    operator: PrincipalRefV1,
    membership_id: String,
    tenant_ceiling: Option<Ceiling>,
}

impl InMemEgressDb {
    fn new() -> anyhow::Result<Self> {
        let db = Connection::open_in_memory()?;
        db.execute_batch("PRAGMA foreign_keys=ON;")?;
        db.pragma_update(None, "user_version", 15_i64)?;
        db.execute_batch(EVENTS_SCHEMA)?;
        db.execute_batch(BINDING_SCHEMA)?;
        db.execute_batch(control::SCHEMA[0].2)?;
        for (_, _, sql) in review_authority::SCHEMA
            .iter()
            .chain(crate::audit::egress::SCHEMA.iter())
        {
            db.execute_batch(sql)?;
        }
        db.execute(
            "INSERT INTO tenant_binding(singleton,tenant_id,schema_version) VALUES(1,?1,1)",
            [TENANT],
        )?;

        let namespace = Uuid::from_u128(0x3580_0001);
        let install_id = Uuid::from_u128(0x3580_0002);
        let source_id = Uuid::from_u128(0x3580_0003);
        let operator = PrincipalRefV1::HumanLocal {
            installation_id: install_id.to_string(),
            account_id: Uuid::from_u128(0x3580_0004).to_string(),
        };
        let membership_id = Uuid::from_u128(0x3580_0005).to_string();

        let mut h = Self {
            db,
            seq: 0,
            prev_hash: "0".repeat(64),
            auth_rev: 0,
            source_id,
            operator,
            membership_id,
            tenant_ceiling: None,
        };

        // 1. Control genesis (legacy migrated style, fresh_tenant: None)
        let mut ctrl_ev = Event::new("control.schema.genesis");
        ctrl_ev.timestamp = T_BASE_STR.into();
        ctrl_ev.data = json!({
            "version": 2,
            "namespace_uuid": namespace.to_string(),
            "previous_seq": 0,
            "previous_hash": "0".repeat(64),
        });
        let ctrl_stored = h.append_event(ctrl_ev)?;
        h.db.execute(
            "INSERT INTO control_meta(singleton,namespace_uuid,genesis_seq,genesis_hash) VALUES(1,?1,?2,?3)",
            params![namespace.to_string(), ctrl_stored.seq, ctrl_stored.hash],
        )?;

        // 2. Review authority source anchor
        let anchor = review_authority::SourceAnchorV1 {
            version: 1,
            protocol: review_authority::SOURCE_PROTOCOL.into(),
            from_format: Some(13),
            format: 14,
            migration_id: Some(Uuid::from_u128(0x3580_0010)),
            first_receipt: None,
            installation_id: install_id,
            source_id,
            kind: HumanSourceKindV1::TenantStore,
            tenant_id: TENANT.into(),
            durable_namespace_id: namespace,
            previous_seq: ctrl_stored.seq,
            previous_hash: ctrl_stored.hash.clone(),
        };
        let anchor_record = review_authority::AuthorityRecordV1::SourceAnchor(anchor.clone());
        let mut anchor_ev = Event::new(review_authority::ANCHOR_KIND);
        anchor_ev.id = anchor.event_id()?.to_string();
        anchor_ev.timestamp = T_BASE_STR.into();
        anchor_ev.coverage = "native".into();
        anchor_ev.data = serde_json::to_value(&anchor_record)?;
        let anchor_stored = h.append_event(anchor_ev)?;
        let anchor_receipt = review_authority::AuthorityReceiptV1 {
            seq: anchor_stored.seq,
            hash: anchor_stored.hash.clone(),
        };
        let snapshot_json = format!(
            "{{\"anchor\":{},\"anchor_receipt\":{},\"incarnation\":null}}",
            serde_json::to_string(&anchor)?,
            serde_json::to_string(&anchor_receipt)?
        );
        let snapshot: review_authority::AuthoritySnapshot = serde_json::from_str(&snapshot_json)?;
        let snapshot_json = serde_json::to_string(&snapshot)?;
        let snapshot_hash =
            crate::control::content_hash("ai-guard:review-authority-projection:v1", &snapshot)?;
        h.db.execute(
            "INSERT INTO review_authority_meta(singleton,source_id,anchor_seq,anchor_hash,incarnation_seq,incarnation_hash,incarnation_revision,snapshot_json,snapshot_hash) VALUES(1,?1,?2,?3,NULL,NULL,0,?4,?5)",
            params![
                source_id.to_string(),
                anchor_receipt.seq,
                anchor_receipt.hash,
                snapshot_json,
                snapshot_hash
            ],
        )?;

        // 3. Egress policy genesis
        let limits = EgressStoreLimitsV1::default();
        let egress_gen = Genesis {
            version: 1,
            from_format: Some(14),
            format: 15,
            migration_id: Some(Uuid::from_u128(0x3580_0011)),
            first_receipt: None,
            tenant_id: TENANT.into(),
            source_id,
            namespace,
            source_anchor: anchor_receipt,
            previous_seq: anchor_stored.seq,
            previous_hash: anchor_stored.hash.clone(),
            limits: limits.clone(),
        };
        let mut eg_ev = Event::new(GENESIS_KIND);
        eg_ev.id = egress_gen.event_id()?.to_string();
        eg_ev.timestamp = T_BASE_STR.into();
        eg_ev.coverage = "native".into();
        eg_ev.data = serde_json::to_value(&egress_gen)?;
        let eg_stored = h.append_event(eg_ev)?;
        h.db.execute(
            "INSERT INTO egress_policy_meta(singleton,version,genesis_seq,genesis_hash,limits_json) VALUES(1,1,?1,?2,?3)",
            params![eg_stored.seq, eg_stored.hash, serde_json::to_string(&limits)?],
        )?;

        // 4. Operator account + active ApproveEgress membership (rev 1)
        let acct = HumanAccountV1 {
            version: 1,
            principal: h.operator.clone(),
            display_name: "Operateur Egress".into(),
            revision: 1,
            active: true,
        };
        h.append_identity(IdentityChangeV1::Account {
            expected_revision: 0,
            account: acct,
        })?;
        h.append_membership(1, true, true)?;
        Ok(h)
    }

    fn append_event(&mut self, event: Event) -> anyhow::Result<StoredEvent> {
        let seq = self.seq + 1;
        let payload = serde_json::to_string(&event)?;
        let received_at = T_BASE_STR.to_owned();
        let hash = event_codec::digest(seq, &received_at, &self.prev_hash, &payload);
        self.db.execute(
            "INSERT INTO events(seq,id,received_at,prev_hash,hash,payload,kind) VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![seq, event.id, received_at, self.prev_hash, hash, payload, event.kind],
        )?;
        let stored = StoredEvent {
            seq,
            received_at,
            prev_hash: self.prev_hash.clone(),
            hash: hash.clone(),
            event,
        };
        self.seq = seq;
        self.prev_hash = hash;
        Ok(stored)
    }

    fn append_identity(&mut self, change: IdentityChangeV1) -> anyhow::Result<StoredEvent> {
        self.auth_rev += 1;
        let op_id = Uuid::new_v4().to_string();
        let mutation = IdentityMutationV1 {
            version: 1,
            operation_id: op_id.clone(),
            actor: PrincipalRefV1::LegacyControl {
                role: LegacyControlRoleV1::Runner,
                credential_id: "seed".into(),
            },
            change,
        };
        let record = identity::projection::Record {
            version: 1,
            authorization_revision: self.auth_rev,
            input_hash: mutation.input_hash()?,
            mutation,
        };
        let mut ev = Event::new("control.identity.mutation");
        ev.id = op_id;
        ev.timestamp = T_BASE_STR.into();
        ev.data = serde_json::to_value(&record)?;
        self.append_event(ev)
    }

    fn append_membership(
        &mut self,
        revision: u64,
        active: bool,
        approve_egress: bool,
    ) -> anyhow::Result<()> {
        let mut capabilities = BTreeSet::from([HumanCapabilityV1::ReadMetadata]);
        if approve_egress {
            capabilities.insert(HumanCapabilityV1::ApproveEgress);
        }
        let membership = MembershipV1 {
            version: 1,
            membership_id: self.membership_id.clone(),
            principal: self.operator.clone(),
            tenant_id: TENANT.into(),
            organization_scope: ORG.into(),
            revision,
            active,
            capabilities,
        };
        self.append_identity(IdentityChangeV1::Membership {
            expected_revision: revision - 1,
            membership,
        })?;
        Ok(())
    }

    fn append_session_grant(
        &mut self,
        session_id: &str,
        revision: u64,
        active: bool,
    ) -> anyhow::Result<()> {
        let grant = ResourceGrantV1 {
            version: 1,
            tenant_id: TENANT.into(),
            organization_scope: ORG.into(),
            resource: ResourceRefV1 {
                kind: ResourceKindV1::Session,
                resource_id: session_id.into(),
            },
            owner: self.operator.clone(),
            revision,
            active,
            shares: Vec::new(),
        };
        self.append_identity(IdentityChangeV1::ResourceGrant {
            expected_revision: revision - 1,
            grant,
        })?;
        Ok(())
    }

    fn actor(&self, membership_revision: u64) -> OperatorActor {
        OperatorActor {
            kind: OperatorActorKind::NominativeOperator,
            source_id: self.source_id,
            principal: self.operator.clone(),
            membership_id: self.membership_id.clone(),
            membership_revision,
            organization_scope: ORG.into(),
        }
    }

    fn append_replace_policy(
        &mut self,
        selector: EgressPolicySelectorV1,
        membership_revision: u64,
    ) -> anyhow::Result<()> {
        let dest = Authority::new("api.example.test", 443, EgressTransport::ConnectTcpOpaque)
            .map_err(|e| anyhow::anyhow!("{e:?}"))?;
        let policy = EgressPolicyV1::new(
            1,
            T_BASE_MS - 60_000,
            T_EXP_MS,
            &[dest],
            PolicyLimits::default(),
        )
        .map_err(|e| anyhow::anyhow!("{e:?}"))?;
        let ceiling = match &selector {
            EgressPolicySelectorV1::Tenant => None,
            EgressPolicySelectorV1::Session(_) => self.tenant_ceiling.clone(),
        };
        let req = EgressReplacePolicyV1::new(
            Uuid::new_v4(),
            selector.clone(),
            0,
            0,
            policy.clone(),
            ceiling.clone(),
        )?;
        let change = req.change()?;
        let actor = self.actor(membership_revision);
        let record = MutationRecord {
            version: 1,
            tenant_id: TENANT.into(),
            input_hash: MutationRecord::input_hash(TENANT, &actor, &change)?,
            actor,
            change,
            tenant_ceiling: ceiling,
            after_epoch: 1,
        };
        let mut ev = Event::new(record.change.kind());
        ev.id = record.change.id().to_string();
        ev.timestamp = T_BASE_STR.into();
        ev.coverage = "native".into();
        if let EgressPolicySelectorV1::Session(sid) = &selector {
            ev.session_id = Some(sid.clone());
        }
        ev.data = serde_json::to_value(&record)?;
        let stored = self.append_event(ev)?;

        let Change::Replace {
            policy: wire_policy,
            ..
        } = &record.change
        else {
            unreachable!();
        };
        let (kind, id) = selector.sql();
        self.db.execute(
            "INSERT INTO egress_policy_revisions(scope_kind,scope_id,revision,policy_json,policy_digest,event_seq) VALUES(?1,?2,?3,?4,?5,?6)",
            params![
                kind,
                id,
                1_i64,
                bounded_json(wire_policy, POLICY_BYTES)?,
                wire_policy.digest(),
                stored.seq
            ],
        )?;
        self.db.execute(
            "INSERT INTO egress_policy_heads(scope_kind,scope_id,revision,epoch,state,event_seq) VALUES(?1,?2,1,1,'active',?3)",
            params![kind, id, stored.seq],
        )?;
        let receipt = EgressPolicyReceiptV1::from_event(&stored, &record, wire_policy);
        self.db.execute(
            "INSERT INTO egress_policy_operations(operation_id,action,input_hash,receipt_json,event_seq) VALUES(?1,'replace',?2,?3,?4)",
            params![
                record.change.id().to_string(),
                record.input_hash,
                bounded_json(&receipt, RECEIPT_BYTES)?,
                stored.seq
            ],
        )?;
        self.db.execute(
            "INSERT INTO egress_policy_reservations(scope_kind,scope_id,events,bytes) VALUES(?1,?2,1,?3)",
            params![kind, id, EVENT_BYTES as i64],
        )?;
        if matches!(selector, EgressPolicySelectorV1::Tenant) {
            self.tenant_ceiling = Some(Ceiling::new(1, 1, policy.digest())?);
        }
        Ok(())
    }

    fn append_revoke_policy(
        &mut self,
        selector: EgressPolicySelectorV1,
        membership_revision: u64,
    ) -> anyhow::Result<()> {
        let req = EgressRevokePolicyV1::new(Uuid::new_v4(), selector.clone(), 1, 1)?;
        let change = req.change();
        let actor = self.actor(membership_revision);
        let record = MutationRecord {
            version: 1,
            tenant_id: TENANT.into(),
            input_hash: MutationRecord::input_hash(TENANT, &actor, &change)?,
            actor,
            change,
            tenant_ceiling: None,
            after_epoch: 2,
        };
        let mut ev = Event::new(record.change.kind());
        ev.id = record.change.id().to_string();
        ev.timestamp = T_BASE_STR.into();
        ev.coverage = "native".into();
        if let EgressPolicySelectorV1::Session(sid) = &selector {
            ev.session_id = Some(sid.clone());
        }
        ev.data = serde_json::to_value(&record)?;
        let stored = self.append_event(ev)?;

        let (kind, id) = selector.sql();
        let policy_json: String = self.db.query_row(
            "SELECT policy_json FROM egress_policy_revisions WHERE scope_kind=?1 AND scope_id=?2 AND revision=1",
            params![kind, id],
            |r| r.get(0),
        )?;
        let wire_policy: WirePolicy = serde_json::from_str(&policy_json)?;
        self.db.execute(
            "UPDATE egress_policy_heads SET epoch=2,state='revoke_requested',event_seq=?3 WHERE scope_kind=?1 AND scope_id=?2",
            params![kind, id, stored.seq],
        )?;
        self.db.execute(
            "DELETE FROM egress_policy_reservations WHERE scope_kind=?1 AND scope_id=?2",
            params![kind, id],
        )?;
        let receipt = EgressPolicyReceiptV1::from_event(&stored, &record, &wire_policy);
        self.db.execute(
            "INSERT INTO egress_policy_operations(operation_id,action,input_hash,receipt_json,event_seq) VALUES(?1,'revoke',?2,?3,?4)",
            params![
                record.change.id().to_string(),
                record.input_hash,
                bounded_json(&receipt, RECEIPT_BYTES)?,
                stored.seq
            ],
        )?;
        Ok(())
    }
}

fn measure_identity_scans(sessions: usize) -> anyhow::Result<usize> {
    let mut h = InMemEgressDb::new()?;
    h.append_replace_policy(EgressPolicySelectorV1::Tenant, 1)?;
    let mut last_session = String::new();
    for i in 0..sessions {
        let sid = Uuid::from_u128(0x3581_0000 + i as u128).to_string();
        h.append_session_grant(&sid, 1, true)?;
        h.append_replace_policy(EgressPolicySelectorV1::Session(sid.clone()), 1)?;
        last_session = sid;
    }

    let scans = Arc::new(AtomicUsize::new(0));
    let counter = scans.clone();
    h.db.trace_v2(
        TraceEventCodes::SQLITE_TRACE_STMT,
        Some(move |event: TraceEvent<'_>| {
            if let TraceEvent::Stmt(_, sql) = event
                && sql.contains("control.identity.mutation")
            {
                counter.fetch_add(1, Ordering::SeqCst);
            }
        }),
    )?;

    let now = chrono::DateTime::parse_from_rfc3339(T_BASE_STR)?.with_timezone(&chrono::Utc);
    let eval = evaluate_current_egress_policy(&h.db, &last_session, now)?;
    assert!(matches!(eval, EgressPolicyEvalStateV1::Active(_)));
    Ok(scans.load(Ordering::SeqCst))
}

#[test]
fn cldb_358_egress_replay_scans_identity_history_linearly_and_enforces_historical_rights()
-> anyhow::Result<()> {
    // 1. O(N^2) regression check: identity history must be read once linearly, never re-queried per policy.
    let scans_20 = measure_identity_scans(20)?;
    let scans_60 = measure_identity_scans(60)?;
    assert!(
        scans_20 <= 2 && scans_60 <= 2,
        "CLDB-358: egress::replay re-reads control.identity.mutation per policy (20 sessions => {scans_20} scans, 60 sessions => {scans_60} scans)"
    );

    // 2. Historical right revoked later does not invalidate an earlier policy,
    //    while a policy authored after revocation is rejected.
    let mut h = InMemEgressDb::new()?;
    h.append_replace_policy(EgressPolicySelectorV1::Tenant, 1)?;
    let s1 = Uuid::from_u128(0x3582_0001).to_string();
    h.append_session_grant(&s1, 1, true)?;
    h.append_replace_policy(EgressPolicySelectorV1::Session(s1.clone()), 1)?;
    h.append_membership(2, true, false)?;
    replay(&h.db).expect("revoking ApproveEgress later must not invalidate earlier policy");
    let s2 = Uuid::from_u128(0x3582_0002).to_string();
    h.append_session_grant(&s2, 1, true)?;
    h.append_replace_policy(EgressPolicySelectorV1::Session(s2), 2)?;
    assert!(
        replay(&h.db).is_err(),
        "policy authored without ApproveEgress must be rejected"
    );

    // 3. Inactive session grant rejects Replace, but still allows Revoke.
    let mut h2 = InMemEgressDb::new()?;
    h2.append_replace_policy(EgressPolicySelectorV1::Tenant, 1)?;
    let s3 = Uuid::from_u128(0x3582_0003).to_string();
    h2.append_session_grant(&s3, 1, true)?;
    h2.append_replace_policy(EgressPolicySelectorV1::Session(s3.clone()), 1)?;
    h2.append_session_grant(&s3, 2, false)?;
    h2.append_revoke_policy(EgressPolicySelectorV1::Session(s3.clone()), 1)?;
    replay(&h2.db).expect("revoke after session deactivation must still succeed");

    let mut h3 = InMemEgressDb::new()?;
    h3.append_replace_policy(EgressPolicySelectorV1::Tenant, 1)?;
    let s4 = Uuid::from_u128(0x3582_0004).to_string();
    h3.append_session_grant(&s4, 1, false)?;
    h3.append_replace_policy(EgressPolicySelectorV1::Session(s4), 1)?;
    assert!(
        replay(&h3.db).is_err(),
        "replace on inactive session grant must be rejected"
    );

    // 4. Cross-organization session grant must be rejected with Permission.
    let mut h4 = InMemEgressDb::new()?;
    h4.append_replace_policy(EgressPolicySelectorV1::Tenant, 1)?;
    let s5 = Uuid::from_u128(0x3582_0005).to_string();
    let foreign_org_grant = ResourceGrantV1 {
        version: 1,
        tenant_id: TENANT.into(),
        organization_scope: "org-other".into(),
        resource: ResourceRefV1 {
            kind: ResourceKindV1::Session,
            resource_id: s5.clone(),
        },
        owner: h4.operator.clone(),
        revision: 1,
        active: true,
        shares: Vec::new(),
    };
    h4.append_identity(IdentityChangeV1::ResourceGrant {
        expected_revision: 0,
        grant: foreign_org_grant,
    })?;
    h4.append_replace_policy(EgressPolicySelectorV1::Session(s5), 1)?;
    let err_org = replay(&h4.db)
        .err()
        .expect("cross-organization session grant must be rejected");
    assert_eq!(
        err_org.downcast_ref::<EgressStoreFailure>(),
        Some(&EgressStoreFailure::Permission)
    );

    // 5. Account deactivated before policy and reactivated after policy must stay rejected
    //    (cursor peek boundary seq >= before must not leak future reactivation backward).
    let mut h5 = InMemEgressDb::new()?;
    h5.append_replace_policy(EgressPolicySelectorV1::Tenant, 1)?;
    let s6 = Uuid::from_u128(0x3582_0006).to_string();
    h5.append_session_grant(&s6, 1, true)?;
    let deactivated = HumanAccountV1 {
        version: 1,
        principal: h5.operator.clone(),
        display_name: "Operateur Egress".into(),
        revision: 2,
        active: false,
    };
    h5.append_identity(IdentityChangeV1::Account {
        expected_revision: 1,
        account: deactivated,
    })?;
    h5.append_replace_policy(EgressPolicySelectorV1::Session(s6), 1)?;
    let reactivated = HumanAccountV1 {
        version: 1,
        principal: h5.operator.clone(),
        display_name: "Operateur Egress".into(),
        revision: 3,
        active: true,
    };
    h5.append_identity(IdentityChangeV1::Account {
        expected_revision: 2,
        account: reactivated,
    })?;
    assert!(
        replay(&h5.db).is_err(),
        "policy authored while account was inactive must stay rejected after later reactivation"
    );
    Ok(())
}
