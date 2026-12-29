use super::*;
use crate::{
    broker_registry::BrokerV1,
    control::{
        DecisionPhaseV1, DecisionReceiptV1, LaunchSpecV1, NetworkV1, RestartPolicyV1,
        RuntimeKindV1, SecurityPresetV1, WorkerAttemptV1, WorkerStateV1, WorkerV1,
        owned_conversation::{
            ConversationLinkV2, ConversationOpenV2, ConversationProtocolV2,
            ConversationSelectionV2, OwnedConversationRequestV2, PROFILE,
        },
        session_control::{SessionConversationBindingV1, SessionConversationStatusV1},
    },
    identity::{HumanAccountV1, IdentityFailureV1, PrincipalRefV1},
    model::{CommandSpec, Event},
};
use chrono::{Duration, Utc};
use rusqlite::{Connection, params};
use serde_json::json;
use uuid::Uuid;

struct InMemoryConversationDb {
    db: Connection,
    next_seq: i64,
    prev_hash: String,
    principal_key: String,
    membership_id: String,
    org_scope: String,
    broker_id: String,
    incarnation_id: String,
    source_id: String,
    launch_target_id: Uuid,
}

impl InMemoryConversationDb {
    fn new(broker_not_after: &str) -> Self {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "PRAGMA user_version = 15;
             CREATE TABLE events(
                 seq INTEGER PRIMARY KEY,
                 id TEXT UNIQUE NOT NULL,
                 received_at TEXT NOT NULL,
                 prev_hash TEXT NOT NULL,
                 hash TEXT NOT NULL,
                 payload TEXT NOT NULL,
                 kind TEXT NOT NULL,
                 agent_id TEXT,
                 sandbox_id TEXT,
                 project_id TEXT,
                 decision TEXT
             );
             CREATE TABLE audit_time_floors(
                 event_seq INTEGER PRIMARY KEY REFERENCES events(seq),
                 max_received_at TEXT NOT NULL
             );
             CREATE TABLE identity_accounts(
                 principal_key TEXT PRIMARY KEY,
                 payload_json TEXT NOT NULL,
                 event_seq INTEGER NOT NULL REFERENCES events(seq)
             );
             CREATE TABLE workers(
                 worker_id TEXT PRIMARY KEY,
                 admission_operation_id TEXT NOT NULL UNIQUE,
                 request_id TEXT NOT NULL UNIQUE,
                 session_id TEXT NOT NULL UNIQUE,
                 state TEXT NOT NULL,
                 quota_held INTEGER NOT NULL CHECK(quota_held IN (0,1)),
                 cpu_millis INTEGER NOT NULL,
                 memory_bytes INTEGER NOT NULL,
                 revision INTEGER NOT NULL,
                 snapshot_json TEXT NOT NULL,
                 snapshot_hash TEXT NOT NULL,
                 last_event_seq INTEGER NOT NULL REFERENCES events(seq)
             );
             CREATE TABLE session_launches(
                 operation_id TEXT PRIMARY KEY,
                 input_hash TEXT NOT NULL,
                 session_id TEXT NOT NULL,
                 preparation_operation_id TEXT NOT NULL,
                 event_seq INTEGER NOT NULL REFERENCES events(seq),
                 event_hash TEXT NOT NULL,
                 receipt_json TEXT NOT NULL
             );
             CREATE TABLE session_conversations(
                 session_id TEXT PRIMARY KEY,
                 binding_json TEXT NOT NULL,
                 event_seq INTEGER NOT NULL REFERENCES events(seq),
                 event_hash TEXT NOT NULL
             );
             CREATE TABLE session_messages(
                 operation_id TEXT PRIMARY KEY,
                 session_id TEXT NOT NULL,
                 input_hash TEXT NOT NULL,
                 content_hash TEXT NOT NULL,
                 principal_key TEXT NOT NULL,
                 membership_id TEXT NOT NULL,
                 organization_scope TEXT NOT NULL,
                 binding_fingerprint TEXT NOT NULL,
                 input_epoch INTEGER NOT NULL,
                 content TEXT NOT NULL,
                 status TEXT NOT NULL CHECK(status IN ('queued','transmitted','acknowledged','unknown')),
                 event_seq INTEGER NOT NULL REFERENCES events(seq),
                 event_hash TEXT NOT NULL,
                 receipt_json TEXT NOT NULL
             );
             CREATE TABLE broker_registry_brokers(
                 broker_id TEXT PRIMARY KEY,
                 grant_revision INTEGER NOT NULL,
                 heartbeat_revision INTEGER NOT NULL,
                 payload_json TEXT NOT NULL,
                 event_seq INTEGER NOT NULL REFERENCES events(seq)
             );
             CREATE TABLE broker_registry_operations(
                 operation_id TEXT PRIMARY KEY,
                 input_hash TEXT NOT NULL,
                 event_seq INTEGER NOT NULL UNIQUE REFERENCES events(seq),
                 broker_id TEXT NOT NULL REFERENCES broker_registry_brokers(broker_id),
                 result_json TEXT NOT NULL
             );",
        )
        .unwrap();
        for (_, _, sql) in indexes::INDEXES {
            db.execute_batch(sql).unwrap();
        }

