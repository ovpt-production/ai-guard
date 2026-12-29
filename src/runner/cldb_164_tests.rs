//! CLDB-164: `GatewayEgressControl::post` must classify transient HTTP `408` and `429`
//! responses as `ControlError::Unavailable` (matching `OwnedEgressControl::map_error`)
//! rather than `ControlError::Refused`, while keeping genuine 4xx refusals (`400`, `403`)
//! mapped to `ControlError::Refused`.

use super::*;
use crate::egress::ids::IdV1;
use axum::{Router, http::StatusCode, routing::post};
use std::sync::atomic::{AtomicU16, Ordering};

fn sample_renew_request() -> EgressRenewRequestV1 {
    EgressRenewRequestV1 {
        version: 1,
        binding: EgressBindingV1 {
            session_id: "sess-cldb164".into(),
            worker_id: "worker-cldb164".into(),
            attempt_id: "att-cldb164".into(),
            channel_id: IdV1::new(uuid::Uuid::new_v4()).unwrap(),
            epoch: 1,
            context_digest: DigestV1::of(b"cldb164-context"),
        },
        decisions: vec![IdV1::new(uuid::Uuid::new_v4()).unwrap()],
    }
}

#[tokio::test]
async fn cldb_164_gateway_egress_control_maps_408_and_429_to_unavailable_not_refused() {
    let next_status = Arc::new(AtomicU16::new(429));
    let status_ref = Arc::clone(&next_status);
    let app = Router::new().route(
        "/api/v1/egress/renewals",
        post(move || {
            let status_ref = Arc::clone(&status_ref);
            async move {
                StatusCode::from_u16(status_ref.load(Ordering::SeqCst))
                    .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR)
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let token = format!("runner-cldb164-{}", uuid::Uuid::new_v4());
    let client = AuditClient::new(&format!("http://{addr}"), &token).unwrap();
    let control = GatewayEgressControl::new(client);
    let req = sample_renew_request();

    next_status.store(429, Ordering::SeqCst);
    let r429 = control.renew(req.clone()).await;
    assert_eq!(
        r429,
        Err(ControlError::Unavailable),
        "CLDB-164: GatewayEgressControl classe 429 en Refused au lieu de Unavailable ({r429:?})"
    );

    next_status.store(408, Ordering::SeqCst);
    let r408 = control.renew(req.clone()).await;
    assert_eq!(
        r408,
        Err(ControlError::Unavailable),
        "CLDB-164: GatewayEgressControl classe 408 en Refused au lieu de Unavailable ({r408:?})"
    );

    // Witness: genuine client refusals must remain ControlError::Refused.
    for code in [400u16, 403u16] {
        next_status.store(code, Ordering::SeqCst);
        assert_eq!(
            control.renew(req.clone()).await,
            Err(ControlError::Refused),
            "CLDB-164: HTTP {code} doit rester ControlError::Refused"
        );
    }

    // Witness: server errors remain ControlError::Unavailable.
    next_status.store(503, Ordering::SeqCst);
    assert_eq!(
        control.renew(req).await,
        Err(ControlError::Unavailable),
        "CLDB-164: HTTP 503 doit rester ControlError::Unavailable"
    );

    server.abort();
}
