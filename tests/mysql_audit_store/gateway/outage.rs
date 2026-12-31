//! SQL-05 connectivity recovery with the V1 owned_sources MySQL gateway and store.
use super::*;
use std::net::{Ipv4Addr, SocketAddr};
use tokio::{
    io::copy_bidirectional,
    net::{TcpListener, TcpStream},
    sync::{mpsc, oneshot},
    task::JoinSet,
};

const MAX_LINK_FLOWS: usize = 8;

struct LinkChange {
    available: bool,
    confirmed: oneshot::Sender<()>,
}

async fn set_link(changes: &mpsc::Sender<LinkChange>, available: bool) -> Result<()> {
    timeout(DEADLINE, async {
        let (confirmed, applied) = oneshot::channel();
        changes
            .send(LinkChange {
                available,
                confirmed,
            })
            .await
            .map_err(|_| anyhow::anyhow!("SQL-05 fixture link closed"))?;
        applied
            .await
            .context("SQL-05 fixture link change unconfirmed")
    })
    .await
    .context("SQL-05 fixture link change timed out")?
}

/// Forward only to the existing loopback MySQL fixture. The gateway and
/// MySQL server negotiate TLS directly through this stream.
async fn serve_link(
    listener: TcpListener,
    target: SocketAddr,
    mut changes: mpsc::Receiver<LinkChange>,
) -> Result<()> {
    let mut available = true;
    let mut flows = JoinSet::new();
    let result = loop {
        tokio::select! {
            biased;
            change = changes.recv() => {
                let Some(change) = change else { break Ok(()) };
                available = change.available;
                if !available {
                    flows.shutdown().await;
                }
                let _ = change.confirmed.send(());
            }
            _ = flows.join_next(), if !flows.is_empty() => {}
            accepted = listener.accept() => {
                let client = match accepted {
                    Ok((client, _)) => client,
                    Err(error) => break Err(error.into()),
                };
                if available && flows.len() < MAX_LINK_FLOWS {
                    flows.spawn(async move {
                        let mut client = client;
                        if let Ok(mut mysql) = TcpStream::connect(target).await {
                            let _ = copy_bidirectional(&mut client, &mut mysql).await;
                        }
                    });
                }
            }
        }
    };
    flows.shutdown().await;
    result
}