        let installation_id = Uuid::new_v4().to_string();
        let account_id = Uuid::new_v4().to_string();
        let principal = PrincipalRefV1::HumanLocal {
            installation_id,
            account_id,
        };
        let principal_key = principal.key().unwrap();
        let membership_id = Uuid::new_v4().to_string();
        let broker_id = Uuid::new_v4().to_string();
        let incarnation_id = Uuid::new_v4().to_string();

        let mut fixture = Self {
            db,
            next_seq: 1,
            prev_hash: "0".repeat(64),
            principal_key: principal_key.clone(),
            membership_id,
            org_scope: "org:personal".to_owned(),
            broker_id: broker_id.clone(),
            incarnation_id: incarnation_id.clone(),
            source_id: Uuid::new_v4().to_string(),
            launch_target_id: Uuid::new_v4(),
        };

        let ts = crate::broker_registry::format_time(Utc::now() - Duration::minutes(10));
        // 1. Owned conversation catalog marker.
        fixture.insert_event(
            &Uuid::new_v4().to_string(),
            indexes::KIND,
            None,
            &ts,
            json!({ "version": 2 }),
        );
        // 2. Identity account for rights::withdrawal lookup.
        let (acc_seq, _) = fixture.insert_event(
            &Uuid::new_v4().to_string(),
            "control.identity.seed",
            None,
            &ts,
            json!({}),
        );
        let account = HumanAccountV1 {
            version: 1,
            principal,
            display_name: "Alice".to_owned(),
            revision: 1,
            active: true,
        };
        fixture
            .db
            .execute(
                "INSERT INTO identity_accounts(principal_key, payload_json, event_seq) VALUES(?1,?2,?3)",
                params![&principal_key, serde_json::to_string(&account).unwrap(), acc_seq],
            )
            .unwrap();
        // 3. Broker enrollment for broker_at lookup.
        let (broker_seq, _) = fixture.insert_event(
            &Uuid::new_v4().to_string(),
            "control.broker.enroll",
            None,
            &ts,
            json!({}),
        );
        let broker = BrokerV1 {
            version: 1,
            broker_id: broker_id.clone(),
            grant_revision: 1,
            heartbeat_revision: 1,
            credential_id: Uuid::new_v4().to_string(),
            incarnation_id,
            authorities: Vec::new(),
            lease_seconds: 60,
            not_after: broker_not_after.to_owned(),
            revoked: false,
            granted_at: ts.clone(),
            revoked_at: None,
            last_heartbeat: None,
        };
        let broker_json = serde_json::to_string(&broker).unwrap();
        fixture
            .db
            .execute(
                "INSERT INTO broker_registry_brokers(broker_id, grant_revision, heartbeat_revision, payload_json, event_seq)
                 VALUES(?1, 1, 1, ?2, ?3)",
                params![&broker_id, &broker_json, broker_seq],
            )
            .unwrap();
        fixture
            .db
            .execute(
                "INSERT INTO broker_registry_operations(operation_id, input_hash, event_seq, broker_id, result_json)
                 VALUES(?1, ?2, ?3, ?4, ?5)",
                params![
                    Uuid::new_v4().to_string(),
                    "a".repeat(64),
                    broker_seq,
                    &broker_id,
                    &broker_json,
                ],
            )
            .unwrap();

