//! CLDUT-048 : matériel TLS borné (`src/tls.rs`) — grammaire PEM stricte, longueurs DER
//! minimales, identités X.509 d'un client mTLS, liste d'autorisation sans confusion de type,
//! refus d'une identité serveur mal formée et racines explicites du client sortant.
use super::*;

/// Certificat public auto-signé (fixture OpenSSL déjà utilisée par `tests.rs`), sans clé privée.
const CERT_B64: [&str; 11] = [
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
    "ZdPYD+fEXSPpkW8qBGeuN0M4pImXwnc=",
];

fn bloc(label: &str, corps: &str) -> String {
    format!("-----BEGIN {label}-----\n{corps}\n-----END {label}-----\n")
}

fn cert_pem() -> String {
    bloc("CERTIFICATE", &CERT_B64.join("\n"))
}

fn cert_der() -> Vec<u8> {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    STANDARD.decode(CERT_B64.concat()).unwrap()
}

fn tlv(tag: u8, body: &[u8]) -> Vec<u8> {
    let mut out = vec![tag];
    if body.len() < 128 {
        out.push(body.len() as u8);
    } else if body.len() < 256 {
        out.extend([0x81, body.len() as u8]);
    } else {
        out.extend([0x82, (body.len() >> 8) as u8, body.len() as u8]);
    }
    out.extend_from_slice(body);
    out
}

fn rdn_cn(nom: &[u8]) -> Vec<u8> {
    tlv(
        0x31,
        &tlv(
            0x30,
            &[tlv(0x06, &[0x55, 0x04, 0x03]), tlv(0x0c, nom)].concat(),
        ),
    )
}

fn extension(oid: &[u8], critique: bool, valeur: &[u8]) -> Vec<u8> {
    let mut corps = tlv(0x06, oid);
    if critique {
        corps.extend(tlv(0x01, &[0xff]));
    }
    corps.extend(tlv(0x04, valeur));
    tlv(0x30, &corps)
}

/// Certificat minimal : version explicite, sujet donné, extensions données.
fn certificat(sujet: Vec<u8>, extensions: Vec<u8>) -> Vec<u8> {
    let mut tbs = tlv(0xa0, &tlv(0x02, &[2]));
    for _ in 0..4 {
        tbs.extend(tlv(0x02, &[1]));
    }
    tbs.extend(sujet);
    tbs.extend(tlv(0x30, &[]));
    tbs.extend(extensions);
    tlv(0x30, &tlv(0x30, &tbs))
}

#[test]
fn cldut_048_longueurs_der_minimales_et_bornees() {
    assert_eq!(read_der_tlv(&[]), None);
    assert_eq!(read_der_tlv(&[0x30]), None);
    assert_eq!(
        read_der_tlv(&[0x04, 0x02, 0xaa, 0xbb, 0xcc]),
        Some((0x04, &[0xaa, 0xbb][..], &[0xcc][..]))
    );
    assert_eq!(
        read_der_tlv(&[0x04, 0x05, 1, 2]),
        None,
        "longueur au-delà de l'entrée"
    );
    assert_eq!(read_der_tlv(&[0x04, 0x80]), None, "forme longue indéfinie");
    assert_eq!(
        read_der_tlv(&[0x04, 0x85, 0, 0, 0, 1, 0]),
        None,
        "plus de 4 octets"
    );
    assert_eq!(
        read_der_tlv(&[0x04, 0x82, 0x01]),
        None,
        "octets de longueur manquants"
    );
    let mut zero_de_tete = vec![0x04, 0x82, 0x00, 0x80];
    zero_de_tete.extend([0u8; 128]);
    assert_eq!(
        read_der_tlv(&zero_de_tete),
        None,
        "zéro de tête non minimal"
    );
    let mut courte_en_longue = vec![0x04, 0x81, 0x7f];
    courte_en_longue.extend([0u8; 127]);
    assert_eq!(
        read_der_tlv(&courte_en_longue),
        None,
        "forme longue pour < 128"
    );
    let mut longue = vec![0x04, 0x81, 0x80];
    longue.extend([7u8; 128]);
    assert_eq!(
        read_der_tlv(&longue).map(|(_, v, r)| (v.len(), r.len())),
        Some((128, 0))
    );
    let mut deux_octets = vec![0x04, 0x82, 0x01, 0x00];
    deux_octets.extend([7u8; 257]);
    assert_eq!(
        read_der_tlv(&deux_octets).map(|(_, v, r)| (v.len(), r.len())),
        Some((256, 1))
    );
}

