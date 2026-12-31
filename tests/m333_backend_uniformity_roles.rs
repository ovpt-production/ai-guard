//! M333 Backend Uniformity Permanent Contract Suite — Multi-Role HTTP Surface,
//! Outbound Correlation Propagation & Owned-Sources Ops Endpoints.

#![cfg(unix)]

use agentsandbox::{
    api::{
        GatewayState, dashboard_router_with_options, gateway_interconnect_router, gateway_router,
    },
    audit::{AuditCapacityPolicyV1, FreshTenantProfile, Store, WorkloadAuditPolicyV1},
    build_identity::DeploymentMode,
    control_fs::Directory,
    human_authority::{
        HumanAuthorityClosureV1, HumanConfigurationFileKindV1, HumanSourcesConfigurationV1,
        startup::{HumanOwnedSourceOptions, HumanOwnedStartupBundle, HumanOwnedStartupRequest},
    },
    identity::HumanCapabilityV1,
    ingress::{http_relay_router, ingress_router},
    model_ingress::{DEFAULT_MODEL_INGRESS_TIMEOUT_SECONDS, model_ingress_router_for_origin},
    observability::{
        HEADER_REQUEST_ID, HEADER_TRACEPARENT, LogCaptureGuard, SERVICE_DASHBOARD, SERVICE_GATEWAY,
        SERVICE_HTTP_RELAY, SERVICE_INGRESS, SERVICE_MODEL_INGRESS, apply_current_correlation,
        http_observability_middleware, parse_valid_traceparent,
    },
    operations::{InitialOwnedOperator, initialize_fresh_owned_sqlite_with_profile},
    policy::Policy,
    problem_details::PROBLEM_JSON_CONTENT_TYPE,
    redaction::Redactor,
};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Method, Request, StatusCode, header},
    middleware,
    routing::get,
};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    net::SocketAddr,
    os::unix::fs::PermissionsExt,
    sync::{Arc, Mutex},
};
use tempfile::TempDir;
use tokio::{net::TcpListener, task::JoinHandle};
use tower::ServiceExt;

static LOG_SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
type CapturedHeaders = Arc<Mutex<Vec<(Option<String>, Option<String>)>>>;

fn private_tempdir() -> TempDir {
    let base = fs::canonicalize(std::env::temp_dir()).unwrap();
    let dir = TempDir::new_in(base).unwrap();
    fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700)).unwrap();
    dir
}

