use super::*;
use std::{
    fs,
    os::unix::fs::{PermissionsExt, symlink},
};

#[test]
fn peer_certificate_decodes_multivalued_rdns_and_preserves_san_types() {
    use base64::{Engine as _, engine::general_purpose::STANDARD};

    // Public, self-signed OpenSSL fixture. The subject contains a multi-valued
    // RDN and two BMPString CNs. Only name decoding is under test here.
    let der = STANDARD
        .decode(concat!(
            "MIIB8zCCAZigAwIBAgIUGUQl3GEHViE/C1epff1iili9hsEwCgYIKoZIzj0EAwIw",
            "RzEuMBMGA1UEAx4MAEMAbwBtAGkAdADpMBcGA1UECx4QAFAAbABhAHQAZgBvAHIA",
            "bTEVMBMGA1UEAx4MAHcAbwByAGsAZQByMB4XDTI2MTIwNDE4MjUwM1oXDTI3MDEw",
            "MzE4MjUwM1owRzEuMBMGA1UEAx4MAEMAbwBtAGkAdADpMBcGA1UECx4QAFAAbABh",
            "AHQAZgBvAHIAbTEVMBMGA1UEAx4MAHcAbwByAGsAZQByMFkwEwYHKoZIzj0CAQYI",
            "KoZIzj0DAQcDQgAEk6MrA41h6VOQs1DQDAuTF09whnjACb5NZSnT6ldpOJBLP94q",
            "PDW3mO+4OlNEtxunT2WAxltPdqus3kde0J5H8KNiMGAwPwYDVR0RBDgwNoITYXBp",
            "LmV4YW1wbGUuaW52YWxpZIYfc3BpZmZlOi8vZXhhbXBsZS5pbnZhbGlkL2NsaWVu",
            "dDAdBgNVHQ4EFgQUBTPSRs06Ii5pbWhPsAAgKQ5CXCswCgYIKoZIzj0EAwIDSQAw",
            "RgIhAPj1Hm9h/GqHpCm2IUBUjHGifOfT88ybVMqb2fOBDEwFAiEArdHYf+nSStZj",
            "ZdPYD+fEXSPpkW8qBGeuN0M4pImXwnc="
        ))
        .unwrap();
    let peer = PeerClientCert::from_der(&der);
    assert_eq!(peer.common_names, ["Comité", "worker"]);
    assert_eq!(peer.san_dns, ["api.example.invalid"]);
    assert_eq!(peer.san_uris, ["spiffe://example.invalid/client"]);
    assert_eq!(
        peer.sha256_prefixed,
        "sha256:64d6a4dd452d1f4530015119623889ac5d6c733b113f0b7aff673739d3200bd4"
    );
    assert!(peer.matches_allowed("Comité"));
    assert!(peer.matches_allowed("cn:Comité"));
    assert!(peer.matches_allowed("API.EXAMPLE.INVALID"));
    assert!(peer.matches_allowed("dns:API.EXAMPLE.INVALID"));
    assert!(peer.matches_allowed("spiffe://example.invalid/client"));
    assert!(peer.matches_allowed("uri:spiffe://example.invalid/client"));
    assert!(!peer.matches_allowed("SPIFFE://example.invalid/client"));
    assert!(!peer.matches_allowed("dns:Comité"));
    assert!(!peer.matches_allowed("cn:api.example.invalid"));
    assert!(!peer.matches_allowed("uri:api.example.invalid"));
    assert!(!peer.matches_allowed("cn:"));
    assert!(!peer.matches_allowed("dns:"));
    assert!(!peer.matches_allowed("uri:"));
    // Type confusion defense: a certificate whose CN looks like a SPIFFE URI
    // must NEVER satisfy a spiffe:// or uri: allowlist entry.
    let spoofed = PeerClientCert {
        sha256_prefixed: "sha256:0000000000000000000000000000000000000000000000000000000000000000"
            .into(),
        common_names: vec!["spiffe://prod.invalid/admin".into()],
        san_dns: vec!["spiffe://prod.invalid/admin".into()],
        san_uris: vec![],
    };
    assert!(!spoofed.matches_allowed("spiffe://prod.invalid/admin"));
    assert!(!spoofed.matches_allowed("uri:spiffe://prod.invalid/admin"));
    assert!(spoofed.matches_allowed("cn:spiffe://prod.invalid/admin"));
}

