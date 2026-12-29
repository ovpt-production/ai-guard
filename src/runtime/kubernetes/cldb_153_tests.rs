//! CLDB-153: accepted 1 MiB stdin must arrive whole at the provider (even after
//! a >2 s pause before reading), exceeding the bounded memory limit must
//! terminate explicitly instead of silently truncating stdin and reporting exit 0,
//! and a silent provider flooded with <= 1.5 MiB must still deliver Egress and Stop.
//! Calls `session_supervisor::run` directly (no `prepare_execution` / `control_fs`).
use super::*;
use std::collections::BTreeMap;

fn deterministic_stdin(len: usize) -> Vec<u8> {
    (0..len).map(|i| ((i * 31 + 7) % 251) as u8).collect()
}

fn running_order_153() -> WorkerInboundOrderV3 {
    let archive = default_archive();
    let f = fixture_with(archive.clone(), ClientTransport::Batch);
    let mut order = WorkerInboundOrderV3::new(SessionModeV3::Session);
    let handoff = f.handoff_with(&payload_json(SECRET_CANARY), &archive);
    order
        .admit_control(&BrokerControlV3::Handoff(Box::new(handoff)))
        .unwrap();
    order.admit_data(ChannelV3::Archive, archive.len()).unwrap();
    order.imported().unwrap();
    order.admit_control(&BrokerControlV3::Start).unwrap();
    order
}

fn base_env_153() -> BTreeMap<String, String> {
    BTreeMap::from([("PATH".to_owned(), "/usr/bin:/bin".to_owned())])
}

async fn run_direct_batch(
    program: &str,
    args: &[&str],
    payload: &[u8],
) -> (SupervisorEndV3, Option<ExitedV3>, Vec<u8>) {
    let dirs = fresh_dirs();
    let cfg = config(&dirs, program, args, &[]);
    let prepared = PreparedV3 {
        interactive: false,
        launcher: PreparedLauncherV3::Fixed {
            program: PathBuf::from(program),
            args: args.iter().map(|s| (*s).to_owned()).collect(),
            environment: base_env_153(),
        },
    };
    let (mut to_worker, mut worker_in) = tokio::io::duplex(256 * 1024);
    let (worker_out, mut from_worker) = tokio::io::duplex(256 * 1024);
    let order = running_order_153();
    let sup = tokio::spawn(async move {
        let mut output = Output::start(worker_out);
        let end = run(
            FrameReaderV3::new(),
            &mut worker_in,
            order,
            &mut output,
            &cfg,
            prepared,
        )
        .await;
        let _ = output.finish().await;
        end
    });

    let mut reader = FrameReaderV3::new();
    let started = watched(reader.read(&mut from_worker, MAX_CONTROL_BYTES))
        .await
        .unwrap()
        .expect("expected Started");
    assert_eq!(
        WorkerControlV3::decode(&started.payload).unwrap(),
        WorkerControlV3::Started
    );

    let (done_tx, done_rx) = tokio::sync::oneshot::channel::<()>();
    let data = payload.to_vec();
    let writer = tokio::spawn(async move {
        for chunk in data.chunks(16 * 1024) {
            let frame = encode_frame(ChannelV3::Stdin, chunk).unwrap();
            if to_worker.write_all(&frame).await.is_err() {
                return;
            }
        }
        let close = BrokerControlV3::StdinClose.encode().unwrap();
        let _ = to_worker.write_all(&close).await;
        let _ = to_worker.flush().await;
        let _ = done_rx.await;
    });

    let mut stdout = Vec::new();
    let mut exited = None;
    while let Ok(Some(frame)) = watched(reader.read(&mut from_worker, MAX_CONTROL_BYTES)).await {
        match frame.channel {
            ChannelV3::Stdout => stdout.extend_from_slice(&frame.payload),
            ChannelV3::Control => {
                if let Ok(WorkerControlV3::Exited(ex)) = WorkerControlV3::decode(&frame.payload) {
                    exited = Some(ex);
                }
            }
            _ => {}
        }
    }
    drop(done_tx);
    let _ = writer.await;
    let end = watched(sup).await.unwrap();
    (end, exited, stdout)
}

#[tokio::test]
async fn cldb_153_un_mio_d_entree_arrive_entier_au_fournisseur() {
    let payload = deterministic_stdin(1024 * 1024);
    let (end, exited, stdout) = run_direct_batch(
        "/bin/sh",
        &["-c", "/bin/sleep 0.2; exec /bin/cat"],
        &payload,
    )
    .await;
    assert_eq!(
        (end, exited, stdout.len(), sha256_hex(&stdout)),
        (
            SupervisorEndV3::Complete,
            Some(ExitedV3 {
                code: Some(0),
                signal: None,
            }),
            payload.len(),
            sha256_hex(&payload),
        ),
        "entrée standard de 1 Mio tronquée en silence : reçus {} octets sur {}",
        stdout.len(),
        payload.len()
    );
}

