//! CLDUT-048 : validation pure en mémoire du protocole `model_tls` (noms serveur, génération,
//! décodage borné des paquets et accusés, nommage des volumes et affichage des erreurs).
use super::*;

#[test]
fn cldut_048_model_tls_validate_name_refuse_hotes_reserves_ip_et_etiquettes_invalides() {
    let label_63 = "a".repeat(63);
    let nom_253 = format!("{label_63}.{label_63}.{label_63}.{}", "b".repeat(61));
    assert_eq!(nom_253.len(), 253);
    assert!(validate_name(&nom_253).is_ok());
    assert!(validate_name("llm-01.internal.example").is_ok());
    assert!(validate_name("a").is_ok());

    let trop_long = format!("{nom_253}x");
    let label_64 = format!("{}.example", "a".repeat(64));
    for (libelle, nom) in [
        ("vide", ""),
        ("plus de 253 octets", trop_long.as_str()),
        ("non ASCII", "café.example"),
        ("localhost", "localhost"),
        ("sous-domaine localhost", "api.localhost"),
        ("alias model", "model"),
        ("alias gateway", "gateway"),
        ("alias dashboard", "dashboard"),
        ("alias ingress", "ingress"),
        ("alias local-ai-ingress", "local-ai-ingress"),
        ("IPv4 littérale", "127.0.0.1"),
        ("IPv6 littérale", "::1"),
        ("point de tête", ".llm.example"),
        ("point final", "llm.example."),
        ("étiquette vide", "llm..example"),
        ("étiquette > 63", label_64.as_str()),
        ("tiret de tête", "-llm.example"),
        ("tiret de fin", "llm-.example"),
        ("majuscule", "Llm.example"),
        ("souligné", "llm_1.example"),
    ] {
        assert_eq!(
            validate_name(nom),
            Err(Failure::InvalidInput),
            "nom rejeté attendu : {libelle}"
        );
    }
}

#[test]
fn cldut_048_model_tls_generation_paquet_accuse_et_volumes_bornes() {
    let id = "11111111-2222-4333-8444-5555555555aa";
    assert_eq!(generation(id).unwrap().to_string(), id);
    assert_eq!(
        generation("00000000-0000-0000-0000-000000000000"),
        Err(Failure::InvalidInput),
        "UUID nul refusé"
    );
    assert_eq!(
        generation(&id.to_uppercase()),
        Err(Failure::InvalidInput),
        "UUID non canonique en majuscules refusé"
    );
    assert_eq!(
        generation(&id.replace('-', "")),
        Err(Failure::InvalidInput),
        "UUID sans tirets refusé"
    );
    assert_eq!(generation("pas-un-uuid"), Err(Failure::InvalidInput));

    // decode_packet : vide, au-delà de MAX_WIRE, champ inconnu, octets en queue, nominal.
    assert_eq!(decode_packet(b"").err(), Some(Failure::InvalidInput));
    assert_eq!(
        decode_packet(&vec![b' '; MAX_WIRE + 1]).err(),
        Some(Failure::InvalidInput)
    );
    let json_valide = format!(
        r#"{{"version":1,"generation":"{id}","server_name":"llm.internal.example","ca_pem":"c","cert_pem":"s","key_pem":"k"}}"#
    );
    let pkt = decode_packet(json_valide.as_bytes()).unwrap();
    assert_eq!(pkt.version, 1);
    assert_eq!(pkt.server_name, "llm.internal.example");
    assert_eq!(
        decode_packet(format!("{json_valide} {{}}").as_bytes()).err(),
        Some(Failure::InvalidInput),
        "données supplémentaires refusées"
    );
    let json_inconnu = format!(
        r#"{{"version":1,"generation":"{id}","server_name":"llm.internal.example","ca_pem":"c","cert_pem":"s","key_pem":"k","extra":true}}"#
    );
    assert_eq!(
        decode_packet(json_inconnu.as_bytes()).err(),
        Some(Failure::InvalidInput),
        "champ inconnu refusé"
    );

    // validate_packet : version != 1, tailles PEM dépassées, UUID invalide, nom invalide, PEM invalide.
    let mut bad_ver = decode_packet(json_valide.as_bytes()).unwrap();
    bad_ver.version = 2;
    assert_eq!(validate_packet(&bad_ver), Err(Failure::InvalidInput));
    let mut big_ca = decode_packet(json_valide.as_bytes()).unwrap();
    big_ca.ca_pem = "x".repeat(MAX_CERT + 1);
    assert_eq!(validate_packet(&big_ca), Err(Failure::InvalidInput));
    let mut big_cert = decode_packet(json_valide.as_bytes()).unwrap();
    big_cert.cert_pem = "x".repeat(MAX_CERT + 1);
    assert_eq!(validate_packet(&big_cert), Err(Failure::InvalidInput));
    let mut big_key = decode_packet(json_valide.as_bytes()).unwrap();
    big_key.key_pem = "x".repeat(MAX_KEY + 1);
    assert_eq!(validate_packet(&big_key), Err(Failure::InvalidInput));
    let mut bad_gen = decode_packet(json_valide.as_bytes()).unwrap();
    bad_gen.generation = "00000000-0000-0000-0000-000000000000".into();
    assert_eq!(validate_packet(&bad_gen), Err(Failure::InvalidInput));
    let mut bad_name = decode_packet(json_valide.as_bytes()).unwrap();
    bad_name.server_name = "localhost".into();
    assert_eq!(validate_packet(&bad_name), Err(Failure::InvalidInput));
    assert_eq!(validate_packet(&pkt), Err(Failure::InvalidInput));

    // decode_ack : correspondance exacte, écart de champ, taille > 4096, octets en queue, vide.
    let expected = AckV1 {
        version: 1,
        generation: id.into(),
        server_name: "llm.internal.example".into(),
        ca_certificates_sha256: vec!["a".repeat(64)],
        server_certificates_sha256: vec!["b".repeat(64)],
    };
    let ack_bytes = serde_json::to_vec(&expected).unwrap();
    assert_eq!(decode_ack(&ack_bytes, &expected), Ok(()));
    assert_eq!(decode_ack(b"", &expected), Err(Failure::Runtime));
    assert_eq!(
        decode_ack(&vec![b' '; 4097], &expected),
        Err(Failure::Runtime)
    );
    let mut trailing = ack_bytes.clone();
    trailing.extend_from_slice(b" {}");
    assert_eq!(decode_ack(&trailing, &expected), Err(Failure::Runtime));
    let mut altered = expected.clone();
    altered.server_name = "autre.internal.example".into();
    assert_eq!(
        decode_ack(&serde_json::to_vec(&altered).unwrap(), &expected),
        Err(Failure::Runtime)
    );
    assert_eq!(
        decode_ack(br#"{"version":1,"unknown":1}"#, &expected),
        Err(Failure::Runtime)
    );

    // VolumeSelection et Display de Failure.
    let vol = VolumeSelection::new(id);
    assert_eq!(vol.ca, format!("ai-guard-model-tls-{id}-ca"));
    assert_eq!(vol.identity, format!("ai-guard-model-tls-{id}-identity"));
    assert_eq!(vol.network, format!("ai-guard-judge-{id}"));
    for err in [
        Failure::InvalidInput,
        Failure::Storage,
        Failure::Runtime,
        Failure::TimedOut,
        Failure::Interrupted,
        Failure::PublicationUnknown,
        Failure::LocalProcessUnknown,
    ] {
        assert!(!err.to_string().is_empty());
    }
}
