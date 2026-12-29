use agentsandbox::{
    control::egress_decision::EgressBindingV1,
    egress::ids::{DigestV1, IdV1},
    guard_v1::{
        APPROVAL_V1_PROFILE_ID, CONTRACT_V1, CONTRACT_V1_1, DOMAIN_AUDIT_RESPONSE_V1,
        DOMAIN_CAPABILITIES_RESPONSE_V1, DOMAIN_EVALUATE_RESPONSE_V1,
        DOMAIN_EVALUATE_RESPONSE_V1_1, DOMAIN_HEALTH_RESPONSE_V1, DOMAIN_HEALTH_RESPONSE_V1_1,
        DOMAIN_POLICY_SUMMARY_RESPONSE_V1, DOMAIN_REVOCATION_RESPONSE_V1,
        GUARD_PORT_PROTOCOL_VERSION, NONE_ACCEPTED_PROFILE_ID,
        approval::{
            APPROVAL_V1_CONSTRAINT_KIND, ApprovalV1Correlation, MappingProfile,
            canonical_action_approval_digest, deterministic_approval_request_id,
        },
        jcs,
        kill_switch::{KillSwitchCoordinator, KillSwitchRecord, KillSwitchScope},
        policy::{
            GuardProfileMode, GuardV1Config, GuardV1HmacKeyEntry, GuardV1PeerCredentialConfig,
            GuardV1PeerRole, GuardV1PolicyRules, GuardV1TenantConfig, MAX_ALLOW_TTL_MS,
            NormalizedEvaluateInput, evaluate_static, is_ssrf_sensitive_host,
        },
        wire::{
            ApprovalResolutionV1_1, GuardAuditReferenceResponseV1, GuardCapabilitiesBodyV1,
            GuardCapabilitiesResponseV1, GuardConstraintV1, GuardEvaluateRequestV1,
            GuardEvaluateRequestV1_1, GuardEvaluateResponseV1, GuardEvaluateResponseV1_1,
            GuardHealthResponseV1, GuardHealthResponseV1_1, GuardPolicySummaryResponseV1,
            GuardRevocationResponseV1, IsolationRequirementsV1_1, MAX_ATTRIBUTE_COUNT,
            MAX_ATTRIBUTE_KEY_LEN, MAX_ATTRIBUTE_VALUE_LEN, MAX_WIRE_STR_LEN, ReasonEntryV1_1,
            SUPPORTED_EFFECT_CLASSES, SubjectV1_1, WireGuardDecision, WireHealthStatus,
            WireValidationError, check_no_sensitive_text, is_forbidden_attribute_key,
            is_valid_action_kind, sanitize_response_text, validate_attributes,
            validate_contract_schema, validate_non_empty_wire_field, validate_revocation_subject,
        },
    },
    policy::{LivePolicyHandle, Policy},
    redaction::Redactor,
};
use serde_json::json;
use std::{
    collections::BTreeMap,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};
use uuid::Uuid;

fn synthetic_hmac_key(label: &str) -> Vec<u8> {
    format!("cldut001-synthetic-hmac-material-{label}-0123456789").into_bytes()
}

fn base_v1_1_request(kind: &str, resources: &[&str]) -> GuardEvaluateRequestV1_1 {
    GuardEvaluateRequestV1_1 {
        schema_version: CONTRACT_V1_1.into(),
        request_id: "req-cldut-001".into(),
        authorization_evaluation_id: "eval-cldut-001".into(),
        action_id: "act-cldut-001".into(),
        action_kind: kind.into(),
        verb: "inspect".into(),
        subject: SubjectV1_1 {
            kind: "invocation".into(),
            canonical_key: "principal:alice".into(),
            principal_id: "alice".into(),
            cause_ref: "invocation:inv-1".into(),
            invocation_id: None,
            attempt_id: None,
            replay_worker_id: None,
            agent_id: None,
            mission_id: None,
            role_id: None,
            role_version: None,
            data_workspace_id: None,
            data_workspace_slug: None,
        },
        target_scope: "project:proj-1|scope_rev:1|policy_rev:1".into(),
        resources: resources.iter().map(|s| (*s).to_owned()).collect(),
        resource_count: resources.len() as u64,
        policy_digest: "policy-digest-1".into(),
        intent_digest: "intent-digest-1".into(),
        action_deadline_ms: 5_000,
        isolation_requirements: IsolationRequirementsV1_1 {
            mode: "strict".into(),
            require_process_confinement: true,
            required_capabilities: vec![],
        },
        approval_resolution: None,
        attributes: BTreeMap::new(),
    }
}

fn base_v1_request(kind: &str, resources: &[&str]) -> GuardEvaluateRequestV1 {
    let mut attributes = BTreeMap::new();
    attributes.insert("evaluation_id".into(), "eval-v1-001".into());
    attributes.insert("verb".into(), "fs.read".into());
    attributes.insert("subject_kind".into(), "invocation".into());
    attributes.insert("principal_id".into(), "alice".into());
    attributes.insert("cause_ref".into(), "mission:m-1".into());
    attributes.insert("action_deadline_ms".into(), "5000".into());
    attributes.insert("isolation_mode".into(), "strict".into());
    attributes.insert("resource_count".into(), resources.len().to_string());
    for (idx, resource) in resources.iter().enumerate() {
        attributes.insert(format!("resource_ref_{idx}"), (*resource).to_owned());
    }
    GuardEvaluateRequestV1 {
        schema_version: CONTRACT_V1.into(),
        request_id: "req-v1-001".into(),
        action_id: "act-v1-001".into(),
        action_kind: kind.into(),
        target_scope: "project:proj-1".into(),
        policy_digest: "policy-digest-1".into(),
        intent_digest: "intent-digest-1".into(),
        attributes,
    }
}

fn sample_capabilities_body() -> GuardCapabilitiesBodyV1 {
    GuardCapabilitiesBodyV1 {
        protocol_version: GUARD_PORT_PROTOCOL_VERSION.into(),
        contract_versions: vec![CONTRACT_V1.into(), CONTRACT_V1_1.into()],
        mapping_profiles: vec![
            NONE_ACCEPTED_PROFILE_ID.into(),
            APPROVAL_V1_PROFILE_ID.into(),
        ],
        default_mapping_profile: NONE_ACCEPTED_PROFILE_ID.into(),
        supports_revocation: true,
        supports_suspend_resume: true,
        supports_execute_authorized_action: false,
        supports_remote_approval: true,
        supports_remote_policy_write: false,
        supports_policy_summary: true,
        supports_audit_reference: true,
        supported_obligations: vec![],
        supported_effect_classes: SUPPORTED_EFFECT_CLASSES
            .iter()
            .map(|s| (*s).to_owned())
            .collect(),
        max_timeout_ms: 4_500,
        recommended_timeout_ms: 1_800,
    }
}

fn egress_binding(session_id: &str, worker_id: &str, attempt_id: &str) -> EgressBindingV1 {
    EgressBindingV1 {
        session_id: session_id.into(),
        worker_id: worker_id.into(),
        attempt_id: attempt_id.into(),
        channel_id: IdV1::random(),
        epoch: 1,
        context_digest: DigestV1::of(b"cldut-001-egress-binding"),
    }
}

#[test]
fn cldut_001_jcs_refuse_cle_vide_entiers_hors_bornes_et_tags_invalides() {
    let key = synthetic_hmac_key("jcs");
    let domain = DOMAIN_HEALTH_RESPONSE_V1;
    let payload = br#"{"a":1}"#;

    assert!(jcs::hmac_sha256_hex_with_domain(b"", domain, payload).is_err());

    let tag = jcs::hmac_sha256_hex_with_domain(&key, domain, payload).unwrap();
    assert!(jcs::verify_hmac_sha256_hex_with_domain(
        &key, domain, payload, &tag
    ));
    // Longueur invalide, majuscules hex, clé vide, domaine différent, autre clé
    assert!(!jcs::verify_hmac_sha256_hex_with_domain(
        &key,
        domain,
        payload,
        &tag[..63]
    ));
    assert!(!jcs::verify_hmac_sha256_hex_with_domain(
        &key,
        domain,
        payload,
        &format!("{tag}a")
    ));
    assert!(!jcs::verify_hmac_sha256_hex_with_domain(
        &key,
        domain,
        payload,
        &tag.to_ascii_uppercase()
    ));
    assert!(!jcs::verify_hmac_sha256_hex_with_domain(
        b"", domain, payload, &tag
    ));
    assert!(!jcs::verify_hmac_sha256_hex_with_domain(
        &key,
        DOMAIN_HEALTH_RESPONSE_V1_1,
        payload,
        &tag
    ));
    assert!(!jcs::verify_hmac_sha256_hex_with_domain(
        &synthetic_hmac_key("other"),
        domain,
        payload,
        &tag
    ));

    // Bornes exactes des entiers sûrs IEEE 754 (positifs, négatifs, flottants, tableaux)
    let max_safe: i64 = (1_i64 << 53) - 1;
    let min_safe: i64 = -max_safe;
    assert!(
        jcs::domain_jcs_sha256_prefixed(b"d1\0", &json!({"n": max_safe, "m": min_safe})).is_ok()
    );
    assert!(jcs::domain_jcs_sha256_prefixed(b"d1\0", &json!({"n": max_safe + 1})).is_err());
    assert!(jcs::domain_jcs_sha256_prefixed(b"d1\0", &json!({"n": min_safe - 1})).is_err());
    assert!(jcs::domain_jcs_sha256_prefixed(b"d1\0", &json!({"n": 1.25})).is_err());
    assert_ne!(
        jcs::domain_jcs_sha256_prefixed(b"d1\0", &json!({"a": 1})).unwrap(),
        jcs::domain_jcs_sha256_prefixed(b"d2\0", &json!({"a": 1})).unwrap(),
    );
}

