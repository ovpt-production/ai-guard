//! M333 Backend Uniformity Permanent Contract Suite — Core Gateway, RFC 7807,
//! Exemptions, Panic Safety Net & Recursive Log Redaction (Points 4, 5 & 6).

#![cfg(unix)]

use agentsandbox::{
    aifm::{
        AifmAllowedImageV1, AifmClock, AifmErrorEnvelopeV1, AifmMachineCredentialConfig,
        AifmMachineRole, AifmService, AifmServiceRuntimeOptions,
    },
    api::{GatewayState, dashboard_router_with_options, gateway_router},
    audit::Store,
    build_identity::DeploymentMode,
    control_fs::PrivateFile,
    guard_v1::{
        policy::{GuardProfileMode, GuardV1Config, GuardV1PolicyRules, GuardV1TenantConfig},
        wire::GuardErrorResponseV1,
    },
    observability::{
        HEADER_REQUEST_ID, LogCaptureGuard, SERVICE_GATEWAY, generate_request_id,
        http_observability_middleware, log_service_event, parse_valid_request_id,
        sanitize_log_text,
    },
    policy::Policy,
    problem_details::{
        PROBLEM_JSON_CONTENT_TYPE, ProblemDetailsPolicy, rfc7807_and_panic_middleware,
    },
    redaction::Redactor,
    runtime::kubernetes::{KubernetesAuthorityV1, KubernetesCredentials, KubernetesJobBackend},
};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Method, Request, StatusCode, header},
    middleware,
    response::Response,
    routing::get,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{fs, os::unix::fs::PermissionsExt, path::Path, sync::Arc};
use tempfile::TempDir;
use tokio::net::TcpListener;
use tower::ServiceExt;
use uuid::Uuid;

static LOG_SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

const RUNNER_TOKEN: &str = "m333-runner-token-0123456789abcdef";
const VIEWER_TOKEN: &str = "m333-viewer-token-0123456789abcdef";

fn private_tempdir() -> TempDir {
    let base = fs::canonicalize(std::env::temp_dir()).unwrap();
    let dir = TempDir::new_in(base).unwrap();
    fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700)).unwrap();
    dir
}

fn write_private_file(path: &Path, content: &[u8]) {
    fs::write(path, content).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
}

fn test_gateway_state(dir: &TempDir) -> GatewayState {
    let store = Store::open(
        &dir.path().join("m333-gw.sqlite"),
        Redactor::new(Vec::new()),
        10_000,
    )
    .unwrap();
    GatewayState::new(
        Arc::new(store),
        RUNNER_TOKEN.into(),
        VIEWER_TOKEN.into(),
        Policy::default(),
        None,
        Redactor::new(Vec::new()),
    )
}

async fn send_oneshot(
    app: &Router,
    req: Request<Body>,
) -> (StatusCode, header::HeaderMap, Vec<u8>) {
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let headers = resp.headers().clone();
    let bytes = to_bytes(resp.into_body(), 8192).await.unwrap().to_vec();
    (status, headers, bytes)
}

fn assert_canonical_m333_http_log(raw: &str) -> Value {
    assert!(!raw.contains('\n') && !raw.contains('\x1b'));
    let obj: Value = serde_json::from_str(raw).expect("valid JSON line");
    let ts = obj["timestamp"].as_str().expect("timestamp");
    assert!(ts.ends_with('Z') && ts.contains('T'));
    let level = obj["level"].as_str().expect("level");
    assert!(matches!(level, "debug" | "info" | "warn" | "error"));
    for field in ["service", "version", "event", "message", "request_id"] {
        assert!(
            obj[field].as_str().is_some_and(|s| !s.is_empty()),
            "{field}"
        );
    }
    assert!(obj["trace_id"].as_str().is_some_and(|s| s.len() == 32));
    assert!(obj["span_id"].as_str().is_some_and(|s| s.len() == 16));
    assert_eq!(obj["method"], obj["http_method"]);
    assert_eq!(obj["path"], obj["http_path"]);
    assert_eq!(obj["status"], obj["http_status"]);
    let path = obj["path"].as_str().expect("path");
    assert!(!path.contains('?'), "path must never carry query: {path}");
    let status = obj["status"].as_u64().expect("status u64");
    let expected = if status >= 500 {
        "error"
    } else if status >= 400 {
        "warn"
    } else {
        "info"
    };
    assert_eq!(level, expected, "wrong log level for {status}: {obj}");
    obj
}