        fixture
    }

    fn insert_event(
        &mut self,
        id: &str,
        kind: &str,
        session_id: Option<&str>,
        received_at: &str,
        data: serde_json::Value,
    ) -> (i64, String) {
        let seq = self.next_seq;
        self.next_seq += 1;
        let mut ev = Event::new(kind);
        ev.id = id.to_owned();
        ev.timestamp = received_at.to_owned();
        ev.source = "gateway".to_owned();
        ev.provenance = "observed".to_owned();
        ev.coverage = "native".to_owned();
        ev.session_id = session_id.map(str::to_owned);
        ev.data = data;
        let payload = serde_json::to_string(&ev).unwrap();
        let hash = crate::control::content_hash("cldb-177-test-event", &(seq, &payload)).unwrap();
        self.db
            .execute(
                "INSERT INTO events(seq, id, received_at, prev_hash, hash, payload, kind)
                 VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![seq, id, received_at, &self.prev_hash, &hash, &payload, kind],
            )
            .unwrap();
        self.db
            .execute(
                "INSERT INTO audit_time_floors(event_seq, max_received_at) VALUES(?1, ?2)",
                params![seq, received_at],
            )
            .unwrap();
        self.prev_hash = hash.clone();
        (seq, hash)
    }

    fn add_session(
        &mut self,
        expires_at: &str,
        worker_state: WorkerStateV1,
    ) -> (Uuid, Uuid, String) {
        let session_id = Uuid::new_v4();
        let binding_id = Uuid::new_v4();
        let launch_op_id = Uuid::new_v4();
        let attempt_id = Uuid::new_v4();
        let worker_id = Uuid::new_v4().to_string();
        let runtime_instance = format!("ctr-{}", &session_id.simple().to_string()[..12]);
        let ts = crate::broker_registry::format_time(Utc::now() - Duration::minutes(5));

        let (launch_seq, launch_hash) = self.insert_event(
            &Uuid::new_v4().to_string(),
            "control.session.launched",
            Some(&session_id.to_string()),
            &ts,
            json!({
                "principal_key": &self.principal_key,
                "membership_id": &self.membership_id,
                "organization_scope": &self.org_scope,
            }),
        );
        self.db
            .execute(
                "INSERT INTO session_launches(operation_id, input_hash, session_id, preparation_operation_id, event_seq, event_hash, receipt_json)
                 VALUES(?1, ?2, ?3, ?4, ?5, ?6, '{}')",
                params![
                    launch_op_id.to_string(),
                    "b".repeat(64),
                    session_id.to_string(),
                    Uuid::new_v4().to_string(),
                    launch_seq,
                    &launch_hash,
                ],
            )
            .unwrap();

        let worker = WorkerV1 {
            worker_id: worker_id.clone(),
            admission_operation_id: Uuid::new_v4().to_string(),
            request_id: Uuid::new_v4().to_string(),
            receipt: DecisionReceiptV1 {
                version: 1,
                request_id: Uuid::new_v4().to_string(),
                request_hash: "c".repeat(64),
                phase: DecisionPhaseV1::Initial,
                audit_seq: launch_seq,
                audit_hash: launch_hash.clone(),
            },
            launch: LaunchSpecV1 {
                conversation: None,
                version: 1,
                session_id: session_id.to_string(),
                command: CommandSpec {
                    argv: vec!["/bin/true".to_owned()],
                    cwd: "/workspace".to_owned(),
                },
                profile: "default".to_owned(),
                runtime_kind: RuntimeKindV1::Docker,
                authority_id: Uuid::new_v4().to_string(),
                image_ref: "agentsandbox-worker:local".to_owned(),
                image_id: format!("sha256:{}", "d".repeat(64)),
                network: NetworkV1::None,
                cpu_millis: 1000,
                memory_bytes: 256 * 1024 * 1024,
                pids_limit: 64,
                timeout_seconds: 300,
                security_preset: SecurityPresetV1::FixedSandboxV2,
                restart_policy: RestartPolicyV1::No,
                workspace_manifest_digest: "e".repeat(64),
                workspace_import_policy_version: 1,
                provider: "deterministic".to_owned(),
                capture_output: false,
                credential_binding_id: None,
                credential_names: Vec::new(),
                provider_resolution: None,
                egress: None,
            },
            spec_hash: "f".repeat(64),
            policy_hash: "1".repeat(64),
            state: worker_state,
            quota_held: worker_state == WorkerStateV1::Running,
            revision: 1,
            attempt: WorkerAttemptV1 {
                attempt_id: attempt_id.to_string(),
                stable_name: runtime_instance.clone(),
                volume_name: format!("vol-{}", &session_id.simple().to_string()[..8]),
                container_id: Some(runtime_instance.clone()),
                created_inspection: None,
                create_operation_id: None,
                start_operation_id: None,
                start_emitter_id: None,
            },
            observed_started_at: Some(ts.clone()),
            allocation_inconsistent: false,
            last_observation: None,
            unknown_reason: None,
            cleanup_removed: None,
            cleanup_error: None,
        };
        let worker_json = serde_json::to_string(&worker).unwrap();
        self.db
            .execute(
                "INSERT INTO workers(worker_id, admission_operation_id, request_id, session_id, state, quota_held, cpu_millis, memory_bytes, revision, snapshot_json, snapshot_hash, last_event_seq)
                 VALUES(?1, ?2, ?3, ?4, ?5, ?6, 1000, 268435456, 1, ?7, ?8, ?9)",
                params![
                    &worker_id,
                    &worker.admission_operation_id,
                    &worker.request_id,
                    session_id.to_string(),
                    serde_json::to_value(worker_state).unwrap().as_str().unwrap(),
                    i64::from(worker_state == WorkerStateV1::Running),
                    &worker_json,
                    "2".repeat(64),
                    launch_seq,
                ],
            )
            .unwrap();

        let link = ConversationLinkV2 {
            session_id,
            binding_id,
            input_epoch: 1,
        };
        let open_req = OwnedConversationRequestV2::Open(ConversationOpenV2 {
            operation_id: binding_id,
            session_id,
            launch_operation_id: launch_op_id,
            attempt_id,
            incarnation_id: Uuid::parse_str(&self.incarnation_id).unwrap(),
            runtime_instance: runtime_instance.clone(),
            expected_input_epoch: 1,
            selection: ConversationSelectionV2 {
                profile: PROFILE.to_owned(),
                protocol: ConversationProtocolV2::DeterministicPeerV1,
                client_revision: "1".to_owned(),
            },
            handshake_hash: "3".repeat(64),
        });
        let open_record = json!({
            "request": open_req,
            "worker_id": &worker_id,
            "broker_id": &self.broker_id,
            "incarnation_id": &self.incarnation_id,
            "link": &link,
            "expires_at": expires_at,
            "closed": null,
            "message_operation_id": null,
            "intent_id": null,
            "predecessor": null,
        });
        self.insert_event(
            &message_event_id(b"ai-guard:owned-conversation-operation:v2", binding_id),
            owned::OPERATION_KIND,
            Some(&session_id.to_string()),
            &ts,
            open_record,
        );

        let binding = SessionConversationBindingV1 {
            version: 1,
            tenant_id: "A".to_owned(),
            source_id: self.source_id.clone(),
            session_id: session_id.to_string(),
            launch_target_id: self.launch_target_id,
            target_revision: 1,
            broker_id: Some(self.broker_id.clone()),
            broker_incarnation: Some(self.incarnation_id.clone()),
            worker_id: Some(worker_id.clone()),
            attempt_id: Some(attempt_id.to_string()),
            runtime_instance: Some(runtime_instance),
            input_epoch: 1,
            provider: Some("deterministic".to_owned()),
            protocol: Some("deterministic_peer_v1".to_owned()),
            expires_at: expires_at.to_owned(),
            status: SessionConversationStatusV1::Active,
        };
        let bound_changed = ConversationChanged {
            version: 1,
            operation_id: binding_id.to_string(),
            session_id: session_id.to_string(),
            input_hash: "4".repeat(64),
            binding: binding.clone(),
            expiry: None,
        };
        let (bound_seq, bound_hash) = self.insert_event(
            &message_event_id(CONVERSATION_BIND_ID_DOMAIN, binding_id),
            CONVERSATION_BOUND_KIND,
            Some(&session_id.to_string()),
            &ts,
            serde_json::to_value(&bound_changed).unwrap(),
        );
        self.db
            .execute(
                "INSERT INTO session_conversations(session_id, binding_json, event_seq, event_hash)
                 VALUES(?1, ?2, ?3, ?4)",
                params![
                    session_id.to_string(),
                    serde_json::to_string(&binding).unwrap(),
                    bound_seq,
                    &bound_hash,
                ],
            )
            .unwrap();
        (session_id, binding_id, worker_id)
    }

    fn set_worker_state(&self, worker_id: &str, state: WorkerStateV1) {
        let mut worker: WorkerV1 = serde_json::from_str(
            &self
                .db
                .query_row(
                    "SELECT snapshot_json FROM workers WHERE worker_id=?1",
                    [worker_id],
                    |r| r.get::<_, String>(0),
                )
                .unwrap(),
        )
        .unwrap();
        worker.state = state;
        worker.quota_held = state == WorkerStateV1::Running;
        self.db
            .execute(
                "UPDATE workers SET state=?1, quota_held=?2, snapshot_json=?3 WHERE worker_id=?4",
                params![
                    serde_json::to_value(state).unwrap().as_str().unwrap(),
                    i64::from(state == WorkerStateV1::Running),
                    serde_json::to_string(&worker).unwrap(),
                    worker_id,
                ],
            )
            .unwrap();
    }

    fn add_pending_message(
        &mut self,
        session_id: Uuid,
        binding_id: Uuid,
        text: &str,
    ) -> (Uuid, i64) {
        let op_id = Uuid::new_v4();
        let ts = crate::broker_registry::format_time(Utc::now() - Duration::minutes(4));
        let content_hash =
            crate::control::content_hash("ai-guard:session-message-content:v1", &text).unwrap();
        let input_hash = "5".repeat(64);
        let binding_fp = "6".repeat(64);
        let enqueued = Enqueued {
            version: 1,
            owned_binding_id: Some(binding_id),
            sender_session: None,
            operation_id: op_id.to_string(),
            principal_key: self.principal_key.clone(),
            membership_id: self.membership_id.clone(),
            organization_scope: self.org_scope.clone(),
            session_id: session_id.to_string(),
            input_hash: input_hash.clone(),
            content_hash: content_hash.clone(),
            binding_fingerprint: binding_fp.clone(),
            input_epoch: 1,
            content_bytes: text.len() as u64,
        };
        let event_id = message_event_id(ENQUEUED_ID_DOMAIN, op_id);
        let (seq, hash) = self.insert_event(
            &event_id,
            ENQUEUED_KIND,
            Some(&session_id.to_string()),
            &ts,
            serde_json::to_value(&enqueued).unwrap(),
        );
        let receipt = SessionMessageReceiptV1 {
            version: 1,
            operation_id: op_id,
            message_id: event_id,
            session_id,
            input_hash: input_hash.clone(),
            content_hash: content_hash.clone(),
            binding_fingerprint: binding_fp.clone(),
            input_epoch: 1,
            status: SessionMessageStatusV1::Queued,
            ack: None,
            audit_seq: seq,
            audit_hash: hash.clone(),
            replayed: false,
        };
        let mut receipt_val = serde_json::to_value(&receipt).unwrap();
        receipt_val
            .as_object_mut()
            .unwrap()
            .insert("owned_binding_id".to_owned(), json!(binding_id));
        receipt_val
            .as_object_mut()
            .unwrap()
            .insert("owned_pending".to_owned(), json!(1));
        let receipt_json = receipt_val.to_string();
        self.db
            .execute(
                "INSERT INTO session_messages(
                    operation_id, session_id, input_hash, content_hash, principal_key,
                    membership_id, organization_scope, binding_fingerprint, input_epoch,
                    content, status, event_seq, event_hash, receipt_json
                 ) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,1,?9,'queued',?10,?11,?12)",
                params![
                    op_id.to_string(),
                    session_id.to_string(),
                    &input_hash,
                    &content_hash,
                    &self.principal_key,
                    &self.membership_id,
                    &self.org_scope,
                    &binding_fp,
                    text,
                    seq,
                    &hash,
                    &receipt_json,
                ],
            )
            .unwrap();
        (op_id, seq)
    }
}

