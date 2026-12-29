//! CLDB-154: in interactive PTY mode, BrokerControlV3::StdinClose must signal
//! POSIX VEOF (Ctrl-D, twice if mid-line without trailing newline) so a child
//! reading stdin reaches EOF instead of hanging indefinitely.
//! Calls `session_supervisor::run` directly (real local POSIX PTY, no `control_fs`).
use super::*;
use std::collections::BTreeMap;

fn running_order_154() -> WorkerInboundOrderV3 {
    let archive = default_archive();
    let f = fixture_with(archive.clone(), ClientTransport::InteractiveTty);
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

fn base_env_154() -> BTreeMap<String, String> {
    BTreeMap::from([("PATH".to_owned(), "/usr/bin:/bin".to_owned())])
}

async fn run_interactive_stdin_close(
    payload: &[u8],
) -> (bool, SupervisorEndV3, Option<ExitedV3>, String) {
    let script = r#"printf 'READY\n'; data=$(/bin/cat); printf 'GOT:%s\n' "$data""#;
    let dirs = fresh_dirs();
    let cfg = config(&dirs, "/bin/sh", &["-c", script], &[]);
    let prepared = PreparedV3 {
        interactive: true,
        launcher: PreparedLauncherV3::Fixed {
            program: PathBuf::from("/bin/sh"),
            args: vec!["-c".to_owned(), script.to_owned()],
            environment: base_env_154(),
        },
    };
    let (mut to_worker, mut worker_in) = tokio::io::duplex(256 * 1024);
    let (worker_out, mut from_worker) = tokio::io::duplex(256 * 1024);
    let order = running_order_154();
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

    let mut output = String::new();
    let ready_deadline = Instant::now() + Duration::from_secs(5);
    while !output.contains("READY") {
        let frame = timeout_at(
            ready_deadline,
            reader.read(&mut from_worker, MAX_CONTROL_BYTES),
        )
        .await
        .expect("interactive child did not print READY")
        .unwrap()
        .expect("EOF before READY");
        if frame.channel == ChannelV3::Stdout {
            output.push_str(&String::from_utf8_lossy(&frame.payload));
        }
    }

    to_worker
        .write_all(&encode_frame(ChannelV3::Stdin, payload).unwrap())
        .await
        .unwrap();
    to_worker
        .write_all(&BrokerControlV3::StdinClose.encode().unwrap())
        .await
        .unwrap();
    to_worker.flush().await.unwrap();

    let mut exited = None;
    let mut timed_out = false;
    let deadline = Instant::now() + Duration::from_secs(4);
    loop {
        match timeout_at(deadline, reader.read(&mut from_worker, MAX_CONTROL_BYTES)).await {
            Ok(Ok(Some(frame))) => match frame.channel {
                ChannelV3::Stdout => output.push_str(&String::from_utf8_lossy(&frame.payload)),
                ChannelV3::Control => {
                    if let Ok(WorkerControlV3::Exited(ex)) = WorkerControlV3::decode(&frame.payload)
                    {
                        exited = Some(ex);
                    }
                }
                _ => {}
            },
            Ok(Ok(None)) => break,
            Ok(Err(_)) => break,
            Err(_) => {
                timed_out = true;
                let _ = to_worker
                    .write_all(
                        &BrokerControlV3::Stop(StopReasonV3::Cancelled)
                            .encode()
                            .unwrap(),
                    )
                    .await;
                let _ = to_worker.flush().await;
                while let Ok(Ok(Some(_))) = timeout(
                    Duration::from_secs(5),
                    reader.read(&mut from_worker, MAX_CONTROL_BYTES),
                )
                .await
                {}
                break;
            }
        }
    }
    drop(to_worker);
    let end = watched(sup).await.unwrap();
    (timed_out, end, exited, output)
}

#[tokio::test]
async fn cldb_154_stdin_close_debloque_pty_en_debut_de_ligne() {
    let (timed_out, end, exited, output) = run_interactive_stdin_close(b"ligne-complete\n").await;
    assert!(
        !timed_out
            && end == SupervisorEndV3::Complete
            && exited
                == Some(ExitedV3 {
                    code: Some(0),
                    signal: None,
                })
            && output.contains("GOT:ligne-complete"),
        "mode PTY bloqué après StdinClose (début de ligne): timed_out={timed_out}, end={end:?}, exited={exited:?}, output={output:?}"
    );
}

#[tokio::test]
async fn cldb_154_stdin_close_debloque_pty_en_milieu_de_ligne() {
    let (timed_out, end, exited, output) = run_interactive_stdin_close(b"sans-retour").await;
    assert!(
        !timed_out
            && end == SupervisorEndV3::Complete
            && exited
                == Some(ExitedV3 {
                    code: Some(0),
                    signal: None,
                })
            && output.contains("GOT:sans-retour"),
        "mode PTY bloqué après StdinClose (milieu de ligne): timed_out={timed_out}, end={end:?}, exited={exited:?}, output={output:?}"
    );
}

#[tokio::test]
async fn cldb_154_temoin_pty_interactif_resize_et_ligne_normale() {
    let script =
        r#"if [ -t 0 ]; then echo TTY_OK; fi; IFS= read -r line; echo "GOT:$line"; stty size"#;
    let dirs = fresh_dirs();
    let cfg = config(&dirs, "/bin/sh", &["-c", script], &[]);
    let prepared = PreparedV3 {
        interactive: true,
        launcher: PreparedLauncherV3::Fixed {
            program: PathBuf::from("/bin/sh"),
            args: vec!["-c".to_owned(), script.to_owned()],
            environment: base_env_154(),
        },
    };
    let (mut to_worker, mut worker_in) = tokio::io::duplex(256 * 1024);
    let (worker_out, mut from_worker) = tokio::io::duplex(256 * 1024);
    let order = running_order_154();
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

    to_worker
        .write_all(
            &BrokerControlV3::Resize(ResizeV3 {
                cols: 132,
                rows: 42,
            })
            .encode()
            .unwrap(),
        )
        .await
        .unwrap();
    to_worker.flush().await.unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    to_worker
        .write_all(&encode_frame(ChannelV3::Stdin, b"hello-pty\n").unwrap())
        .await
        .unwrap();
    to_worker.flush().await.unwrap();

    let mut output = String::new();
    let mut exited = None;
    while let Ok(Some(frame)) = watched(reader.read(&mut from_worker, MAX_CONTROL_BYTES)).await {
        match frame.channel {
            ChannelV3::Stdout => output.push_str(&String::from_utf8_lossy(&frame.payload)),
            ChannelV3::Control => {
                if let Ok(WorkerControlV3::Exited(ex)) = WorkerControlV3::decode(&frame.payload) {
                    exited = Some(ex);
                }
            }
            _ => {}
        }
    }
    drop(to_worker);
    let end = watched(sup).await.unwrap();
    assert_eq!(end, SupervisorEndV3::Complete);
    assert_eq!(
        exited,
        Some(ExitedV3 {
            code: Some(0),
            signal: None,
        }),
        "PTY output was: {output:?}"
    );
    assert!(output.contains("TTY_OK"), "missing TTY_OK in {output:?}");
    assert!(
        output.contains("GOT:hello-pty"),
        "missing GOT:hello-pty in {output:?}"
    );
    assert!(
        output.contains("42 132"),
        "stty size did not observe TIOCSWINSZ 42x132 in {output:?}"
    );
}
