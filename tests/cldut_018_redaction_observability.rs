//! CLDUT-018 : masquage des secrets (`redaction`) et journalisation NDJSON / corrélation
//! (`observability`).
//!
//! Vérifie en mémoire et sans dépendance disque :
//! - le masquage des jetons, cookies, clés privées, URL avec identifiants, clés JSON sensibles
//!   (snake/kebab/camelCase/acronymes/chiffres) et drapeaux argv, ainsi que le masquage d'un secret
//!   littéral coupé à chaque offset sur une capture tronquée ou sur une frontière UTF-8 ;
//! - la validation stricte `X-Request-ID` / W3C `traceparent`, le nettoyage anti-CRLF / anti-query /
//!   anti-secrets des journaux, et le middleware HTTP d'observabilité (corrélation, suppression des
//!   sondes `/healthz` routinières, `actor_type`, `error_code`, projection `workspace_id`).

use agentsandbox::{
    observability::{
        HEADER_DATA_WORKSPACE_ID, HEADER_REQUEST_ID, HEADER_TRACEPARENT, LogCaptureGuard,
        RequestCorrelation, ResponseLogMeta, SERVICE_GATEWAY, correlation_from_request,
        generate_request_id, generate_span_id, generate_trace_id, http_observability_middleware,
        log_service_event, now_rfc3339_utc, parse_valid_request_id, parse_valid_traceparent,
        sanitize_http_path, sanitize_log_text,
    },
    redaction::{Redactor, clip},
};
use axum::{
    Router,
    body::Body,
    http::{HeaderMap, HeaderValue, Request, StatusCode},
    middleware,
    response::IntoResponse,
    routing::get,
};
use serde_json::{Value, json};
use tower::ServiceExt;

/// Verrouille le puits global `TEST_LOG_SINK` entre tests d'observabilité.
static CAPTURE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn parse_ndjson(raw: &str) -> Value {
    assert!(
        !raw.contains('\n'),
        "une ligne NDJSON ne doit pas contenir LF"
    );
    assert!(
        !raw.contains('\r'),
        "une ligne NDJSON ne doit pas contenir CR"
    );
    let value: Value = serde_json::from_str(raw).expect("ligne NDJSON valide");
    assert!(value.is_object(), "racine JSON objet attendue");
    value
}

fn synthetic_pem_key() -> String {
    let head = ["-----BEGIN ", "RSA PRIVATE KEY-----"].concat();
    let tail = ["-----END ", "RSA PRIVATE KEY-----"].concat();
    format!("{head}\nMIIE_SYNTHETIC_FIXTURE_LINE_1\nMIIE_SYNTHETIC_FIXTURE_LINE_2\n{tail}")
}

#[test]
fn cldut_018_clip_respects_exact_limit_and_multibyte_utf8_boundaries() {
    assert_eq!(clip("abcdef", 6), "abcdef");
    assert_eq!(clip("abcdef", 10), "abcdef");
    assert_eq!(clip("abcdef", 3), "abc…[truncated]");
    assert_eq!(clip("abcdef", 0), "…[truncated]");

    // "aé€🔒" = 1 + 2 + 3 + 4 = 10 octets.
    let utf8 = "aé€🔒";
    assert_eq!(utf8.len(), 10);
    assert_eq!(clip(utf8, 10), utf8);
    // Coupe au milieu de 'é' (octets 1..3) -> revient à l'octet 1 ("a").
    assert_eq!(clip(utf8, 2), "a…[truncated]");
    // Coupe au milieu de '€' (octets 3..6) -> revient à l'octet 3 ("aé").
    assert_eq!(clip(utf8, 4), "aé…[truncated]");
    assert_eq!(clip(utf8, 5), "aé…[truncated]");
    // Coupe au milieu de '🔒' (octets 6..10) -> revient à l'octet 6 ("aé€").
    assert_eq!(clip(utf8, 7), "aé€…[truncated]");
    assert_eq!(clip(utf8, 9), "aé€…[truncated]");
}