#[test]
fn cldut_001_wire_rejet_cles_sensibles_et_secrets_imbriques() {
    assert!(is_valid_action_kind("local_read"));
    for kind in SUPPORTED_EFFECT_CLASSES {
        assert!(is_valid_action_kind(kind));
    }
    assert!(!is_valid_action_kind("unknown_effect"));

    assert_eq!(validate_contract_schema(CONTRACT_V1), Ok(()));
    assert_eq!(validate_contract_schema(CONTRACT_V1_1), Ok(()));
    assert_eq!(
        validate_contract_schema("unleash.guard.v99"),
        Err(WireValidationError::UnsupportedContract)
    );

    assert_eq!(validate_non_empty_wire_field("abc", 3), Ok(()));
    assert!(matches!(
        validate_non_empty_wire_field("   ", 10),
        Err(WireValidationError::InvalidRequest(_))
    ));
    assert!(matches!(
        validate_non_empty_wire_field("abcd", 3),
        Err(WireValidationError::InvalidRequest(_))
    ));
    assert!(matches!(
        validate_non_empty_wire_field("ok\nbad", 10),
        Err(WireValidationError::InvalidRequest(_))
    ));
    assert!(matches!(
        validate_non_empty_wire_field("ok\u{202E}bad", 16),
        Err(WireValidationError::InvalidRequest(_))
    ));

    // Détection des clés d'attribut interdites (camelCase, acronymes, paires, faux positifs)
    for forbidden in [
        "auth",
        "AUTH",
        "secret",
        "apiKey",
        "HTTPAuthHeader",
        "myAPIKey",
        "private_key",
        "signingKey",
        "hmac_key",
        "encryptionKey",
        "masterKey",
        "access_key",
        "ssh_key",
        "authKey",
        "setCookie",
        "o_auth",
        "bearerAuth",
        "userPassword",
        "jwt",
        "credentials",
        "authorization",
    ] {
        assert!(
            is_forbidden_attribute_key(forbidden),
            "clé interdite non détectée: {forbidden}"
        );
    }
    for allowed in [
        "---",
        "author",
        "authentication_mode",
        "action_kind",
        "public_key",
        "key_count",
        "project_id",
    ] {
        assert!(
            !is_forbidden_attribute_key(allowed),
            "clé légitime rejetée à tort: {allowed}"
        );
    }

    let redactor = Redactor::new(vec!["cldut001-canary-literal-9876".into()]);
    // Tabulation autorisée ; contrôle/bidi et dépassement de longueur refusés
    assert_eq!(check_no_sensitive_text("col1\tcol2", &redactor), Ok(()));
    assert!(matches!(
        check_no_sensitive_text(&"a".repeat(MAX_ATTRIBUTE_VALUE_LEN + 1), &redactor),
        Err(WireValidationError::InvalidRequest(_))
    ));
    assert!(matches!(
        check_no_sensitive_text("line1\nline2", &redactor),
        Err(WireValidationError::InvalidRequest(_))
    ));
    assert!(matches!(
        check_no_sensitive_text("safe\u{2066}bidi", &redactor),
        Err(WireValidationError::InvalidRequest(_))
    ));

    // URL avec userinfo (user:pw@ et jeton seul sans ":") vs URL propre contenant '@' dans la requête
    assert!(matches!(
        check_no_sensitive_text("see https://user:pw@example.invalid/path", &redactor),
        Err(WireValidationError::SecretRejected(_))
    ));
    assert!(matches!(
        check_no_sensitive_text("see https://onlytoken@example.invalid/path", &redactor),
        Err(WireValidationError::SecretRejected(_))
    ));
    assert_eq!(
        check_no_sensitive_text("see https://example.invalid/path?mail=a@b", &redactor),
        Ok(())
    );

    // Marqueurs construits dynamiquement (aucune chaîne réaliste dans le source)
    let dynamic_secrets = [
        format!("{} fixture-val", "Bearer"),
        format!("{} fixture-val", "Basic"),
        format!("{}PRIVATE KEY-----", "-----BEGIN "),
        format!("{}_sample", "unleash_dev"),
        format!("{}_sample", "raw_secret"),
        format!("{}:sample", "os-secret"),
        format!("{}=fixture", "password"),
        format!("\"{}\": \"fixture\"", "api_key"),
        format!("{}fixturevalue", "sk-"),
        format!("{}fixturevalue", "ghp_"),
        format!("{}fixturevalue", "gho_"),
        format!("{}fixturevalue", "ghu_"),
        format!("{}fixturevalue", "ghs_"),
        format!("{}fixturevalue", "ghr_"),
        format!("{}fixturevalue", "github_pat_"),
        format!("{}fixturevalue", "xoxb-"),
        format!("{}fixturevalue", "xoxp-"),
        format!("{}fixturevalue", "xoxa-"),
        format!("{}FIXTUREVALUE", "AKIA"),
        format!("{}fixturevalue", "AIza"),
        "contains cldut001-canary-literal-9876 inside".to_owned(),
    ];
    for candidate in &dynamic_secrets {
        assert!(
            matches!(
                check_no_sensitive_text(candidate, &redactor),
                Err(WireValidationError::SecretRejected(_))
            ),
            "secret non rejeté: {candidate}"
        );
    }

    // Frontières de mots : préfixes collés à un identifiant ne doivent pas produire de faux positif
    assert_eq!(
        check_no_sensitive_text("mybearer tokenvalue xsk-not-a-key disk-1", &redactor),
        Ok(())
    );
    assert_eq!(check_no_sensitive_text("bearer", &redactor), Ok(()));

    // JSON imbriqué : clé interdite, tableau avec secret, profondeur excessive > 32, JSON cassé toléré
    let nested_forbidden_key = format!("{{\"{}\":\"v\"}}", "passwd");
    assert!(matches!(
        check_no_sensitive_text(&nested_forbidden_key, &redactor),
        Err(WireValidationError::SecretRejected(_))
    ));
    let nested_array_secret = format!("[[1, true, null, \"{}val\"]]", "sk-");
    assert!(matches!(
        check_no_sensitive_text(&nested_array_secret, &redactor),
        Err(WireValidationError::SecretRejected(_))
    ));
    let deep_json = format!("{}{}{}", "[".repeat(34), "1", "]".repeat(34));
    assert!(matches!(
        check_no_sensitive_text(&deep_json, &redactor),
        Err(WireValidationError::SecretRejected(_))
    ));
    assert_eq!(
        check_no_sensitive_text("{not-json-at-all}", &redactor),
        Ok(())
    );
}

#[test]
fn cldut_001_wire_validation_attributs_sujets_revocation_et_sanitisation() {
    let redactor = Redactor::new(vec!["cldut001-mask-me-5555".into()]);

    // validate_attributes : borne exacte 64 vs 65, clés réservées, longueur, secret
    let mut attrs = BTreeMap::new();
    for i in 0..MAX_ATTRIBUTE_COUNT {
        attrs.insert(format!("k{i}"), "ok".into());
    }
    assert_eq!(validate_attributes(&attrs, &redactor), Ok(()));
    attrs.insert("k_overflow".into(), "ok".into());
    assert!(matches!(
        validate_attributes(&attrs, &redactor),
        Err(WireValidationError::InvalidRequest(_))
    ));

    for reserved in ["tenant", "tenant_id", "credential_role"] {
        let mut bad = BTreeMap::new();
        bad.insert(reserved.into(), "t1".into());
        assert!(matches!(
            validate_attributes(&bad, &redactor),
            Err(WireValidationError::InvalidRequest(_))
        ));
    }
    for bad_key in [
        "".to_owned(),
        "   ".to_owned(),
        "a".repeat(MAX_ATTRIBUTE_KEY_LEN + 1),
        "bad\nkey".to_owned(),
        "bad\u{061C}key".to_owned(),
    ] {
        let mut bad = BTreeMap::new();
        bad.insert(bad_key, "ok".into());
        assert!(matches!(
            validate_attributes(&bad, &redactor),
            Err(WireValidationError::InvalidRequest(_))
        ));
    }
    let mut forbidden_attr = BTreeMap::new();
    forbidden_attr.insert("client_secret".into(), "ok".into());
    assert!(matches!(
        validate_attributes(&forbidden_attr, &redactor),
        Err(WireValidationError::SecretRejected(_))
    ));

    // validate_revocation_subject : tous les types valides et refus distincts
    let ws_uuid = "11111111-1111-4111-8111-111111111111";
    for (kind, key) in [
        ("agent", "agent:a1"),
        ("invocation", "invocation:i1"),
        ("replay_worker", "replay_worker:rw1"),
        ("principal", "principal:alice"),
        ("role_version", "role:dev@2"),
        ("skill_version", "skill:fmt@0"),
        ("control_plane", "control_plane:cp1"),
        ("mission", "mission:m1"),
        ("data_workspace", &format!("data_workspace:{ws_uuid}")),
        ("tenant", "tenant:t1"),
    ] {
        assert_eq!(
            validate_revocation_subject(kind, key),
            Ok(()),
            "sujet valide rejeté: {kind} / {key}"
        );
    }
    for (kind, key) in [
        ("unknown", "unknown:x"),
        ("agent", "principal:a1"),
        ("agent", "agent:   "),
        ("agent", "agent:bad\nkey"),
        ("agent", "agent:bad\u{202E}key"),
        (
            "data_workspace",
            "data_workspace:00000000-0000-0000-0000-000000000000",
        ),
        (
            "data_workspace",
            "data_workspace:11111111-1111-4111-8111-11111111111A",
        ),
        ("data_workspace", "data_workspace:not-a-uuid"),
        ("role_version", "role:dev"),
        ("role_version", "role: @1"),
        ("role_version", "role:dev@01"),
        ("skill_version", "skill:fmt@abc"),
    ] {
        assert!(
            matches!(
                validate_revocation_subject(kind, key),
                Err(WireValidationError::InvalidRequest(_))
            ),
            "sujet invalide accepté: {kind} / {key}"
        );
    }

    // sanitize_response_text : redaction, suppression contrôle/bidi, troncature UTF-8 sûre à 512 octets
    let sanitized = sanitize_response_text("ok\ncldut001-mask-me-5555\u{202E}fin", &redactor);
    assert!(!sanitized.contains("cldut001-mask-me-5555"));
    assert!(!sanitized.contains('\n'));
    assert!(!sanitized.contains('\u{202E}'));
    assert!(sanitized.contains("[REDACTED]"));

    let multibyte = format!("{}ééé", "a".repeat(MAX_WIRE_STR_LEN - 1));
    let truncated = sanitize_response_text(&multibyte, &redactor);
    assert!(truncated.len() <= MAX_WIRE_STR_LEN);
    assert_eq!(truncated, "a".repeat(MAX_WIRE_STR_LEN - 1));
}

