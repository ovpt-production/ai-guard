//! CLDUT-024 : validation cryptographique stricte du jeu de clés JWKS (`src/oidc/keys.rs`).
use super::*;
use crate::oidc::{OidcLimitsV1, OidcTransportModeV1};
use serde_json::json;

fn test_oidc_config(max_jwks_keys: usize) -> OidcConfigV1 {
    let limits = OidcLimitsV1 {
        max_jwks_keys,
        ..OidcLimitsV1::default()
    };
    OidcConfigV1 {
        version: 1,
        issuer: "https://idp.example.invalid/realms/ovpt".into(),
        web_client_id: "web-public".into(),
        cli_client_id: "cli-public".into(),
        api_audience: "guard-api".into(),
        authorization_endpoint: "https://idp.example.invalid/realms/ovpt/authorize".into(),
        token_endpoint: "https://idp.example.invalid/realms/ovpt/token".into(),
        jwks_uri: "https://idp.example.invalid/realms/ovpt/keys".into(),
        web_redirect_uri: "https://app.example.invalid/auth/oidc/callback".into(),
        cli_callback_path: "/oidc/callback".into(),
        end_session_endpoint: None,
        web_post_logout_redirect_uri: None,
        cli_post_logout_redirect_uri: None,
        transport: OidcTransportModeV1::HttpsOnly,
        limits,
    }
}

fn rsa_modulus_b64(len: usize, first_byte: u8) -> String {
    let mut bytes = vec![0x5au8; len];
    if !bytes.is_empty() {
        bytes[0] = first_byte;
    }
    URL_SAFE_NO_PAD.encode(bytes)
}

fn valid_rsa_jwk(kid: &str) -> Value {
    json!({
        "kty": "RSA",
        "kid": kid,
        "use": "sig",
        "alg": "RS256",
        "key_ops": ["verify"],
        "n": rsa_modulus_b64(256, 0xc9),
        "e": "AQAB"
    })
}