fn test_gateway_state(dir: &TempDir) -> GatewayState {
    let store = Store::open(
        &dir.path().join("m333-roles.sqlite"),
        Redactor::new(Vec::new()),
        10_000,
    )
    .unwrap();
    GatewayState::new(
        Arc::new(store),
        "m333-runner-token-0123456789abcdef".into(),
        "m333-viewer-token-0123456789abcdef".into(),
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

async fn spawn_router(router: Router) -> (SocketAddr, JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    (addr, handle)
}

async fn spawn_model_spy() -> (SocketAddr, CapturedHeaders, JoinHandle<()>) {
    let seen: CapturedHeaders = Arc::new(Mutex::new(Vec::new()));
    let seen_clone = Arc::clone(&seen);
    let spy = Router::new().route(
        "/health",
        get(move |req: Request<Body>| {
            let sc = Arc::clone(&seen_clone);
            async move {
                let get_hdr = |k| {
                    req.headers()
                        .get(k)
                        .and_then(|v| v.to_str().ok())
                        .map(str::to_owned)
                };
                sc.lock()
                    .unwrap()
                    .push((get_hdr(HEADER_REQUEST_ID), get_hdr(HEADER_TRACEPARENT)));
                (
                    [(header::CONTENT_TYPE, "application/json")],
                    r#"{"ok":true}"#,
                )
            }
        }),
    );
    let (addr, handle) = spawn_router(spy).await;
    (addr, seen, handle)
}

fn assert_canonical_http_log(raw: &str) -> Value {
    let obj: Value = serde_json::from_str(raw).expect("valid NDJSON");
    assert!(obj["timestamp"].as_str().is_some_and(|s| s.ends_with('Z')));
    assert!(obj["version"].as_str().is_some_and(|s| !s.is_empty()));
    assert!(obj["event"].as_str().is_some_and(|s| !s.is_empty()));
    assert_eq!(obj["method"], obj["http_method"]);
    assert_eq!(obj["path"], obj["http_path"]);
    assert_eq!(obj["status"], obj["http_status"]);
    obj
}

#[tokio::test]
async fn m333_axis1_3_gateway_dashboard_ingress_and_relay_roles() {
    let dir = private_tempdir();
    let front_dir = dir.path().join("front");
    fs::create_dir_all(&front_dir).unwrap();
    fs::write(front_dir.join("index.html"), "<html></html>").unwrap();

    let gw_state = test_gateway_state(&dir);
    let gw_ic = gateway_interconnect_router(gw_state.clone());
    assert_eq!(
        send_oneshot(&gw_ic, Request::get("/readyz").body(Body::empty()).unwrap())
            .await
            .0,
        StatusCode::OK
    );
    assert_eq!(
        send_oneshot(
            &gw_ic,
            Request::get("/version").body(Body::empty()).unwrap()
        )
        .await
        .0,
        StatusCode::OK
    );

    let (gw_addr, gw_task) = spawn_router(gateway_router(gw_state)).await;
    let dash = dashboard_router_with_options(
        &format!("http://{gw_addr}"),
        None,
        front_dir.clone(),
        None,
        false,
        DeploymentMode::Kubernetes,
        false,
    )
    .unwrap();
    let (dash_addr, dash_task) = spawn_router(dash).await;
    let (ing_addr, ing_task) =
        spawn_router(ingress_router(&format!("http://{dash_addr}")).unwrap()).await;
    let (relay_addr, relay_task) =
        spawn_router(http_relay_router(&format!("http://{dash_addr}")).unwrap()).await;

    let _guard = LOG_SERIAL.lock().await;
    let capture = LogCaptureGuard::install();
    let client = reqwest::Client::new();
    let tp_hdr = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

    let ing_rz = client
        .get(format!("http://{ing_addr}/readyz"))
        .header(HEADER_REQUEST_ID, "m333-chain-readyz-01")
        .header(HEADER_TRACEPARENT, tp_hdr)
        .send()
        .await
        .unwrap();
    assert_eq!(ing_rz.status(), reqwest::StatusCode::OK);
    assert_eq!(ing_rz.headers()[HEADER_REQUEST_ID], "m333-chain-readyz-01");

    let relay_ver = client
        .get(format!("http://{relay_addr}/version"))
        .header(HEADER_REQUEST_ID, "m333-relay-ver-01")
        .send()
        .await
        .unwrap();
    assert_eq!(relay_ver.status(), reqwest::StatusCode::OK);
    assert_eq!(relay_ver.headers()[HEADER_REQUEST_ID], "m333-relay-ver-01");

    let dash_down = dashboard_router_with_options(
        "http://127.0.0.1:1",
        None,
        front_dir,
        None,
        false,
        DeploymentMode::Kubernetes,
        false,
    )
    .unwrap();
    let (st, hdr, _) = send_oneshot(
        &dash_down,
        Request::get("/readyz")
            .header(HEADER_REQUEST_ID, "m333-dash-down")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(hdr[header::CONTENT_TYPE], PROBLEM_JSON_CONTENT_TYPE);
    assert_eq!(hdr[HEADER_REQUEST_ID], "m333-dash-down");

    let logs: Vec<Value> = capture
        .snapshot()
        .iter()
        .map(|l| assert_canonical_http_log(l))
        .collect();
    for svc in [
        SERVICE_GATEWAY,
        SERVICE_DASHBOARD,
        SERVICE_INGRESS,
        SERVICE_HTTP_RELAY,
    ] {
        assert!(logs.iter().any(|v| v["service"] == svc), "missing {svc}");
    }
    for task in [gw_task, dash_task, ing_task, relay_task] {
        task.abort();
    }
}

#[tokio::test]
async fn m333_axis1_3_model_ingress_ops_rfc7807_and_outbound_propagation() {
    let (spy_addr, seen, spy_task) = spawn_model_spy().await;
    let mi = model_ingress_router_for_origin(
        &format!("http://{spy_addr}"),
        DEFAULT_MODEL_INGRESS_TIMEOUT_SECONDS,
    )
    .unwrap();

    let _guard = LOG_SERIAL.lock().await;
    let capture = LogCaptureGuard::install();
    let trace_id = "4bf92f3577b34da6a3ce929d0e0e4736";
    let tp_hdr = format!("00-{trace_id}-00f067aa0ba902b7-01");

    for (uri, id) in [
        ("/healthz", "m333-mi-hz"),
        ("/version", "m333-mi-ver"),
        ("/readyz", "m333-mi-rz"),
    ] {
        let (st, hdr, _) = send_oneshot(
            &mi,
            Request::get(uri)
                .header(HEADER_REQUEST_ID, id)
                .header(HEADER_TRACEPARENT, &tp_hdr)
                .body(Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(hdr[HEADER_REQUEST_ID], id);
    }

    let (st, hdr, bytes) = send_oneshot(
        &mi,
        Request::post("/v1/chat/completions")
            .header(HEADER_REQUEST_ID, "m333-mi-err")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(r#"{"stream":true}"#))
            .unwrap(),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    assert_eq!(hdr[header::CONTENT_TYPE], PROBLEM_JSON_CONTENT_TYPE);
    let err: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(err["request_id"], "m333-mi-err");
    assert_eq!(err["error"], "model_transport_unavailable_or_invalid");
    {
        let got = seen.lock().unwrap();
        assert!(got.iter().any(|(rid, tp)| {
            rid.as_deref() == Some("m333-mi-rz")
                && tp
                    .as_deref()
                    .and_then(parse_valid_traceparent)
                    .is_some_and(|(t, _, _)| t == trace_id)
        }));
    }

    let prop_app = Router::new()
        .route(
            "/prop",
            get(|| async {
                let req =
                    apply_current_correlation(reqwest::Client::new().get("http://127.0.0.1/p"))
                        .build()
                        .unwrap();
                let rid = req.headers()[HEADER_REQUEST_ID]
                    .to_str()
                    .unwrap()
                    .to_owned();
                let tp = req.headers()[HEADER_TRACEPARENT]
                    .to_str()
                    .unwrap()
                    .to_owned();
                (StatusCode::OK, format!("{rid}|{tp}"))
            }),
        )
        .layer(middleware::from_fn(|req, next| {
            http_observability_middleware(SERVICE_GATEWAY, req, next)
        }));
    let (_, _, bytes) = send_oneshot(
        &prop_app,
        Request::get("/prop")
            .header(HEADER_REQUEST_ID, "m333-tasklocal-id")
            .header(HEADER_TRACEPARENT, &tp_hdr)
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    let body = String::from_utf8(bytes).unwrap();
    let (out_rid, out_tp) = body.split_once('|').unwrap();
    assert_eq!(out_rid, "m333-tasklocal-id");
    assert_eq!(parse_valid_traceparent(out_tp).unwrap().0, trace_id);
    assert!(
        capture
            .snapshot()
            .iter()
            .map(|l| assert_canonical_http_log(l))
            .any(|v| v["service"] == SERVICE_MODEL_INGRESS)
    );
    spy_task.abort();
}

#[tokio::test]
async fn m333_axis3_owned_sources_mode_exposes_readyz_and_version_cleanly() {
    let dir = private_tempdir();
    let init = initialize_fresh_owned_sqlite_with_profile(
        &dir.path().join("owned-install"),
        "tenant-owned",
        10_000,
        FreshTenantProfile::Store15,
        Some(InitialOwnedOperator {
            name: "M333 Operator",
            organization: "org-m333",
            capabilities: BTreeSet::from([HumanCapabilityV1::ReadMetadata]),
        }),
        |registry, _rev| Ok(registry.digest().to_owned()),
    )
    .expect("init owned sqlite");
    let manifest = Directory::open_existing(init.manifest.parent().unwrap())
        .unwrap()
        .read_private_file(
            init.manifest.file_name().unwrap().to_str().unwrap(),
            262_144,
        )
        .unwrap();
    let closure: HumanAuthorityClosureV1 = serde_json::from_slice(manifest.bytes()).unwrap();
    let registry = Directory::open_existing(init.registry.parent().unwrap())
        .unwrap()
        .read_private_file(
            init.registry.file_name().unwrap().to_str().unwrap(),
            262_144,
        )
        .unwrap();
    let cap = AuditCapacityPolicyV1::resolved(10_000);
    let sources: BTreeMap<_, _> = closure
        .sources
        .iter()
        .map(|d| {
            (
                d.source_id,
                HumanOwnedSourceOptions::TenantStore {
                    redactor: Redactor::new(Vec::new()),
                    max_events: 10_000,
                    capacity: cap.clone(),
                    workload: WorkloadAuditPolicyV1::resolved(10_000, &cap),
                    retention: Default::default(),
                },
            )
        })
        .collect();
    let bundle = HumanOwnedStartupBundle::open_native_sqlite(HumanOwnedStartupRequest {
        manifest,
        configuration: HumanSourcesConfigurationV1::new(
            closure.sources.clone(),
            closure.configuration.clone(),
            vec![(HumanConfigurationFileKindV1::ControlConfiguration, registry)],
        )
        .unwrap(),
        sources,
    })
    .unwrap();
    let _ = bundle.activate_native_execution().unwrap();
    let router = gateway_router(
        GatewayState::for_owned_human_sources(
            bundle,
            Policy::default(),
            None,
            Redactor::new(vec![]),
        )
        .unwrap(),
    );
    for uri in ["/healthz", "/readyz", "/version"] {
        for method in [Method::GET, Method::HEAD] {
            let (st, hdr, _) = send_oneshot(
                &router,
                Request::builder()
                    .method(method.clone())
                    .uri(uri)
                    .header(HEADER_REQUEST_ID, "m333-owned-ops-1")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await;
            assert_eq!(st, StatusCode::OK, "owned_sources {method} {uri}");
            assert_eq!(hdr[HEADER_REQUEST_ID], "m333-owned-ops-1");
        }
    }
}