#[test]
fn cldut_001_enveloppes_signees_separation_domaines_et_audit_revocation() {
    let key = synthetic_hmac_key("envelopes");

    let mut health1 = GuardHealthResponseV1 {
        schema_version: CONTRACT_V1.into(),
        status: WireHealthStatus::Healthy,
        contract_version: CONTRACT_V1.into(),
        policy_version: "1".into(),
        checked_at_ms: 1_700_000_000_000,
        signature_sha256: None,
    };
    health1.sign_hmac(&key).unwrap();
    let sig_h1 = health1.signature_sha256.as_deref().unwrap();
    let bytes_h1 = health1.canonical_signing_bytes().unwrap();
    assert!(jcs::verify_hmac_sha256_hex_with_domain(
        &key,
        DOMAIN_HEALTH_RESPONSE_V1,
        &bytes_h1,
        sig_h1
    ));
    assert!(!jcs::verify_hmac_sha256_hex_with_domain(
        &key,
        DOMAIN_HEALTH_RESPONSE_V1_1,
        &bytes_h1,
        sig_h1
    ));

    let mut health11 = GuardHealthResponseV1_1 {
        schema_version: CONTRACT_V1_1.into(),
        status: WireHealthStatus::Degraded,
        contract_version: CONTRACT_V1_1.into(),
        policy_version: "2".into(),
        policy_revision: 2,
        policy_digest: "sha256:aa".into(),
        capabilities: sample_capabilities_body(),
        checked_at_ms: 1_700_000_000_000,
        signature_sha256: None,
    };
    health11.sign_hmac(&key).unwrap();
    assert!(jcs::verify_hmac_sha256_hex_with_domain(
        &key,
        DOMAIN_HEALTH_RESPONSE_V1_1,
        &health11.canonical_signing_bytes().unwrap(),
        health11.signature_sha256.as_deref().unwrap()
    ));

    let mut caps = GuardCapabilitiesResponseV1 {
        schema_version: CONTRACT_V1.into(),
        protocol_version: GUARD_PORT_PROTOCOL_VERSION.into(),
        contract_versions: vec![CONTRACT_V1.into()],
        mapping_profiles: vec![NONE_ACCEPTED_PROFILE_ID.into()],
        default_mapping_profile: NONE_ACCEPTED_PROFILE_ID.into(),
        supports_revocation: true,
        supports_suspend_resume: true,
        supports_execute_authorized_action: false,
        supports_remote_approval: true,
        supports_remote_policy_write: false,
        supports_policy_summary: true,
        supports_audit_reference: true,
        supported_obligations: vec![],
        supported_effect_classes: vec!["local_write".into()],
        max_timeout_ms: 4_500,
        recommended_timeout_ms: 1_800,
        checked_at_ms: 1_700_000_000_000,
        signature_sha256: None,
    };
    caps.sign_hmac(&key).unwrap();
    assert!(jcs::verify_hmac_sha256_hex_with_domain(
        &key,
        DOMAIN_CAPABILITIES_RESPONSE_V1,
        &caps.canonical_signing_bytes().unwrap(),
        caps.signature_sha256.as_deref().unwrap()
    ));

    let mut eval1 = GuardEvaluateResponseV1 {
        schema_version: CONTRACT_V1.into(),
        request_id: "r1".into(),
        decision: WireGuardDecision::Allow,
        evaluation_id: "e1".into(),
        policy_version: "1".into(),
        reason_code: "POLICY_ALLOW".into(),
        reason_message: "ok".into(),
        expires_at_ms: Some(1_700_000_060_000),
        constraints: vec![],
        signature_sha256: None,
    };
    eval1.sign_hmac(&key).unwrap();
    assert!(jcs::verify_hmac_sha256_hex_with_domain(
        &key,
        DOMAIN_EVALUATE_RESPONSE_V1,
        &eval1.canonical_signing_bytes().unwrap(),
        eval1.signature_sha256.as_deref().unwrap()
    ));

    let mut eval11 = GuardEvaluateResponseV1_1 {
        schema_version: CONTRACT_V1_1.into(),
        request_id: "r2".into(),
        authorization_evaluation_id: "e2".into(),
        decision: WireGuardDecision::RequireApproval,
        evaluation_id: "e2".into(),
        policy_version: "2".into(),
        policy_revision: 2,
        reason_code: "POLICY_APPROVAL_REQUIRED".into(),
        reason_message: "approval".into(),
        reasons: vec![ReasonEntryV1_1 {
            code: "POLICY_APPROVAL_REQUIRED".into(),
            message: "approval".into(),
            source: "policy".into(),
        }],
        expires_at_ms: Some(1_700_000_060_000),
        constraints: vec![],
        audit_ref: "aud-1".into(),
        request_hash: "sha256:bb".into(),
        signature_sha256: None,
    };
    eval11.sign_hmac(&key).unwrap();
    assert!(jcs::verify_hmac_sha256_hex_with_domain(
        &key,
        DOMAIN_EVALUATE_RESPONSE_V1_1,
        &eval11.canonical_signing_bytes().unwrap(),
        eval11.signature_sha256.as_deref().unwrap()
    ));

    let mut summary = GuardPolicySummaryResponseV1 {
        schema_version: CONTRACT_V1.into(),
        policy_version: "2".into(),
        policy_revision: 2,
        policy_digest: "sha256:cc".into(),
        profile: "strict".into(),
        remote_write_supported: false,
        external_admin_url: None,
        summary: "strict".into(),
        jev_enabled: false,
        active_revocations_count: 1,
        checked_at_ms: 1_700_000_000_000,
        signature_sha256: None,
    };
    summary.sign_hmac(&key).unwrap();
    assert!(jcs::verify_hmac_sha256_hex_with_domain(
        &key,
        DOMAIN_POLICY_SUMMARY_RESPONSE_V1,
        &summary.canonical_signing_bytes().unwrap(),
        summary.signature_sha256.as_deref().unwrap()
    ));

    let mut audit_ref = GuardAuditReferenceResponseV1 {
        schema_version: CONTRACT_V1.into(),
        audit_id: "aud-1".into(),
        kind: "evaluation".into(),
        status: "committed".into(),
        observed_at_ms: 1_700_000_000_000,
        audit_seq: 7,
        audit_hash: "a".repeat(64),
        request_id: "r2".into(),
        evaluation_id: Some("e2".into()),
        revocation_id: None,
        request_hash: "sha256:dd".into(),
        decision: Some(WireGuardDecision::Allow),
        reason_code: Some("POLICY_ALLOW".into()),
        policy_version: Some("2".into()),
        expires_at_ms: None,
        signature_sha256: None,
    };
    audit_ref.sign_hmac(&key).unwrap();
    assert!(jcs::verify_hmac_sha256_hex_with_domain(
        &key,
        DOMAIN_AUDIT_RESPONSE_V1,
        &audit_ref.canonical_signing_bytes().unwrap(),
        audit_ref.signature_sha256.as_deref().unwrap()
    ));

    // GuardRevocationResponseV1 : audit absent vs "unavailable" vs valeur illégale
    let rev_json_unavailable = json!({
        "schema_version": CONTRACT_V1,
        "request_id": "req-rev",
        "revocation_id": "rev-1",
        "remote_ref": "aig-rev-1",
        "status": "active",
        "subject_kind": "agent",
        "subject_key": "agent:a1",
        "scope": "global",
        "project_id": null,
        "reason": "emergency",
        "revision": 1,
        "revoked_at_ms": 1_700_000_000_000_i64,
        "audit_ref": "pending",
        "audit": "unavailable"
    });
    let mut rev: GuardRevocationResponseV1 = serde_json::from_value(rev_json_unavailable).unwrap();
    rev.sign_hmac(&key).unwrap();
    let sig_unavail = rev.signature_sha256.clone().unwrap();
    assert!(jcs::verify_hmac_sha256_hex_with_domain(
        &key,
        DOMAIN_REVOCATION_RESPONSE_V1,
        &rev.canonical_signing_bytes().unwrap(),
        &sig_unavail
    ));

    let mut rev_durable = rev.clone();
    rev_durable.audit = None;
    rev_durable.sign_hmac(&key).unwrap();
    assert_ne!(rev_durable.signature_sha256, rev.signature_sha256);

    let mut rev_bad_audit = rev.clone();
    rev_bad_audit.audit = Some("available".into());
    assert!(rev_bad_audit.canonical_signing_bytes().is_err());

    let bad_deser = json!({
        "schema_version": CONTRACT_V1,
        "request_id": "req-rev",
        "revocation_id": "rev-1",
        "remote_ref": "aig-rev-1",
        "status": "active",
        "subject_kind": "agent",
        "subject_key": "agent:a1",
        "scope": "global",
        "project_id": null,
        "reason": "emergency",
        "revision": 1,
        "revoked_at_ms": 1_700_000_000_000_i64,
        "audit_ref": "aud-1",
        "audit": "committed"
    });
    assert!(serde_json::from_value::<GuardRevocationResponseV1>(bad_deser).is_err());
}