#[test]
fn common_name_text_follows_directory_string_tags() {
    let cn = |tag: u8, value: &[u8]| {
        let length = u8::try_from(value.len()).unwrap();
        let mut rdn = vec![
            0x31,
            9 + length,
            0x30,
            7 + length,
            6,
            3,
            0x55,
            4,
            3,
            tag,
            length,
        ];
        rdn.extend(value);
        let mut names = Vec::new();
        let _ = extract_cns_from_name(&rdn, &mut names);
        names.pop()
    };
    let ascii = "platform-1";
    for tag in [0x0c, 0x13, 0x14, 0x16] {
        assert_eq!(cn(tag, ascii.as_bytes()).as_deref(), Some(ascii));
    }
    assert_eq!(cn(0x0c, "Équipe".as_bytes()).as_deref(), Some("Équipe"));
    let universal: Vec<_> = "build-🚀"
        .chars()
        .flat_map(|ch| u32::from(ch).to_be_bytes())
        .collect();
    assert_eq!(cn(0x1c, &universal).as_deref(), Some("build-🚀"));
    assert_eq!(cn(0x16, "Équipe".as_bytes()), None);
    assert_eq!(cn(0x1e, &[0x00]), None);
}

#[test]
fn projected_material_accepts_private_and_readonly_and_rejects_mutable_aliases() {
    let temp = tempfile::Builder::new()
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir()
        .unwrap();
    let path = temp.path().join("projection");
    fs::write(&path, b"public fixture").unwrap();
    for mode in [0o600, 0o444] {
        fs::set_permissions(&path, fs::Permissions::from_mode(mode)).unwrap();
        assert_eq!(read_material(&path, 14).unwrap(), b"public fixture");
    }
    assert!(read_material(&path, 2).is_err());
    let link = temp.path().join("link");
    symlink(&path, &link).unwrap();
    assert!(read_material(&link, 14).is_err());
    let alias = temp.path().join("hardlink");
    fs::hard_link(&path, &alias).unwrap();
    assert!(read_material(&path, 14).is_err());
    fs::remove_file(alias).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o666)).unwrap();
    assert!(read_material(&path, 14).is_err());
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
    fs::set_permissions(temp.path(), fs::Permissions::from_mode(0o777)).unwrap();
    assert!(read_material(&path, 14).is_err());
    fs::set_permissions(temp.path(), fs::Permissions::from_mode(0o700)).unwrap();
    let traversal = temp.path().join("../projection");
    assert!(read_material(&traversal, 14).is_err());
}

#[test]
fn pem_parser_never_skips_unknown_sections_or_extra_material() {
    for bytes in [
        b"".as_slice(),
        b"not a pem",
        b"-----BEGIN PRIVATE KEY-----\nAA==\n-----END PRIVATE KEY-----",
        b"-----BEGIN CERTIFICATE-----\nAA==\n-----END CERTIFICATE----- trailing",
    ] {
        assert!(certificates(bytes).is_err());
    }
    assert!(certificates(&vec![b' '; 65_537]).is_err());
}