fn build_aifm_fixture(dir: &TempDir) -> (Arc<AifmService>, Uuid) {
    struct FixedClock;
    impl AifmClock for FixedClock {
        fn now_unix(&self) -> i64 {
            1_760_000_000
        }
        fn now_unix_millis(&self) -> i64 {
            1_760_000_000_000
        }
    }
    let aifm_dir = dir.path().join("aifm-state");
    fs::create_dir_all(&aifm_dir).unwrap();
    fs::set_permissions(&aifm_dir, fs::Permissions::from_mode(0o700)).unwrap();
    let (ca_key, ca_pem) = (dir.path().join("k8s-ca.key"), dir.path().join("k8s-ca.pem"));
    let (k8s_tok, cred_tok) = (dir.path().join("k8s-tok"), dir.path().join("aifm-cred"));
    let status = std::process::Command::new("openssl")
        .args([
            "req",
            "-x509",
            "-newkey",
            "ec",
            "-pkeyopt",
            "ec_paramgen_curve:prime256v1",
            "-nodes",
            "-keyout",
            ca_key.to_str().unwrap(),
            "-out",
            ca_pem.to_str().unwrap(),
            "-subj",
            "/CN=m333-test-ca",
            "-days",
            "1",
        ])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .expect("openssl available");
    assert!(status.success(), "openssl CA generation failed");
    fs::set_permissions(&ca_pem, fs::Permissions::from_mode(0o600)).unwrap();
    write_private_file(&k8s_tok, b"m333-k8s-static-token-0123456789");
    write_private_file(&cred_tok, b"m333-aifm-cred-token-0123456789abcdef0123");
    let ca_sha = hex::encode(Sha256::digest(fs::read(&ca_pem).unwrap()));
    let (installation_id, tenant_id) = (Uuid::new_v4(), Uuid::new_v4());
    let authority = KubernetesAuthorityV1::new(
        Uuid::new_v4(),
        "https://127.0.0.1:6443/",
        &Uuid::new_v4().to_string(),
        "aifm-workers",
        &Uuid::new_v4().to_string(),
        &ca_sha,
    )
    .unwrap();
    let k8s_creds = KubernetesCredentials::bearer(
        PrivateFile::open(&ca_pem, 65_536).unwrap(),
        PrivateFile::open(&k8s_tok, 8192).unwrap(),
    );
    let k8s = Arc::new(KubernetesJobBackend::connect("m333".into(), authority, k8s_creds).unwrap());
    let seed = Policy::default_aifm();
    let seed_bytes = serde_json::to_vec(&seed).unwrap();
    let (svc, _, _) = AifmService::new(
        &aifm_dir,
        AifmServiceRuntimeOptions {
            tenant_id,
            installation_id,
            max_active_missions: 4,
            policy_freshness_window_seconds: 300,
            watched_policy_file: None,
            worker_service_account: "aifm-worker".into(),
            workload_issuer: "https://kubernetes.default.svc.cluster.local".into(),
            projected_token_audience: "https://aifm.internal/worker".into(),
            projected_token_expiration_seconds: 600,
            gvisor_runtime_class_name: Some("gvisor".into()),
            gvisor_runtime_class_handler: Some("runsc".into()),
            worker_mtls_secret_name: None,
            allowed_images: vec![AifmAllowedImageV1 {
                image_digest: format!("sha256:{}", "a".repeat(64)),
                image_ref: format!("registry.internal/worker@sha256:{}", "a".repeat(64)),
            }],
        },
        &[AifmMachineCredentialConfig {
            credential_id: "cred-1".into(),
            principal_id: Uuid::new_v4(),
            tenant_id,
            installation_id,
            role: AifmMachineRole::PolicyAdmin,
            token_file: cred_tok,
            mtls_allowed_identities: Vec::new(),
        }],
        seed,
        &seed_bytes,
        k8s,
        Arc::new(FixedClock),
        &Redactor::new(Vec::new()),
    )
    .unwrap();
    (svc, installation_id)
}