#[test]
fn cldb_177_released_ticket_remains_valid_in_cold_verification_after_deadline() {
    let now = Utc::now();
    // Deadline is already 60s in the past relative to wall clock `now`,
    // while `before_deadline` is 120s in the past (before deadline).
    let deadline = crate::broker_registry::format_time(now - Duration::seconds(60));
    let before_deadline = now - Duration::seconds(120);
    let broker_not_after = crate::broker_registry::format_time(now + Duration::hours(1));

    let mut fx = InMemoryConversationDb::new(&broker_not_after);
    let mut sessions = Vec::new();
    for _ in 0..5 {
        sessions.push(fx.add_session(&deadline, WorkerStateV1::Running));
    }
    // Fill principal quota to 128 pending messages: 32 + 32 + 32 + 31 + 1.
    for &(sid, bid, _) in &sessions[0..3] {
        for _ in 0..32 {
            fx.add_pending_message(sid, bid, "pending");
        }
    }
    for _ in 0..31 {
        fx.add_pending_message(sessions[3].0, sessions[3].1, "pending");
    }
    let (s5_op, s5_seq) = fx.add_pending_message(sessions[4].0, sessions[4].1, "released");

    // Session 5 worker terminates while its broker is offline (no broker close event).
    fx.set_worker_state(&sessions[4].2, WorkerStateV1::Terminal);

    // Before deadline: sending a 129th message triggers require_room, which releases session 5.
    require_room(
        &fx.db,
        &sessions[3].0.to_string(),
        &fx.principal_key,
        before_deadline,
    )
    .expect("require_room before deadline must release capacity from terminated worker");

    let held_after: i64 = fx
        .db
        .query_row(
            "SELECT json_extract(receipt_json, '$.owned_pending') FROM session_messages WHERE operation_id=?1",
            [s5_op.to_string()],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(held_after, 0, "session 5 ticket must be marked released");

    // Cold validation AFTER deadline (now > deadline): must remain valid and not brick startup.
    let stored = stored_event(&fx.db, s5_seq).unwrap();
    validate_committed_event(&fx.db, &stored).expect(
        "cold validation after session deadline must still accept a ticket released for a terminated worker",
    );

    // Post-deadline require_room must also reclaim another terminated worker's capacity.
    fx.add_pending_message(sessions[3].0, sessions[3].1, "fills-128-again");
    let (s6_id, _, _) = fx.add_session(&deadline, WorkerStateV1::Running);
    fx.set_worker_state(&sessions[2].2, WorkerStateV1::Terminal);
    require_room(&fx.db, &s6_id.to_string(), &fx.principal_key, now)
        .expect("require_room after deadline must still reclaim a terminated worker");
}

#[test]
fn cldb_177_unaudited_release_and_clock_only_expiry_remain_refused() {
    let now = Utc::now();
    let deadline = crate::broker_registry::format_time(now - Duration::seconds(60));
    let broker_not_after = crate::broker_registry::format_time(now + Duration::hours(1));

    let mut fx = InMemoryConversationDb::new(&broker_not_after);
    let mut sessions = Vec::new();
    for _ in 0..4 {
        sessions.push(fx.add_session(&deadline, WorkerStateV1::Running));
    }
    let mut first_op = None;
    for &(sid, bid, _) in &sessions {
        for _ in 0..32 {
            let pair = fx.add_pending_message(sid, bid, "active-worker");
            if first_op.is_none() {
                first_op = Some(pair);
            }
        }
    }
    let (s5_id, _, _) = fx.add_session(&deadline, WorkerStateV1::Running);
    let (target_op, target_seq) = first_op.unwrap();

    // 1. Clock expiry alone (worker still Running, no committed expiry) must NOT release capacity.
    let err = require_room(&fx.db, &s5_id.to_string(), &fx.principal_key, now)
        .expect_err("clock reading alone must never retire pending capacity");
    assert_eq!(
        err.downcast_ref::<SessionMessageFailureV1>(),
        Some(&SessionMessageFailureV1::CapacityExhausted)
    );

    // 2. Tampering owned_pending=0 without any durable closure must STILL be rejected after deadline.
    fx.db
        .execute(
            "UPDATE session_messages SET receipt_json=json_set(receipt_json,'$.owned_pending',0) WHERE operation_id=?1",
            [target_op.to_string()],
        )
        .unwrap();
    let stored = stored_event(&fx.db, target_seq).unwrap();
    let val_err = validate_committed_event(&fx.db, &stored).expect_err(
        "unaudited owned_pending=0 on a running expired-only worker must fail validation",
    );
    assert_eq!(
        val_err.downcast_ref::<IdentityFailureV1>(),
        Some(&IdentityFailureV1::Conflict)
    );
}