#[test]
fn cldut_024_jwks_parse_rejects_private_key_fields_and_bounds() {
    let cfg = test_oidc_config(2);

    // Cas nominal avec 1 clé RSA RS256 valide.
    let ok_bytes = serde_json::to_vec(&json!({"keys": [valid_rsa_jwk("k-1")]})).unwrap();
    let (keys, _) = parse(&ok_bytes, &cfg).expect("JWKS valide attendu");
    assert_eq!(keys.len(), 1);
    assert_eq!(keys[0].kid, "k-1");

    // Liste vide et dépassement max_jwks_keys (n+1 = 3 > 2).
    assert_eq!(
        parse(br#"{"keys":[]}"#, &cfg).err(),
        Some(OidcError::InvalidKeys)
    );
    let too_many = serde_json::to_vec(&json!({
        "keys": [valid_rsa_jwk("k-1"), valid_rsa_jwk("k-2"), valid_rsa_jwk("k-3")]
    }))
    .unwrap();
    assert_eq!(parse(&too_many, &cfg).err(), Some(OidcError::InvalidKeys));

    // Duplicate kid refusé.
    let dup = serde_json::to_vec(&json!({
        "keys": [valid_rsa_jwk("same"), valid_rsa_jwk("same")]
    }))
    .unwrap();
    assert_eq!(parse(&dup, &cfg).err(), Some(OidcError::InvalidKeys));

    // Aucun paramètre privé RSA/symétrique (d, p, q, dp, dq, qi, oth, k) ne doit être importé.
    for private_field in ["d", "p", "q", "dp", "dq", "qi", "oth", "k"] {
        let mut poisoned = valid_rsa_jwk("k-priv");
        poisoned
            .as_object_mut()
            .unwrap()
            .insert(private_field.into(), json!("AQAB"));
        let raw = serde_json::to_vec(&json!({"keys": [poisoned]})).unwrap();
        assert_eq!(
            parse(&raw, &cfg).err(),
            Some(OidcError::InvalidKeys),
            "le champ privé {private_field} aurait dû être rejeté"
        );
    }
}

#[test]
fn cldut_024_jwks_parse_skips_incompatible_keys_and_enforces_rsa_strength() {
    let cfg = test_oidc_config(8);

    // Clés non RSA, usage chiffrement, algorithme != RS256 ou key_ops != ["verify"] ignorées,
    // tandis que la clé RS256 valide est conservée.
    let mixed = serde_json::to_vec(&json!({
        "keys": [
            {"kty": "EC", "kid": "ec-1", "crv": "P-256", "x": "AQ", "y": "AQ"},
            {"kty": "RSA", "kid": "enc-1", "use": "enc", "alg": "RS256", "n": rsa_modulus_b64(256, 0xc9), "e": "AQAB"},
            {"kty": "RSA", "kid": "rs384-1", "use": "sig", "alg": "RS384", "n": rsa_modulus_b64(256, 0xc9), "e": "AQAB"},
            {"kty": "RSA", "kid": "ops-bad-type", "use": "sig", "alg": "RS256", "key_ops": "verify", "n": rsa_modulus_b64(256, 0xc9), "e": "AQAB"},
            {"kty": "RSA", "kid": "ops-sign", "use": "sig", "alg": "RS256", "key_ops": ["sign"], "n": rsa_modulus_b64(256, 0xc9), "e": "AQAB"},
            {"kty": "RSA", "kid": "ops-two", "use": "sig", "alg": "RS256", "key_ops": ["verify", "sign"], "n": rsa_modulus_b64(256, 0xc9), "e": "AQAB"},
            valid_rsa_jwk("valid-rs256")
        ]
    }))
    .unwrap();
    let (keys, _) = parse(&mixed, &cfg).expect("seule la clé RS256 compatible doit être retenue");
    assert_eq!(keys.len(), 1);
    assert_eq!(keys[0].kid, "valid-rs256");

    // Module trop court (255 octets), MSB < 128 (bit de poids fort nul), exposant > 4 octets,
    // exposant < 3 (1), exposant pair (4), entier non canonique / zéro de tête / trop long.
    let bad_cases: Vec<(&str, Value)> = vec![
        (
            "n_255_bytes",
            json!({"kty": "RSA", "kid": "b1", "n": rsa_modulus_b64(255, 0xc9), "e": "AQAB"}),
        ),
        (
            "n_msb_lt_128",
            json!({"kty": "RSA", "kid": "b2", "n": rsa_modulus_b64(256, 0x7f), "e": "AQAB"}),
        ),
        (
            "n_too_long_b64",
            json!({"kty": "RSA", "kid": "b3", "n": rsa_modulus_b64(1025, 0xc9), "e": "AQAB"}),
        ),
        (
            "e_five_bytes",
            json!({"kty": "RSA", "kid": "b4", "n": rsa_modulus_b64(256, 0xc9), "e": URL_SAFE_NO_PAD.encode([1, 0, 0, 0, 1])}),
        ),
        (
            "e_one",
            json!({"kty": "RSA", "kid": "b5", "n": rsa_modulus_b64(256, 0xc9), "e": URL_SAFE_NO_PAD.encode([1u8])}),
        ),
        (
            "e_even",
            json!({"kty": "RSA", "kid": "b6", "n": rsa_modulus_b64(256, 0xc9), "e": URL_SAFE_NO_PAD.encode([4u8])}),
        ),
        (
            "e_leading_zero",
            json!({"kty": "RSA", "kid": "b7", "n": rsa_modulus_b64(256, 0xc9), "e": URL_SAFE_NO_PAD.encode([0u8, 3u8])}),
        ),
        (
            "e_non_canonical_b64",
            json!({"kty": "RSA", "kid": "b8", "n": rsa_modulus_b64(256, 0xc9), "e": "AR"}),
        ),
        (
            "e_empty",
            json!({"kty": "RSA", "kid": "b9", "n": rsa_modulus_b64(256, 0xc9), "e": ""}),
        ),
    ];
    for (label, jwk) in bad_cases {
        let raw = serde_json::to_vec(&json!({"keys": [jwk]})).unwrap();
        assert_eq!(
            parse(&raw, &cfg).err(),
            Some(OidcError::InvalidKeys),
            "clé RSA faible/invalide acceptée : {label}"
        );
    }
}