#[test]
fn m333_axis3_request_id_bounds_secret_prefix_rejection_and_uuidv4_generation() {
    assert_eq!(parse_valid_request_id("a"), Some("a"));
    let len128 = "r".repeat(128);
    assert_eq!(parse_valid_request_id(&len128), Some(len128.as_str()));
    assert_eq!(parse_valid_request_id(""), None);
    assert_eq!(parse_valid_request_id(&"r".repeat(129)), None);
    assert_eq!(parse_valid_request_id("req\r\ninject"), None);
    assert_eq!(parse_valid_request_id("req with space"), None);
    for (prefix, suffix) in [
        ("sk-", "proj-1234567890abcdef"),
        ("hvs.", "CAESIFakeVaultToken12345"),
        ("hvb.", "FakeBatchToken12345678"),
        ("hvr.", "FakeRootToken123456789"),
        ("ghp_", "FakeGitHubPat1234567890"),
        ("glpat-", "FakeGitLabPat1234567"),
        ("xoxb-", "FakeSlackBot123456789"),
        ("eyJ", "hbGciOiJIUzI1NiJ9.payload.sig"),
        ("AGE-SECRET-KEY-", "1QYQFAKEKEY"),
    ] {
        let secret_like = format!("{prefix}{suffix}");
        assert_eq!(parse_valid_request_id(&secret_like), None, "{secret_like}");
    }
    let generated = generate_request_id();
    let parsed = Uuid::parse_str(&generated).expect("valid UUID");
    assert_eq!(parsed.get_version_num(), 4);
    assert_eq!(parse_valid_request_id(&generated), Some(generated.as_str()));
}

#[tokio::test]
async fn m333_axis1_recursive_log_redaction_and_canonical_fields() {
    let _guard = LOG_SERIAL.lock().await;
    let capture = LogCaptureGuard::install();
    let (hvs, hvb, hvr) = (
        format!("{}{}", "hvs.", "CAESIFakeOpenBaoToken998877"),
        format!("{}{}", "hvb.", "FakeBatchOpenBaoToken112233"),
        format!("{}{}", "hvr.", "FakeRecoveryOpenBao994455"),
    );
    let age = format!("{}{}", "AGE-SECRET-KEY-", "1QYQTESTFAKEAGEKEY000000000000");
    let (glpat, ghp) = (
        format!("{}{}", "glpat-", "FakeGitLabToken123456"),
        format!("{}{}", "ghp_", "FakeGitHubToken1234567890"),
    );
    let (xoxb, akia, sk) = (
        format!("{}{}", "xoxb-", "1234567890-FakeSlackTok"),
        format!("{}{}", "AKIA", "0123456789ABCDEF"),
        format!("{}{}", "sk-", "projFakeOpenAiKey99887766"),
    );
    let jwt = format!(
        "{}.{}.{}",
        "eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJ1c2VyLTk5In0", "fake_jwt_sig_987654321"
    );
    let (cookie_tail, dsn_pass, email) = (
        "super_secret_second_cookie_777",
        "super_secret_dsn_pass_555",
        "alice.dupont@corp.example",
    );
    let probe = format!(
        "Cookie: a=1; session={cookie_tail} Set-Cookie: sid=sc_hidden_888; Path=/; HttpOnly \
         Authorization: Token tok_secret_header_value_999 Basic dXNlcjpwYXNz ApiKey api_secret_value_111 \
         postgres://admin:{dsn_pass}@db.internal:5432/app \
         https://host.invalid/cb?token=qtok_999&code=qcode_888&password=qpass_777 \
         {hvs} {hvb} {hvr} {age} {glpat} {ghp} {xoxb} {akia} {sk} {jwt} {email} \
         disk-0123456789abcdef task-0123456789abcdef"
    );
    let scrubbed = sanitize_log_text(&probe);
    for forbidden in [
        cookie_tail,
        "sc_hidden_888",
        "tok_secret_header_value_999",
        "dXNlcjpwYXNz",
        "api_secret_value_111",
        dsn_pass,
        "qtok_999",
        "qcode_888",
        "qpass_777",
        &hvs,
        &hvb,
        &hvr,
        &age,
        &glpat,
        &ghp,
        &xoxb,
        &akia,
        &sk,
        &jwt,
        email,
    ] {
        assert!(!scrubbed.contains(forbidden), "leaked '{forbidden}'");
    }
    assert!(
        scrubbed.contains("disk-0123456789abcdef") && scrubbed.contains("task-0123456789abcdef")
    );

    log_service_event(
        SERVICE_GATEWAY,
        "warn",
        "m333.redaction.probe",
        &[
            ("password", json!("top_level_password_secret")),
            ("actor_sub", json!("raw-alice-subject")),
            (
                "nested",
                json!({
                    "secret_key": "nested_secret_key_val",
                    "items": [
                        {"cookie": "a=1; sid=array_cookie_secret"},
                        format!("Bearer nested_bearer_secret {hvs} {email}")
                    ]
                }),
            ),
        ],
    );
    let line = capture.snapshot().pop().expect("emitted log line");
    let obj: Value = serde_json::from_str(&line).expect("valid NDJSON");
    assert!(obj["version"].as_str().is_some_and(|v| !v.is_empty()));
    assert_eq!(obj["event"], "m333.redaction.probe");
    assert!(
        obj["actor_sub"]
            .as_str()
            .is_some_and(|s| s.starts_with("sha256:"))
    );
    for forbidden in [
        "top_level_password_secret",
        "nested_secret_key_val",
        "array_cookie_secret",
        "nested_bearer_secret",
        "raw-alice-subject",
        &hvs,
        email,
    ] {
        assert!(!line.contains(forbidden), "nested leak '{forbidden}'");
    }
}

