//! Production TLS identity must negotiate hybrid post-quantum key exchange.
//! Certificates are ephemeral fixtures, not a PKI qualification.
mod support;

use agentsandbox::tls::{ServerIdentity, serve};
use axum::{Router, routing::get};
use std::{process::Stdio, sync::Arc, time::Duration};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::oneshot;
use tokio_rustls::rustls::{
    self,
    pki_types::{CertificateDer, ServerName, pem::PemObject},
};

async fn certificates(parent: &std::path::Path) -> std::path::PathBuf {
    let path = parent.join("pki");
    let mut child = tokio::process::Command::new(env!("CARGO_BIN_EXE_ai-guard-demo-pki"))
        .env_clear()
        .arg("--out")
        .arg(&path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let status = tokio::time::timeout(Duration::from_secs(120), child.wait())
        .await
        .unwrap()
        .unwrap();
    assert!(status.success(), "ephemeral TLS fixture generation failed");
    path
}

#[tokio::test]
async fn server_identity_negotiates_x25519_mlkem768_with_a_hybrid_client() {
    let temp = support::private_tempdir();
    let pki = certificates(temp.path()).await;
    let identity = ServerIdentity::from_pem(
        &std::fs::read(pki.join("server-chain.pem")).unwrap(),
        &std::fs::read(pki.join("server.key")).unwrap(),
    )
    .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (stop, stopped) = oneshot::channel();
    let server = tokio::spawn(serve(
        listener,
        Router::new().route("/", get(|| async { "ok" })),
        identity,
        async {
            let _ = stopped.await;
        },
    ));

    let mut roots = rustls::RootCertStore::empty();
    for certificate in
        CertificateDer::pem_slice_iter(&std::fs::read(pki.join("root-ca.pem")).unwrap())
    {
        roots.add(certificate.unwrap()).unwrap();
    }
    let mut provider = rustls::crypto::aws_lc_rs::default_provider();
    provider.kx_groups = vec![rustls::crypto::aws_lc_rs::kx_group::X25519MLKEM768];
    let config = rustls::ClientConfig::builder_with_provider(Arc::new(provider))
        .with_protocol_versions(&[&rustls::version::TLS13])
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
    let stream = tokio::net::TcpStream::connect(address).await.unwrap();
    let mut tls = tokio::time::timeout(
        Duration::from_secs(3),
        tokio_rustls::TlsConnector::from(Arc::new(config))
            .connect(ServerName::try_from("localhost").unwrap(), stream),
    )
    .await
    .expect("hybrid TLS handshake timed out")
    .expect("hybrid TLS handshake failed");
    let group = tls
        .get_ref()
        .1
        .negotiated_key_exchange_group()
        .expect("negotiated key exchange group")
        .name();
    assert_eq!(group, rustls::NamedGroup::X25519MLKEM768);
    let mut buf = [0u8; 16];
    let _ = tls
        .write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\n\r\n")
        .await;
    let _ = tls.read(&mut buf).await;
    let _ = stop.send(());
    let _ = server.await;
}