#[tokio::test]
#[ignore = "requires two fresh empty private MySQL 8.4 QA schemas and a built gateway"]
async fn gateway_replays_mysql_batch_after_a_storage_connection_outage() -> Result<()> {
    let a = FixtureFiles::open_gateway("AI_GUARD_MYSQL_IDENTITY_QA_CONFIG_A")?;
    let b = FixtureFiles::open_gateway("AI_GUARD_MYSQL_IDENTITY_QA_CONFIG_B")?;
    let ((mut conn_a, server_a), (mut conn_b, server_b)) = fresh_owned_gateway_pair(&a, &b).await?;
    let installation_id = Uuid::new_v4();
    let mut target_a =
        OwnedTarget::publish(&mut conn_a, &a, "tenant-a", server_a, installation_id).await?;
    let target_b =
        OwnedTarget::publish(&mut conn_b, &b, "tenant-b", server_b, installation_id).await?;

    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let proxy_port = listener.local_addr()?.port();
    let mysql_target = SocketAddr::from((Ipv4Addr::LOCALHOST, a.target.port));
    target_a.port_override = Some(proxy_port);

    let registry = OwnedRegistry::new()?;
    registry.write_owned(
        installation_id,
        &[target_a.registry_entry(&a)?, target_b.registry_entry(&b)?],
        Vec::new(),
        vec![target_a.descriptor(&a), target_b.descriptor(&b)],
    )?;
    let (link, changes) = mpsc::channel(1);

    let exercise = async move {
        let http = Client::builder().no_proxy().timeout(DEADLINE).build()?;

        // 1. Initial V1 owned gateway boots through the live TCP proxy link.
        let gateway = Gateway::start(&registry).await?;
        ensure!(
            http.get(gateway.url("/healthz")).send().await?.status() == StatusCode::OK,
            "initial owned gateway unhealthy through proxy link"
        );
        let (seq_a1, kind_a1) = head_event_kind(&mut conn_a).await?;
        ensure!(seq_a1 == 6 && kind_a1 == "control.review_authority.incarnation");
        gateway.stop().await?;
        wait_owned_lock_released(&mut conn_a, server_a, &a.target.database).await?;
        wait_owned_lock_released(&mut conn_b, server_b, &b.target.database).await?;

        let before_a = batch_snapshot(&mut conn_a).await?;
        let witness_b = batch_snapshot(&mut conn_b).await?;

        // 2. Commit initial batch [first, second] through the proxy link on owned MySQL target A.
        let first = ModelEvent::new("qa.sql05.retained");
        let second = ModelEvent::new("qa.sql05.retained");
        let pending = ModelEvent::new("qa.sql05.pending");
        let events = vec![first.clone(), second.clone()];
        let initial_receipts = {
            let store_a = target_a.open_verified_runtime_store(&a).await?;
            let receipts = store_a.append_batch(events.clone()).await?;
            ensure!(
                receipts.len() == 2
                    && receipts[0].seq == before_a.0.3 + 1
                    && receipts[0].event.id == first.id
                    && receipts[1].seq == before_a.0.3 + 2
                    && receipts[1].event.id == second.id,
                "initial batch receipts differed"
            );
            let committed_a = batch_snapshot(&mut conn_a).await?;
            ensure!(
                committed_a.1.starts_with(&before_a.1)
                    && committed_a.1.len() == before_a.1.len() + 2
                    && committed_a.0.3 == before_a.0.3 + 2,
                "initial batch did not extend prepared history"
            );

            // 3. Simulate MySQL storage link outage: active store refuses pending write
            //    and leaves both audits untouched; owned gateway refuses startup while down.
            set_link(&link, false).await?;
            ensure!(
                store_a.append_batch(vec![pending.clone()]).await.is_err(),
                "storage outage did not refuse pending batch write"
            );
            ensure!(
                batch_snapshot(&mut conn_a).await? == committed_a
                    && batch_snapshot(&mut conn_b).await? == witness_b,
                "refused write during outage mutated an audit"
            );
            receipts
        };
        assert_startup_refused(&registry, &[], "owned gateway during TCP outage", None).await?;
        let committed_a = batch_snapshot(&mut conn_a).await?;
        wait_owned_lock_released(&mut conn_b, server_b, &b.target.database).await?;
        let witness_b_post_outage = batch_snapshot(&mut conn_b).await?;
        ensure!(
            witness_b_post_outage.1.starts_with(&witness_b.1)
                && witness_b_post_outage.1.len() <= witness_b.1.len() + 1,
            "outage startup refusal mutated B unexpectedly"
        );

        // 4. Restore link: reopen owned store through proxy, replay [first, second] -> identical
        //    receipts, then persist [pending] at next sequence.
        set_link(&link, true).await?;
        wait_owned_lock_released(&mut conn_a, server_a, &a.target.database).await?;
        {
            let recovered_store = target_a.open_verified_runtime_store(&a).await?;
            let replayed = recovered_store.append_batch(events).await?;
            ensure!(
                serde_json::to_vec(&replayed)? == serde_json::to_vec(&initial_receipts)?,
                "reconnection changed durable batch receipts"
            );
            ensure!(
                batch_snapshot(&mut conn_a).await? == committed_a,
                "replay mutated committed audit history"
            );

            let appended = recovered_store.append_batch(vec![pending.clone()]).await?;
            let next = committed_a.0.3 + 1;
            ensure!(
                appended.len() == 1
                    && appended[0].seq == next
                    && appended[0].event.id == pending.id,
                "pending event did not receive next sequence after reconnection"
            );
            let after_a = batch_snapshot(&mut conn_a).await?;
            let [row] = after_a
                .1
                .strip_prefix(committed_a.1.as_slice())
                .context("reconnection changed existing audit history")?
            else {
                anyhow::bail!("recovered write added an unexpected number of rows");
            };
            ensure!(
                row.0 == next
                    && row.1.as_slice() == pending.id.as_bytes()
                    && row.3.as_slice() == committed_a.0.4.as_bytes()
                    && after_a.0.3 == next
                    && after_a.0.4.as_bytes() == row.4.as_slice()
                    && batch_snapshot(&mut conn_b).await? == witness_b_post_outage,
                "recovered write did not extend only the configured target"
            );
        }
        wait_owned_lock_released(&mut conn_a, server_a, &a.target.database).await?;

        // 5. Restart real V1 owned gateway through restored proxy -> verifies full chain and records incarnation 2.
        let restarted = Gateway::start(&registry).await?;
        ensure!(
            http.get(restarted.url("/healthz")).send().await?.status() == StatusCode::OK,
            "recovered owned gateway unhealthy"
        );
        let (seq_a2, kind_a2) = head_event_kind(&mut conn_a).await?;
        ensure!(
            seq_a2 == committed_a.0.3 + 2 && kind_a2 == "control.review_authority.incarnation",
            "restarted owned gateway did not chain incarnation 2 after recovered pending write"
        );
        let stopped = restarted.stop().await;
        wait_owned_lock_released(&mut conn_a, server_a, &a.target.database).await?;
        wait_owned_lock_released(&mut conn_b, server_b, &b.target.database).await?;
        drop(link);
        stopped
    };
    let (closed, observed) = tokio::join!(serve_link(listener, mysql_target, changes), exercise);
    observed?;
    closed?;
    println!("SQL05_STORAGE_OUTAGE_REPLAY_PASS");
    println!("SQL05_BACKUP_RESTORE_NOT_RUN");
    Ok(())
}