#[tokio::test]
async fn m333_axis2_gateway_rfc7807_404_405_extractor_sanitization_and_tenant_log() {
    let dir = private_tempdir();
    let app = gateway_router(test_gateway_state(&dir));
    let _guard = LOG_SERIAL.lock().await;
    let capture = LogCaptureGuard::install();

    let (st, hdr, bytes) = send_oneshot(
        &app,
        Request::post("/version")
            .header(HEADER_REQUEST_ID, "m333-405-req")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(hdr[header::CONTENT_TYPE], PROBLEM_JSON_CONTENT_TYPE);
    assert_eq!(hdr[HEADER_REQUEST_ID], "m333-405-req");
    assert!(hdr.contains_key(header::ALLOW));
    let mna: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(mna["code"], "METHOD_NOT_ALLOWED");
    assert_eq!(mna["request_id"], "m333-405-req");

    let (st, hdr, bytes) = send_oneshot(
        &app,
        Request::get("/api/v1/nonexistent-route?token=leaked_query_secret")
            .header(HEADER_REQUEST_ID, "m333-404-req")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    assert_eq!(hdr[header::CONTENT_TYPE], PROBLEM_JSON_CONTENT_TYPE);
    let nf: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(nf["type"], "about:blank");
    assert_eq!(nf["code"], "NOT_FOUND");
    assert_eq!(nf["instance"], "/api/v1/nonexistent-route");

    let (st, hdr, bytes) = send_oneshot(
        &app,
        Request::post("/api/v1/events")
            .header(header::AUTHORIZATION, format!("Bearer {RUNNER_TOKEN}"))
            .header(header::CONTENT_TYPE, "application/json")
            .header(HEADER_REQUEST_ID, "m333-bad-json-req")
            .body(Body::from(r#"{"unexpected_field_xyz": 123}"#))
            .unwrap(),
    )
    .await;
    assert!(st.is_client_error());
    assert_eq!(hdr[header::CONTENT_TYPE], PROBLEM_JSON_CONTENT_TYPE);
    let raw = String::from_utf8_lossy(&bytes);
    assert!(!raw.contains("Failed to deserialize") && !raw.contains("missing field"));

    let (st, _, _) = send_oneshot(
        &app,
        Request::get("/api/v1/identity")
            .header(header::AUTHORIZATION, format!("Bearer {VIEWER_TOKEN}"))
            .header(HEADER_REQUEST_ID, "m333-auth-tenant-req")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let logs: Vec<Value> = capture
        .snapshot()
        .iter()
        .map(|l| assert_canonical_m333_http_log(l))
        .collect();
    let tenant_log = logs
        .iter()
        .find(|v| v["request_id"] == "m333-auth-tenant-req")
        .expect("authenticated request log");
    assert_eq!(tenant_log["tenant_id"], "local");
    assert_eq!(tenant_log["service"], SERVICE_GATEWAY);
}

#[tokio::test]
async fn m333_axis3_gateway_readyz_version_and_legacy_healthz_503() {
    let dir = private_tempdir();
    let app = gateway_router(test_gateway_state(&dir));

    let (st, hdr, bytes) = send_oneshot(
        &app,
        Request::get("/readyz")
            .header(HEADER_REQUEST_ID, "m333-readyz-check-1")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(hdr[HEADER_REQUEST_ID], "m333-readyz-check-1");
    assert_eq!(hdr[header::CACHE_CONTROL], "no-store");
    let rz: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(rz["status"], "ready");
    assert_eq!(rz["service"], SERVICE_GATEWAY);

    for method in [Method::GET, Method::HEAD] {
        let (st, hdr, bytes) = send_oneshot(
            &app,
            Request::builder()
                .method(method.clone())
                .uri("/version")
                .header(HEADER_REQUEST_ID, "m333-version-check-1")
                .body(Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(hdr[header::CACHE_CONTROL], "no-store");
        assert_eq!(hdr[HEADER_REQUEST_ID], "m333-version-check-1");
        if method == Method::GET {
            let v: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(v["product"], "ai-guard");
            assert!(v["version"].as_str().is_some_and(|s| !s.is_empty()));
        }
    }

    let broken_dir = private_tempdir();
    let broken_store = Store::open(
        &broken_dir.path().join("broken.sqlite"),
        Redactor::new(Vec::new()),
        10_000,
    )
    .unwrap();
    let broken_app = gateway_router(GatewayState::new(
        Arc::new(broken_store),
        "short".into(),
        "short".into(),
        Policy::default(),
        None,
        Redactor::new(Vec::new()),
    ));
    let (st, hdr, bytes) = send_oneshot(
        &broken_app,
        Request::get("/readyz")
            .header(HEADER_REQUEST_ID, "m333-readyz-down")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(hdr[header::CONTENT_TYPE], PROBLEM_JSON_CONTENT_TYPE);
    assert_eq!(hdr[HEADER_REQUEST_ID], "m333-readyz-down");
    let down: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(down["code"], "SERVICE_NOT_READY");
    assert_eq!(down["request_id"], "m333-readyz-down");

    let (st, _, bytes) = send_oneshot(
        &broken_app,
        Request::get("/healthz").body(Body::empty()).unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
    let hz: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(hz.as_object().unwrap().len(), 4);
    assert_eq!(hz["status"], "unavailable");
    assert_eq!(hz["service"], "gateway");
    assert_eq!(hz["reason"], "configuration_or_audit_unavailable");
}

#[tokio::test]
async fn m333_axis2_zero_regression_guardport_aifm_and_opaque_404() {
    let dir = private_tempdir();
    let mut guard_cfg = GuardV1Config::default();
    guard_cfg.tenants.insert(
        "local".into(),
        GuardV1TenantConfig {
            hmac_key: Some(b"m333-guard-hmac-key-0123456789abcdef".to_vec()),
            hmac_key_id: None,
            hmac_previous_keys: Vec::new(),
            allow_unsigned_responses: false,
            require_local_human_approval: false,
            runner_token: None,
            viewer_token: None,
            mtls_allowed_identities: Vec::new(),
            peer_credentials: Vec::new(),
            rules: GuardV1PolicyRules {
                policy_revision: 1,
                profile: GuardProfileMode::Strict,
                allowed_workspace_roots: vec!["/workspace".into()],
                default_server_budget_ms: 15_000,
                ..GuardV1PolicyRules::default()
            },
        },
    );
    let gw_guard = gateway_router(test_gateway_state(&dir).with_guard_v1(guard_cfg).unwrap());
    let (st, hdr, bytes) = send_oneshot(
        &gw_guard,
        Request::post("/v1/evaluate")
            .header(HEADER_REQUEST_ID, "m333-guard-req-1")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from("{}"))
            .unwrap(),
    )
    .await;
    assert!(st.is_client_error());
    assert_eq!(hdr[HEADER_REQUEST_ID], "m333-guard-req-1");
    let parsed_guard: GuardErrorResponseV1 =
        serde_json::from_slice(&bytes).expect("GuardPort closed schema must not break");
    assert!(parsed_guard.schema_version.starts_with("unleash.guard.v1"));

    let (aifm_svc, installation_id) = build_aifm_fixture(&dir);
    let gw_aifm = gateway_router(
        test_gateway_state(&dir)
            .with_aifm(aifm_svc, Redactor::new(Vec::new()))
            .unwrap(),
    );
    let aifm_req_uuid = Uuid::new_v4().to_string();
    let (st, hdr, bytes) = send_oneshot(
        &gw_aifm,
        Request::get(format!(
            "/api/v1/installations/{installation_id}/policy-observation"
        ))
        .header(HEADER_REQUEST_ID, &aifm_req_uuid)
        .body(Body::empty())
        .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    assert_eq!(hdr[HEADER_REQUEST_ID], aifm_req_uuid.as_str());
    let parsed_aifm: AifmErrorEnvelopeV1 =
        serde_json::from_slice(&bytes).expect("AIFM closed schema must not break");
    assert_eq!(parsed_aifm.correlation_id.to_string(), aifm_req_uuid);
    let (st, _, _) = send_oneshot(
        &gw_aifm,
        Request::get("/readyz").body(Body::empty()).unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);

    let front_dir = dir.path().join("front");
    fs::create_dir_all(&front_dir).unwrap();
    fs::write(front_dir.join("index.html"), "<html></html>").unwrap();
    let dash = dashboard_router_with_options(
        "http://127.0.0.1:1",
        None,
        front_dir,
        None,
        true,
        DeploymentMode::Kubernetes,
        false,
    )
    .unwrap();
    for path in ["/v1/evaluate", "/api/v1/installations/foo"] {
        let (st, hdr, bytes) = send_oneshot(
            &dash,
            Request::post(path)
                .header(HEADER_REQUEST_ID, "m333-opaque-404")
                .body(Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(st, StatusCode::NOT_FOUND);
        assert!(hdr.get(header::ALLOW).is_none());
        assert_eq!(hdr[HEADER_REQUEST_ID], "m333-opaque-404");
        assert!(bytes.is_empty());
    }
}

#[tokio::test]
async fn m333_axis2_live_anti_crash_panic_middleware_returns_rfc7807_500_and_keeps_server_alive() {
    let _guard = LOG_SERIAL.lock().await;
    let capture = LogCaptureGuard::install();
    async fn boom_handler() -> Response {
        panic!("internal db crash Bearer secret_panic_tok_999 /app/audit.sqlite")
    }
    let app = Router::new()
        .route("/boom", get(boom_handler))
        .route("/alive", get(|| async { (StatusCode::OK, "still-alive") }))
        .layer(middleware::from_fn(|req, next| {
            rfc7807_and_panic_middleware(SERVICE_GATEWAY, ProblemDetailsPolicy::Standard, req, next)
        }))
        .layer(middleware::from_fn(|req, next| {
            http_observability_middleware(SERVICE_GATEWAY, req, next)
        }));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let client = reqwest::Client::new();
    let resp = client
        .get(format!("http://{addr}/boom"))
        .header(HEADER_REQUEST_ID, "m333-live-panic-1")
        .send()
        .await
        .expect("server must return HTTP 500 rather than dropping connection");
    assert_eq!(resp.status(), reqwest::StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(
        resp.headers()[header::CONTENT_TYPE],
        PROBLEM_JSON_CONTENT_TYPE
    );
    assert_eq!(resp.headers()[HEADER_REQUEST_ID], "m333-live-panic-1");
    let body = resp.text().await.unwrap();
    assert!(!body.contains("secret_panic_tok_999") && !body.contains("/app/audit.sqlite"));
    let json: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(json["code"], "INTERNAL_ERROR");
    assert_eq!(json["request_id"], "m333-live-panic-1");

    let alive = client
        .get(format!("http://{addr}/alive"))
        .send()
        .await
        .unwrap();
    assert_eq!(alive.status(), reqwest::StatusCode::OK);
    assert_eq!(alive.text().await.unwrap(), "still-alive");
    let lines = capture.snapshot();
    assert!(
        lines
            .iter()
            .any(|l| l.contains("\"http.panic\"") && l.contains("\"error\""))
    );
    assert!(lines.iter().all(|l| !l.contains("secret_panic_tok_999")));
    server.abort();
}