#[test]
fn cldut_001_approval_correlation_liaison_parametres_et_contraintes() {
    assert_eq!(
        MappingProfile::parse(NONE_ACCEPTED_PROFILE_ID),
        Some(MappingProfile::NoneAccepted)
    );
    assert_eq!(
        MappingProfile::parse(APPROVAL_V1_PROFILE_ID),
        Some(MappingProfile::ApprovalV1)
    );
    assert_eq!(MappingProfile::parse("unknown.profile"), None);
    assert_eq!(
        MappingProfile::NoneAccepted.as_str(),
        NONE_ACCEPTED_PROFILE_ID
    );
    assert_eq!(MappingProfile::ApprovalV1.as_str(), APPROVAL_V1_PROFILE_ID);

    let rules = GuardV1PolicyRules::default();
    let policy = LivePolicyHandle::static_from(Policy::default(), None).load_full();
    let redactor = Redactor::new(vec![]);
    let ws_a = "11111111-1111-4111-8111-111111111111";
    let ws_b = "22222222-2222-4222-8222-222222222222";

    // Priorité du primary_subject_key : agent > replay_worker > invocation > principal
    let mut req_agent = base_v1_1_request("connector_write", &["connector:mail:out"]);
    req_agent.subject.agent_id = Some("ag-1".into());
    req_agent.subject.invocation_id = Some("inv-1".into());
    req_agent.subject.canonical_key = "agent:ag-1".into();
    req_agent.subject.mission_id = Some("m-1".into());
    req_agent.subject.data_workspace_id = Some(ws_a.into());
    req_agent.subject.data_workspace_slug = Some("ws-alpha".into());
    req_agent
        .attributes
        .insert("arg_recipient".into(), "dest@example.invalid".into());
    req_agent
        .attributes
        .insert("resource_ref_0".into(), "ignored-by-extra".into());
    req_agent
        .attributes
        .insert("resource_ref_custom".into(), "kept-in-extra".into());
    req_agent.isolation_requirements.required_capabilities = vec![
        "clean_environment".into(),
        "filesystem_write_scoping".into(),
    ];
    let in_agent = NormalizedEvaluateInput::from_v1_1(&req_agent, &redactor).unwrap();
    let corr_agent =
        ApprovalV1Correlation::compute("tenant-a", &in_agent, &rules, &policy, 9_000).unwrap();
    assert_eq!(corr_agent.subject_key, "agent:ag-1");
    assert_eq!(corr_agent.mission_id.as_deref(), Some("m-1"));
    assert_eq!(corr_agent.data_workspace_id.as_deref(), Some(ws_a));
    assert_eq!(corr_agent.data_workspace_slug.as_deref(), Some("ws-alpha"));

    // Ordre des capacités indépendant, mais modification d'un attribut extra ou du workspace change le digest
    let mut in_reordered = in_agent.clone();
    in_reordered.required_capabilities.reverse();
    assert_eq!(
        canonical_action_approval_digest("tenant-a", &in_reordered, &rules, &policy, 9_000)
            .unwrap(),
        corr_agent.approval_digest
    );
    let mut in_other_ws = in_agent.clone();
    in_other_ws.data_workspace_id = Some(Uuid::parse_str(ws_b).unwrap());
    assert_ne!(
        canonical_action_approval_digest("tenant-a", &in_other_ws, &rules, &policy, 9_000).unwrap(),
        corr_agent.approval_digest
    );
    let mut in_other_extra = in_agent.clone();
    in_other_extra
        .attributes
        .insert("resource_ref_custom".into(), "tampered".into());
    assert_ne!(
        canonical_action_approval_digest("tenant-a", &in_other_extra, &rules, &policy, 9_000)
            .unwrap(),
        corr_agent.approval_digest
    );
    assert_ne!(
        deterministic_approval_request_id("tenant-a", "eval-1", &corr_agent.approval_digest)
            .unwrap(),
        deterministic_approval_request_id("tenant-a", "eval-2", &corr_agent.approval_digest)
            .unwrap(),
    );

    // replay_worker, invocation, et principal
    let mut req_replay = base_v1_1_request("local_read", &[]);
    req_replay.subject.kind = "replay".into();
    req_replay.subject.replay_worker_id = Some("rw-9".into());
    req_replay.subject.canonical_key = "replay_worker:rw-9".into();
    let in_replay = NormalizedEvaluateInput::from_v1_1(&req_replay, &redactor).unwrap();
    let corr_replay =
        ApprovalV1Correlation::compute("tenant-a", &in_replay, &rules, &policy, 9_000).unwrap();
    assert_eq!(corr_replay.subject_key, "replay_worker:rw-9");

    let mut req_inv = base_v1_1_request("local_read", &[]);
    req_inv.subject.invocation_id = Some("inv-9".into());
    req_inv.subject.canonical_key = "invocation:inv-9".into();
    let in_inv = NormalizedEvaluateInput::from_v1_1(&req_inv, &redactor).unwrap();
    let corr_inv =
        ApprovalV1Correlation::compute("tenant-a", &in_inv, &rules, &policy, 9_000).unwrap();
    assert_eq!(corr_inv.subject_key, "invocation:inv-9");

    let in_principal =
        NormalizedEvaluateInput::from_v1_1(&base_v1_1_request("local_read", &[]), &redactor)
            .unwrap();
    let corr_principal =
        ApprovalV1Correlation::compute("tenant-a", &in_principal, &rules, &policy, 9_000).unwrap();
    assert_eq!(corr_principal.subject_key, "principal:alice");
    assert_eq!(corr_principal.mission_id, None);
    assert_eq!(corr_principal.data_workspace_id, None);

    // Roundtrip contrainte + recherche dans liste + refus stricts de falsification
    let constraint = corr_agent.to_guard_constraint();
    assert_eq!(constraint.kind, APPROVAL_V1_CONSTRAINT_KIND);
    let unrelated = GuardConstraintV1 {
        constraint_id: "other".into(),
        kind: "other.kind".into(),
        parameters: BTreeMap::new(),
        contradiction_group: None,
        continuous: false,
    };
    assert_eq!(
        ApprovalV1Correlation::from_constraints(&[unrelated.clone(), constraint.clone()]),
        Some(corr_agent.clone())
    );
    assert_eq!(ApprovalV1Correlation::from_constraints(&[unrelated]), None);

    let mut wrong_profile = constraint.clone();
    wrong_profile
        .parameters
        .insert("profile".into(), NONE_ACCEPTED_PROFILE_ID.into());
    assert_eq!(
        ApprovalV1Correlation::from_guard_constraint(&wrong_profile),
        None
    );

    let mut mismatched_id = constraint.clone();
    mismatched_id.constraint_id = "tampered-id".into();
    assert_eq!(
        ApprovalV1Correlation::from_guard_constraint(&mismatched_id),
        None
    );

    let mut bad_expiry = constraint.clone();
    bad_expiry
        .parameters
        .insert("expires_at_ms".into(), "not-a-number".into());
    assert_eq!(
        ApprovalV1Correlation::from_guard_constraint(&bad_expiry),
        None
    );

    for required_param in [
        "approval_request_id",
        "approval_digest",
        "evaluation_id",
        "tenant_id",
        "subject_key",
        "expires_at_ms",
    ] {
        let mut missing = constraint.clone();
        missing.parameters.remove(required_param);
        assert_eq!(
            ApprovalV1Correlation::from_guard_constraint(&missing),
            None,
            "paramètre manquant accepté: {required_param}"
        );
    }
}

#[test]
fn cldut_001_policy_validation_regles_locataire_et_rotation_hmac() {
    let mut rules = GuardV1PolicyRules::default();
    assert!(rules.validate().is_ok());

    rules.policy_revision = 0;
    assert!(rules.validate().is_err());
    rules.policy_revision = 1;

    rules.default_allow_ttl_ms = 0;
    assert!(rules.validate().is_err());
    rules.default_allow_ttl_ms = MAX_ALLOW_TTL_MS + 1;
    assert!(rules.validate().is_err());
    rules.default_allow_ttl_ms = MAX_ALLOW_TTL_MS;
    assert!(rules.validate().is_ok());

    rules.default_approval_ttl_ms = 0;
    assert!(rules.validate().is_err());
    rules.default_approval_ttl_ms = 1;

    rules.default_server_budget_ms = 99;
    assert!(rules.validate().is_err());
    rules.default_server_budget_ms = 60_001;
    assert!(rules.validate().is_err());
    rules.default_server_budget_ms = 100;
    assert!(rules.validate().is_ok());

    rules.jev_max_timeout_ms = 199;
    assert!(rules.validate().is_err());
    rules.jev_max_timeout_ms = 60_001;
    assert!(rules.validate().is_err());
    rules.jev_max_timeout_ms = 200;
    assert!(rules.validate().is_ok());

    rules.max_requests_per_second = 0;
    assert!(rules.validate().is_err());
    rules.max_requests_per_second = 1;

    for bad_url in [
        "http://admin.example.invalid",
        "https://user@admin.example.invalid",
        "https://user:pw@admin.example.invalid",
        "https://admin.example.invalid/?q=1",
        "https://admin.example.invalid/#frag",
        "not a url",
    ] {
        rules.external_admin_url = Some(bad_url.into());
        assert!(
            rules.validate().is_err(),
            "URL invalide acceptée: {bad_url}"
        );
    }
    rules.external_admin_url = Some("https://admin.example.invalid/console".into());
    assert!(rules.validate().is_ok());

    // GuardV1TenantConfig::validate & verify_hmac_hex (sans kid -> fallback actif/précédent)
    let mut tenant = GuardV1TenantConfig::default();
    assert!(tenant.validate().is_ok());
    assert!(!tenant.verify_hmac_hex(b"d\0", b"{}", &"a".repeat(64)));

    tenant.hmac_key = Some(vec![1u8; 15]);
    assert!(tenant.validate().is_err());
    tenant.hmac_key = None;
    tenant.hmac_key_id = Some("kid-1".into());
    assert!(tenant.validate().is_err());

    let k_active = synthetic_hmac_key("active");
    let k_prev = synthetic_hmac_key("prev");
    tenant.hmac_key = Some(k_active.clone());
    tenant.hmac_key_id = Some("bad kid!".into());
    assert!(tenant.validate().is_err());
    tenant.hmac_key_id = Some("k".repeat(65));
    assert!(tenant.validate().is_err());
    tenant.hmac_key_id = Some("kid-active".into());

    tenant.hmac_previous_keys = vec![GuardV1HmacKeyEntry {
        key_id: "kid-active".into(),
        key: k_prev.clone(),
    }];
    assert!(tenant.validate().is_err());
    tenant.hmac_previous_keys = vec![GuardV1HmacKeyEntry {
        key_id: "kid-prev".into(),
        key: vec![2u8; 15],
    }];
    assert!(tenant.validate().is_err());
    tenant.hmac_previous_keys = vec![GuardV1HmacKeyEntry {
        key_id: "bad kid".into(),
        key: k_prev.clone(),
    }];
    assert!(tenant.validate().is_err());
    tenant.hmac_previous_keys = vec![GuardV1HmacKeyEntry {
        key_id: "kid-prev".into(),
        key: k_prev.clone(),
    }];
    assert!(tenant.validate().is_ok());

    let sig_active = jcs::hmac_sha256_hex_with_domain(&k_active, b"d\0", b"{}").unwrap();
    let sig_prev = jcs::hmac_sha256_hex_with_domain(&k_prev, b"d\0", b"{}").unwrap();
    assert!(tenant.verify_hmac_hex(b"d\0", b"{}", &sig_active));
    assert!(tenant.verify_hmac_hex(b"d\0", b"{}", &sig_prev));
    assert!(!tenant.verify_hmac_hex(b"d\0", b"{}", &"0".repeat(64)));

    // Tokens machine, mTLS et peer_credentials
    tenant.runner_token = Some("runner tok with space".into());
    assert!(tenant.validate().is_err());
    tenant.runner_token = Some("r".repeat(4097));
    assert!(tenant.validate().is_err());
    tenant.runner_token = Some("same-token".into());
    tenant.viewer_token = Some("same-token".into());
    assert!(tenant.validate().is_err());
    tenant.viewer_token = Some("viewer-token".into());
    tenant.mtls_allowed_identities = vec!["bad\nid".into()];
    assert!(tenant.validate().is_err());
    tenant.mtls_allowed_identities = vec!["spiffe://cluster.invalid/ns/a/sa/b".into()];
    assert!(tenant.validate().is_ok());

    let peer = |id: &str, tok: &str, mtls: Vec<String>| GuardV1PeerCredentialConfig {
        peer_id: id.into(),
        role: GuardV1PeerRole::Runner,
        token: tok.into(),
        mtls_allowed_identities: mtls,
        required_contract_version: None,
    };
    tenant.peer_credentials = vec![peer("bad peer", "ptok-1", vec![])];
    assert!(tenant.validate().is_err());
    tenant.peer_credentials = vec![
        peer("peer-1", "ptok-1", vec![]),
        peer("peer-1", "ptok-2", vec![]),
    ];
    assert!(tenant.validate().is_err());
    tenant.peer_credentials = vec![peer("peer-1", "same-token", vec![])];
    assert!(tenant.validate().is_err());
    tenant.peer_credentials = vec![peer("peer-1", "bad tok", vec![])];
    assert!(tenant.validate().is_err());
    tenant.peer_credentials = vec![peer("peer-1", "ptok-1", vec![" ".into()])];
    assert!(tenant.validate().is_err());
    tenant.peer_credentials = (0..65)
        .map(|i| peer(&format!("peer-{i}"), &format!("ptok-{i}"), vec![]))
        .collect();
    assert!(tenant.validate().is_err());
    tenant.peer_credentials = vec![peer("peer-1", "ptok-1", vec!["cn:peer-1".into()])];
    assert!(tenant.validate().is_ok());

    // GuardV1Config::validate & path_prefix
    assert!(
        GuardV1Config::default()
            .with_default_hmac_key(vec![1; 15])
            .is_err()
    );
    let mut cfg = GuardV1Config::default()
        .with_default_hmac_key(k_active)
        .unwrap()
        .with_tenant("tenant-a", tenant);
    assert!(cfg.validate().is_ok());
    assert_eq!(
        cfg.for_tenant("tenant-a").hmac_key_id.as_deref(),
        Some("kid-active")
    );
    assert_eq!(cfg.for_tenant("unknown").hmac_key_id, None);

    for bad_prefix in [
        "no-slash",
        "/",
        "/trailing/",
        "/a/../b",
        "/bad space",
        &format!("/{}", "a".repeat(128)),
    ] {
        cfg.path_prefix = Some(bad_prefix.into());
        assert!(
            cfg.validate().is_err(),
            "préfixe invalide accepté: {bad_prefix}"
        );
    }
    cfg.path_prefix = Some("/guard_v1-api".into());
    assert!(cfg.validate().is_ok());
}