#[test]
fn cldut_018_redactor_text_masks_tokens_pem_urls_cookies_and_flags() {
    let pem = synthetic_pem_key();
    let sk = format!("{}{}", "sk-", "a1b2c3d4e5f6g7h8");
    let gh = format!("{}{}", "ghp_", "AbCdEfGh1234567890");
    let gh_pat = format!("{}{}", "github_pat_", "0123456789abcdefghij_XY");
    let dckr = format!("{}{}", "dckr_oat_", "abcde12345_xyz");
    let slack = format!("{}{}", "xoxb-", "1234567890-abcdef");
    let hf = format!("{}{}", "hf_", "aBcDeFgHiJkLmNoPqRsTuVwX");
    let gcp = format!("{}{}", "AIza", "0123456789abcdefghijklmno_PQ");
    let aws = format!("{}{}", "AKIA", "0123456789ABCDEF");
    let jwt = format!(
        "{}.{}.{}",
        "eyJhbGciOiJSUzI1NiJ9", "eyJzdWIiOiJ1c2VyLTQ1In0", "c2lnX3ZhbHVlXzEyMzQ1"
    );
    let aigh = format!("{}{}", "aigh1_", "ab".repeat(32));

    let literal_short = "tok-shared-root";
    let literal_long = "tok-shared-root-extended-suffix";
    let redactor = Redactor::new(vec![
        "abc".into(), // < 4 octets : ignoré
        literal_short.into(),
        literal_long.into(),
    ]);

    assert_eq!(
        redactor.text(&format!(
            "prefix {literal_long} then {literal_short} and abc"
        )),
        "prefix [REDACTED] then [REDACTED] and abc"
    );
    assert_eq!(
        redactor.text(&format!("clé:\n{pem}\nfin")),
        "clé:\n[REDACTED PRIVATE KEY]\nfin"
    );
    assert_eq!(
        redactor.text("header bearer SecretVal_1 and BASIC dXNlcjpwYXNz"),
        "header bearer [REDACTED] and BASIC [REDACTED]"
    );
    assert_eq!(
        redactor.text("url https://alice:s3cr3t@proxy.invalid/api?x=1"),
        "url https://[REDACTED]@proxy.invalid/api?x=1"
    );
    assert_eq!(
        redactor.text("Cookie: \"sess=topsecret\" X_API_KEY='kval' password=pwval"),
        "Cookie=[REDACTED] X_API_KEY=[REDACTED] password=[REDACTED]"
    );
    assert_eq!(
        redactor.text("cmd --api-key secretA --client-token \"secretB\" --password 'secretC'"),
        "cmd --api-key [REDACTED] --client-token [REDACTED] --password [REDACTED]"
    );

    for (label, token) in [
        ("sk", &sk),
        ("gh", &gh),
        ("gh_pat", &gh_pat),
        ("dckr", &dckr),
        ("slack", &slack),
        ("hf", &hf),
        ("gcp", &gcp),
        ("aws", &aws),
        ("jwt", &jwt),
        ("aigh", &aigh),
    ] {
        let masked = redactor.text(&format!("fuite={token} fin"));
        assert!(
            !masked.contains(token),
            "le jeton synthétique {label} a fuité : {masked}"
        );
        assert!(
            masked.contains("[REDACTED]"),
            "marqueur [REDACTED] absent pour {label} : {masked}"
        );
    }

    // Texte bénin et motifs trop courts préservés.
    let safe = "requête ordinaire sk-short eyJpart1.eyJpart2";
    assert_eq!(redactor.text(safe), safe);
}