#[test]
fn cldut_048_identites_x509_refusent_les_structures_ambigues() {
    // Version explicite, extension non SAN ignorée, entrée non SEQUENCE ignorée, SAN critique.
    let san = tlv(
        0x30,
        &[
            tlv(0x82, b"svc.example.invalid"),
            tlv(0x86, b"spiffe://x.invalid/w"),
            tlv(0x87, &[127, 0, 0, 1]),
        ]
        .concat(),
    );
    let extensions = tlv(
        0xa3,
        &tlv(
            0x30,
            &[
                extension(&[0x55, 0x1d, 0x0e], false, &tlv(0x04, &[1, 2])),
                tlv(0x04, &[0]),
                extension(&[0x55, 0x1d, 0x11], true, &san),
            ]
            .concat(),
        ),
    );
    let sujet = tlv(0x30, &[rdn_cn(b"worker-1"), rdn_cn(b"worker-2")].concat());
    let der = certificat(sujet.clone(), extensions.clone());
    let peer = PeerClientCert::from_der(&der);
    assert_eq!(peer.common_names, ["worker-1", "worker-2"]);
    assert_eq!(peer.san_dns, ["svc.example.invalid"]);
    assert_eq!(peer.san_uris, ["spiffe://x.invalid/w"]);

    // Toute ambiguïté structurelle efface l'identité (aucun nom n'est retenu).
    let mut queue = der.clone();
    queue.push(0);
    let mut mauvaise_racine = der.clone();
    mauvaise_racine[0] = 0x31;
    let sujet_ensemble = certificat(tlv(0x31, &[]), extensions.clone());
    let rdn_invalide = certificat(tlv(0x30, &tlv(0x30, &[])), extensions.clone());
    let tbs_non_sequence = tlv(0x30, &tlv(0x31, &[]));
    for (libelle, bytes) in [
        ("octets après le certificat", queue),
        ("racine non SEQUENCE", mauvaise_racine),
        ("sujet non SEQUENCE", sujet_ensemble),
        ("RDN non SET", rdn_invalide),
        ("tbsCertificate non SEQUENCE", tbs_non_sequence),
    ] {
        let peer = PeerClientCert::from_der(&bytes);
        assert!(
            peer.common_names.is_empty() && peer.san_dns.is_empty() && peer.san_uris.is_empty(),
            "{libelle}"
        );
        assert!(!peer.matches_allowed("worker-1"), "{libelle}");
        assert!(peer.sha256_prefixed.starts_with("sha256:"));
    }

    // Empreinte : casse indifférente, jamais vide, jamais une autre empreinte.
    let fixture = PeerClientCert::from_der(&cert_der());
    let hex = fixture.sha256_prefixed.strip_prefix("sha256:").unwrap();
    assert!(fixture.matches_allowed(&format!("sha256:{}", hex.to_uppercase())));
    assert!(!fixture.matches_allowed("sha256:"));
    assert!(!fixture.matches_allowed(&format!("sha256:{}", "0".repeat(64))));
    assert!(!fixture.matches_allowed("https://api.example.invalid"));

    // DirectoryString BMP : longueur impaire refusée, BMP valide décodé.
    assert_eq!(common_name_text(0x1e, &[0x00, 0x41, 0x00]), None);
    assert_eq!(common_name_text(0x1e, &[0x00, 0x41]).as_deref(), Some("A"));
    assert_eq!(common_name_text(0x1c, &[0, 0, 0]), None);
    assert_eq!(common_name_text(0x0c, &[0xff]), None);
    assert_eq!(common_name_text(0x0c, b""), None);
    assert_eq!(common_name_text(0x0c, b"a\tb"), None);
    assert_eq!(common_name_text(0x05, b"x"), None);
}