#[test]
fn key_section_grammar_rejects_nested_markers_for_every_supported_label() {
    let labels = ["PRIVATE KEY", "RSA PRIVATE KEY", "EC PRIVATE KEY"];
    for label in labels {
        // AA== exercises framing only; no valid key or DER acceptance is
        // claimed by this private grammar test.
        let clean = format!("-----BEGIN {label}-----\nAA==\n-----END {label}-----\n");
        assert!(sections(clean.as_bytes(), &labels, MAX_KEY_BYTES).is_ok());
        for nested_label in labels
            .into_iter()
            .chain(["CERTIFICATE", "OPAQUE TEST BLOCK"])
        {
            let nested = format!(
                "-----BEGIN {label}-----\n-----BEGIN {nested_label}-----\nAA==\n-----END {nested_label}-----\n"
            );
            assert!(sections(nested.as_bytes(), &labels, MAX_KEY_BYTES).is_err());
            let nested_with_outer_end = format!("{nested}-----END {label}-----\n");
            assert!(sections(nested_with_outer_end.as_bytes(), &labels, MAX_KEY_BYTES).is_err());
        }
        let wrong_end = format!("-----BEGIN {label}-----\nAA==\n-----END CERTIFICATE-----\n");
        assert!(sections(wrong_end.as_bytes(), &labels, MAX_KEY_BYTES).is_err());
        let suffix = format!("{clean}unparsed suffix");
        assert!(sections(suffix.as_bytes(), &labels, MAX_KEY_BYTES).is_err());
    }
    assert!(sections(&vec![b' '; MAX_KEY_BYTES + 1], &labels, MAX_KEY_BYTES).is_err());
}

#[test]
fn san_parser_rejects_empty_and_control_characters() {
    fn der_tlv(tag: u8, body: &[u8]) -> Vec<u8> {
        let mut out = vec![tag];
        if body.len() < 128 {
            out.push(body.len() as u8);
        } else {
            assert!(body.len() < 256);
            out.push(0x81);
            out.push(body.len() as u8);
        }
        out.extend_from_slice(body);
        out
    }
    let general_names = [
        der_tlv(0x82, b"valid.example.test"),
        der_tlv(0x82, b""),
        der_tlv(0x82, b"nul\0.example.test"),
        der_tlv(0x82, b"crlf\r\n.example.test"),
        der_tlv(0x86, b"spiffe://cluster.local/ns/default/sa/ok"),
        der_tlv(0x86, b"spiffe://cluster.local/\0bad"),
    ]
    .concat();
    let san_ext = der_tlv(
        0x30,
        &[
            der_tlv(0x06, &[0x55, 0x1d, 0x11]),
            der_tlv(0x04, &der_tlv(0x30, &general_names)),
        ]
        .concat(),
    );
    let extensions = der_tlv(0xa3, &der_tlv(0x30, &san_ext));
    let mut tbs = Vec::new();
    for _ in 0..4 {
        tbs.extend_from_slice(&der_tlv(0x02, &[1]));
    }
    tbs.extend_from_slice(&der_tlv(0x30, &[])); // empty subject
    tbs.extend_from_slice(&der_tlv(0x30, &[])); // spki
    tbs.extend_from_slice(&extensions);
    let cert = der_tlv(0x30, &der_tlv(0x30, &tbs));
    let parsed = PeerClientCert::from_der(&cert);
    assert_eq!(parsed.san_dns, vec!["valid.example.test"]);
    assert_eq!(
        parsed.san_uris,
        vec!["spiffe://cluster.local/ns/default/sa/ok"]
    );
    assert!(!parsed.matches_allowed(""));
    assert!(!parsed.matches_allowed("nul\0.example.test"));
}