#[test]
fn cldut_018_captured_text_masks_secret_split_at_every_truncation_offset() {
    let secret = "canary-split-token-987654321";
    let redactor = Redactor::new(vec![secret.into(), "abacabadabacaba".into()]);

    // Chaque coupure 1..secret.len() en mode tronqué doit masquer le préfixe inachevé.
    for cut in 1..secret.len() {
        let mut chunk = b"sortie utile: ".to_vec();
        chunk.extend_from_slice(&secret.as_bytes()[..cut]);
        let masked = redactor.captured_text(&chunk, true);
        assert_eq!(
            masked, "sortie utile: [REDACTED]",
            "échec de masquage pour la coupe à l'offset {cut}"
        );
    }

    // Sans troncature, un préfixe incomplet de secret littéral reste intact.
    assert_eq!(
        redactor.captured_text(b"sortie utile: canary-split", false),
        "sortie utile: canary-split"
    );

    // Dictionnaire vide + troncature : le masquage regex reste actif.
    let empty_redactor = Redactor::new(vec![]);
    let bearer_chunk = b"header Bearer tok_from_empty_dict_99";
    assert_eq!(
        empty_redactor.captured_text(bearer_chunk, true),
        "header Bearer [REDACTED]"
    );

    // Motifs périodiques / chevauchants sollicitant le repli KMP complet.
    assert_eq!(
        redactor.captured_text(b"ok abacabadabacabadabac", true),
        "ok [REDACTED]"
    );

    // Coupure au milieu d'un caractère UTF-8 multi-octets en tête de secret.
    let utf8_redactor = Redactor::new(vec!["clé-secrète-01".into()]);
    let mut partial_utf8 = b"log ".to_vec();
    partial_utf8.extend_from_slice(&"clé-secrète-01".as_bytes()[..3]); // "cl" + 0xc3 (premier octet de 'é')
    assert_eq!(
        utf8_redactor.captured_text(&partial_utf8, true),
        "log [REDACTED]"
    );
    assert_eq!(
        utf8_redactor.captured_text(&partial_utf8, false),
        "log cl\u{fffd}"
    );
}

#[test]
fn cldut_018_redactor_value_normalizes_keys_argv_and_clips_long_strings() {
    let secret = "known-literal-in-key-and-val";
    let base = Redactor::new(vec![secret.into()]);
    let extended = base.with_secrets(["extra-literal-secret".into()]);
    assert!(extended.covers(&base));
    assert!(!base.covers(&extended));
    assert!(base.union(&extended).covers(&extended));

    let long_safe = "z".repeat(33_000);
    let input = json!({
        secret: "valeur-sous-cle-secrete",
        "oauth2Token": "v1",
        "myAPI": "safe-acronym-end",
        "dbPassword": "v2",
        "db_password": "v3",
        "service_api_key": "v4",
        "root_secret": "v5",
        "Set-Cookie": "v6",
        "credentials": "v7",
        "automountServiceAccountToken": false,
        "automountBadBool": { "automountServiceAccountToken": true },
        "argv": [
            "runner",
            "--db-password", "v8",
            "-token", "v9",
            "password", "non-drapeau-conserve",
            "--safe-opt", "ok-val"
        ],
        "count": 7,
        "flag": true,
        "empty": null,
        "long": long_safe
    });

    let clipped = extended.value(&input);
    let unclipped = extended.value_unclipped(&input);

    for leaked in [secret, "v1", "v2", "v3", "v4", "v5", "v6", "v7", "v8", "v9"] {
        assert!(
            !clipped.to_string().contains(leaked),
            "valeur sensible exposée (clipped) : {leaked}"
        );
        assert!(
            !unclipped.to_string().contains(leaked),
            "valeur sensible exposée (unclipped) : {leaked}"
        );
    }

    assert_eq!(clipped["[REDACTED]"], "valeur-sous-cle-secrete");
    assert_eq!(clipped["myAPI"], "safe-acronym-end");
    assert_eq!(clipped["automountServiceAccountToken"], false);
    assert_eq!(
        clipped["automountBadBool"]["automountServiceAccountToken"],
        "[REDACTED]"
    );
    assert_eq!(
        clipped["argv"],
        json!([
            "runner",
            "--db-password",
            "[REDACTED]",
            "-token",
            "[REDACTED]",
            "password",
            "non-drapeau-conserve",
            "--safe-opt",
            "ok-val"
        ])
    );
    assert_eq!(clipped["count"], 7);
    assert_eq!(clipped["flag"], true);
    assert_eq!(clipped["empty"], Value::Null);
    assert_eq!(
        clipped["long"],
        Value::String(format!("{}…[truncated]", "z".repeat(32_768)))
    );
    assert_eq!(unclipped["long"], Value::String("z".repeat(33_000)));
}