#[test]
fn cldut_048_grammaire_pem_bornes_et_racines_explicites() {
    let labels = ["CERTIFICATE"];
    let aa = bloc("CERTIFICATE", "AA==");
    assert_eq!(
        sections(aa.repeat(8).as_bytes(), &labels, MAX_CERT_BYTES)
            .unwrap()
            .len(),
        8
    );
    assert!(
        sections(aa.repeat(9).as_bytes(), &labels, MAX_CERT_BYTES).is_err(),
        "9 blocs"
    );
    assert!(sections(format!("  \n{aa}\n  ").as_bytes(), &labels, MAX_CERT_BYTES).is_ok());
    let crlf = "-----BEGIN CERTIFICATE-----\r\nAA==\r\n-----END CERTIFICATE-----\r\n";
    assert!(sections(crlf.as_bytes(), &labels, MAX_CERT_BYTES).is_ok());
    for (libelle, texte) in [
        ("non ASCII", format!("{aa}é")),
        (
            "marqueur sans fin de ligne",
            "-----BEGIN CERTIFICATE----- AA==\n-----END CERTIFICATE-----\n".to_owned(),
        ),
        ("corps vide", bloc("CERTIFICATE", "  \n ")),
        ("caractère hors base64", bloc("CERTIFICATE", "AA*=")),
        (
            "fin absente",
            "-----BEGIN CERTIFICATE-----\nAA==\n".to_owned(),
        ),
        ("espaces seuls", "   \n\t".to_owned()),
    ] {
        assert!(
            sections(texte.as_bytes(), &labels, MAX_CERT_BYTES).is_err(),
            "{libelle}"
        );
    }

    // Un bloc bien formé mais qui n'est pas un certificat X.509 est refusé par le magasin.
    assert!(certificates(aa.as_bytes()).is_err());
    let pem = cert_pem();
    assert_eq!(certificates(pem.as_bytes()).unwrap().len(), 1);
    assert_eq!(
        certificates(format!("{pem}{pem}").as_bytes())
            .unwrap()
            .len(),
        2
    );
    assert!(certificates(format!("{pem}{aa}").as_bytes()).is_err());

    // Identité serveur : chaîne valide mais clé absente, double ou illisible.
    let cle = |corps: &str| bloc(&["PRIVATE", " KEY"].concat(), corps);
    let deux_cles = format!("{}{}", cle("AA=="), cle("AA=="));
    assert!(ServerIdentity::from_pem(pem.as_bytes(), deux_cles.as_bytes()).is_err());
    assert!(ServerIdentity::from_pem(pem.as_bytes(), cle("AA==").as_bytes()).is_err());
    assert!(ServerIdentity::from_pem(pem.as_bytes(), aa.as_bytes()).is_err());
    assert!(ServerIdentity::from_pem(aa.as_bytes(), cle("AA==").as_bytes()).is_err());
    assert!(
        ServerIdentity::from_pem_with_client_ca(pem.as_bytes(), b"", Some(pem.as_bytes())).is_err()
    );
    assert_eq!(
        TlsError.to_string(),
        "TLS material or configuration is invalid or unavailable"
    );

    // Racines explicites du client sortant : aucune par défaut, empreinte exposée sinon.
    let defaut = ClientTrust::default();
    assert_eq!(defaut.digest(), None);
    assert!(defaut.apply_to_client(reqwest::Client::builder()).is_ok());
    let explicite = ClientTrust(Some(Arc::new(ExplicitClientTrust {
        certificates: certificates(pem.as_bytes()).unwrap(),
        digest: "d".repeat(64),
    })));
    assert_eq!(explicite.digest(), Some("d".repeat(64).as_str()));
    let client = explicite
        .apply_to_client(reqwest::Client::builder())
        .unwrap()
        .build();
    assert!(client.is_ok());
}
