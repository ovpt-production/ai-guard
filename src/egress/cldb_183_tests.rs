use super::*;
use std::net::Ipv4Addr;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use tokio::io::DuplexStream;

struct JumpClock(AtomicU64);
impl JumpClock {
    fn new(ms: u64) -> Self {
        Self(AtomicU64::new(ms))
    }
    fn set(&self, ms: u64) {
        self.0.store(ms, Ordering::SeqCst);
    }
}
impl Clock for JumpClock {
    fn now_ms(&self) -> u64 {
        self.0.load(Ordering::SeqCst)
    }
}

struct FixedReviewer;
impl TokenReviewer for FixedReviewer {
    fn review_token<'a>(
        &'a self,
        token: &'a str,
    ) -> BoxFuture<'a, Result<Option<String>, MediatorError>> {
        let ok = token == "cldb-183-token";
        Box::pin(async move { Ok(ok.then(|| "tenant-a/pod-183".to_owned())) })
    }
}

struct FixedResolver;
impl Resolver for FixedResolver {
    fn resolve<'a>(
        &'a self,
        _host: &'a str,
        _port: u16,
    ) -> BoxFuture<'a, Result<Vec<IpAddr>, MediatorError>> {
        Box::pin(async { Ok(vec![IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34))]) })
    }
}

struct ToggleEvaluator {
    allow: AtomicBool,
    calls: AtomicUsize,
}
impl Evaluator for ToggleEvaluator {
    fn evaluate<'a>(
        &'a self,
        _pod_uid: &'a str,
        _target_url: &'a str,
        resolved_ips: &'a [IpAddr],
    ) -> BoxFuture<'a, Result<MediatedConnectDecisionV1, MediatorError>> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let allowed = self.allow.load(Ordering::SeqCst);
        let pinned = if allowed {
            resolved_ips.to_vec()
        } else {
            Vec::new()
        };
        Box::pin(async move {
            Ok(MediatedConnectDecisionV1 {
                allowed,
                reason_code: if allowed {
                    "allowed".into()
                } else {
                    "revoked".into()
                },
                pinned_resolved_ips: pinned,
                permit_id: None,
                permit_expires_at_ms: Some(10_000_000),
                tenant_id: Some("tenant-a".into()),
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
        Box::pin(async move { stream.ok_or_else(|| MediatorError::Dial("consumed".into())) })
    }
}

#[tokio::test]
async fn cldb_183_backward_clock_jump_still_reevaluates_and_revokes_active_tunnel() {
    let clock = Arc::new(JumpClock::new(3_600_000));
    let evaluator = Arc::new(ToggleEvaluator {
        allow: AtomicBool::new(true),
        calls: AtomicUsize::new(0),
    });
    let (mediator_upstream, _remote_peer) = tokio::io::duplex(4096);
    let dialer = Arc::new(HangingDialer(Mutex::new(Some(mediator_upstream))));
    let cfg = MediatorConfig {
        reeval_interval_ms: 30_000,
        reeval_tick_sleep: Duration::from_millis(5),
    };
    let mediator = Arc::new(WebEgressMediator::new(
        Arc::new(FixedReviewer),
        Arc::new(FixedResolver),
        evaluator.clone(),
        dialer,
        clock.clone(),
        cfg,
    ));

    let (mut client, server) = tokio::io::duplex(4096);
    let m = mediator.clone();
    let task = tokio::spawn(async move { m.handle_connection(server).await.unwrap() });

    let req = "CONNECT example.org:443 HTTP/1.1\r\nHost: example.org:443\r\nProxy-Authorization: Bearer cldb-183-token\r\n\r\n";
    client.write_all(req.as_bytes()).await.unwrap();
    let mut head = [0u8; 64];
    let n = client.read(&mut head).await.unwrap();
    assert!(
        head[..n].starts_with(b"HTTP/1.1 200"),
        "initial CONNECT must succeed"
    );
    assert_eq!(evaluator.calls.load(Ordering::SeqCst), 1);

    // Negative control: normal forward progress below 30s does not trigger spurious re-evaluation.
    clock.set(3_610_000);
    tokio::time::sleep(Duration::from_millis(25)).await;
    assert_eq!(
        evaluator.calls.load(Ordering::SeqCst),
        1,
        "forward advance below reeval_interval_ms must not re-evaluate early"
    );

    // Revoke permit and jump wall clock backward by 1 hour (NTP step back).
    evaluator.allow.store(false, Ordering::SeqCst);
    clock.set(0);

    let outcome = tokio::time::timeout(Duration::from_millis(400), task)
        .await
        .expect(
            "CLDB-183: backward clock jump must trigger re-evaluation and cut revoked tunnel instead of stalling",
        )
        .unwrap();
    assert_eq!(outcome, HandleOutcome::TunnelRevoked);
    assert!(
        evaluator.calls.load(Ordering::SeqCst) >= 2,
        "CLDB-183: evaluator must have been called after backward clock jump"
    );
}
