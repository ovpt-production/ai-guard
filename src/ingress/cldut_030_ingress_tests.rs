//! CLDUT-030 : frontières HTTP d'ingress, relais de contrôle et bornes du listener
//! (`src/ingress.rs`, `src/ingress/control.rs`, `src/http_listener_bounds.rs`).
use super::*;
use crate::http_listener_bounds::ListenerBounds;
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{HeaderMap, HeaderValue, Request, StatusCode, header},
    routing::{get, post},
};
use std::time::Duration;
use tokio::net::TcpListener;
use tower::ServiceExt;

#[test]
fn cldut_030_ingress_origin_headers_bearer_content_length_and_path_guards() {
    // 1. upstream_origin : refuse identifiants, mot de passe, espaces, antislash, chemin, query, fragment.
    assert!(upstream_origin("http://127.0.0.1:8080").is_ok());
    assert!(upstream_origin("https://gateway.internal:8443/").is_ok());
    for bad in [
        "ftp://gateway.internal",
        "http://",
        "http://user@gateway.internal",
        "http://user:pass@gateway.internal",
        "http://@gateway.internal",
        " http://127.0.0.1:8080",
        "http://127.0.0.1:8080\\",
        "http://127.0.0.1:8080/api",
        "http://127.0.0.1:8080?x=1",
        "http://127.0.0.1:8080#frag",
    ] {
        assert!(
            upstream_origin(bad).is_err(),
            "origine amont invalide acceptée : {bad}"
        );
    }
    // ingress_router_with_control refuse deux origines identiques.
    assert!(
        ingress_router_with_control("http://127.0.0.1:8080", "http://127.0.0.1:8080/").is_err()
    );
    assert!(ingress_router_with_control("http://127.0.0.1:8080", "http://127.0.0.1:8081").is_ok());

    // 2. validate_content_length : TE+CL smuggling, doublon, vide, non-chiffre, > MAX_BODY.
    let mut te_cl = HeaderMap::new();
    te_cl.insert(header::CONTENT_LENGTH, HeaderValue::from_static("10"));
    te_cl.insert(
        header::TRANSFER_ENCODING,
        HeaderValue::from_static("chunked"),
    );
    assert_eq!(
        validate_content_length(&te_cl).unwrap_err().0,
        StatusCode::BAD_REQUEST
    );

    let mut dup_cl = HeaderMap::new();
    dup_cl.append(header::CONTENT_LENGTH, HeaderValue::from_static("10"));
    dup_cl.append(header::CONTENT_LENGTH, HeaderValue::from_static("10"));
    assert_eq!(
        validate_content_length(&dup_cl).unwrap_err().0,
        StatusCode::BAD_REQUEST
    );

    for bad_cl in ["", "+10", "-1", "10a", "99999999999999999999999999"] {
        let mut h = HeaderMap::new();
        h.insert(header::CONTENT_LENGTH, HeaderValue::from_static(bad_cl));
        assert_eq!(
            validate_content_length(&h).unwrap_err().0,
            StatusCode::BAD_REQUEST,
            "Content-Length invalide accepté : {bad_cl}"
        );
    }
    let mut too_big = HeaderMap::new();
    too_big.insert(
        header::CONTENT_LENGTH,
        HeaderValue::from_str(&(MAX_BODY + 1).to_string()).unwrap(),
    );
    assert_eq!(
        validate_content_length(&too_big).unwrap_err().0,
        StatusCode::PAYLOAD_TOO_LARGE
    );
    let mut exact = HeaderMap::new();
    exact.insert(
        header::CONTENT_LENGTH,
        HeaderValue::from_str(&MAX_BODY.to_string()).unwrap(),
    );
    assert!(validate_content_length(&exact).is_ok());

    // 3. end_to_end_headers : supprime les en-têtes nommés par Connection (avec virgules vides),
    //    les hop-by-hop, Host et X-Forwarded-* en mode requête.
    let mut hdrs = HeaderMap::new();
    hdrs.insert(
        header::CONNECTION,
        HeaderValue::from_static("x-custom-hop, , keep-alive"),
    );
    hdrs.insert("x-custom-hop", HeaderValue::from_static("drop-me"));
    hdrs.insert(header::HOST, HeaderValue::from_static("spoof.invalid"));
    hdrs.insert("x-forwarded-for", HeaderValue::from_static("1.2.3.4"));
    hdrs.insert("x-forwarded-proto", HeaderValue::from_static("https"));
    hdrs.insert("forwarded", HeaderValue::from_static("for=1.2.3.4"));
    hdrs.insert("x-real-ip", HeaderValue::from_static("1.2.3.4"));
    hdrs.insert("x-safe", HeaderValue::from_static("keep-me"));
    let filtered = end_to_end_headers(&hdrs, true).unwrap();
    assert!(!filtered.contains_key("x-custom-hop"));
    assert!(!filtered.contains_key(header::CONNECTION));
    assert!(!filtered.contains_key(header::HOST));
    assert!(!filtered.contains_key("x-forwarded-for"));
    assert!(!filtered.contains_key("x-forwarded-proto"));
    assert!(!filtered.contains_key("forwarded"));
    assert!(!filtered.contains_key("x-real-ip"));
    assert_eq!(filtered.get("x-safe").unwrap(), "keep-me");

    // 4. caller_bearer_digest & stream_fairness_key : doublon, vide, >16384, espace, tag trop long.
    let mut dup_auth = HeaderMap::new();
    dup_auth.append(
        header::AUTHORIZATION,
        HeaderValue::from_static("Bearer tok1"),
    );
    dup_auth.append(
        header::AUTHORIZATION,
        HeaderValue::from_static("Bearer tok2"),
    );
    assert_eq!(caller_bearer_digest(&dup_auth), None);

    for bad_bearer in [
        "Bearer ",
        "Bearer bad space",
        &format!("Bearer {}", "a".repeat(16_385)),
    ] {
        let mut h = HeaderMap::new();
        h.insert(
            header::AUTHORIZATION,
            HeaderValue::from_str(bad_bearer).unwrap(),
        );
        assert_eq!(caller_bearer_digest(&h), None);
    }
    let mut ok_bearer = HeaderMap::new();
    ok_bearer.insert(
        header::AUTHORIZATION,
        HeaderValue::from_static("Bearer ok-tok"),
    );
    let digest = caller_bearer_digest(&ok_bearer).expect("digest bearer attendu");

    let mut over_tag = HeaderMap::new();
    over_tag.insert(
        crate::api::STREAM_TENANT_HEADER,
        HeaderValue::from_str(&"t".repeat(129)).unwrap(),
    );
    assert_eq!(stream_fairness_key(&over_tag, Some(digest)), digest);

    // 5. is_dot_segment et valid_ingress_path : `...` n'est pas un segment point, %2f/%5c/DEL/0x01 rejetés.
    assert!(is_dot_segment("."));
    assert!(is_dot_segment(".."));
    assert!(is_dot_segment("%2e%2E"));
    assert!(!is_dot_segment("..."));
    assert!(!is_dot_segment("%2e%2e."));
    assert!(!is_dot_segment("%2f"));
    assert!(valid_ingress_path("/api/v1/ok/.../file"));
    assert!(!valid_ingress_path("no-leading-slash"));
    assert!(!valid_ingress_path("/bad\x7fdel"));
    assert!(!valid_ingress_path("/bad\x01ctrl"));
    assert!(!valid_ingress_path("/bad%2fslash"));
    assert!(!valid_ingress_path("/bad%5cback"));
    assert!(!valid_ingress_path("/bad%2"));
    assert!(!valid_ingress_path("/bad%zz"));
}

