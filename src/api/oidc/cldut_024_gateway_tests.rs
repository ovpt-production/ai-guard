//! CLDUT-024 : tests unitaires en mémoire de la passerelle OIDC (`src/api/oidc.rs` et
//! `src/api/oidc/gateway.rs`), sans `AuthenticationAudit` sur disque ni `control_fs`.
use super::*;
use crate::api::oidc::registry::{ANONYMOUS_BUCKET_STARTS, RegistryTenantLimits};
use crate::oidc::{OidcLimitsV1, OidcTransportModeV1};
use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{HeaderMap, HeaderValue, Method, Request, StatusCode, header},
};
use serde_json::json;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

fn base_gateway_config(demo: bool) -> OidcGatewayConfigV1 {
    let (issuer, web_origin, transport) = if demo {
        (
            "http://127.0.0.1:18080/realms/demo".to_owned(),
            "http://127.0.0.1:18100".to_owned(),
            OidcTransportModeV1::IsolatedDemoHttp {
                exact_issuer: "http://127.0.0.1:18080/realms/demo".into(),
            },
        )
    } else {
        (
            "https://idp.example.invalid/realms/ovpt".to_owned(),
            "https://app.example.invalid".to_owned(),
            OidcTransportModeV1::HttpsOnly,
        )
    };
    OidcGatewayConfigV1 {
        version: 1,
        provider: OidcConfigV1 {
            version: 1,
            issuer: issuer.clone(),
            web_client_id: "web-public".into(),
            cli_client_id: "cli-public".into(),
            api_audience: "guard-api".into(),
            authorization_endpoint: format!("{issuer}/authorize"),
            token_endpoint: format!("{issuer}/token"),
            jwks_uri: format!("{issuer}/keys"),
            web_redirect_uri: format!("{web_origin}/auth/oidc/callback"),
            cli_callback_path: "/oidc/callback".into(),
            end_session_endpoint: None,
            web_post_logout_redirect_uri: None,
            cli_post_logout_redirect_uri: None,
            transport,
            limits: OidcLimitsV1::default(),
        },
        provider_label: "Keycloak OVPT".into(),
        web_origin,
        mapping: OidcClaimsMappingV1 {
            revision: "rev-1".into(),
            default_capabilities: BTreeSet::from([HumanCapabilityV1::ReadMetadata]),
            rules: vec![OidcClaimRuleV1 {
                claim_path: vec!["realm_access".into(), "roles".into()],
                equals: "operator".into(),
                capabilities: BTreeSet::from([HumanCapabilityV1::ManageMemberships]),
            }],
            ..Default::default()
        },
    }
}