#[test]
fn cldut_018_request_id_and_traceparent_validation_and_correlation_headers() {
    let ts = now_rfc3339_utc();
    assert!(ts.ends_with('Z') && chrono::DateTime::parse_from_rfc3339(&ts).is_ok());

    // Bornes exactes X-Request-ID (M333) : 0 (refus), 1 (ok), 128 (ok), 129 (refus), préfixes secrets (refus).
    let len1 = "a";
    let len8 = "aB0._-z9";
    let len128 = "R".repeat(128);
    let len129 = "R".repeat(129);
    assert_eq!(parse_valid_request_id(""), None);
    assert_eq!(parse_valid_request_id(len1), Some(len1));
    assert_eq!(parse_valid_request_id(len8), Some(len8));
    assert_eq!(parse_valid_request_id(&len128), Some(len128.as_str()));
    assert_eq!(parse_valid_request_id(&len129), None);
    for bad in [
        "req_bad\r\nid",
        "req_bad space",
        "req_bad/slash",
        "req_bad:colon",
        "req_éaccent",
        "sk-1234567890abcdef",
        "hvs.CAESIFakeVaultToken",
        "ghp_FakeGitHubToken1234",
        "glpat-FakeGitLabToken12",
        "xoxb-FakeSlackToken1234",
        "eyJhbGciOiJIUzI1NiJ9.a.b",
    ] {
        assert_eq!(
            parse_valid_request_id(bad),
            None,
            "aurait dû refuser {bad:?}"
        );
    }

    // Validation stricte W3C traceparent.
    let valid_tp = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00";
    assert_eq!(
        parse_valid_traceparent(valid_tp),
        Some((
            "4bf92f3577b34da6a3ce929d0e0e4736".into(),
            "00f067aa0ba902b7".into(),
            "00".into(),
        ))
    );
    for bad_tp in [
        "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7", // 3 segments
        "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-extra", // 5 segments
        "01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01", // version != 00
        "00-4bf92f3577b34da6a3ce929d0e0e473-00f067aa0ba902b7-01", // trace_id 31
        "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b-01", // span_id 15
        "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-1", // flags 1
        "00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01", // trace_id majuscule
        "00-4bf92f3577b34da6a3ce929d0e0e4736-00F067AA0BA902B7-01", // span_id majuscule
        "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-FF", // flags majuscule
        "00-00000000000000000000000000000000-00f067aa0ba902b7-01", // trace_id nul
        "00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01", // span_id nul
    ] {
        assert_eq!(
            parse_valid_traceparent(bad_tp),
            None,
            "traceparent invalide accepté : {bad_tp}"
        );
    }

    // Générateurs et propagation (RFC 4122 UUIDv4).
    let rid = generate_request_id();
    assert_eq!(
        uuid::Uuid::parse_str(&rid)
            .expect("UUIDv4 attendu")
            .get_version_num(),
        4
    );
    assert_eq!(parse_valid_request_id(&rid), Some(rid.as_str()));
    assert_eq!(generate_trace_id().len(), 32);
    assert_eq!(generate_span_id().len(), 16);

    let mut headers = HeaderMap::new();
    headers.insert(
        HEADER_REQUEST_ID,
        HeaderValue::from_static("  req_valid-01  "),
    );
    headers.insert(HEADER_TRACEPARENT, HeaderValue::from_static(valid_tp));
    let corr = RequestCorrelation::from_headers(&headers);
    assert!(corr.explicit_request_id);
    assert_eq!(corr.request_id, "req_valid-01");
    assert_eq!(corr.trace_id, "4bf92f3577b34da6a3ce929d0e0e4736");
    assert_eq!(corr.parent_span_id.as_deref(), Some("00f067aa0ba902b7"));
    assert_eq!(corr.trace_flags, "00");
    assert_ne!(corr.span_id, "00f067aa0ba902b7");
    assert!(parse_valid_traceparent(&corr.traceparent_value()).is_some());

    // Écrasement d'en-têtes forgés via apply_to_header_map et apply_to_reqwest.
    let mut forged = HeaderMap::new();
    forged.insert(HEADER_REQUEST_ID, HeaderValue::from_static("bad id"));
    forged.insert(HEADER_TRACEPARENT, HeaderValue::from_static("bad-tp"));
    let generated = RequestCorrelation::from_headers(&forged);
    assert!(!generated.explicit_request_id);
    assert_eq!(
        uuid::Uuid::parse_str(&generated.request_id)
            .expect("UUIDv4 attendu")
            .get_version_num(),
        4
    );
    assert!(generated.parent_span_id.is_none());
    assert_eq!(generated.trace_flags, "01");
    generated.apply_to_header_map(&mut forged);
    assert_eq!(
        forged.get(HEADER_REQUEST_ID).unwrap().to_str().unwrap(),
        generated.request_id
    );
    assert_eq!(
        forged.get(HEADER_TRACEPARENT).unwrap().to_str().unwrap(),
        generated.traceparent_value()
    );

    let reqw = generated
        .apply_to_reqwest(reqwest::Client::new().get("http://127.0.0.1/status"))
        .build()
        .unwrap();
    assert_eq!(
        reqw.headers().get(HEADER_REQUEST_ID).unwrap(),
        generated.request_id.as_str()
    );
    assert_eq!(
        reqw.headers().get(HEADER_TRACEPARENT).unwrap(),
        generated.traceparent_value().as_str()
    );

    // correlation_from_request : extension présente vs repli sur en-têtes.
    let mut req_with_ext = Request::builder()
        .uri("/test")
        .header(HEADER_REQUEST_ID, "req_from_header_99")
        .body(Body::empty())
        .unwrap();
    assert_eq!(
        correlation_from_request(&req_with_ext).request_id,
        "req_from_header_99"
    );
    req_with_ext.extensions_mut().insert(corr.clone());
    assert_eq!(correlation_from_request(&req_with_ext), corr);
}