#[test]
fn cldut_030_listener_bounds_reject_zero_overflow_and_exceeding_limits() {
    // ListenerBounds::new
    assert!(ListenerBounds::new(0, Duration::from_secs(1)).is_err());
    assert!(ListenerBounds::new(usize::MAX, Duration::from_secs(1)).is_err());
    assert!(ListenerBounds::new(1, Duration::ZERO).is_err());
    assert!(ListenerBounds::new(1, Duration::MAX).is_err());

    let base = ListenerBounds::new(4, Duration::from_secs(1)).unwrap();

    // with_max_pending_headers : 0 ou > max_connections refusés ; 1..=max_connections acceptés.
    assert!(base.with_max_pending_headers(0).is_err());
    assert!(base.with_max_pending_headers(5).is_err());
    assert!(base.with_max_pending_headers(4).is_ok());

    // with_keep_alive_bounds : refuse 0, Duration::MAX ou max_requests == 0.
    assert!(
        base.with_keep_alive_bounds(Duration::ZERO, Duration::from_secs(10), 1)
            .is_err()
    );
    assert!(
        base.with_keep_alive_bounds(Duration::MAX, Duration::from_secs(10), 1)
            .is_err()
    );
    assert!(
        base.with_keep_alive_bounds(Duration::from_secs(5), Duration::ZERO, 1)
            .is_err()
    );
    assert!(
        base.with_keep_alive_bounds(Duration::from_secs(5), Duration::MAX, 1)
            .is_err()
    );
    assert!(
        base.with_keep_alive_bounds(Duration::from_secs(5), Duration::from_secs(10), 0)
            .is_err()
    );
    assert!(
        base.with_keep_alive_bounds(Duration::from_secs(5), Duration::from_secs(10), 1)
            .is_ok()
    );
}