#[test]
fn cldut_024_gateway_config_validate_enforces_origin_bounds_and_mapping_invariants() {
    assert!(base_gateway_config(false).validate().is_ok());
    assert!(base_gateway_config(true).validate().is_ok());

    // Loopback IPv6 HTTP en mode démo isolé.
    let mut ipv6_demo = base_gateway_config(true);
    ipv6_demo.web_origin = "http://[::1]:18100".into();
    ipv6_demo.provider.web_redirect_uri = "http://[::1]:18100/auth/oidc/callback".into();
    assert!(ipv6_demo.validate().is_ok());

    type ConfigMutator = (&'static str, Box<dyn FnOnce(&mut OidcGatewayConfigV1)>);
    let cases: Vec<ConfigMutator> = vec![
        ("version_2", Box::new(|c| c.version = 2)),
        (
            "max_token_bytes_too_large",
            Box::new(|c| c.provider.limits.max_token_bytes = 16_385),
        ),
        (
            "pkce_ttl_too_large",
            Box::new(|c| c.provider.limits.pkce_ttl_seconds = 301),
        ),
        (
            "web_origin_trailing_slash",
            Box::new(|c| c.web_origin = "https://app.example.invalid/".into()),
        ),
        (
            "http_origin_under_https_only",
            Box::new(|c| {
                c.web_origin = "http://127.0.0.1:18100".into();
                c.provider.web_redirect_uri = "http://127.0.0.1:18100/auth/oidc/callback".into();
            }),
        ),
        (
            "callback_origin_mismatch",
            Box::new(|c| {
                c.provider.web_redirect_uri =
                    "https://other.example.invalid/auth/oidc/callback".into();
            }),
        ),
        (
            "callback_wrong_path",
            Box::new(|c| {
                c.provider.web_redirect_uri = "https://app.example.invalid/wrong".into();
            }),
        ),
        (
            "blank_provider_label",
            Box::new(|c| c.provider_label = "   ".into()),
        ),
        (
            "blank_revision",
            Box::new(|c| c.mapping.revision = "\n".into()),
        ),
        (
            "admin_in_default_capabilities",
            Box::new(|c| {
                c.mapping
                    .default_capabilities
                    .insert(HumanCapabilityV1::ManageMemberships);
            }),
        ),
        (
            "too_many_rules",
            Box::new(|c| {
                c.mapping.rules = (0..65)
                    .map(|i| OidcClaimRuleV1 {
                        claim_path: vec!["roles".into()],
                        equals: format!("r-{i}"),
                        capabilities: BTreeSet::from([HumanCapabilityV1::ReadMetadata]),
                    })
                    .collect();
            }),
        ),
        (
            "empty_claim_path",
            Box::new(|c| c.mapping.rules[0].claim_path.clear()),
        ),
        (
            "claim_path_gt_16",
            Box::new(|c| c.mapping.rules[0].claim_path = vec!["a".into(); 17]),
        ),
        (
            "bad_claim_path_segment",
            Box::new(|c| c.mapping.rules[0].claim_path = vec!["ok".into(), "".into()]),
        ),
        (
            "blank_rule_equals",
            Box::new(|c| c.mapping.rules[0].equals = " ".into()),
        ),
        (
            "empty_rule_capabilities",
            Box::new(|c| c.mapping.rules[0].capabilities.clear()),
        ),
        (
            "duplicate_rule",
            Box::new(|c| {
                let clone = c.mapping.rules[0].clone();
                c.mapping.rules.push(clone);
            }),
        ),
    ];

    for (label, mutate) in cases {
        let mut cfg = base_gateway_config(false);
        mutate(&mut cfg);
        assert!(
            cfg.validate().is_err(),
            "configuration OIDC invalide acceptée : {label}"
        );
    }

    // Mode démo refuse une origine HTTP non-loopback.
    let mut non_loopback_demo = base_gateway_config(true);
    non_loopback_demo.web_origin = "http://evil.example.invalid".into();
    non_loopback_demo.provider.web_redirect_uri =
        "http://evil.example.invalid/auth/oidc/callback".into();
    assert!(non_loopback_demo.validate().is_err());
}

#[test]
fn cldut_024_claims_mapping_capabilities_resolves_nested_claims_and_fails_closed() {
    let mapping = base_gateway_config(false).mapping;

    // Chemin absent : retourne uniquement default_capabilities.
    let caps_absent = mapping.capabilities(&json!({"sub": "alice"})).unwrap();
    assert_eq!(
        caps_absent,
        BTreeSet::from([HumanCapabilityV1::ReadMetadata])
    );

    // Chemin présent et correspondant : ajoute ManageMemberships.
    let caps_match = mapping
        .capabilities(&json!({"realm_access": {"roles": ["viewer", "operator"]}}))
        .unwrap();
    assert!(caps_match.contains(&HumanCapabilityV1::ReadMetadata));
    assert!(caps_match.contains(&HumanCapabilityV1::ManageMemberships));

    // Présent mais non correspondant : reste au défaut.
    let caps_no_match = mapping
        .capabilities(&json!({"realm_access": {"roles": ["viewer"]}}))
        .unwrap();
    assert_eq!(
        caps_no_match,
        BTreeSet::from([HumanCapabilityV1::ReadMetadata])
    );

    // Entrées hostiles : type intermédiaire non-objet, feuille non-tableau, >256 éléments,
    // élément non-chaîne ou caractère de contrôle.
    let over_256: Vec<String> = (0..257).map(|i| format!("role-{i}")).collect();
    for bad in [
        json!({"realm_access": "not-an-object"}),
        json!({"realm_access": {"roles": "operator"}}),
        json!({"realm_access": {"roles": over_256}}),
        json!({"realm_access": {"roles": [42]}}),
        json!({"realm_access": {"roles": ["bad\nctrl"]}}),
    ] {
        assert!(
            mapping.capabilities(&bad).is_err(),
            "claims OIDC malformés acceptés : {bad}"
        );
    }
}

#[test]
fn cldut_024_workspace_scoping_validation_resolution_wildcards_and_allows() {
    // Désactivé par défaut.
    let disabled = OidcClaimsMappingV1::default();
    assert!(!disabled.workspace_scoping_enabled());
    assert!(disabled.validate_workspace_config().is_ok());
    assert_eq!(
        disabled
            .resolve_authorized_data_workspaces(&json!({"groups": ["fin"]}))
            .unwrap(),
        None
    );

    // Chacun des 6 champs active workspace_scoping_enabled.
    let m = OidcClaimsMappingV1 {
        workspace_claim_paths: Some(vec!["groups".into()]),
        ..Default::default()
    };
    assert!(m.workspace_scoping_enabled());
    let m = OidcClaimsMappingV1 {
        workspace_value_delimiter: Some(",".into()),
        ..Default::default()
    };
    assert!(m.workspace_scoping_enabled());
    let m = OidcClaimsMappingV1 {
        workspace_prefix_filter: Some("ws-".into()),
        ..Default::default()
    };
    assert!(m.workspace_scoping_enabled());
    let m = OidcClaimsMappingV1 {
        workspace_deny_patterns: vec!["*-admin".into()],
        ..Default::default()
    };
    assert!(m.workspace_scoping_enabled());
    let mut m = OidcClaimsMappingV1::default();
    m.workspace_bindings.insert(
        "fin".into(),
        Uuid::parse_str("11111111-2222-4333-8444-555555555555").unwrap(),
    );
    assert!(m.workspace_scoping_enabled());
    let m = OidcClaimsMappingV1 {
        workspace_include_public: Some(false),
        ..Default::default()
    };
    assert!(m.workspace_scoping_enabled());

    // Validations de configuration refusées.
    let invalid_configs: Vec<(&str, OidcClaimsMappingV1)> = vec![
        (
            "empty_paths",
            OidcClaimsMappingV1 {
                workspace_claim_paths: Some(vec![]),
                ..Default::default()
            },
        ),
        (
            "paths_gt_16",
            OidcClaimsMappingV1 {
                workspace_claim_paths: Some(vec!["g".into(); 17]),
                ..Default::default()
            },
        ),
        (
            "empty_path_segment",
            OidcClaimsMappingV1 {
                workspace_claim_paths: Some(vec!["a..b".into()]),
                ..Default::default()
            },
        ),
        (
            "empty_delim",
            OidcClaimsMappingV1 {
                workspace_value_delimiter: Some(String::new()),
                ..Default::default()
            },
        ),
        (
            "delim_gt_8",
            OidcClaimsMappingV1 {
                workspace_value_delimiter: Some("123456789".into()),
                ..Default::default()
            },
        ),
        (
            "delim_ctrl",
            OidcClaimsMappingV1 {
                workspace_value_delimiter: Some("\n".into()),
                ..Default::default()
            },
        ),
        (
            "blank_prefix",
            OidcClaimsMappingV1 {
                workspace_prefix_filter: Some("  ".into()),
                ..Default::default()
            },
        ),
        (
            "deny_gt_64",
            OidcClaimsMappingV1 {
                workspace_deny_patterns: vec!["x".into(); 65],
                ..Default::default()
            },
        ),
        (
            "deny_blank",
            OidcClaimsMappingV1 {
                workspace_deny_patterns: vec!["  ".into()],
                ..Default::default()
            },
        ),
        (
            "binding_nil_uuid",
            OidcClaimsMappingV1 {
                workspace_bindings: BTreeMap::from([("fin".into(), Uuid::nil())]),
                ..Default::default()
            },
        ),
    ];
    for (label, cfg) in invalid_configs {
        assert!(
            cfg.validate_workspace_config().is_err(),
            "config workspace invalide acceptée : {label}"
        );
    }

    // Résolution complète : tableaux, chaîne délimitée, préfixe, dénis avec wildcards, bindings,
    // UUID direct (non-nil accepté, nil ignoré), public inclus ou exclu.
    let fin_id = Uuid::parse_str("11111111-2222-4333-8444-555555555555").unwrap();
    let direct_id = Uuid::parse_str("22222222-3333-4444-8555-666666666666").unwrap();
    let pub_id = Uuid::parse_str("33333333-4444-4555-8666-777777777777").unwrap();
    let ops_id = Uuid::parse_str("44444444-5555-4666-8777-888888888888").unwrap();
    let mapping = OidcClaimsMappingV1 {
        workspace_claim_paths: Some(vec![
            "missing.path".into(),
            "null_path".into(),
            "scalar.not_obj".into(),
            "empty_str".into(),
            "groups".into(),
            "org.affectation".into(),
        ]),
        workspace_value_delimiter: Some(",".into()),
        workspace_prefix_filter: Some("ws-".into()),
        workspace_deny_patterns: vec![
            "ws-exact-deny".into(),
            "*-admin".into(),
            "ws-pre*mid*suf".into(),
            "*blocked*".into(),
        ],
        workspace_bindings: BTreeMap::from([
            ("finance".into(), fin_id),
            ("ops".into(), ops_id),
            ("public".into(), pub_id),
        ]),
        workspace_include_public: Some(true),
        ..Default::default()
    };
    assert!(mapping.validate_workspace_config().is_ok());

    let claims = json!({
        "null_path": null,
        "scalar": "not-an-object",
        "empty_str": "   ",
        "groups": [
            "ws-Finance:editor",
            "ws-EXACT-DENY",
            "ws-root-admin",
            "ws-preXmidYsuf",
            "ws-foo-blocked-bar",
            "other-prefix-ignored",
            "ws-",
            "ws-:roleonly",
            format!("ws-{direct_id}"),
            format!("ws-{}", Uuid::nil())
        ],
        "org": {
            "affectation": " , ws-ops:viewer , ws-preNoMid, ws-preXmidOther "
        }
    });
    let resolved = mapping
        .resolve_authorized_data_workspaces(&claims)
        .unwrap()
        .expect("scoping activé");
    assert!(resolved.allowed_slugs.contains("finance"));
    assert!(resolved.allowed_slugs.contains("ops"));
    assert!(resolved.allowed_slugs.contains("public"));
    assert!(!resolved.allowed_slugs.contains("exact-deny"));
    assert!(!resolved.allowed_slugs.contains("root-admin"));
    assert!(!resolved.allowed_slugs.contains("prexmidysuf"));
    assert!(!resolved.allowed_slugs.contains("foo-blocked-bar"));
    assert!(resolved.allowed_ids.contains(&fin_id));
    assert!(resolved.allowed_ids.contains(&direct_id));
    assert!(resolved.allowed_ids.contains(&ops_id));
    assert!(resolved.allowed_ids.contains(&pub_id));
    assert!(!resolved.allowed_ids.contains(&Uuid::nil()));
    assert_eq!(
        resolved.matched_claim_paths,
        vec!["groups", "org.affectation"]
    );

    // Vérification de AuthorizedDataWorkspacesV1::{allows, allows_str, allows_workspace_id}.
    assert!(resolved.allows(None, None));
    assert!(resolved.allows(Some(fin_id), None));
    assert!(resolved.allows(Some(Uuid::new_v4()), Some("finance")));
    assert!(!resolved.allows(Some(Uuid::new_v4()), Some("forbidden")));
    assert!(resolved.allows_str(None, None));
    assert!(resolved.allows_str(Some(&fin_id.to_string()), None));
    assert!(resolved.allows_str(Some(&Uuid::new_v4().to_string()), Some("finance")));
    assert!(!resolved.allows_str(Some(&Uuid::new_v4().to_string()), Some("forbidden")));
    assert!(resolved.allows_workspace_id(direct_id));
    assert!(!resolved.allows_workspace_id(Uuid::new_v4()));

    // Sans délimiteur + workspace_include_public = Some(false).
    let no_delim = OidcClaimsMappingV1 {
        workspace_include_public: Some(false),
        ..Default::default()
    };
    let single = no_delim
        .resolve_authorized_data_workspaces(&json!({"groups": "solo"}))
        .unwrap()
        .unwrap();
    assert!(!single.allows(None, None));
    assert!(!single.allows_str(None, None));
    assert!(single.allows(Some(Uuid::new_v4()), Some("solo")));

    // Chaîne vide sans délimiteur -> aucune correspondance.
    let empty_single = no_delim
        .resolve_authorized_data_workspaces(&json!({"groups": "   "}))
        .unwrap()
        .unwrap();
    assert!(empty_single.allowed_slugs.is_empty());

    // Types invalides ou bornes dépassées -> Err.
    assert!(
        no_delim
            .resolve_authorized_data_workspaces(&json!({"groups": 123}))
            .is_err()
    );
    assert!(
        no_delim
            .resolve_authorized_data_workspaces(&json!({"groups": "a".repeat(4097)}))
            .is_err()
    );
    assert!(
        no_delim
            .resolve_authorized_data_workspaces(&json!({"groups": [123]}))
            .is_err()
    );

    // Couverture directe des branches de wildcard_match_ci.
    assert!(wildcard_match_ci("a*b*c", "AxxBzzC"));
    assert!(!wildcard_match_ci("a*b*c", "ZxxBzzC"));
    assert!(!wildcard_match_ci("a*b*c", "AxxXzzC"));
    assert!(!wildcard_match_ci("a*b*c", "AxxBzzZ"));
    assert!(wildcard_match_ci("*", "anything"));
}

#[test]
fn cldut_024_origin_bearer_and_cookie_fixation_guards() {
    // human_bearer : absent, doublon, mauvais schéma, vide, >16384, espace/contrôle, valide.
    let empty = HeaderMap::new();
    assert_eq!(human_bearer(&empty), None);

    let mut dup_auth = HeaderMap::new();
    dup_auth.append(
        header::AUTHORIZATION,
        HeaderValue::from_static("Bearer tok1"),
    );
    dup_auth.append(
        header::AUTHORIZATION,
        HeaderValue::from_static("Bearer tok2"),
    );
    assert_eq!(human_bearer(&dup_auth), None);

    for bad in [
        "Basic abc",
        "Bearer ",
        "Bearer bad token",
        &format!("Bearer {}", "a".repeat(16_385)),
    ] {
        let mut h = HeaderMap::new();
        h.insert(header::AUTHORIZATION, HeaderValue::from_str(bad).unwrap());
        assert_eq!(human_bearer(&h), None, "bearer invalide accepté : {bad}");
    }
    let mut good_auth = HeaderMap::new();
    let max_tok = "t".repeat(16_384);
    good_auth.insert(
        header::AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {max_tok}")).unwrap(),
    );
    assert_eq!(human_bearer(&good_auth), Some(max_tok.as_str()));

    // browser_post.
    assert!(browser_post(&Method::POST, "/auth/oidc/start"));
    assert!(browser_post(&Method::POST, "/auth/oidc/logout"));
    assert!(!browser_post(&Method::GET, "/auth/oidc/start"));
    assert!(!browser_post(&Method::POST, "/auth/oidc/callback"));

    // same_origin & public_status_origin.
    let origin = "https://app.example.invalid";
    let mut ok_origin = HeaderMap::new();
    ok_origin.insert(header::ORIGIN, HeaderValue::from_static(origin));
    ok_origin.insert("sec-fetch-site", HeaderValue::from_static("same-origin"));
    ok_origin.insert("sec-fetch-mode", HeaderValue::from_static("cors"));
    assert!(same_origin(&ok_origin, origin));
    assert!(public_status_origin(&ok_origin, origin));

    let mut cross = ok_origin.clone();
    cross.insert("sec-fetch-site", HeaderValue::from_static("cross-site"));
    assert!(!same_origin(&cross, origin));
    assert!(!public_status_origin(&cross, origin));

    let mut dup_origin = ok_origin.clone();
    dup_origin.append(header::ORIGIN, HeaderValue::from_static(origin));
    assert!(!same_origin(&dup_origin, origin));
    assert!(!public_status_origin(&dup_origin, origin));

    assert!(!same_origin(&empty, origin));
    assert!(public_status_origin(&empty, origin));

    // secure_cookie_origin (fail-closed sur HTTP non-loopback ou URL invalide).
    assert!(secure_cookie_origin("https://app.example.invalid"));
    assert!(secure_cookie_origin("http://app.example.invalid"));
    assert!(secure_cookie_origin("not-a-url"));
    assert!(!secure_cookie_origin("http://127.0.0.1:18100"));
    assert!(!secure_cookie_origin("http://[::1]:18100"));

    // correlation_cookie : anti-shadow cookie HTTPS vs loopback HTTP + bornes.
    let hex64 = "a".repeat(64);
    let mut https_shadow = HeaderMap::new();
    https_shadow.insert(
        header::COOKIE,
        HeaderValue::from_str(&format!("malformed_no_eq; aiguard_oidc={hex64}")).unwrap(),
    );
    assert_eq!(correlation_cookie(&https_shadow, true).unwrap(), None);
    assert_eq!(
        correlation_cookie(&https_shadow, false).unwrap().as_deref(),
        Some(hex64.as_str())
    );

    let mut https_real = HeaderMap::new();
    https_real.insert(
        header::COOKIE,
        HeaderValue::from_str(&format!("__Host-aiguard_oidc={hex64}")).unwrap(),
    );
    assert_eq!(
        correlation_cookie(&https_real, true).unwrap().as_deref(),
        Some(hex64.as_str())
    );

    // Cookie > 4096 octets, doublon, ou hex non canonique -> 400 invalid_request.
    let mut huge = HeaderMap::new();
    huge.insert(
        header::COOKIE,
        HeaderValue::from_str(&format!("__Host-aiguard_oidc={}", "a".repeat(4097))).unwrap(),
    );
    assert_eq!(
        correlation_cookie(&huge, true).unwrap_err().0,
        StatusCode::BAD_REQUEST
    );

    let mut dup_cookie = HeaderMap::new();
    dup_cookie.insert(
        header::COOKIE,
        HeaderValue::from_str(&format!(
            "__Host-aiguard_oidc={hex64}; __Host-aiguard_oidc={}",
            "b".repeat(64)
        ))
        .unwrap(),
    );
    assert_eq!(
        correlation_cookie(&dup_cookie, true).unwrap_err().0,
        StatusCode::BAD_REQUEST
    );

    let mut upper_hex = HeaderMap::new();
    upper_hex.insert(
        header::COOKIE,
        HeaderValue::from_str(&format!("__Host-aiguard_oidc={}", "A".repeat(64))).unwrap(),
    );
    assert_eq!(
        correlation_cookie(&upper_hex, true).unwrap_err().0,
        StatusCode::BAD_REQUEST
    );

    // valid_response_cookie : set + clear pour secure=true et secure=false, rejet des écarts.
    let set_https = HeaderValue::from_str(&cookie(&hex64, true, false)).unwrap();
    let clr_https = HeaderValue::from_str(&cookie("", true, true)).unwrap();
    let set_http = HeaderValue::from_str(&cookie(&hex64, false, false)).unwrap();
    let clr_http = HeaderValue::from_str(&cookie("", false, true)).unwrap();
    assert!(valid_response_cookie(&set_https, true));
    assert!(valid_response_cookie(&clr_https, true));
    assert!(valid_response_cookie(&set_http, false));
    assert!(valid_response_cookie(&clr_http, false));
    assert!(!valid_response_cookie(&set_http, true));
    assert!(!valid_response_cookie(&set_https, false));
    assert!(!valid_response_cookie(
        &HeaderValue::from_static("other=123"),
        true
    ));
}

#[tokio::test]
async fn cldut_024_gateway_native_json_body_and_provider_error_mapping() {
    // native() : refuse Origin ou sec-fetch-site != "none".
    let empty = HeaderMap::new();
    assert!(native(&empty).is_ok());
    let mut fetch_none = HeaderMap::new();
    fetch_none.insert("sec-fetch-site", HeaderValue::from_static("none"));
    assert!(native(&fetch_none).is_ok());

    let mut with_origin = HeaderMap::new();
    with_origin.insert(
        header::ORIGIN,
        HeaderValue::from_static("https://evil.invalid"),
    );
    assert_eq!(native(&with_origin).unwrap_err().0, StatusCode::FORBIDDEN);

    let mut fetch_same = HeaderMap::new();
    fetch_same.insert("sec-fetch-site", HeaderValue::from_static("same-origin"));
    assert_eq!(native(&fetch_same).unwrap_err().0, StatusCode::FORBIDDEN);

    // json_body : accepte application/json (+ charset=utf-8), rejette query, mauvais/double CT,
    // corps invalide.
    let ok_req = Request::post("/auth/oidc/start")
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .body(Body::from(r#"{"version":1}"#))
        .unwrap();
    let parsed: Version = json_body(ok_req).await.unwrap();
    assert_eq!(parsed.version, 1);

    let ok_plain = Request::post("/auth/oidc/start")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(r#"{"version":1}"#))
        .unwrap();
    assert_eq!(json_body::<Version>(ok_plain).await.unwrap().version, 1);

    let with_query = Request::post("/auth/oidc/start?x=1")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(r#"{"version":1}"#))
        .unwrap();
    assert_eq!(
        json_body::<Version>(with_query).await.err().map(|e| e.0),
        Some(StatusCode::BAD_REQUEST)
    );

    let wrong_ct = Request::post("/auth/oidc/start")
        .header(header::CONTENT_TYPE, "text/plain")
        .body(Body::from(r#"{"version":1}"#))
        .unwrap();
    assert_eq!(
        json_body::<Version>(wrong_ct).await.err().map(|e| e.0),
        Some(StatusCode::BAD_REQUEST)
    );

    let dup_ct = Request::post("/auth/oidc/start")
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(r#"{"version":1}"#))
        .unwrap();
    assert_eq!(
        json_body::<Version>(dup_ct).await.err().map(|e| e.0),
        Some(StatusCode::BAD_REQUEST)
    );

    // provider_error et provider_result.
    assert_eq!(
        provider_error(OidcError::Capacity).0,
        StatusCode::TOO_MANY_REQUESTS
    );
    assert_eq!(
        provider_error(OidcError::TransportUnavailable).0,
        StatusCode::SERVICE_UNAVAILABLE
    );
    assert_eq!(
        provider_error(OidcError::InvalidMetadata).0,
        StatusCode::SERVICE_UNAVAILABLE
    );
    assert_eq!(
        provider_error(OidcError::InvalidKeys).0,
        StatusCode::SERVICE_UNAVAILABLE
    );
    assert_eq!(
        provider_error(OidcError::InvalidToken).0,
        StatusCode::UNAUTHORIZED
    );

    assert_eq!(
        provider_result(OidcError::TransportUnavailable),
        (Outcome::Unknown, Reason::ProviderUnavailable)
    );
    assert_eq!(
        provider_result(OidcError::ProviderRejected),
        (Outcome::Rejected, Reason::ProviderRejected)
    );
    assert_eq!(
        provider_result(OidcError::Capacity),
        (Outcome::Unknown, Reason::Interrupted)
    );
    assert_eq!(
        provider_result(OidcError::InvalidLogin),
        (Outcome::Rejected, Reason::InvalidResponse)
    );
}

#[test]
fn cldut_024_gateway_caller_buckets_rate_windows_and_channel_eviction() {
    // 1. anonymous_caller_bucket : relais de confiance > ConnectInfo IPv4/IPv6 > Host/Origin.
    let mut relayed_req = Request::get("/auth/oidc/start")
        .header(crate::api::RELAY_CLIENT_KEY_HEADER, "client-hash-a")
        .body(Body::empty())
        .unwrap();
    relayed_req
        .extensions_mut()
        .insert(crate::api::TrustedRelayClientKey);
    let b_relay = anonymous_caller_bucket(&relayed_req);

    let mut ipv4_req = Request::get("/auth/oidc/start")
        .body(Body::empty())
        .unwrap();
    ipv4_req
        .extensions_mut()
        .insert(ConnectInfo(SocketAddr::new(
            IpAddr::V4(Ipv4Addr::new(192, 0, 2, 10)),
            44321,
        )));
    let b_v4 = anonymous_caller_bucket(&ipv4_req);

    let mut ipv6_req = Request::get("/auth/oidc/start")
        .body(Body::empty())
        .unwrap();
    ipv6_req
        .extensions_mut()
        .insert(ConnectInfo(SocketAddr::new(
            IpAddr::V6(Ipv6Addr::LOCALHOST),
            44321,
        )));
    let b_v6 = anonymous_caller_bucket(&ipv6_req);

    let origin_req_1 = Request::get("/auth/oidc/start")
        .header(header::HOST, "app.example.invalid")
        .header("user-agent", "UA-1")
        .body(Body::empty())
        .unwrap();
    let origin_req_2 = Request::get("/auth/oidc/start")
        .header(header::HOST, "app.example.invalid")
        .header("user-agent", "UA-2-rotated")
        .body(Body::empty())
        .unwrap();
    let b_orig_1 = anonymous_caller_bucket(&origin_req_1);
    let b_orig_2 = anonymous_caller_bucket(&origin_req_2);
    assert_eq!(
        b_orig_1, b_orig_2,
        "la rotation User-Agent ne doit pas changer le bucket"
    );
    assert_ne!(b_relay, b_v4);
    assert_ne!(b_v4, b_v6);
    assert_ne!(b_v4, b_orig_1);

    // 2. next_window : anonyme, authentifié par principal, limites par tenant et plafond global.
    let now = Instant::now();
    let mut reg = Registry::default();
    for _ in 0..ANONYMOUS_STARTS {
        reg.rate = Some(next_window(&reg, None, None, now).unwrap());
    }
    assert_eq!(
        next_window(&reg, None, None, now).err().map(|e| e.0),
        Some(StatusCode::TOO_MANY_REQUESTS)
    );

    // Un principal authentifié dispose de NATIVE_PRINCIPAL_STARTS (2) dans la même fenêtre.
    reg.rate = Some(next_window(&reg, Some("p1"), None, now).unwrap());
    reg.rate = Some(next_window(&reg, Some("p1"), None, now).unwrap());
    assert_eq!(
        next_window(&reg, Some("p1"), None, now).err().map(|e| e.0),
        Some(StatusCode::TOO_MANY_REQUESTS)
    );

    // Remplir les 6 autres départs authentifiés -> atteint NATIVE_STARTS (8) ET total (16).
    for i in 2..=7 {
        reg.rate = Some(next_window(&reg, Some(&format!("p{i}")), None, now).unwrap());
    }
    assert_eq!(
        next_window(&reg, Some("p8"), None, now).err().map(|e| e.0),
        Some(StatusCode::TOO_MANY_REQUESTS)
    );

    // Nouvelle fenêtre après START_WINDOW : réinitialise, puis teste tenant_limits.
    let later = now + START_WINDOW + Duration::from_millis(10);
    let limits = RegistryTenantLimits::new(["tenant-a".into(), "tenant-b".into()]).unwrap();
    let tenant_a = limits
        .verified_memberships(&["tenant-a".into()])
        .unwrap()
        .keys()
        .next()
        .unwrap();
    reg.tenant_limits = Some(limits);
    // Sans clé tenant connue -> 503 audit_unavailable.
    assert_eq!(
        next_window(&reg, Some("p1"), None, later)
            .err()
            .map(|e| e.0),
        Some(StatusCode::SERVICE_UNAVAILABLE)
    );
    // 2 tenants -> limits.starts() == 4 ; 4 départs (2 par principal) passent, le 5e est 429.
    reg.rate = Some(next_window(&reg, Some("pa1"), Some(tenant_a), later).unwrap());
    reg.rate = Some(next_window(&reg, Some("pa1"), Some(tenant_a), later).unwrap());
    reg.rate = Some(next_window(&reg, Some("pa2"), Some(tenant_a), later).unwrap());
    reg.rate = Some(next_window(&reg, Some("pa2"), Some(tenant_a), later).unwrap());
    assert_eq!(
        next_window(&reg, Some("pa3"), Some(tenant_a), later)
            .err()
            .map(|e| e.0),
        Some(StatusCode::TOO_MANY_REQUESTS)
    );

    // 3. next_anonymous_window : plafond par bucket (ANONYMOUS_BUCKET_STARTS = 4) et global (8).
    let mut anon_reg = Registry::default();
    let bucket_a = [1u8; 16];
    let bucket_b = [2u8; 16];
    for _ in 0..ANONYMOUS_BUCKET_STARTS {
        anon_reg.rate = Some(next_anonymous_window(&anon_reg, bucket_a, now).unwrap());
    }
    assert_eq!(
        next_anonymous_window(&anon_reg, bucket_a, now)
            .err()
            .map(|e| e.0),
        Some(StatusCode::TOO_MANY_REQUESTS)
    );
    for _ in 0..ANONYMOUS_BUCKET_STARTS {
        anon_reg.rate = Some(next_anonymous_window(&anon_reg, bucket_b, now).unwrap());
    }
    assert_eq!(
        next_anonymous_window(&anon_reg, [3u8; 16], now)
            .err()
            .map(|e| e.0),
        Some(StatusCode::TOO_MANY_REQUESTS)
    );

    // 4. evict_unverified_in_channel : évince le plus ancien du bucket le plus occupé dans le
    //    canal ciblé et protège les rafraîchissements natifs authentifiés.
    let mut evict_reg = Registry::default();
    assert!(!evict_unverified_in_channel(
        &mut evict_reg,
        AnonymousChannel::Web,
        None
    ));

    let mk_tx = |order: u64, bucket: [u8; 16]| BrowserTransaction {
        pending: None,
        expected_state: [0u8; 32],
        expected_correlation_token: [0u8; 32],
        transaction_id: Uuid::new_v4(),
        operation_id: Uuid::new_v4(),
        session_id: Uuid::new_v4(),
        created: now,
        admission_order: order,
        caller_bucket: bucket,
    };
    evict_reg.transactions.insert([1u8; 32], mk_tx(1, bucket_b)); // calme (1 entrée)
    evict_reg.transactions.insert([2u8; 32], mk_tx(2, bucket_a)); // bruyant (plus ancienne)
    evict_reg.transactions.insert([3u8; 32], mk_tx(3, bucket_a)); // bruyant (plus récente)

    assert!(evict_unverified_in_channel(
        &mut evict_reg,
        AnonymousChannel::Web,
        None
    ));
    assert!(!evict_reg.transactions.contains_key(&[2u8; 32]));
    assert!(evict_reg.transactions.contains_key(&[1u8; 32]));
    assert!(evict_reg.transactions.contains_key(&[3u8; 32]));

    // Canal natif : une intention avec `previous: Some(...)` (refresh authentifié) est intouchable.
    let protected_id = Uuid::new_v4();
    let unverified_id = Uuid::new_v4();
    evict_reg.native.insert(
        protected_id,
        NativeIntent {
            session_id: Uuid::new_v4(),
            operation_id: Uuid::new_v4(),
            intention: None,
            action: Action::Refresh,
            previous: Some(SessionBinding {
                session_id: Uuid::new_v4(),
                generation: 1,
                kind: SessionKind::NativeCli,
                principal: PrincipalRefV1::HumanOidc {
                    issuer: "https://idp.example.invalid".into(),
                    subject: "alice".into(),
                },
                issuer: "https://idp.example.invalid".into(),
                client_id: "cli-public".into(),
                access_fingerprint: Fingerprint::access_token("synth-access-tok"),
                refresh_fingerprint: None,
                expires_at_unix_seconds: 9_999_999_999,
            }),
            created: now,
            admission_order: 1,
            caller_bucket: bucket_a,
            native_close: None,
            registry_tenant: None,
        },
    );
    evict_reg.native.insert(
        unverified_id,
        NativeIntent {
            session_id: Uuid::new_v4(),
            operation_id: Uuid::new_v4(),
            intention: None,
            action: Action::Login,
            previous: None,
            created: now,
            admission_order: 2,
            caller_bucket: bucket_a,
            native_close: None,
            registry_tenant: None,
        },
    );

    assert!(evict_unverified_in_channel(
        &mut evict_reg,
        AnonymousChannel::Native,
        Some(bucket_a)
    ));
    assert!(!evict_reg.native.contains_key(&unverified_id));
    assert!(evict_reg.native.contains_key(&protected_id));
    // Plus rien d'évictable dans le canal natif.
    assert!(!evict_unverified_in_channel(
        &mut evict_reg,
        AnonymousChannel::Native,
        None
    ));
    assert!(evict_reg.native.contains_key(&protected_id));
}