#[test]
fn cldut_018_sanitize_log_text_and_http_path_prevent_secret_and_crlf_leaks() {
    let pem = synthetic_pem_key();
    assert_eq!(
        sanitize_log_text(&format!("erreur {pem}")),
        "[REDACTED_PEM]"
    );
    // "BEGIN " seul sans "PRIVATE KEY" ne déclenche pas REDACTED_PEM.
    assert_eq!(
        sanitize_log_text("BEGIN transaction ok"),
        "BEGIN transaction ok"
    );

    let sk_ok = format!("{}{}", "sk-", "0123456789abcdef"); // 19 >= 16
    let sk_short = format!("{}{}", "sk-", "0123456789a"); // 14 < 15 (Redactor min)
    let gcp_ok = format!("{}{}", "AIza", "0123456789abcdef0123"); // 24 >= 20
    let gcp_short = format!("{}{}", "AIza", "0123456789abcde"); // 19 < 20
    let dckr_pat = format!("{}{}", "dckr_pat_", "abc123");
    let dckr_oat = format!("{}{}", "dckr_oat_", "xyz789");
    let jwt_ok = format!("{}.{}.{}", "eyJheader", "eyJpayload", "sigpart");
    let jwt_one_dot = format!("{}.{}", "eyJheader", "onlyone");

    let scrubbed = sanitize_log_text(&format!(
        "  ligne1\r\nbeAreR my_tok_999 suite {sk_ok} {sk_short} {gcp_ok} {gcp_short} {dckr_pat} {dckr_oat} {jwt_ok} {jwt_one_dot}\t"
    ));
    assert!(!scrubbed.contains('\r') && !scrubbed.contains('\n'));
    assert!(!scrubbed.contains("my_tok_999"));
    assert!(!scrubbed.contains(&sk_ok));
    assert!(!scrubbed.contains(&gcp_ok));
    assert!(!scrubbed.contains(&dckr_pat));
    assert!(!scrubbed.contains(&dckr_oat));
    assert!(!scrubbed.contains(&jwt_ok));
    assert!(scrubbed.contains("Bearer [REDACTED] suite"));
    assert!(scrubbed.contains(&sk_short));
    assert!(scrubbed.contains(&gcp_short));
    assert!(scrubbed.contains(&jwt_one_dot));

    // Chemins HTTP : suppression query, fragment, contrôles, borne 256 et repli "/".
    assert_eq!(
        sanitize_http_path("/auth/oidc/callback?code=secret&ticket=t#frag"),
        "/auth/oidc/callback"
    );
    assert_eq!(sanitize_http_path("/a/b#frag?q=1"), "/a/b");
    assert_eq!(sanitize_http_path("/ok\r\n\x1b/path"), "/ok/path");
    assert_eq!(sanitize_http_path(""), "/");
    assert_eq!(sanitize_http_path("?token=secret"), "/");
    assert_eq!(sanitize_http_path("\r\n\t"), "/");
    let long_path = format!("/{}", "p".repeat(300));
    let clean_long = sanitize_http_path(&long_path);
    assert_eq!(clean_long.len(), 256);
    assert!(clean_long.starts_with("/ppp"));
}

