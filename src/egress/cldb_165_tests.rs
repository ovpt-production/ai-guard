//! CLDB-165: An active CONNECT tunnel in `WebEgressMediator` must close promptly when
//! `permit_expires_at_ms` is reached rather than sleeping the full 30s `reeval_tick_sleep`
//! past permit expiration.

use super::*;
use std::net::Ipv4Addr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;
use tokio::io::DuplexStream;

struct FixedReviewer(String);
impl TokenReviewer for FixedReviewer {
    fn review_token<'a>(
        &'a self,
        _token: &'a str,
    ) -> BoxFuture<'a, Result<Option<String>, MediatorError>> {
        let uid = self.0.clone();
        Box::pin(async move { Ok(Some(uid)) })
    }
}

struct FixedResolver(IpAddr);
impl Resolver for FixedResolver {
    fn resolve<'a>(
        &'a self,
        _host: &'a str,
        _port: u16,
    ) -> BoxFuture<'a, Result<Vec<IpAddr>, MediatorError>> {
        let ip = self.0;
        Box::pin(async move { Ok(vec![ip]) })
    }
}

struct ExpiringEvaluator(AtomicU64);
impl Evaluator for ExpiringEvaluator {
    fn evaluate<'a>(
        &'a self,
        _pod_uid: &'a str,
        _target_url: &'a str,
        resolved_ips: &'a [IpAddr],
    ) -> BoxFuture<'a, Result<MediatedConnectDecisionV1, MediatorError>> {
        let exp = self.0.load(Ordering::SeqCst);
        let pinned = resolved_ips.to_vec();
        Box::pin(async move {
            Ok(MediatedConnectDecisionV1 {
                allowed: true,
                reason_code: "allowed".into(),
                pinned_resolved_ips: pinned,
                permit_id: None,
                permit_expires_at_ms: i64::try_from(exp).ok(),
                tenant_id: Some("tenant-cldb165".into()),
            })
        })
    }
}

struct HangingDialer(Mutex<Option<DuplexStream>>);
impl Dialer for HangingDialer {
    type Stream = DuplexStream;
    fn dial_pinned<'a>(
        &'a self,
        _pinned_ips: &'a [IpAddr],
        _port: u16,
    ) -> BoxFuture<'a, Result<Self::Stream, MediatorError>> {
        let stream = self.0.lock().unwrap().take();
        Box::pin(async move {
            stream.ok_or_else(|| MediatorError::Dial("mock peer already consumed".into()))
        })
    }
}

#[tokio::test]
async fn cldb_165_active_tunnel_closes_at_permit_deadline_without_waiting_full_30s_tick() {
    let public_ip = IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34));
    let (mediator_end, _remote_peer) = tokio::io::duplex(4096);
    let now_ms = SystemClock.now_ms();
    let deadline_ms = now_ms + 250;

    // Production config: 30s reeval_interval_ms and 30s reeval_tick_sleep.
    let mediator = WebEgressMediator::new(
        Arc::new(FixedReviewer("pod-uid-cldb165".into())),
        Arc::new(FixedResolver(public_ip)),
        Arc::new(ExpiringEvaluator(AtomicU64::new(deadline_ms))),
        Arc::new(HangingDialer(Mutex::new(Some(mediator_end)))),
        Arc::new(SystemClock),
        MediatorConfig::default(),
    );

    let (mut client, server) = tokio::io::duplex(4096);
    let task = tokio::spawn(async move { mediator.handle_connection(server).await.unwrap() });
    let token = format!("jwt-cldb165-{}", uuid::Uuid::new_v4());
    let req = format!(
        "CONNECT docs.example.org:443 HTTP/1.1\r\nHost: docs.example.org:443\r\nProxy-Authorization: Bearer {token}\r\n\r\n"
    );
    client.write_all(req.as_bytes()).await.unwrap();
    let mut head = [0u8; 39];
    client.read_exact(&mut head).await.unwrap();
    assert_eq!(&head, b"HTTP/1.1 200 Connection Established\r\n\r\n");

    let started = Instant::now();
    let outcome = tokio::time::timeout(Duration::from_secs(2), task)
        .await
        .expect("CLDB-165: le tunnel reste ouvert apres l'expiration du permis en attendant tick_sleep (30s)")
        .unwrap();
    let elapsed = started.elapsed();
    assert_eq!(
        outcome,
        HandleOutcome::TunnelExpired,
        "CLDB-165: le tunnel doit fermer sur TunnelExpired a l'echeance"
    );
    assert!(
        elapsed < Duration::from_secs(2),
        "CLDB-165: fermeture trop tardive ({elapsed:?})"
    );
}