#[test]
fn cldut_001_policy_normalisation_v1_v1_1_et_coherence_sujet_workspace() {
    let redactor = Redactor::new(vec![]);
    let ws_a = "11111111-1111-4111-8111-111111111111";
    let ws_b = "22222222-2222-4222-8222-222222222222";

    // v1 : validation action_kind, deadline, ressources consécutives, approbation phase 2, workspace
    let mut v1 = base_v1_request("bad_kind", &[]);
    assert!(NormalizedEvaluateInput::from_v1(&v1, &redactor).is_err());

    v1 = base_v1_request("local_read", &[]);
    v1.attributes
        .insert("action_deadline_ms".into(), "0".into());
    assert!(matches!(
        NormalizedEvaluateInput::from_v1(&v1, &redactor),
        Err(WireValidationError::InvalidDeadline(_))
    ));

    v1 = base_v1_request("local_read", &["path:/workspace/a"]);
    v1.attributes.remove("resource_ref_0");
    v1.attributes
        .insert("resource_ref_1".into(), "path:/workspace/a".into());
    assert!(NormalizedEvaluateInput::from_v1(&v1, &redactor).is_err());

    // Attributs d'approbation partiels refusés ; tous fournis avec décision valide acceptés
    for partial_key in [
        "approval_id",
        "approval_decision",
        "approval_actor_id",
        "approval_digest",
    ] {
        let mut p = base_v1_request("local_read", &[]);
        p.attributes.insert(partial_key.into(), "val".into());
        assert!(NormalizedEvaluateInput::from_v1(&p, &redactor).is_err());
    }
    let mut v1_p2 = base_v1_request("local_read", &[]);
    v1_p2
        .attributes
        .insert("previous_evaluation_id".into(), "eval-prev".into());
    v1_p2
        .attributes
        .insert("approval_id".into(), "appr-1".into());
    v1_p2
        .attributes
        .insert("approval_decision".into(), "approved".into());
    v1_p2
        .attributes
        .insert("approval_actor_id".into(), "human:op".into());
    v1_p2
        .attributes
        .insert("approval_digest".into(), "sha256:aa".into());
    v1_p2
        .attributes
        .insert("approval_decided_at_ms".into(), "0".into());
    assert!(NormalizedEvaluateInput::from_v1(&v1_p2, &redactor).is_err());
    v1_p2
        .attributes
        .insert("approval_decided_at_ms".into(), "1234".into());
    let norm_p2 = NormalizedEvaluateInput::from_v1(&v1_p2, &redactor).unwrap();
    assert_eq!(
        norm_p2.approval_resolution.as_ref().unwrap().decided_at_ms,
        1234
    );

    // v1.1 : champs structurés, conflits data_workspace, capacités, limites, subject_kind
    let mut bad_ws = base_v1_1_request("local_read", &[]);
    bad_ws.subject.data_workspace_id = Some("00000000-0000-0000-0000-000000000000".into());
    assert!(NormalizedEvaluateInput::from_v1_1(&bad_ws, &redactor).is_err());
    bad_ws.subject.data_workspace_id = Some(format!(" {ws_a} "));
    assert!(NormalizedEvaluateInput::from_v1_1(&bad_ws, &redactor).is_err());
    bad_ws.subject.data_workspace_id = Some(ws_a.into());
    bad_ws
        .attributes
        .insert("data_workspace_id".into(), ws_b.into());
    assert!(NormalizedEvaluateInput::from_v1_1(&bad_ws, &redactor).is_err());

    let mut bad_slug = base_v1_1_request("local_read", &[]);
    bad_slug.subject.data_workspace_slug = Some("valid-slug".into());
    assert!(NormalizedEvaluateInput::from_v1_1(&bad_slug, &redactor).is_err());
    bad_slug.subject.data_workspace_id = Some(ws_a.into());
    bad_slug.subject.data_workspace_slug = Some("-bad".into());
    assert!(NormalizedEvaluateInput::from_v1_1(&bad_slug, &redactor).is_err());
    bad_slug.subject.data_workspace_slug = Some("BadUpper".into());
    assert!(NormalizedEvaluateInput::from_v1_1(&bad_slug, &redactor).is_err());
    bad_slug.subject.data_workspace_slug = Some("a".repeat(64));
    assert!(NormalizedEvaluateInput::from_v1_1(&bad_slug, &redactor).is_err());
    bad_slug.subject.data_workspace_slug = Some("ws-a".into());
    bad_slug
        .attributes
        .insert("data_workspace_slug".into(), "ws-b".into());
    assert!(NormalizedEvaluateInput::from_v1_1(&bad_slug, &redactor).is_err());
    bad_slug
        .attributes
        .insert("data_workspace_slug".into(), "ws-a".into());
    let ok_ws = NormalizedEvaluateInput::from_v1_1(&bad_slug, &redactor).unwrap();
    assert_eq!(ok_ws.data_workspace_slug.as_deref(), Some("ws-a"));

    let mut req = base_v1_1_request("local_read", &[]);
    req.subject.role_id = Some("dev".into());
    req.subject.role_version = Some(0);
    assert!(NormalizedEvaluateInput::from_v1_1(&req, &redactor).is_err());
    req.subject.role_version = None;
    assert!(NormalizedEvaluateInput::from_v1_1(&req, &redactor).is_err());
    req.subject.role_version = Some(1);
    let ok_role = NormalizedEvaluateInput::from_v1_1(&req, &redactor).unwrap();
    assert!(
        ok_role
            .subject_keys_for_revocation()
            .contains(&"role:dev@1".into())
    );

    let mut bad_cap = base_v1_1_request("local_read", &[]);
    bad_cap.isolation_requirements.required_capabilities = vec!["unknown_cap".into()];
    assert!(NormalizedEvaluateInput::from_v1_1(&bad_cap, &redactor).is_err());

    let mut bad_attr_subj = base_v1_1_request("local_read", &[]);
    bad_attr_subj
        .attributes
        .insert("principal_id".into(), "spoofed".into());
    assert!(NormalizedEvaluateInput::from_v1_1(&bad_attr_subj, &redactor).is_err());

    let mut bad_kind = base_v1_1_request("unknown_kind", &[]);
    assert!(NormalizedEvaluateInput::from_v1_1(&bad_kind, &redactor).is_err());
    bad_kind = base_v1_1_request("local_read", &[]);
    bad_kind.subject.kind = "other".into();
    assert!(NormalizedEvaluateInput::from_v1_1(&bad_kind, &redactor).is_err());
    bad_kind = base_v1_1_request("local_read", &[]);
    bad_kind.action_deadline_ms = 0;
    assert!(matches!(
        NormalizedEvaluateInput::from_v1_1(&bad_kind, &redactor),
        Err(WireValidationError::InvalidDeadline(_))
    ));
    bad_kind = base_v1_1_request("local_read", &[]);
    bad_kind.isolation_requirements.mode = "none".into();
    assert!(NormalizedEvaluateInput::from_v1_1(&bad_kind, &redactor).is_err());
    bad_kind = base_v1_1_request("local_read", &[]);
    bad_kind.resources = (0..65).map(|i| format!("path:/workspace/f{i}")).collect();
    bad_kind.resource_count = 65;
    assert!(NormalizedEvaluateInput::from_v1_1(&bad_kind, &redactor).is_err());

    // Incohérence subject_kind vs identifiants typés
    let mut bad_inconsistent = base_v1_1_request("local_read", &[]);
    bad_inconsistent.subject.kind = "control_plane".into();
    bad_inconsistent.subject.attempt_id = Some("att-1".into());
    assert!(NormalizedEvaluateInput::from_v1_1(&bad_inconsistent, &redactor).is_err());
    let mut bad_replay_in_inv = base_v1_1_request("local_read", &[]);
    bad_replay_in_inv.subject.replay_worker_id = Some("rw-1".into());
    bad_replay_in_inv.subject.canonical_key = "replay_worker:rw-1".into();
    assert!(NormalizedEvaluateInput::from_v1_1(&bad_replay_in_inv, &redactor).is_err());

    // cause_ref dans les clés de révocation + attempt_id valide
    let mut cause_req = base_v1_1_request("local_read", &[]);
    cause_req.subject.attempt_id = Some("att-1".into());
    cause_req.subject.cause_ref = "control_plane:cp-1".into();
    let cause_in = NormalizedEvaluateInput::from_v1_1(&cause_req, &redactor).unwrap();
    assert!(
        cause_in
            .subject_keys_for_revocation()
            .contains(&"control_plane:cp-1".into())
    );
    cause_req.subject.cause_ref = "replay_worker:rw-2".into();
    let cause_in2 = NormalizedEvaluateInput::from_v1_1(&cause_req, &redactor).unwrap();
    assert!(
        cause_in2
            .subject_keys_for_revocation()
            .contains(&"replay_worker:rw-2".into())
    );

    // approval_resolution v1.1 : note trop longue, décision invalide, decided_at <= 0, valide
    let mut app_req = base_v1_1_request("local_read", &[]);
    app_req.approval_resolution = Some(ApprovalResolutionV1_1 {
        approval_id: "appr-1".into(),
        previous_evaluation_id: "eval-0".into(),
        decision: "maybe".into(),
        actor_id: "human:op".into(),
        decided_at_ms: 100,
        note: Some("ok".into()),
        approval_digest: "sha256:aa".into(),
    });
    assert!(NormalizedEvaluateInput::from_v1_1(&app_req, &redactor).is_err());
    app_req.approval_resolution.as_mut().unwrap().decision = "denied".into();
    app_req.approval_resolution.as_mut().unwrap().decided_at_ms = 0;
    assert!(NormalizedEvaluateInput::from_v1_1(&app_req, &redactor).is_err());
    app_req.approval_resolution.as_mut().unwrap().decided_at_ms = 100;
    app_req.approval_resolution.as_mut().unwrap().note = Some("n".repeat(MAX_WIRE_STR_LEN + 1));
    assert!(NormalizedEvaluateInput::from_v1_1(&app_req, &redactor).is_err());
    app_req.approval_resolution.as_mut().unwrap().note = Some("valid note".into());
    assert!(NormalizedEvaluateInput::from_v1_1(&app_req, &redactor).is_ok());

    // target_scope avec segment excédentaire ou débordement u64
    let mut bad_scope = base_v1_1_request("local_read", &[]);
    bad_scope.target_scope = "global|scope_rev:1|policy_rev:2|extra:3".into();
    assert!(NormalizedEvaluateInput::from_v1_1(&bad_scope, &redactor).is_err());
    bad_scope.target_scope = "global|scope_rev:999999999999999999999999999|policy_rev:1".into();
    assert!(NormalizedEvaluateInput::from_v1_1(&bad_scope, &redactor).is_err());
}

