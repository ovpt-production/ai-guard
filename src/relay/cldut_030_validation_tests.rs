//! CLDUT-030 : validation métier pure du relais de messages (`src/relay/validation.rs`).
use super::*;
use crate::relay::{RelayMessageMetadataV1, RelayMessageV1};

const OP_ID: &str = "11111111-2222-4333-8444-555555555555";
const GRANT_ID: &str = "22222222-3333-4444-8555-666666666666";
const MSG_ID_1: &str = "33333333-4444-4555-8666-777777777777";
const MSG_ID_2: &str = "44444444-5555-4666-8777-888888888888";
const SRC_WORKER: &str = "55555555-6666-4777-8888-999999999999";
const SRC_ATTEMPT: &str = "66666666-7777-4888-8999-aaaaaaaaaaaa";
const DST_WORKER: &str = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
const DST_ATTEMPT: &str = "88888888-9999-4aaa-8bbb-cccccccccccc";

fn endpoint(worker: &str, attempt: &str, generation: u64) -> RelayEndpointV1 {
    RelayEndpointV1 {
        worker_id: worker.into(),
        attempt_id: attempt.into(),
        generation,
    }
}

fn valid_send() -> RelaySendV1 {
    RelaySendV1 {
        version: 1,
        operation_id: OP_ID.into(),
        grant_id: GRANT_ID.into(),
        ttl_seconds: 60,
        body: r#"{"msg":"bonjour"}"#.into(),
    }
}

fn valid_message(sequence: i64, message_id: &str, body: &str) -> RelayMessageV1 {
    RelayMessageV1 {
        sequence,
        metadata: RelayMessageMetadataV1 {
            version: 1,
            message_id: message_id.into(),
            grant_id: GRANT_ID.into(),
            source: endpoint(SRC_WORKER, SRC_ATTEMPT, 1),
            destination: endpoint(DST_WORKER, DST_ATTEMPT, 1),
            channel: "results".into(),
            created_at: "2026-12-01T10:00:00Z".into(),
            expires_at: "2026-12-01T10:05:00Z".into(),
            body_bytes: body.len() as u64,
            body_sha256: hex::encode(Sha256::digest(body.as_bytes())),
            acknowledged: false,
            body_pruned: false,
        },
        body: body.into(),
    }
}