#[tokio::test]
async fn cldut_018_log_service_event_normalizes_levels_and_scrubs_extra_strings() {
    let _guard = CAPTURE_LOCK.lock().await;
    let capture = LogCaptureGuard::install();

    let leaked_tok = format!("{}{}", "dckr_pat_", "secret_extra_777");
    log_service_event(
        SERVICE_GATEWAY,
        "CRITICAL",
        "msg\r\nBearer hidden_tok",
        &[("detail", json!(leaked_tok)), ("port", json!(8787))],
    );
    log_service_event(SERVICE_GATEWAY, "warn", "avertissement", &[]);

    let lines = capture.snapshot();
    assert_eq!(lines.len(), 2);
    let first = parse_ndjson(&lines[0]);
    assert_eq!(first["level"], "info");
    assert_eq!(first["service"], SERVICE_GATEWAY);
    assert_eq!(first["message"], "msg Bearer [REDACTED]");
    assert_eq!(first["detail"], "[REDACTED]");
    assert_eq!(first["port"], 8787);

    let second = parse_ndjson(&lines[1]);
    assert_eq!(second["level"], "warn");
    assert_eq!(second["message"], "avertissement");
}

#[tokio::test]
async fn cldut_018_middleware_suppresses_routine_healthz_and_logs_traced_or_failed_healthz() {
    let _guard = CAPTURE_LOCK.lock().await;
    let capture = LogCaptureGuard::install();

    let app = Router::new()
        .route("/healthz", get(|| async { StatusCode::OK }))
        .route(
            "/healthz-down",
            get(|| async { StatusCode::SERVICE_UNAVAILABLE }),
        )
        .layer(middleware::from_fn(|req, next| {
            http_observability_middleware(SERVICE_GATEWAY, req, next)
        }));

    // 1. Sonde /healthz 200 sans X-Request-ID : supprimée des journaux, en-têtes toujours présents.
    let resp_routine = app
        .clone()
        .oneshot(Request::get("/healthz").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(resp_routine.status(), StatusCode::OK);
    assert!(resp_routine.headers().contains_key(HEADER_REQUEST_ID));
    assert!(resp_routine.headers().contains_key(HEADER_TRACEPARENT));
    assert!(
        capture.snapshot().is_empty(),
        "une sonde /healthz 200 routinière ne doit pas émettre de log"
    );

    // 2. Sonde /healthz 200 AVEC X-Request-ID explicite : journalisée.
    let resp_traced = app
        .clone()
        .oneshot(
            Request::get("/healthz")
                .header(HEADER_REQUEST_ID, "req_healthz_trace_01")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_traced.status(), StatusCode::OK);
    assert_eq!(
        resp_traced.headers().get(HEADER_REQUEST_ID).unwrap(),
        "req_healthz_trace_01"
    );
    let lines = capture.snapshot();
    assert_eq!(lines.len(), 1);
    let logged = parse_ndjson(&lines[0]);
    assert_eq!(logged["request_id"], "req_healthz_trace_01");
    assert_eq!(logged["actor_type"], "system");
    assert_eq!(logged["level"], "info");
    assert!(logged.get("error_code").is_none());

    // 3. Sonde /healthz en échec (503) sans X-Request-ID : journalisée en error.
    let failing_healthz = Router::new()
        .route(
            "/healthz",
            get(|| async { StatusCode::SERVICE_UNAVAILABLE }),
        )
        .layer(middleware::from_fn(|req, next| {
            http_observability_middleware(SERVICE_GATEWAY, req, next)
        }));
    let resp_fail = failing_healthz
        .oneshot(Request::get("/healthz").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(resp_fail.status(), StatusCode::SERVICE_UNAVAILABLE);
    let lines = capture.snapshot();
    assert_eq!(lines.len(), 2);
    let fail_log = parse_ndjson(&lines[1]);
    assert_eq!(fail_log["level"], "error");
    assert_eq!(fail_log["error_code"], "HTTP_503_SERVICE_UNAVAILABLE");
    assert_eq!(fail_log["actor_type"], "system");
}

#[tokio::test]
async fn cldut_018_middleware_infers_actor_types_error_codes_workspace_and_meta() {
    let _guard = CAPTURE_LOCK.lock().await;
    let capture = LogCaptureGuard::install();

    let app = Router::new()
        .route("/api/v1/status", get(|| async { StatusCode::OK }))
        .route("/api/v1/gateway/status", get(|| async { StatusCode::OK }))
        .route(
            "/api/v1/installations/abc",
            get(|| async { StatusCode::OK }),
        )
        .route("/v1", get(|| async { StatusCode::OK }))
        .route("/v1/events", get(|| async { StatusCode::OK }))
        .route("/control", get(|| async { StatusCode::OK }))
        .route("/control/relay", get(|| async { StatusCode::OK }))
        .route("/api/v1/human/me", get(|| async { StatusCode::OK }))
        .route("/auth/oidc/callback", get(|| async { StatusCode::OK }))
        .route("/ui-proxy/ws", get(|| async { StatusCode::OK }))
        .route("/unknown", get(|| async { StatusCode::OK }))
        .route(
            "/status/{code}",
            get(
                |axum::extract::Path(code): axum::extract::Path<u16>| async move {
                    StatusCode::from_u16(code).unwrap()
                },
            ),
        )
        .route(
            "/with-meta",
            get(|| async {
                let mut resp = StatusCode::FORBIDDEN.into_response();
                resp.extensions_mut().insert(ResponseLogMeta {
                    tenant_id: Some("tenant-a Bearer hidden_t".into()),
                    data_workspace_id: Some("22222222-3333-4444-8555-666666666666".into()),
                    actor_type: Some("admin"),
                    error_code: Some("CUSTOM_POLICY_DENY".into()),
                });
                resp
            }),
        )
        .route(
            "/with-empty-meta",
            get(|| async {
                let mut resp = StatusCode::OK.into_response();
                resp.extensions_mut().insert(ResponseLogMeta {
                    tenant_id: Some(String::new()),
                    data_workspace_id: Some(String::new()),
                    actor_type: None,
                    error_code: None,
                });
                resp
            }),
        )
        .layer(middleware::from_fn(|req, next| {
            http_observability_middleware(SERVICE_GATEWAY, req, next)
        }));

    // 1. Inférence de actor_type pour chaque famille de routes.
    type ActorCase<'a> = (&'a str, Option<(&'a str, &'a str)>, &'a str, &'a str);
    let actor_cases: &[ActorCase<'_>] = &[
        ("/api/v1/status", None, "system", "/api/v1/status"),
        (
            "/api/v1/gateway/status",
            None,
            "system",
            "/api/v1/gateway/status",
        ),
        (
            "/api/v1/installations/abc",
            None,
            "service",
            "/api/v1/installations/abc",
        ),
        ("/v1", None, "service", "/v1"),
        ("/v1/events", None, "service", "/v1/events"),
        ("/control", None, "worker", "/control"),
        ("/control/relay", None, "worker", "/control/relay"),
        ("/api/v1/human/me", None, "anonymous", "/api/v1/human/me"),
        (
            "/api/v1/human/me",
            Some(("authorization", "Bearer secret_actor_tok")),
            "user",
            "/api/v1/human/me",
        ),
        (
            "/auth/oidc/callback?code=oauth_secret_99&state=st",
            Some(("cookie", "sid=cookie_secret_99")),
            "user",
            "/auth/oidc/callback",
        ),
        ("/ui-proxy/ws", None, "anonymous", "/ui-proxy/ws"),
        (
            "/ui-proxy/ws",
            Some(("cookie", "ui=cookie_secret_ws")),
            "user",
            "/ui-proxy/ws",
        ),
        ("/unknown", None, "anonymous", "/unknown"),
    ];
    for (uri, hdr, expected_actor, expected_path) in actor_cases {
        let mut builder = Request::get(*uri);
        if let Some((k, v)) = hdr {
            builder = builder.header(*k, *v);
        }
        let resp = app
            .clone()
            .oneshot(builder.body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let line = capture.snapshot().pop().unwrap();
        assert!(!line.contains("secret_actor_tok"));
        assert!(!line.contains("oauth_secret_99"));
        assert!(!line.contains("cookie_secret_99"));
        let obj = parse_ndjson(&line);
        assert_eq!(obj["actor_type"], *expected_actor, "uri={uri}");
        assert_eq!(obj["http_path"], *expected_path, "uri={uri}");
    }

    // 2. Codes d'erreur par défaut et niveaux de log pour tous les statuts 4xx/5xx.
    let status_cases: &[(u16, &str, &str)] = &[
        (400, "warn", "HTTP_400_BAD_REQUEST"),
        (401, "warn", "HTTP_401_UNAUTHORIZED"),
        (403, "warn", "HTTP_403_FORBIDDEN"),
        (404, "warn", "HTTP_404_NOT_FOUND"),
        (405, "warn", "HTTP_405_METHOD_NOT_ALLOWED"),
        (408, "warn", "HTTP_408_REQUEST_TIMEOUT"),
        (409, "warn", "HTTP_409_CONFLICT"),
        (413, "warn", "HTTP_413_PAYLOAD_TOO_LARGE"),
        (418, "warn", "HTTP_4XX_CLIENT_ERROR"),
        (429, "warn", "HTTP_429_TOO_MANY_REQUESTS"),
        (500, "error", "HTTP_500_INTERNAL_ERROR"),
        (502, "error", "HTTP_502_BAD_GATEWAY"),
        (503, "error", "HTTP_503_SERVICE_UNAVAILABLE"),
        (504, "error", "HTTP_504_GATEWAY_TIMEOUT"),
        (507, "error", "HTTP_5XX_SERVER_ERROR"),
    ];
    for (code, expected_level, expected_code) in status_cases {
        let resp = app
            .clone()
            .oneshot(
                Request::get(format!("/status/{code}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), *code);
        let obj = parse_ndjson(&capture.snapshot().pop().unwrap());
        assert_eq!(obj["level"], *expected_level, "code={code}");
        assert_eq!(obj["error_code"], *expected_code, "code={code}");
    }

    // 3. Projection canonique de HEADER_DATA_WORKSPACE_ID (valide vs nil vs majuscule).
    let valid_dws = "11111111-2222-4333-8444-555555555555";
    let resp = app
        .clone()
        .oneshot(
            Request::get("/api/v1/status")
                .header(HEADER_DATA_WORKSPACE_ID, valid_dws)
                .header(
                    HEADER_TRACEPARENT,
                    "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
                )
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let obj = parse_ndjson(&capture.snapshot().pop().unwrap());
    assert_eq!(obj["data_workspace_id"], valid_dws);
    assert_eq!(obj["workspace_id"], valid_dws);
    assert_eq!(obj["trace_id"], "4bf92f3577b34da6a3ce929d0e0e4736");
    assert_eq!(obj["parent_span_id"], "00f067aa0ba902b7");

    for bad_dws in [
        "00000000-0000-0000-0000-000000000000",
        "11111111-2222-4333-8444-55555555555A",
        "not-a-uuid",
    ] {
        let _ = app
            .clone()
            .oneshot(
                Request::get("/api/v1/status")
                    .header(HEADER_DATA_WORKSPACE_ID, bad_dws)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let obj = parse_ndjson(&capture.snapshot().pop().unwrap());
        assert!(
            obj.get("data_workspace_id").is_none() && obj.get("workspace_id").is_none(),
            "UUID non canonique ou nil accepté : {bad_dws}"
        );
    }

    // 4. Enrichissement ResponseLogMeta (nettoyage des secrets + champs vides omis).
    let _ = app
        .clone()
        .oneshot(Request::get("/with-meta").body(Body::empty()).unwrap())
        .await
        .unwrap();
    let meta_obj = parse_ndjson(&capture.snapshot().pop().unwrap());
    assert_eq!(meta_obj["tenant_id"], "tenant-a Bearer [REDACTED]");
    assert_eq!(
        meta_obj["data_workspace_id"],
        "22222222-3333-4444-8555-666666666666"
    );
    assert_eq!(
        meta_obj["workspace_id"],
        "22222222-3333-4444-8555-666666666666"
    );
    assert_eq!(meta_obj["actor_type"], "admin");
    assert_eq!(meta_obj["error_code"], "CUSTOM_POLICY_DENY");

    let _ = app
        .clone()
        .oneshot(
            Request::get("/with-empty-meta")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let empty_meta = parse_ndjson(&capture.snapshot().pop().unwrap());
    assert!(empty_meta.get("tenant_id").is_none());
    assert!(empty_meta.get("data_workspace_id").is_none());
    assert!(empty_meta.get("workspace_id").is_none());
}