#[test]
fn cldut_001_policy_evaluation_classes_effets_et_garde_ssrf() {
    let redactor = Redactor::new(vec![]);
    let eval_with =
        |req: &GuardEvaluateRequestV1_1, rules: &GuardV1PolicyRules, base: &Policy, now: i64| {
            let input = NormalizedEvaluateInput::from_v1_1(req, &redactor).unwrap();
            evaluate_static(&input, rules, base, now)
        };

    let strict = GuardV1PolicyRules {
        allowed_connectors: vec!["linear".into()],
        denied_connectors: vec!["blocked_conn".into()],
        allowed_egress_hosts: vec!["api.github.com".into(), "*.trusted.example".into()],
        denied_egress_hosts: vec!["evil.example".into()],
        allowed_model_providers: vec!["ollama".into()],
        model_local_only: true,
        ..GuardV1PolicyRules::default()
    };
    let review = GuardV1PolicyRules {
        profile: GuardProfileMode::Review,
        ..strict.clone()
    };
    let permissive = GuardV1PolicyRules {
        profile: GuardProfileMode::Permissive,
        ..strict.clone()
    };
    let base_policy = Policy {
        denied_executables: vec!["base_denied_bin".into()],
        allowed_argv: vec![vec!["/usr/local/bin/base_allowed_bin".into()]],
    };

    // Échéance dépassée exactement à now == action_deadline_ms
    let deadline_out = eval_with(
        &base_v1_1_request("local_read", &[]),
        &strict,
        &base_policy,
        5_000,
    );
    assert_eq!(deadline_out.decision, WireGuardDecision::Deny);
    assert_eq!(deadline_out.reason_code, "DEADLINE_EXPIRED");

    // Chemins refusés (.env.*, traversée, backslash, git mal formé, chemin vide)
    for bad_res in [
        "path:/workspace/.env.production",
        "path:/workspace/../etc/hosts",
        "path:/workspace\\sub",
        "path:",
        "git:/workspace/repo",
        "git:/workspace/repo:",
    ] {
        let out = eval_with(
            &base_v1_1_request("local_write", &[bad_res]),
            &strict,
            &base_policy,
            1_000,
        );
        assert_eq!(
            out.decision,
            WireGuardDecision::Deny,
            "ressource: {bad_res}"
        );
        assert_eq!(out.reason_code, "POLICY_DENY_RESOURCE");
    }

    // local_write : racine relative vs absolue, Review/Permissive, isolation standard
    assert_eq!(
        eval_with(
            &base_v1_1_request("local_write", &["path:workspace/rel"]),
            &strict,
            &base_policy,
            1_000
        )
        .decision,
        WireGuardDecision::RequireApproval
    );
    assert_eq!(
        eval_with(
            &base_v1_1_request("local_write", &["path:/outside/doc"]),
            &review,
            &base_policy,
            1_000
        )
        .decision,
        WireGuardDecision::RequireApproval
    );
    assert_eq!(
        eval_with(
            &base_v1_1_request("local_write", &["path:/outside/doc"]),
            &permissive,
            &base_policy,
            1_000
        )
        .decision,
        WireGuardDecision::Allow
    );
    assert_eq!(
        eval_with(
            &base_v1_1_request("local_write", &[]),
            &permissive,
            &base_policy,
            1_000
        )
        .decision,
        WireGuardDecision::Allow
    );
    let mut std_write = base_v1_1_request("local_write", &["path:/workspace/doc"]);
    std_write.isolation_requirements.mode = "standard".into();
    let out_iso = eval_with(&std_write, &strict, &base_policy, 1_000);
    assert_eq!(out_iso.decision, WireGuardDecision::RequireApproval);
    assert_eq!(out_iso.reason_code, "ISOLATION_REVIEW_REQUIRED");

    // process_exec : refusé par règles, refusé par base_policy, isolation standard, autorisé règles/base, hors liste, sans exécutable
    let mut exec_req = base_v1_1_request("process_exec", &[]);
    exec_req
        .attributes
        .insert("executable".into(), "/usr/bin/sudo".into());
    assert_eq!(
        eval_with(&exec_req, &strict, &base_policy, 1_000).reason_code,
        "POLICY_DENY_EXECUTABLE"
    );
    exec_req
        .attributes
        .insert("executable".into(), "/opt/base_denied_bin".into());
    assert_eq!(
        eval_with(&exec_req, &strict, &base_policy, 1_000).reason_code,
        "POLICY_DENY_EXECUTABLE"
    );
    exec_req
        .attributes
        .insert("executable".into(), "cargo".into());
    assert_eq!(
        eval_with(&exec_req, &strict, &base_policy, 1_000).decision,
        WireGuardDecision::Allow
    );
    exec_req.isolation_requirements.mode = "standard".into();
    assert_eq!(
        eval_with(&exec_req, &strict, &base_policy, 1_000).reason_code,
        "POLICY_DENY_ISOLATION"
    );
    exec_req.isolation_requirements.mode = "strict".into();
    exec_req
        .attributes
        .insert("executable".into(), "base_allowed_bin".into());
    assert_eq!(
        eval_with(&exec_req, &strict, &base_policy, 1_000).decision,
        WireGuardDecision::Allow
    );
    exec_req
        .attributes
        .insert("executable".into(), "custom_unknown_tool".into());
    let out_custom = eval_with(&exec_req, &strict, &base_policy, 1_000);
    assert_eq!(out_custom.decision, WireGuardDecision::RequireApproval);
    assert!(out_custom.consult_jev);

    let mut no_exec = base_v1_1_request("process_exec", &[]);
    assert_eq!(
        eval_with(&no_exec, &strict, &base_policy, 1_000).decision,
        WireGuardDecision::RequireApproval
    );
    no_exec.isolation_requirements.mode = "standard".into();
    assert_eq!(
        eval_with(&no_exec, &strict, &base_policy, 1_000).reason_code,
        "POLICY_DENY_ISOLATION"
    );

    // terminal_input
    assert_eq!(
        eval_with(
            &base_v1_1_request("terminal_input", &[]),
            &strict,
            &base_policy,
            1_000
        )
        .decision,
        WireGuardDecision::RequireApproval
    );
    let mut term_ok = base_v1_1_request("terminal_input", &["terminal:term-1"]);
    assert_eq!(
        eval_with(&term_ok, &strict, &base_policy, 1_000).decision,
        WireGuardDecision::Allow
    );
    term_ok.isolation_requirements.mode = "standard".into();
    assert_eq!(
        eval_with(&term_ok, &strict, &base_policy, 1_000).reason_code,
        "ISOLATION_REVIEW_REQUIRED"
    );
    term_ok.isolation_requirements.mode = "strict".into();
    term_ok.subject.kind = "control_plane".into();
    assert_eq!(
        eval_with(&term_ok, &strict, &base_policy, 1_000).decision,
        WireGuardDecision::RequireApproval
    );

    // git_local_write et git_remote
    let mut glw = base_v1_1_request("git_local_write", &["git:/workspace/repo:main"]);
    assert_eq!(
        eval_with(&glw, &strict, &base_policy, 1_000).decision,
        WireGuardDecision::RequireApproval
    );
    glw.resources = vec!["git:/workspace/repo:topic".into()];
    glw.verb = "git.reset_hard".into();
    assert_eq!(
        eval_with(&glw, &strict, &base_policy, 1_000).decision,
        WireGuardDecision::RequireApproval
    );
    glw.verb = "git.rebase".into();
    assert_eq!(
        eval_with(&glw, &strict, &base_policy, 1_000).decision,
        WireGuardDecision::RequireApproval
    );

    let mut grem = base_v1_1_request("git_remote", &["git:/workspace/repo:main"]);
    grem.verb = "git.push".into();
    assert_eq!(
        eval_with(&grem, &strict, &base_policy, 1_000).decision,
        WireGuardDecision::Deny
    );
    grem.resources = vec!["git:/workspace/repo:topic".into()];
    grem.verb = "git.force_push".into();
    assert_eq!(
        eval_with(&grem, &strict, &base_policy, 1_000).decision,
        WireGuardDecision::Deny
    );
    grem.verb = "git.fetch".into();
    assert_eq!(
        eval_with(&grem, &strict, &base_policy, 1_000).decision,
        WireGuardDecision::Allow
    );
    grem.verb = "git.ls_remote".into();
    assert_eq!(
        eval_with(&grem, &strict, &base_policy, 1_000).decision,
        WireGuardDecision::Allow
    );
    grem.verb = "git.push".into();
    assert_eq!(
        eval_with(&grem, &strict, &base_policy, 1_000).decision,
        WireGuardDecision::RequireApproval
    );
    assert_eq!(
        eval_with(&grem, &permissive, &base_policy, 1_000).decision,
        WireGuardDecision::Allow
    );

    // connector_read et connector_write
    assert_eq!(
        eval_with(
            &base_v1_1_request("connector_read", &["connector:blocked_conn:item"]),
            &strict,
            &base_policy,
            1_000
        )
        .decision,
        WireGuardDecision::Deny
    );
    assert_eq!(
        eval_with(
            &base_v1_1_request("connector_read", &["connector:linear:issue-1"]),
            &strict,
            &base_policy,
            1_000
        )
        .decision,
        WireGuardDecision::Allow
    );
    assert_eq!(
        eval_with(
            &base_v1_1_request("connector_read", &["connector:other:item"]),
            &strict,
            &base_policy,
            1_000
        )
        .decision,
        WireGuardDecision::RequireApproval
    );
    assert_eq!(
        eval_with(
            &base_v1_1_request("connector_write", &["connector:blocked_conn:item"]),
            &strict,
            &base_policy,
            1_000
        )
        .decision,
        WireGuardDecision::Deny
    );
    let mut replay_cw = base_v1_1_request("connector_write", &["connector:linear:issue-1"]);
    replay_cw.subject.kind = "replay".into();
    assert_eq!(
        eval_with(&replay_cw, &strict, &base_policy, 1_000).decision,
        WireGuardDecision::Deny
    );
    assert_eq!(
        eval_with(
            &base_v1_1_request("connector_write", &["connector:linear:issue-1"]),
            &strict,
            &base_policy,
            1_000
        )
        .decision,
        WireGuardDecision::Allow
    );
    assert_eq!(
        eval_with(
            &base_v1_1_request("connector_write", &["connector:other:item"]),
            &strict,
            &base_policy,
            1_000
        )
        .decision,
        WireGuardDecision::RequireApproval
    );
    assert_eq!(
        eval_with(
            &base_v1_1_request("connector_write", &["connector:other:item"]),
            &permissive,
            &base_policy,
            1_000
        )
        .decision,
        WireGuardDecision::Allow
    );

    // browser_action
    let mut br = base_v1_1_request("browser_action", &["net:api.github.com:443"]);
    br.verb = "browser.submit_form".into();
    assert_eq!(
        eval_with(&br, &strict, &base_policy, 1_000).decision,
        WireGuardDecision::RequireApproval
    );
    br.verb = "browser.click".into();
    assert_eq!(
        eval_with(&br, &strict, &base_policy, 1_000).decision,
        WireGuardDecision::Allow
    );
    br.resources = vec!["net:unlisted.example:443".into()];
    assert_eq!(
        eval_with(&br, &strict, &base_policy, 1_000).decision,
        WireGuardDecision::RequireApproval
    );
    assert_eq!(
        eval_with(&br, &permissive, &base_policy, 1_000).decision,
        WireGuardDecision::Allow
    );

    // model_dispatch : référence incomplète, absente sous contrainte, fournisseur refusé
    assert_eq!(
        eval_with(
            &base_v1_1_request("model_dispatch", &["model:ollama:only_two"]),
            &strict,
            &base_policy,
            1_000
        )
        .decision,
        WireGuardDecision::Deny
    );
    assert_eq!(
        eval_with(
            &base_v1_1_request("model_dispatch", &[]),
            &strict,
            &base_policy,
            1_000
        )
        .decision,
        WireGuardDecision::Deny
    );
    assert_eq!(
        eval_with(
            &base_v1_1_request("model_dispatch", &["model:other:m1:local_only"]),
            &strict,
            &base_policy,
            1_000
        )
        .decision,
        WireGuardDecision::Deny
    );
    assert_eq!(
        eval_with(
            &base_v1_1_request("model_dispatch", &[]),
            &GuardV1PolicyRules::default(),
            &base_policy,
            1_000
        )
        .decision,
        WireGuardDecision::Allow
    );

    // network_egress + wildcard + anti-SSRF + hôtes mal formés
    assert_eq!(
        eval_with(
            &base_v1_1_request("network_egress", &[]),
            &strict,
            &base_policy,
            1_000
        )
        .reason_code,
        "POLICY_DENY_NETWORK"
    );
    let mut std_net = base_v1_1_request("network_egress", &["net:api.github.com:443"]);
    std_net.isolation_requirements.mode = "standard".into();
    assert_eq!(
        eval_with(&std_net, &strict, &base_policy, 1_000).reason_code,
        "POLICY_DENY_ISOLATION"
    );
    assert_eq!(
        eval_with(
            &base_v1_1_request("network_egress", &["net:sub.trusted.example:443"]),
            &strict,
            &base_policy,
            1_000
        )
        .decision,
        WireGuardDecision::Allow
    );
    assert_eq!(
        eval_with(
            &base_v1_1_request("network_egress", &["net:evil.example:443"]),
            &strict,
            &base_policy,
            1_000
        )
        .reason_code,
        "POLICY_DENY_NETWORK"
    );
    assert_eq!(
        eval_with(
            &base_v1_1_request("network_egress", &["net:other.example:443"]),
            &strict,
            &base_policy,
            1_000
        )
        .decision,
        WireGuardDecision::RequireApproval
    );
    assert_eq!(
        eval_with(
            &base_v1_1_request("network_egress", &["net:other.example:443"]),
            &permissive,
            &base_policy,
            1_000
        )
        .decision,
        WireGuardDecision::Allow
    );
    for malformed_net in [
        "net:",
        "net:bad host",
        "net:[2001:db8::1]:badport",
        "net:a..b.example:443",
        &format!("net:{}.example:443", "a".repeat(64)),
        &format!("net:{}:443", "a.".repeat(130)),
    ] {
        assert_eq!(
            eval_with(
                &base_v1_1_request("network_egress", &[malformed_net]),
                &strict,
                &base_policy,
                1_000
            )
            .reason_code,
            "POLICY_DENY_NETWORK",
            "hôte mal formé non bloqué: {malformed_net}"
        );
    }

    for ssrf in [
        "",
        "sub.localhost",
        "metadata.goog",
        "instance-data",
        "db.ns.svc.cluster.local",
        "db.cluster.local",
        "api.svc",
        "svc.internal",
        "box.local",
        "router.home.arpa",
        "nas.lan",
        "intranet.corp",
        "host.localdomain",
        "singlelabel",
    ] {
        assert!(is_ssrf_sensitive_host(ssrf), "SSRF manqué: {ssrf}");
    }
}