#[test]
fn cldut_030_relay_validate_send_enforces_bounds_duplicate_json_keys_and_credentials() {
    let secret = "canary-val-1";
    let ok = valid_send();
    assert!(validate_send(&ok, Some(secret)).is_ok());

    // Texte brut non-JSON accepté (ne bloque pas la charge utile libre).
    let mut plain = valid_send();
    plain.body = "texte libre sans accolades".into();
    assert!(validate_send(&plain, Some(secret)).is_ok());

    // Bornes exactes : ttl=1 / MAX_MESSAGE_TTL_SECONDS, body=MAX_MESSAGE_BYTES.
    let mut max_ok = valid_send();
    max_ok.ttl_seconds = MAX_MESSAGE_TTL_SECONDS;
    max_ok.body = "a".repeat(MAX_MESSAGE_BYTES);
    assert!(validate_send(&max_ok, None).is_ok());

    // Refus : version, UUID, TTL 0 ou > max, corps vide ou > max.
    type SendMutator<'a> = (&'a str, Box<dyn FnOnce(&mut RelaySendV1) + 'a>);
    let bad_cases: Vec<SendMutator<'_>> = vec![
        ("version_2", Box::new(|s| s.version = 2)),
        ("bad_op_id", Box::new(|s| s.operation_id = "bad".into())),
        ("bad_grant_id", Box::new(|s| s.grant_id = "bad".into())),
        ("ttl_zero", Box::new(|s| s.ttl_seconds = 0)),
        (
            "ttl_over_max",
            Box::new(|s| s.ttl_seconds = MAX_MESSAGE_TTL_SECONDS + 1),
        ),
        ("empty_body", Box::new(|s| s.body.clear())),
        (
            "body_over_max",
            Box::new(|s| s.body = "a".repeat(MAX_MESSAGE_BYTES + 1)),
        ),
        // Clé JSON dupliquée (valide serde_json mais ambiguë pour decode_unique).
        (
            "duplicate_json_keys",
            Box::new(|s| s.body = r#"{"k":"v1","k":"v2"}"#.into()),
        ),
        // Fuite du secret dans une valeur chaîne, un tableau ou une clé d'objet JSON.
        (
            "secret_in_value",
            Box::new(|s| s.body = format!(r#"{{"note":"prefix-{secret}-suffix"}}"#)),
        ),
        (
            "secret_in_array",
            Box::new(|s| s.body = format!(r#"["ok",["{secret}"]]"#)),
        ),
        (
            "secret_in_object_key",
            Box::new(|s| s.body = format!(r#"{{"{secret}":1}}"#)),
        ),
    ];
    for (label, mutate) in bad_cases {
        let mut s = valid_send();
        mutate(&mut s);
        assert_eq!(
            validate_send(&s, Some(secret)),
            Err(RelayClientError::InvalidRequest),
            "envoi relais invalide accepté : {label}"
        );
    }
}

#[test]
fn cldut_030_relay_validate_ack_inbox_request_bytes_and_strict_decode() {
    let valid_ack = RelayAckV1 {
        version: 1,
        operation_id: OP_ID.into(),
        message_id: MSG_ID_1.into(),
    };
    assert!(validate_ack(&valid_ack).is_ok());
    assert_eq!(
        validate_ack(&RelayAckV1 {
            version: 2,
            ..valid_ack.clone()
        }),
        Err(RelayClientError::InvalidRequest)
    );
    assert_eq!(
        validate_ack(&RelayAckV1 {
            operation_id: "nope".into(),
            ..valid_ack.clone()
        }),
        Err(RelayClientError::InvalidRequest)
    );
    assert_eq!(
        validate_ack(&RelayAckV1 {
            message_id: "nope".into(),
            ..valid_ack.clone()
        }),
        Err(RelayClientError::InvalidRequest)
    );

    // Bornes de requête inbox : after >= 0, limit dans 1..=32.
    assert!(validate_inbox_request(None, 1).is_ok());
    assert!(validate_inbox_request(Some(0), 32).is_ok());
    assert_eq!(
        validate_inbox_request(Some(-1), 1),
        Err(RelayClientError::InvalidRequest)
    );
    assert_eq!(
        validate_inbox_request(Some(0), 0),
        Err(RelayClientError::InvalidRequest)
    );
    assert_eq!(
        validate_inbox_request(Some(0), 33),
        Err(RelayClientError::InvalidRequest)
    );

    // request_bytes : bloque la fuite d'un secret et le dépassement MAX_REQUEST_BYTES.
    let secret = "canary-val-2";
    let ok_bytes = request_bytes(&valid_ack, Some(secret)).unwrap();
    assert!(!ok_bytes.is_empty());
    let leaked_payload = serde_json::json!({"items": [1, true, null, secret]});
    assert_eq!(
        request_bytes(&leaked_payload, Some(secret)),
        Err(RelayClientError::InvalidRequest)
    );
    let oversized = serde_json::json!({"blob": "x".repeat(MAX_REQUEST_BYTES)});
    assert_eq!(
        request_bytes(&oversized, None),
        Err(RelayClientError::InvalidRequest)
    );

    // decode : exige des clés JSON uniques, zéro secret, et les champs Option explicitement null.
    let closed_ok = br#"{"version":1,"items":[],"next_after":null}"#;
    let decoded: RelayInboxV1 = decode(closed_ok, Some(secret)).unwrap();
    assert_eq!(decoded.version, 1);
    assert!(decoded.next_after.is_none());

    // Champ Option omis (non-null explicite) -> Protocol.
    let omitted_null = br#"{"version":1,"items":[]}"#;
    assert_eq!(
        decode::<RelayInboxV1>(omitted_null, None).err(),
        Some(RelayClientError::Protocol)
    );
    // Clé dupliquée -> Protocol.
    let dup_key = br#"{"version":1,"version":1,"items":[],"next_after":null}"#;
    assert_eq!(
        decode::<RelayInboxV1>(dup_key, None).err(),
        Some(RelayClientError::Protocol)
    );
    // Fuite de secret dans le flux décodé -> Protocol.
    let leaked_wire = format!(
        r#"{{"version":1,"operation_id":"{secret}","resource_id":"r","audit_seq":1,"audit_hash":"{}","replayed":false}}"#,
        "a".repeat(64)
    );
    assert_eq!(
        decode::<RelayReceiptV1>(leaked_wire.as_bytes(), Some(secret)).err(),
        Some(RelayClientError::Protocol)
    );
}

#[test]
fn cldut_030_relay_validate_inbox_and_receipt_enforce_integrity_and_ordering() {
    let dst = endpoint(DST_WORKER, DST_ATTEMPT, 1);
    let m1 = valid_message(5, MSG_ID_1, "payload-1");
    let m2 = valid_message(6, MSG_ID_2, "payload-2");

    let good_inbox = RelayInboxV1 {
        version: 1,
        items: vec![m1.clone(), m2.clone()],
        next_after: Some(6),
    };
    assert!(validate_inbox(&good_inbox, &dst, Some(4), 2).is_ok());

    let empty_inbox = RelayInboxV1 {
        version: 1,
        items: vec![],
        next_after: None,
    };
    assert!(validate_inbox(&empty_inbox, &dst, None, 1).is_ok());

    let inbox_bad: Vec<(&str, RelayInboxV1, Option<i64>, u32)> = vec![
        (
            "bad_version",
            RelayInboxV1 {
                version: 2,
                items: vec![],
                next_after: None,
            },
            None,
            1,
        ),
        ("over_limit", good_inbox.clone(), Some(4), 1),
        ("seq_not_gt_after", good_inbox.clone(), Some(5), 2),
        (
            "meta_bad_version",
            {
                let mut m = m1.clone();
                m.metadata.version = 2;
                RelayInboxV1 {
                    version: 1,
                    items: vec![m],
                    next_after: Some(5),
                }
            },
            None,
            1,
        ),
        (
            "bad_message_id",
            {
                let mut m = m1.clone();
                m.metadata.message_id = "bad".into();
                RelayInboxV1 {
                    version: 1,
                    items: vec![m],
                    next_after: Some(5),
                }
            },
            None,
            1,
        ),
        (
            "bad_grant_id",
            {
                let mut m = m1.clone();
                m.metadata.grant_id = "bad".into();
                RelayInboxV1 {
                    version: 1,
                    items: vec![m],
                    next_after: Some(5),
                }
            },
            None,
            1,
        ),
        (
            "duplicate_message_id",
            {
                let mut m = m2.clone();
                m.metadata.message_id = MSG_ID_1.into();
                RelayInboxV1 {
                    version: 1,
                    items: vec![m1.clone(), m],
                    next_after: Some(6),
                }
            },
            None,
            2,
        ),
        (
            "invalid_source_endpoint",
            {
                let mut m = m1.clone();
                m.metadata.source.generation = 2;
                RelayInboxV1 {
                    version: 1,
                    items: vec![m],
                    next_after: Some(5),
                }
            },
            None,
            1,
        ),
        (
            "wrong_destination",
            {
                let mut m = m1.clone();
                m.metadata.destination = endpoint(SRC_WORKER, SRC_ATTEMPT, 1);
                RelayInboxV1 {
                    version: 1,
                    items: vec![m],
                    next_after: Some(5),
                }
            },
            None,
            1,
        ),
        (
            "invalid_channel",
            {
                let mut m = m1.clone();
                m.metadata.channel = "BAD CHANNEL!".into();
                RelayInboxV1 {
                    version: 1,
                    items: vec![m],
                    next_after: Some(5),
                }
            },
            None,
            1,
        ),
        (
            "already_acknowledged",
            {
                let mut m = m1.clone();
                m.metadata.acknowledged = true;
                RelayInboxV1 {
                    version: 1,
                    items: vec![m],
                    next_after: Some(5),
                }
            },
            None,
            1,
        ),
        (
            "body_pruned",
            {
                let mut m = m1.clone();
                m.metadata.body_pruned = true;
                RelayInboxV1 {
                    version: 1,
                    items: vec![m],
                    next_after: Some(5),
                }
            },
            None,
            1,
        ),
        (
            "empty_body",
            {
                let mut m = valid_message(5, MSG_ID_1, "");
                m.metadata.body_bytes = 0;
                RelayInboxV1 {
                    version: 1,
                    items: vec![m],
                    next_after: Some(5),
                }
            },
            None,
            1,
        ),
        (
            "oversized_body",
            {
                let big = "b".repeat(MAX_MESSAGE_BYTES + 1);
                RelayInboxV1 {
                    version: 1,
                    items: vec![valid_message(5, MSG_ID_1, &big)],
                    next_after: Some(5),
                }
            },
            None,
            1,
        ),
        (
            "body_bytes_mismatch",
            {
                let mut m = m1.clone();
                m.metadata.body_bytes += 1;
                RelayInboxV1 {
                    version: 1,
                    items: vec![m],
                    next_after: Some(5),
                }
            },
            None,
            1,
        ),
        (
            "body_sha256_mismatch",
            {
                let mut m = m1.clone();
                m.metadata.body_sha256 = "0".repeat(64);
                RelayInboxV1 {
                    version: 1,
                    items: vec![m],
                    next_after: Some(5),
                }
            },
            None,
            1,
        ),
        (
            "expires_before_created",
            {
                let mut m = m1.clone();
                m.metadata.expires_at = m.metadata.created_at.clone();
                RelayInboxV1 {
                    version: 1,
                    items: vec![m],
                    next_after: Some(5),
                }
            },
            None,
            1,
        ),
        (
            "cursor_on_empty_inbox",
            RelayInboxV1 {
                version: 1,
                items: vec![],
                next_after: Some(1),
            },
            None,
            1,
        ),
        (
            "cursor_mismatch",
            RelayInboxV1 {
                version: 1,
                items: vec![m1.clone()],
                next_after: Some(99),
            },
            None,
            1,
        ),
    ];
    for (label, inbox, after, limit) in inbox_bad {
        assert_eq!(
            validate_inbox(&inbox, &dst, after, limit),
            Err(RelayClientError::Protocol),
            "inbox invalide acceptée : {label}"
        );
    }

    // validate_receipt : vérifie version, operation_id, resource_id, audit_seq > 0 et hash 64 hex.
    let good_receipt = RelayReceiptV1 {
        version: 1,
        operation_id: OP_ID.into(),
        resource_id: MSG_ID_1.into(),
        audit_seq: 1,
        audit_hash: "0123456789abcdef".repeat(4),
        replayed: false,
    };
    assert!(validate_receipt(&good_receipt, OP_ID, MSG_ID_1).is_ok());

    for (label, mut r) in [
        ("bad_version", {
            let mut x = good_receipt.clone();
            x.version = 2;
            x
        }),
        ("bad_op", {
            let mut x = good_receipt.clone();
            x.operation_id = "other".into();
            x
        }),
        ("bad_res", {
            let mut x = good_receipt.clone();
            x.resource_id = "other".into();
            x
        }),
        ("seq_zero", {
            let mut x = good_receipt.clone();
            x.audit_seq = 0;
            x
        }),
        ("hash_short", {
            let mut x = good_receipt.clone();
            x.audit_hash = "a".repeat(63);
            x
        }),
        ("hash_uppercase", {
            let mut x = good_receipt.clone();
            x.audit_hash = "A".repeat(64);
            x
        }),
    ] {
        r.replayed = true;
        assert_eq!(
            validate_receipt(&r, OP_ID, MSG_ID_1),
            Err(RelayClientError::Protocol),
            "reçu invalide accepté : {label}"
        );
    }
}
