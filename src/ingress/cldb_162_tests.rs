//! CLDB-162: `upload_caller_key` in `src/ingress.rs` must resolve the client IP
//! through `TrustedForwarders` (`X-Forwarded-For` rightmost hop appended by a trusted
//! reverse proxy) just like `relay_client_key`, while ignoring spoofed `X-Forwarded-For`
//! headers from untrusted TCP peers.

use super::*;
use std::net::SocketAddr;
use tower::ServiceExt;

async fn start_accept_upstream() -> (String, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let app = Router::new().fallback(any(|| async { (StatusCode::OK, "accepted") }));
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (url, task)
}

fn slow_upload_request(
    peer: [u8; 4],
    port: u16,
    xff: &str,
    bearer: Option<&str>,
    entered_tx: tokio::sync::oneshot::Sender<()>,
) -> Request {
    let stream = async_stream::stream! {
        let _ = entered_tx.send(());
        yield Ok::<_, std::io::Error>(axum::body::Bytes::from_static(b"{"));
        std::future::pending::<()>().await;
    };
    let mut builder = Request::builder()
        .method(Method::POST)
        .uri("/api/v1/human/approvals/test/decide")
        .header("x-forwarded-for", xff);
    if let Some(tok) = bearer {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {tok}"));
    }
    let mut req = builder.body(Body::from_stream(stream)).unwrap();
    req.extensions_mut()
        .insert(axum::extract::ConnectInfo(SocketAddr::from((peer, port))));
    req
}

fn quick_streaming_upload_request(peer: [u8; 4], port: u16, xff: &str, bearer: &str) -> Request {
    // Use Body::from_stream so `body.is_end_stream()` is false and upload admission runs.
    let stream = async_stream::stream! { yield Ok::<_, std::io::Error>(axum::body::Bytes::from_static(b"{}")); };
    let mut req = Request::builder()
        .method(Method::POST)
        .uri("/api/v1/human/approvals/test/decide")
        .header("x-forwarded-for", xff)
        .header(header::AUTHORIZATION, format!("Bearer {bearer}"))
        .body(Body::from_stream(stream))
        .unwrap();
    req.extensions_mut()
        .insert(axum::extract::ConnectInfo(SocketAddr::from((peer, port))));
    req
}

#[tokio::test]
async fn cldb_162_upload_fairness_isolates_clients_behind_trusted_forwarder_and_blocks_spoofing() {
    let (upstream, server) = start_accept_upstream().await;
    let traefik_cidr = crate::egress::IpCidrV1::parse("10.110.1.0/24").unwrap();
    let router = trust_forwarders(ingress_router(&upstream).unwrap(), vec![traefik_cidr]);
    let traefik_peer = [10, 110, 1, 23];

    // 1. Client A behind trusted Traefik pod holds MAX_UPLOADS_PER_CALLER (4) slow uploads.
    let mut held = Vec::new();
    for i in 0..MAX_UPLOADS_PER_CALLER {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let req = slow_upload_request(
            traefik_peer,
            41_000 + i as u16,
            "203.0.113.9, 198.51.100.10",
            Some("client-a-bearer"),
            tx,
        );
        let r = router.clone();
        held.push(tokio::spawn(async move { r.oneshot(req).await.unwrap() }));
        tokio::time::timeout(Duration::from_secs(2), rx)
            .await
            .expect("slow upload must enter read_request")
            .unwrap();
    }

    // 5th concurrent upload from the same client A behind Traefik must be capped with 429.
    let fifth_a = router
        .clone()
        .oneshot(quick_streaming_upload_request(
            traefik_peer,
            41_099,
            "203.0.113.9, 198.51.100.10",
            "client-a-bearer-2",
        ))
        .await
        .unwrap();
    assert_eq!(
        fifth_a.status(),
        StatusCode::TOO_MANY_REQUESTS,
        "CLDB-162: le meme client A au-dela de 4 uploads simultanes doit recevoir 429"
    );

    // Client B behind the SAME trusted Traefik pod must keep its own upload fairness bucket!
    let client_b = router
        .clone()
        .oneshot(quick_streaming_upload_request(
            traefik_peer,
            41_100,
            "198.51.100.20",
            "client-b-bearer",
        ))
        .await
        .unwrap();
    assert_eq!(
        client_b.status(),
        StatusCode::OK,
        "CLDB-162: un client legitime derriere un proxy de confiance recoit 429 quand un autre client sature ses 4 uploads"
    );

    for task in held {
        task.abort();
    }
    tokio::task::yield_now().await;

    // 2. Anti-spoofing witness: an UNTRUSTED TCP peer cannot bypass MAX_UPLOADS_PER_CALLER
    //    by forging distinct X-Forwarded-For headers.
    let untrusted_peer = [192, 0, 2, 50];
    let mut spoof_held = Vec::new();
    for i in 0..MAX_UPLOADS_PER_CALLER {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let req = slow_upload_request(
            untrusted_peer,
            42_000 + i as u16,
            &format!("198.51.100.{}", 100 + i),
            Some("spoof-bearer"),
            tx,
        );
        let r = router.clone();
        spoof_held.push(tokio::spawn(async move { r.oneshot(req).await.unwrap() }));
        tokio::time::timeout(Duration::from_secs(2), rx)
            .await
            .expect("spoofed slow upload must enter read_request")
            .unwrap();
    }
    let spoof_fifth = router
        .clone()
        .oneshot(quick_streaming_upload_request(
            untrusted_peer,
            42_099,
            "198.51.100.250",
            "spoof-bearer-5",
        ))
        .await
        .unwrap();
    assert_eq!(
        spoof_fifth.status(),
        StatusCode::TOO_MANY_REQUESTS,
        "CLDB-162: un pair non fiable ne doit pas contourner le plafond d'uploads en forgeant X-Forwarded-For"
    );

    for task in spoof_held {
        task.abort();
    }
    server.abort();
}

#[tokio::test]
async fn cldb_162_spoofed_leftmost_xff_and_ipv6_mapped_cannot_bypass_fairness() {
    let (upstream, server) = start_accept_upstream().await;
    let traefik_cidr = crate::egress::IpCidrV1::parse("10.110.1.0/24").unwrap();
    let router = trust_forwarders(ingress_router(&upstream).unwrap(), vec![traefik_cidr]);
    let traefik_peer = [10, 110, 1, 23];

    let mut held = Vec::new();
    for i in 0..MAX_UPLOADS_PER_CALLER {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let req = slow_upload_request(
            traefik_peer,
            43_000 + i as u16,
            &format!("203.0.113.{}, 198.51.100.10", 10 + i),
            Some("client-a-spoof-left"),
            tx,
        );
        let r = router.clone();
        held.push(tokio::spawn(async move { r.oneshot(req).await.unwrap() }));
        tokio::time::timeout(Duration::from_secs(2), rx)
            .await
            .unwrap()
            .unwrap();
    }

    let fifth = router
        .clone()
        .oneshot(quick_streaming_upload_request(
            traefik_peer,
            43_099,
            "203.0.113.99, ::ffff:198.51.100.10",
            "client-a-ipv6-mapped",
        ))
        .await
        .unwrap();
    assert_eq!(
        fifth.status(),
        StatusCode::TOO_MANY_REQUESTS,
        "CLDB-162: varier le saut XFF de gauche ou utiliser ::ffff: ne doit pas contourner MAX_UPLOADS_PER_CALLER"
    );

    for task in held {
        task.abort();
    }
    server.abort();
}