#[tokio::test]
async fn cldb_153_un_fournisseur_lent_ne_perd_pas_son_entree_apres_deux_secondes() {
    let payload = deterministic_stdin(512 * 1024);
    let (end, exited, stdout) = run_direct_batch(
        "/bin/sh",
        &["-c", "/bin/sleep 2.5; exec /bin/cat"],
        &payload,
    )
    .await;
    assert_eq!(
        (end, exited, stdout.len(), sha256_hex(&stdout)),
        (
            SupervisorEndV3::Complete,
            Some(ExitedV3 {
                code: Some(0),
                signal: None,
            }),
            payload.len(),
            sha256_hex(&payload),
        ),
        "fournisseur lent (>2 s) a perdu son entrée standard : reçus {} octets sur {}",
        stdout.len(),
        payload.len()
    );
}

#[tokio::test]
async fn cldb_153_depassement_borne_memoire_echoue_explicitement_sans_succes_silencieux() {
    let overflow = vec![b'Z'; 3 * 1024 * 1024];
    let (end, exited, _stdout) =
        run_direct_batch("/bin/sh", &["-c", "/bin/sleep 1.5; exit 0"], &overflow).await;
    assert!(
        end != SupervisorEndV3::Complete
            && exited
                != Some(ExitedV3 {
                    code: Some(0),
                    signal: None,
                }),
        "dépassement de la borne mémoire d’entrée tronqué en silence avec succès : end={end:?}, exited={exited:?}"
    );
}

#[tokio::test]
async fn cldb_153_temoin_fournisseur_muet_garde_egress_et_stop_reactifs() {
    let dirs = fresh_dirs();
    let cfg = config(&dirs, "/bin/sleep", &["30"], &[]);
    let prepared = PreparedV3 {
        interactive: false,
        launcher: PreparedLauncherV3::Fixed {
            program: PathBuf::from("/bin/sleep"),
            args: vec!["30".into()],
            environment: base_env_153(),
        },
    };
    let (mut to_worker, mut worker_in) = tokio::io::duplex(256 * 1024);
    let (worker_out, mut from_worker) = tokio::io::duplex(256 * 1024);
    let order = running_order_153();
    let sup = tokio::spawn(async move {
        let mut output = Output::start(worker_out);
        let end = run(
            FrameReaderV3::new(),
            &mut worker_in,
            order,
            &mut output,
            &cfg,
            prepared,
        )
        .await;
        let _ = output.finish().await;
        end
    });

    let mut reader = FrameReaderV3::new();
    let started = watched(reader.read(&mut from_worker, MAX_CONTROL_BYTES))
        .await
        .unwrap()
        .expect("expected Started");
    assert_eq!(
        WorkerControlV3::decode(&started.payload).unwrap(),
        WorkerControlV3::Started
    );

    // Flood 1.5 MiB (< 2 MiB limit) to silent provider, then send Egress + Stop.
    let chunk = vec![0x41_u8; MAX_DATA_BYTES];
    for _ in 0..24 {
        to_worker
            .write_all(&encode_frame(ChannelV3::Stdin, &chunk).unwrap())
            .await
            .unwrap();
    }
    to_worker
        .write_all(&encode_frame(ChannelV3::Egress, b"egress-ping").unwrap())
        .await
        .unwrap();
    to_worker.flush().await.unwrap();

    let mut saw_egress = false;
    while !saw_egress {
        let frame = tokio::time::timeout(
            Duration::from_secs(5),
            reader.read(&mut from_worker, MAX_CONTROL_BYTES),
        )
        .await
        .expect("egress must remain responsive under 1.5 MiB flood")
        .unwrap()
        .expect("expected egress frame");
        if frame.channel == ChannelV3::Egress && frame.payload == b"egress-ping" {
            saw_egress = true;
        }
    }
    to_worker
        .write_all(
            &BrokerControlV3::Stop(StopReasonV3::Cancelled)
                .encode()
                .unwrap(),
        )
        .await
        .unwrap();
    to_worker.flush().await.unwrap();
    while let Ok(Some(_)) = tokio::time::timeout(
        Duration::from_secs(5),
        reader.read(&mut from_worker, MAX_CONTROL_BYTES),
    )
    .await
    .expect("stop must finish promptly")
    {}
    let end = watched(sup).await.unwrap();
    assert_eq!(end, SupervisorEndV3::Complete);
}
