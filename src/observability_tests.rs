use super::*;

#[test]
fn sanitize_log_value_recursively_masks_nested_secrets_and_hashes_pii() {
    let fake_bao = format!("{}{}", "hvs.", "CAESIFakeToken123456");
    let input = json!({
        "password": "secret-top-password",
        "actor_sub": "sub-alice-123",
        "target_subject": "sub-bob-456",
        "automountServiceAccountToken": false,
        "nested": {
            "client_secret": "nested-client-secret",
            "note": format!("email alice@corp.example {fake_bao}"),
            "argv": ["cli", "--api-key", "flag-secret-999", "--safe", "ok"]
        },
        "count": 42
    });
    let safe = sanitize_log_value(None, &input);
    assert_eq!(safe["password"], "[REDACTED]");
    assert_eq!(safe["automountServiceAccountToken"], false);
    assert!(
        safe["actor_sub"]
            .as_str()
            .is_some_and(|s| s.starts_with("sha256:") && !s.contains("alice"))
    );
    assert!(
        safe["target_subject"]
            .as_str()
            .is_some_and(|s| s.starts_with("sha256:") && !s.contains("bob"))
    );
    assert_eq!(safe["nested"]["client_secret"], "[REDACTED]");
    let note = safe["nested"]["note"].as_str().unwrap_or("");
    assert!(!note.contains("alice@corp.example"));
    assert!(!note.contains("CAESIFakeToken123456"));
    assert_eq!(safe["nested"]["argv"][2], "[REDACTED]");
    assert_eq!(safe["nested"]["argv"][4], "ok");
    assert_eq!(safe["count"], 42);
}

#[test]
fn request_id_accepts_1_to_128_rejects_secrets_and_generates_uuidv4() {
    assert_eq!(parse_valid_request_id("x"), Some("x"));
    assert_eq!(parse_valid_request_id(""), None);
    let s128 = "a".repeat(128);
    assert_eq!(parse_valid_request_id(&s128), Some(s128.as_str()));
    assert_eq!(parse_valid_request_id(&"a".repeat(129)), None);
    for (prefix, suffix) in [
        ("sk-", "1234567890abcdef"),
        ("hvs.", "CAESIFake12345"),
        ("hvb.", "Fake12345678"),
        ("hvr.", "Fake12345678"),
        ("ghp_", "Fake12345678"),
        ("glpat-", "Fake123456"),
        ("xoxb-", "Fake123456"),
        ("eyJ", "hbGciOiJIUzI1NiJ9"),
        ("AGE-SECRET-KEY-", "1ABC"),
    ] {
        let secret = format!("{prefix}{suffix}");
        assert_eq!(parse_valid_request_id(&secret), None);
    }
    let id = generate_request_id();
    let parsed = Uuid::parse_str(&id).expect("valid uuid");
    assert_eq!(parsed.get_version_num(), 4);
}

#[test]
fn current_correlation_helpers_fall_back_to_fresh_and_apply_headers() {
    assert!(current_correlation().is_none());
    let mut headers = HeaderMap::new();
    apply_current_correlation_to_headers(&mut headers);
    assert!(headers.contains_key(HEADER_REQUEST_ID));
    assert!(headers.contains_key(HEADER_TRACEPARENT));
    let req = apply_current_correlation(reqwest::Client::new().get("http://127.0.0.1/"))
        .build()
        .expect("build request");
    assert!(req.headers().contains_key(HEADER_REQUEST_ID));
    assert!(req.headers().contains_key(HEADER_TRACEPARENT));
}

#[test]
fn default_error_codes_include_422_and_428_and_system_actors() {
    assert_eq!(
        default_error_code(StatusCode::UNPROCESSABLE_ENTITY),
        Some("HTTP_422_UNPROCESSABLE_ENTITY")
    );
    assert_eq!(
        default_error_code(StatusCode::PRECONDITION_REQUIRED),
        Some("HTTP_428_PRECONDITION_REQUIRED")
    );
    let empty = HeaderMap::new();
    assert_eq!(infer_actor_type("/readyz", &empty), "system");
    assert_eq!(infer_actor_type("/version", &empty), "system");
    assert_eq!(infer_actor_type("/livez", &empty), "system");
}