#[test]
fn cldut_001_kill_switch_perimetres_course_et_isolation_tenants() {
    let ks = KillSwitchCoordinator::new();
    let mut rx = ks.subscribe();
    let cb_hits = Arc::new(AtomicUsize::new(0));
    let cb_ref = Arc::clone(&cb_hits);
    ks.register_callback(Arc::new(move |_rec, permits| {
        cb_ref.fetch_add(permits.len().max(1), Ordering::SeqCst);
    }));

    let ws_a = Uuid::new_v4();
    let ws_b = Uuid::new_v4();
    let m_late = Uuid::new_v4();
    let m_subj = Uuid::new_v4();

    // 1. ProjectSubject : strictement limité à (tenant-a, proj-1)
    let proj_rec = KillSwitchRecord {
        revocation_id: "rev-proj-1".into(),
        scope: KillSwitchScope::ProjectSubject {
            tenant_id: "tenant-a".into(),
            project_id: "proj-1".into(),
            subject_kind: "agent".into(),
            subject_key: "agent:ag-1".into(),
        },
        reason: "project_only".into(),
        actor_id: "op".into(),
        revoked_at_ms: 100,
    };
    assert_eq!(proj_rec.scope.data_workspace_id(), None);
    ks.activate(proj_rec);
    assert!(
        ks.is_subject_revoked_in_project("tenant-a", &["agent:ag-1".into()], Some("proj-1"))
            .is_some()
    );
    assert!(
        ks.is_subject_revoked_in_project("tenant-a", &["agent:ag-1".into()], Some("proj-2"))
            .is_none()
    );
    assert!(
        ks.is_subject_revoked("tenant-a", &["agent:ag-1".into()])
            .is_none()
    );
    assert!(
        ks.is_subject_revoked_in_project("tenant-b", &["agent:ag-1".into()], Some("proj-1"))
            .is_none()
    );

    // 2. DataWorkspace : isole les espaces frères et les autres locataires
    let ws_scope = KillSwitchScope::DataWorkspace {
        tenant_id: "tenant-a".into(),
        data_workspace_id: ws_a,
    };
    assert_eq!(ws_scope.data_workspace_id(), Some(ws_a));
    ks.activate(KillSwitchRecord {
        revocation_id: "rev-ws-a".into(),
        scope: ws_scope,
        reason: "ws_stop".into(),
        actor_id: "op".into(),
        revoked_at_ms: 200,
    });
    assert!(ks.is_data_workspace_revoked("tenant-a", ws_a).is_some());
    assert!(ks.is_data_workspace_revoked("tenant-a", ws_b).is_none());
    assert!(ks.is_data_workspace_revoked("tenant-b", ws_a).is_none());

    // 3. Mission révoquée AVANT bind_mission_egress -> propagation immédiate sur liaison tardive
    ks.bind_mission_egress("tenant-a", m_late, None, Some(""), None);
    ks.activate(KillSwitchRecord {
        revocation_id: "rev-late-m".into(),
        scope: KillSwitchScope::Mission {
            tenant_id: "tenant-a".into(),
            mission_id: m_late,
        },
        reason: "pre_bind".into(),
        actor_id: "op".into(),
        revoked_at_ms: 300,
    });
    ks.bind_mission_egress("tenant-a", m_late, None, None, None);
    ks.bind_mission_egress(
        "tenant-a",
        m_late,
        Some("late-sess"),
        Some("late-worker"),
        Some("late-attempt"),
    );
    assert!(ks.is_egress_revoked("tenant-a", "late-sess", "other", None));
    assert!(ks.is_egress_revoked("tenant-a", "other", "late-worker", None));
    assert!(ks.is_egress_revoked("tenant-a", "other", "other", Some("late-attempt")));
    assert!(ks.is_egress_revoked("tenant-a", &m_late.to_string(), "other", None));
    assert!(ks.is_egress_revoked("tenant-a", "other", &m_late.to_string(), None));
    let other_uuid = Uuid::new_v4();
    assert!(!ks.is_egress_revoked(
        "tenant-a",
        &other_uuid.to_string(),
        &other_uuid.to_string(),
        None
    ));
    assert!(
        ks.is_subject_revoked("tenant-a", &[format!("mission:{m_late}")])
            .is_some()
    );
    assert!(
        ks.is_subject_revoked(
            "tenant-a",
            &["mission:not-a-uuid".into(), format!("mission:{other_uuid}")]
        )
        .is_none()
    );

    // Course sur track_active_egress_permit_checked : retourne true et notifie le callback
    let hits_before = cb_hits.load(Ordering::SeqCst);
    let raced = ks.track_active_egress_permit_checked(
        "tenant-a",
        &egress_binding("late-sess", "w", "a"),
        "permit-raced",
        "dec-raced",
    );
    assert!(raced);
    assert!(ks.is_permit_revoked("tenant-a", "permit-raced"));
    assert!(cb_hits.load(Ordering::SeqCst) > hits_before);

    // 4. Subject : mission:<uuid> (avec et sans binding), malformed, agent:, tenant:<autre> ignoré, tenant:<même> révoque
    let m_unbound = Uuid::new_v4();
    ks.activate(KillSwitchRecord {
        revocation_id: "rev-subj-mission-unbound".into(),
        scope: KillSwitchScope::Subject {
            tenant_id: "tenant-a".into(),
            subject_kind: "mission".into(),
            subject_key: format!("mission:{m_unbound}"),
        },
        reason: "subj_mission_unbound".into(),
        actor_id: "op".into(),
        revoked_at_ms: 390,
    });
    assert!(ks.is_mission_revoked("tenant-a", m_unbound).is_some());

    ks.activate(KillSwitchRecord {
        revocation_id: "rev-subj-mission-nonuuid".into(),
        scope: KillSwitchScope::Subject {
            tenant_id: "tenant-a".into(),
            subject_kind: "mission".into(),
            subject_key: "mission:not-a-uuid".into(),
        },
        reason: "subj_mission_nonuuid".into(),
        actor_id: "op".into(),
        revoked_at_ms: 392,
    });
    ks.activate(KillSwitchRecord {
        revocation_id: "rev-subj-nocolon".into(),
        scope: KillSwitchScope::Subject {
            tenant_id: "tenant-a".into(),
            subject_kind: "agent".into(),
            subject_key: "nocolon".into(),
        },
        reason: "no_colon".into(),
        actor_id: "op".into(),
        revoked_at_ms: 394,
    });
    ks.activate(KillSwitchRecord {
        revocation_id: "rev-subj-emptysuffix".into(),
        scope: KillSwitchScope::Subject {
            tenant_id: "tenant-a".into(),
            subject_kind: "agent".into(),
            subject_key: "agent:".into(),
        },
        reason: "empty_suffix".into(),
        actor_id: "op".into(),
        revoked_at_ms: 396,
    });

    ks.bind_mission_egress(
        "tenant-a",
        m_subj,
        Some("ms-sess"),
        Some("ms-worker"),
        Some("ms-att"),
    );
    ks.activate(KillSwitchRecord {
        revocation_id: "rev-subj-mission".into(),
        scope: KillSwitchScope::Subject {
            tenant_id: "tenant-a".into(),
            subject_kind: "mission".into(),
            subject_key: format!("mission:{m_subj}"),
        },
        reason: "subj_mission".into(),
        actor_id: "op".into(),
        revoked_at_ms: 400,
    });
    assert!(ks.is_mission_revoked("tenant-a", m_subj).is_some());
    assert!(ks.is_egress_revoked("tenant-a", "ms-sess", "x", None));
    assert!(ks.is_egress_revoked("tenant-a", "x", "ms-worker", None));
    assert!(ks.is_egress_revoked("tenant-a", "x", "x", Some("ms-att")));

    ks.activate(KillSwitchRecord {
        revocation_id: "rev-subj-agent".into(),
        scope: KillSwitchScope::Subject {
            tenant_id: "tenant-a".into(),
            subject_kind: "agent".into(),
            subject_key: "agent:ag-egress".into(),
        },
        reason: "subj_agent".into(),
        actor_id: "op".into(),
        revoked_at_ms: 410,
    });
    assert!(ks.is_egress_revoked("tenant-a", "ag-egress", "x", None));

    // Subject tenant avec mauvais tenant_id ne doit PAS révoquer le locataire ; avec même tenant_id si
    ks.activate(KillSwitchRecord {
        revocation_id: "rev-subj-wrong-tenant".into(),
        scope: KillSwitchScope::Subject {
            tenant_id: "tenant-a".into(),
            subject_kind: "tenant".into(),
            subject_key: "tenant:tenant-b".into(),
        },
        reason: "mismatch".into(),
        actor_id: "op".into(),
        revoked_at_ms: 420,
    });
    assert!(ks.is_tenant_revoked("tenant-a").is_none());
    assert!(ks.is_tenant_revoked("tenant-b").is_none());

    ks.activate(KillSwitchRecord {
        revocation_id: "rev-subj-same-tenant".into(),
        scope: KillSwitchScope::Subject {
            tenant_id: "tenant-d".into(),
            subject_kind: "tenant".into(),
            subject_key: "tenant:tenant-d".into(),
        },
        reason: "self_tenant".into(),
        actor_id: "op".into(),
        revoked_at_ms: 430,
    });
    assert!(ks.is_tenant_revoked("tenant-d").is_some());

    // 5. WorkerEgress : session seule puis worker seul coupent les permis suivis
    assert!(!ks.track_active_egress_permit_checked(
        "tenant-b",
        &egress_binding("sess-b", "worker-b", "att-b"),
        "permit-b-live",
        "dec-b",
    ));
    assert!(!ks.track_active_egress_permit_checked(
        "tenant-b",
        &egress_binding("sess-b2", "worker-b2", "att-b2"),
        "permit-b-live2",
        "dec-b2",
    ));
    let summary_we = ks.activate(KillSwitchRecord {
        revocation_id: "rev-we-b".into(),
        scope: KillSwitchScope::WorkerEgress {
            tenant_id: "tenant-b".into(),
            session_id: "sess-b".into(),
            worker_id: "".into(),
        },
        reason: "pod_destroyed".into(),
        actor_id: "op".into(),
        revoked_at_ms: 500,
    });
    assert_eq!(summary_we.revoked_permit_ids, vec!["permit-b-live"]);
    assert!(ks.is_permit_revoked("tenant-b", "permit-b-live"));
    let summary_we2 = ks.activate(KillSwitchRecord {
        revocation_id: "rev-we-b2".into(),
        scope: KillSwitchScope::WorkerEgress {
            tenant_id: "tenant-b".into(),
            session_id: "".into(),
            worker_id: "worker-b2".into(),
        },
        reason: "worker_destroyed".into(),
        actor_id: "op".into(),
        revoked_at_ms: 510,
    });
    assert_eq!(summary_we2.revoked_permit_ids, vec!["permit-b-live2"]);
    assert!(ks.is_permit_revoked("tenant-b", "permit-b-live2"));

    // 6. Tenant : coupe tout sur tenant-a sans affecter tenant-c
    ks.activate(KillSwitchRecord {
        revocation_id: "rev-tenant-a".into(),
        scope: KillSwitchScope::Tenant {
            tenant_id: "tenant-a".into(),
        },
        reason: "kill_tenant".into(),
        actor_id: "op".into(),
        revoked_at_ms: 600,
    });
    assert!(ks.is_tenant_revoked("tenant-a").is_some());
    assert!(ks.is_data_workspace_revoked("tenant-a", ws_b).is_some());
    assert!(ks.is_mission_revoked("tenant-a", Uuid::new_v4()).is_some());
    assert!(
        ks.is_subject_revoked("tenant-a", &["principal:anyone".into()])
            .is_some()
    );
    assert!(ks.is_permit_revoked("tenant-a", "any-permit"));
    assert!(ks.is_egress_revoked("tenant-a", "any", "any", None));
    assert!(ks.is_tenant_revoked("tenant-c").is_none());

    // Diffusion broadcast et snapshot active_records filtré et trié par date décroissante
    assert!(rx.try_recv().is_ok());
    let all_records = ks.active_records(None);
    assert_eq!(all_records[0].revocation_id, "rev-tenant-a");
    let only_b = ks.active_records(Some("tenant-b"));
    assert_eq!(only_b.len(), 2);
    assert_eq!(only_b[0].revocation_id, "rev-we-b2");
    assert_eq!(only_b[1].revocation_id, "rev-we-b");
}