#[tokio::test]
async fn cldut_030_control_relay_forward_enforces_routes_headers_framing_and_response_limits() {
    // Serveur amont local (loopback) simulant les réponses de la passerelle de contrôle.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let upstream_app = Router::new()
        .route("/api/v1/identity", get(|| async { r#"{"role":"runner"}"# }))
        .route(
            "/api/v1/relay/messages",
            get(|| async { r#"{"version":1,"items":[],"next_after":null}"# }).post(|| async {
                // Réponse > MAX_WORKER_RECEIPT_RESPONSE (16 KiB) pour tester la borne de reçu.
                "x".repeat(20_000)
            }),
        )
        .route(
            "/api/v1/decide",
            post(|| async { StatusCode::SWITCHING_PROTOCOLS }),
        );
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, upstream_app).await;
    });

    let relay = control::router(&format!("http://{addr}")).unwrap();

    // 1. URI > MAX_URI -> 414.
    let long_uri = format!("/api/v1/identity/{}", "a".repeat(MAX_URI + 1));
    let r = relay
        .clone()
        .oneshot(Request::get(long_uri).body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::URI_TOO_LONG);

    // 2. Cible absolue / chemin traversant / query interdite -> 400.
    for uri in [
        "http://evil.invalid/api/v1/identity",
        "/api/v1/../identity",
        "/api/v1/identity?forged=1",
    ] {
        let r = relay
            .clone()
            .oneshot(Request::get(uri).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::BAD_REQUEST, "uri={uri}");
    }

    // 3. Route inconnue -> 404 (ne retombe jamais sur l'ingestion publique).
    let r = relay
        .clone()
        .oneshot(Request::get("/api/v1/unknown").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::NOT_FOUND);

    // 4. En-têtes > 16 KiB -> 431.
    let r = relay
        .clone()
        .oneshot(
            Request::get("/api/v1/identity")
                .header("x-pad", "a".repeat(17_000))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(r.status(), StatusCode::REQUEST_HEADER_FIELDS_TOO_LARGE);

    // 5. Upgrade / Connection: upgrade -> 400.
    for req in [
        Request::get("/api/v1/identity")
            .header(header::UPGRADE, "websocket")
            .body(Body::empty())
            .unwrap(),
        Request::get("/api/v1/identity")
            .header(header::CONNECTION, "keep-alive, Upgrade")
            .body(Body::empty())
            .unwrap(),
    ] {
        let r = relay.clone().oneshot(req).await.unwrap();
        assert_eq!(r.status(), StatusCode::BAD_REQUEST);
    }

    // 6. Content-Length > MAX_BODY -> 413 ; doublon / invalide -> 400 ; non nul avec corps vide -> 400.
    let r_big = relay
        .clone()
        .oneshot(
            Request::post("/api/v1/decide")
                .header(header::CONTENT_LENGTH, (MAX_BODY + 1).to_string())
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(r_big.status(), StatusCode::PAYLOAD_TOO_LARGE);

    let r_dup = relay
        .clone()
        .oneshot(
            Request::post("/api/v1/decide")
                .header(header::CONTENT_LENGTH, "2")
                .header(header::CONTENT_LENGTH, "2")
                .body(Body::from("{}"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(r_dup.status(), StatusCode::BAD_REQUEST);

    let r_inc = relay
        .clone()
        .oneshot(
            Request::post("/api/v1/decide")
                .header(header::CONTENT_LENGTH, "10")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(r_inc.status(), StatusCode::BAD_REQUEST);

    // 7. Requête valide Runner (GET /api/v1/identity) et WorkerRelay inbox (GET /api/v1/relay/messages).
    let r_id = relay
        .clone()
        .oneshot(
            Request::get("/api/v1/identity")
                .header(header::AUTHORIZATION, "Bearer synth-ctrl-tok")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(r_id.status(), StatusCode::OK);
    assert_eq!(
        to_bytes(r_id.into_body(), 1024).await.unwrap(),
        &br#"{"role":"runner"}"#[..]
    );

    let r_inbox = relay
        .clone()
        .oneshot(
            Request::get("/api/v1/relay/messages?after=0&limit=5")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(r_inbox.status(), StatusCode::OK);

    // 8. Réponse amont 101 Switching Protocols -> 502 protocol_failure.
    let r_101 = relay
        .clone()
        .oneshot(
            Request::post("/api/v1/decide")
                .header(header::CONTENT_LENGTH, "2")
                .body(Body::from("{}"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(r_101.status(), StatusCode::BAD_GATEWAY);
    let body_101: serde_json::Value =
        serde_json::from_slice(&to_bytes(r_101.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(
        body_101["error"]["reason"],
        "upstream_response_inconsistent"
    );

    // 9. Réponse amont POST /api/v1/relay/messages > 16 KiB -> 502 upstream_response_too_large.
    let r_over = relay
        .clone()
        .oneshot(
            Request::post("/api/v1/relay/messages")
                .body(Body::from("{}"))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(r_over.status(), StatusCode::BAD_GATEWAY);
    let body_over: serde_json::Value =
        serde_json::from_slice(&to_bytes(r_over.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(body_over["error"]["reason"], "upstream_response_too_large");

    // 10. Amont injoignable -> 502 control_transport_failure (upstream_connection_unavailable).
    server.abort();
    let dead_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_addr = dead_listener.local_addr().unwrap();
    drop(dead_listener);
    let dead_relay = control::router(&format!("http://{dead_addr}")).unwrap();
    let r_dead = dead_relay
        .oneshot(
            Request::get("/api/v1/identity")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(r_dead.status(), StatusCode::BAD_GATEWAY);
    let body_dead: serde_json::Value =
        serde_json::from_slice(&to_bytes(r_dead.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(body_dead["error"]["code"], "control_transport_failure");
    assert_eq!(
        body_dead["error"]["reason"],
        "upstream_connection_unavailable"
    );
}