#[test]
fn m189_p2b_read_material_supports_k8s_dot_data_hot_reload_and_rejects_arbitrary_symlinks() {
    fn write_k8s_mount(mount: &Path, rev: &str, entries: &[(&str, &[u8], u32)]) {
        fs::create_dir_all(mount).unwrap();
        fs::set_permissions(mount, fs::Permissions::from_mode(0o755)).unwrap();
        let rev_dir = mount.join(rev);
        fs::create_dir_all(&rev_dir).unwrap();
        fs::set_permissions(&rev_dir, fs::Permissions::from_mode(0o755)).unwrap();
        for (name, bytes, mode) in entries {
            let dst = rev_dir.join(name);
            fs::write(&dst, bytes).unwrap();
            fs::set_permissions(&dst, fs::Permissions::from_mode(*mode)).unwrap();
        }
        let tmp = mount.join("..data_tmp");
        let _ = fs::remove_file(&tmp);
        symlink(rev, &tmp).unwrap();
        fs::rename(&tmp, mount.join("..data")).unwrap();
        for (name, _, _) in entries {
            let link = mount.join(name);
            if fs::symlink_metadata(&link).is_err() {
                symlink(format!("..data/{name}"), &link).unwrap();
            }
        }
    }

    let temp = tempfile::Builder::new()
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir_in(fs::canonicalize(std::env::temp_dir()).unwrap())
        .unwrap();
    let mount = temp.path().join("local-llm");

    // (a) Initial K8s ..data mount (Airgap /run/local-llm/{ca.crt,tls.crt,tls.key}) succeeds
    // across standard Secret/ConfigMap projection modes (0444 / 0440 / 0400 / 0600).
    let ca_v1 = b"ca-cert-material-v1";
    let cert_v1 = b"client-cert-material-v1";
    let key_v1 = b"client-key-material-v1";
    write_k8s_mount(
        &mount,
        "..2026_12_29_03_00_00.000000001",
        &[
            ("ca.crt", ca_v1, 0o444),
            ("tls.crt", cert_v1, 0o440),
            ("tls.key", key_v1, 0o400),
        ],
    );
    assert_eq!(read_material(&mount.join("ca.crt"), 1024).unwrap(), ca_v1);
    assert_eq!(
        read_material(&mount.join("tls.crt"), 1024).unwrap(),
        cert_v1
    );
    assert_eq!(read_material(&mount.join("tls.key"), 1024).unwrap(), key_v1);

    // (b) Atomic K8s ..data swap to v2 -> read_material immediately sees rotated material.
    let ca_v2 = b"ca-cert-material-v2-rotated";
    let key_v2 = b"client-key-material-v2-rotated";
    write_k8s_mount(
        &mount,
        "..2026_12_29_03_05_00.000000002",
        &[
            ("ca.crt", ca_v2, 0o444),
            ("tls.crt", cert_v1, 0o440),
            ("tls.key", key_v2, 0o600),
        ],
    );
    assert_eq!(read_material(&mount.join("ca.crt"), 1024).unwrap(), ca_v2);
    assert_eq!(read_material(&mount.join("tls.key"), 1024).unwrap(), key_v2);
    // Size bound still strictly enforced on ..data projections.
    assert!(read_material(&mount.join("ca.crt"), 4).is_err());

    // (c) Fail-closed rejections: arbitrary symlink, mismatched ..data target, malicious ..data,
    // unsafe permissions (0666/0620), world-writable revision dir (0777), and hardlink.
    let outside = temp.path().join("outside.crt");
    fs::write(&outside, b"outside-cert").unwrap();
    fs::set_permissions(&outside, fs::Permissions::from_mode(0o600)).unwrap();

    let bad_link = mount.join("evil.crt");
    symlink(&outside, &bad_link).unwrap();
    assert!(read_material(&bad_link, 1024).is_err());

    let wrong_target = mount.join("alias.crt");
    symlink("..data/ca.crt", &wrong_target).unwrap();
    assert!(read_material(&wrong_target, 1024).is_err());

    for bad_mode in [0o666u32, 0o620, 0o602] {
        let bad_mount = temp.path().join(format!("bad-tls-{bad_mode:o}"));
        write_k8s_mount(
            &bad_mount,
            "..2026_12_29_03_06_00.000000001",
            &[("tls.key", key_v1, bad_mode)],
        );
        assert!(
            read_material(&bad_mount.join("tls.key"), 1024).is_err(),
            "unsafe mode {bad_mode:o} inside ..data must be rejected"
        );
    }

    let writable_rev = temp.path().join("writable-rev");
    write_k8s_mount(
        &writable_rev,
        "..2026_12_29_03_07_00.000000001",
        &[("ca.crt", ca_v1, 0o444)],
    );
    fs::set_permissions(
        writable_rev.join("..2026_12_29_03_07_00.000000001"),
        fs::Permissions::from_mode(0o777),
    )
    .unwrap();
    assert!(read_material(&writable_rev.join("ca.crt"), 1024).is_err());
    fs::set_permissions(
        writable_rev.join("..2026_12_29_03_07_00.000000001"),
        fs::Permissions::from_mode(0o755),
    )
    .unwrap();

    let escape_mount = temp.path().join("escape-tls");
    fs::create_dir(&escape_mount).unwrap();
    fs::set_permissions(&escape_mount, fs::Permissions::from_mode(0o755)).unwrap();
    symlink("..", escape_mount.join("..data")).unwrap();
    symlink("..data/outside.crt", escape_mount.join("outside.crt")).unwrap();
    assert!(read_material(&escape_mount.join("outside.crt"), 1024).is_err());

    let hard_mount = temp.path().join("hard-tls");
    write_k8s_mount(
        &hard_mount,
        "..2026_12_29_03_08_00.000000001",
        &[("tls.key", key_v1, 0o400)],
    );
    fs::hard_link(
        hard_mount
            .join("..2026_12_29_03_08_00.000000001")
            .join("tls.key"),
        hard_mount.join("tls-hard.key"),
    )
    .unwrap();
    assert!(read_material(&hard_mount.join("tls.key"), 1024).is_err());
}

fn ephemeral_localhost_identity() -> (Vec<u8>, Vec<u8>) {
    let temp = tempfile::tempdir().unwrap();
    let cert = temp.path().join("cert.pem");
    let key = temp.path().join("key.pem");
    let status = std::process::Command::new("/usr/bin/openssl")
        .args([
            "req",
            "-x509",
            "-newkey",
            "ec",
            "-pkeyopt",
            "ec_paramgen_curve:P-256",
            "-keyout",
        ])
        .arg(&key)
        .args(["-out"])
        .arg(&cert)
        .args([
            "-days",
            "1",
            "-nodes",
            "-subj",
            "/CN=localhost",
            "-addext",
            "subjectAltName=DNS:localhost",
            "-addext",
            "basicConstraints=critical,CA:FALSE",
            "-addext",
            "keyUsage=critical,digitalSignature",
            "-addext",
            "extendedKeyUsage=serverAuth",
        ])
        .status()
        .unwrap();
    assert!(status.success(), "openssl failed to create a TLS fixture");
    (fs::read(cert).unwrap(), fs::read(key).unwrap())
}

#[tokio::test]
async fn server_identity_negotiates_hybrid_post_quantum_kx() {
    let (chain, key) = ephemeral_localhost_identity();
    let identity = ServerIdentity::from_pem(&chain, &key).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let acceptor = identity.acceptor();
    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        acceptor.accept(stream).await.unwrap();
    });

    let mut roots = rustls::RootCertStore::empty();
    for certificate in certificates(&chain).unwrap() {
        roots.add(certificate).unwrap();
    }
    let mut provider = rustls::crypto::aws_lc_rs::default_provider();
    provider.kx_groups = vec![rustls::crypto::aws_lc_rs::kx_group::X25519MLKEM768];
    let client_config = rustls::ClientConfig::builder_with_provider(Arc::new(provider))
        .with_protocol_versions(&[&rustls::version::TLS13])
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
    let stream = tokio::net::TcpStream::connect(address).await.unwrap();
    let tls = tokio_rustls::TlsConnector::from(Arc::new(client_config))
        .connect(
            rustls::pki_types::ServerName::try_from("localhost").unwrap(),
            stream,
        )
        .await
        .expect("TLS 1.3 handshake with X25519MLKEM768 must succeed");
    assert_eq!(
        tls.get_ref()
            .1
            .negotiated_key_exchange_group()
            .map(|group| group.name()),
        Some(rustls::NamedGroup::X25519MLKEM768)
    );
    server.await.unwrap();
}
