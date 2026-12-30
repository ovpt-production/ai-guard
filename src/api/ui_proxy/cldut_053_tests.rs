//! CLDUT-053 : garde-fous purs du proxy Web UI (`src/api/ui_proxy.rs`) — RFC 6455,
//! chemins et UUID canoniques, en-têtes de sécurité, confinement des cookies et redirections
//! Location, filtrage hop-by-hop / x-aiguard-*, formulaire d'échange et signatures HMAC.
use super::*;

#[test]
fn cldut_053_ui_proxy_chemins_uuid_ws_et_en_tetes_securite() {
    // Vecteur normatif RFC 6455 §1.3.
    assert_eq!(
        derive_ws_accept_key(b"dGhlIHNhbXBsZSBub25jZQ=="),
        "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
    );

    // Templates et chemins UI proxy.
    for tpl in [
        UI_PROXY_EXCHANGE_TEMPLATE,
        UI_PROXY_ROOT_TEMPLATE,
        UI_PROXY_INDEX_TEMPLATE,
        UI_PROXY_WILDCARD_TEMPLATE,
    ] {
        assert!(is_ui_proxy_template(tpl), "{tpl}");
    }
    assert!(!is_ui_proxy_template("/api/v1/health"));

    let ws_id = Uuid::parse_str("11111111-2222-4333-8444-5555555555aa").unwrap();
    assert!(is_ui_proxy_path("/ui-proxy/workspaces"));
    assert!(is_ui_proxy_path(&format!(
        "/ui-proxy/workspaces/{ws_id}/app"
    )));
    assert!(!is_ui_proxy_path("/ui-proxy/workspaces-autre"));
    assert!(!is_ui_proxy_path("/api/v1/workspaces"));

    assert_eq!(
        workspace_id_from_path(&format!("/ui-proxy/workspaces/{ws_id}/assets/a.js")),
        Some(ws_id)
    );
    assert_eq!(
        workspace_id_from_path(&format!("/ui-proxy/workspaces/{ws_id}")),
        Some(ws_id)
    );
    assert_eq!(
        workspace_id_from_path("/ui-proxy/workspaces/00000000-0000-0000-0000-000000000000/"),
        None,
        "UUID nul refusé"
    );
    assert_eq!(
        workspace_id_from_path(&format!(
            "/ui-proxy/workspaces/{}/",
            ws_id.to_string().to_uppercase()
        )),
        None,
        "UUID en majuscules non canonique refusé"
    );
    assert_eq!(workspace_id_from_path("/ui-proxy/workspaces"), None);

    // Construction du chemin amont sans doubles barres et avec query non vide seulement.
    assert_eq!(build_upstream_target_path("", None), "/");
    assert_eq!(
        build_upstream_target_path("///api/events", Some("")),
        "/api/events"
    );
    assert_eq!(
        build_upstream_target_path("assets/app.js", Some("v=1")),
        "/assets/app.js?v=1"
    );

    // En-têtes de sécurité : no-store par défaut, mais préserve un Cache-Control explicite.
    let mut r_defaut = StatusCode::OK.into_response();
    apply_ui_proxy_security_headers(&mut r_defaut);
    assert_eq!(r_defaut.headers()["x-content-type-options"], "nosniff");
    assert_eq!(r_defaut.headers()["referrer-policy"], "no-referrer");
    assert_eq!(r_defaut.headers()["x-frame-options"], "DENY");
    assert_eq!(r_defaut.headers()[header::CACHE_CONTROL], "no-store");

    let mut r_cache = (
        StatusCode::OK,
        [(header::CACHE_CONTROL, "private, max-age=60")],
    )
        .into_response();
    apply_ui_proxy_security_headers(&mut r_cache);
    assert_eq!(
        r_cache.headers()[header::CACHE_CONTROL],
        "private, max-age=60"
    );

    // Traduction des erreurs d'accès.
    assert_eq!(
        invalid_workspace_id_response().status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        access_error_response(UiProxyAccessError::Unauthorized("missing")).status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        access_error_response(UiProxyAccessError::Forbidden("idor")).status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        access_error_response(UiProxyAccessError::Unavailable("down")).status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
}

#[test]
fn cldut_053_ui_proxy_cookies_confinement_dws_et_formulaire_echange() {
    let ws_id = Uuid::parse_str("11111111-2222-4333-8444-5555555555aa").unwrap();
    let dws_id = Uuid::parse_str("22222222-3333-4444-8555-666666666666").unwrap();

    // Cookie strictement confiné au workspace, Secure, HttpOnly, SameSite=Strict.
    let cookie = build_session_cookie_header(ws_id, "sess-val-1").unwrap();
    let s = cookie.to_str().unwrap();
    assert!(s.contains(&format!("{UI_PROXY_COOKIE_NAME}=sess-val-1")));
    assert!(s.contains(&format!("Path={UI_PROXY_PATH_PREFIX}/{ws_id};")));
    assert!(s.contains("Secure; HttpOnly; SameSite=Strict;"));
    assert!(build_session_cookie_header(ws_id, "bad\r\nval").is_none());

    // Extraction multi-cookie OPUS-195 : ignore vide, > 256, non UTF-8, autres noms ; borne à 32.
    let mut headers = HeaderMap::new();
    headers.append(
        header::COOKIE,
        HeaderValue::from_bytes(b"\xff=bad").unwrap(),
    );
    let trop_long = "x".repeat(257);
    headers.append(
        header::COOKIE,
        HeaderValue::from_str(&format!(
            "other=1; {UI_PROXY_COOKIE_NAME}=; {UI_PROXY_COOKIE_NAME}={trop_long}; {UI_PROXY_COOKIE_NAME}=first; {UI_PROXY_COOKIE_NAME}=second"
        ))
        .unwrap(),
    );
    assert_eq!(extract_session_cookies(&headers), vec!["first", "second"]);

    let mut flooded = HeaderMap::new();
    let forty = (0..40)
        .map(|i| format!("{UI_PROXY_COOKIE_NAME}=c{i}"))
        .collect::<Vec<_>>()
        .join("; ");
    flooded.insert(header::COOKIE, HeaderValue::from_str(&forty).unwrap());
    let extraits = extract_session_cookies(&flooded);
    assert_eq!(extraits.len(), MAX_SESSION_COOKIE_CANDIDATES);
    assert_eq!(extraits[0], "c0");
    assert_eq!(extraits[31], "c31");

    // En-tête X-Data-Workspace-Id optionnel, unique et canonique.
    let mut hdr_dws = HeaderMap::new();
    assert_eq!(extract_optional_data_workspace_header(&hdr_dws), Ok(None));
    hdr_dws.insert(
        crate::observability::HEADER_DATA_WORKSPACE_ID,
        HeaderValue::from_str(&dws_id.to_string()).unwrap(),
    );
    assert_eq!(
        extract_optional_data_workspace_header(&hdr_dws),
        Ok(Some(dws_id))
    );
    hdr_dws.append(
        crate::observability::HEADER_DATA_WORKSPACE_ID,
        HeaderValue::from_str(&dws_id.to_string()).unwrap(),
    );
    assert_eq!(
        extract_optional_data_workspace_header(&hdr_dws),
        Err("duplicate_data_workspace_id")
    );
    let mut hdr_bad = HeaderMap::new();
    hdr_bad.insert(
        crate::observability::HEADER_DATA_WORKSPACE_ID,
        HeaderValue::from_static("00000000-0000-0000-0000-000000000000"),
    );
    assert_eq!(
        extract_optional_data_workspace_header(&hdr_bad),
        Err("invalid_data_workspace_id")
    );
    hdr_bad.insert(
        crate::observability::HEADER_DATA_WORKSPACE_ID,
        HeaderValue::from_bytes(b"\xff").unwrap(),
    );
    assert_eq!(
        extract_optional_data_workspace_header(&hdr_bad),
        Err("invalid_data_workspace_id")
    );

    // Décodage et validation du formulaire POST _auth/exchange.
    assert_eq!(decode_form_component("a+b%2Dc").unwrap(), "a b-c");
    assert!(decode_form_component("a%2").is_err());
    assert!(decode_form_component("a%ZZ").is_err());
    assert!(decode_form_component("%FF").is_err());

    let parsed =
        parse_exchange_form_body(format!("&ticket=t%2B1&data_workspace_id={dws_id}").as_bytes())
            .unwrap();
    assert_eq!(parsed.ticket, "t+1");
    assert_eq!(parsed.data_workspace_id, Some(dws_id));
    let sans_dws = parse_exchange_form_body(b"ticket=t1&data_workspace_id=  ").unwrap();
    assert_eq!(sans_dws.data_workspace_id, None);

    let dup_dws = format!("ticket=a&data_workspace_id={dws_id}&data_workspace_id={dws_id}");
    for bad_form in [
        &b"\xff"[..],
        b"ticket",
        b"ticket=",
        b"ticket=a&ticket=b",
        dup_dws.as_bytes(),
        b"ticket=a&data_workspace_id=00000000-0000-0000-0000-000000000000",
        b"ticket=a&extra=1",
    ] {
        assert!(parse_exchange_form_body(bad_form).is_err());
    }
}

#[test]
fn cldut_053_ui_proxy_filtrage_en_tetes_location_confine_et_identite_signee() {
    // En-têtes de requête dépouillés (tous les x-aiguard-* quelle que soit la casse, auth/cookie, hop-by-hop).
    for h in [
        "X-AiGuard-Tenant-Id",
        "x-aiguard-owner-principal",
        "Host",
        "Cookie",
        "Authorization",
        "Connection",
        "Keep-Alive",
        "Proxy-Authenticate",
        "Proxy-Authorization",
        "Proxy-Connection",
        "TE",
        "Trailer",
        "Transfer-Encoding",
        "Upgrade",
        "Sec-WebSocket-Key",
        "Sec-WebSocket-Version",
        "Sec-WebSocket-Extensions",
    ] {
        assert!(is_hop_by_hop_or_stripped_request_header(h), "{h}");
    }
    assert!(!is_hop_by_hop_or_stripped_request_header("accept"));
    assert!(!is_hop_by_hop_or_stripped_request_header("content-type"));

    // Liste blanche de réponse amont OPUS-033 + confinement strict de Location.
    let ws = "11111111-2222-4333-8444-5555555555aa";
    let autre = "99999999-2222-4333-8444-555555555555";
    let req_path = format!("/ui-proxy/workspaces/{ws}/dir/page");
    let prefix = format!("/ui-proxy/workspaces/{ws}/");

    for ok_hdr in [
        "content-type",
        "content-length",
        "content-encoding",
        "content-language",
        "content-disposition",
        "content-range",
        "accept-ranges",
        "cache-control",
        "etag",
        "last-modified",
        "expires",
        "vary",
        "retry-after",
    ] {
        assert!(
            forwarded_upstream_response_header(
                &HeaderName::from_static(ok_hdr),
                &HeaderValue::from_static("val"),
                &req_path,
                &prefix,
            ),
            "{ok_hdr}"
        );
    }
    for interdit in [
        "set-cookie",
        "content-security-policy",
        "x-frame-options",
        "service-worker-allowed",
        "clear-site-data",
        "access-control-allow-origin",
        "refresh",
        "link",
    ] {
        assert!(
            !forwarded_upstream_response_header(
                &HeaderName::from_static(interdit),
                &HeaderValue::from_static("val"),
                &req_path,
                &prefix,
            ),
            "{interdit} ne doit jamais être relayé"
        );
    }

    // Location : relatif dans le workspace accepté ; évasion, autre origine, sibling ou // refusés.
    let check_loc = |loc: &str| {
        forwarded_upstream_response_header(
            &header::LOCATION,
            &HeaderValue::from_str(loc).unwrap(),
            &req_path,
            &prefix,
        )
    };
    assert!(check_loc("next"));
    assert!(check_loc(&format!("/ui-proxy/workspaces/{ws}/login")));
    assert!(!check_loc(&format!("/ui-proxy/workspaces/{autre}/login")));
    assert!(!check_loc("/auth/oidc/login"));
    assert!(!check_loc("../../autre/page"));
    assert!(!check_loc("https://evil.example/phish"));
    assert!(!check_loc("//evil.example/phish"));
    assert!(!forwarded_upstream_response_header(
        &header::LOCATION,
        &HeaderValue::from_bytes(b"\xff").unwrap(),
        &req_path,
        &prefix,
    ));

    // En-têtes d'identité signés HMAC : champs dws optionnels inclus ssi présents.
    let tenant = Uuid::parse_str("33333333-4444-4555-8666-777777777777").unwrap();
    let dws = Uuid::parse_str("44444444-5555-4666-8777-888888888888").unwrap();
    let session = VerifiedUiProxySessionV1 {
        session_id: Uuid::new_v4(),
        workspace_id: Uuid::parse_str(ws).unwrap(),
        installation_id: Uuid::new_v4(),
        tenant_id: tenant,
        owner_principal_id: "alice@example.invalid".into(),
        owner_display_name: "Alice".into(),
        generation: 3,
        internal_ui_endpoint: "http://127.0.0.1:3000".into(),
        proxy_hmac_key: vec![0x42; 32],
        expires_at: i64::MAX,
        data_workspace_id: Some(dws),
        data_workspace_slug: Some("equipe-a".into()),
    };
    let signed = signed_request_headers_v3(
        &session,
        1_700_000_000,
        "POST",
        "/api/v1/query?scope=a",
        b"{\"q\":\"hello\"}",
    )
    .unwrap();
    assert!(
        signed
            .iter()
            .any(|(k, v)| *k == "x-aiguard-tenant-id" && v == &tenant.to_string())
    );
    assert!(
        signed
            .iter()
            .any(|(k, v)| *k == "x-aiguard-data-workspace-id" && v == &dws.to_string())
    );
    assert!(
        signed
            .iter()
            .any(|(k, v)| *k == "x-aiguard-data-workspace-slug" && v == "equipe-a")
    );
    assert!(
        signed
            .iter()
            .any(|(k, v)| *k == HEADER_AIGUARD_AUTH_VERSION && v == AIGUARD_PROXY_AUTH_VERSION_V3)
    );
    let nonce = signed
        .iter()
        .find(|(k, _)| *k == HEADER_AIGUARD_NONCE)
        .map(|(_, v)| v.as_str())
        .expect("v3 nonce header");
    assert_eq!(nonce.len(), 32);
    let body_sha = signed
        .iter()
        .find(|(k, _)| *k == HEADER_AIGUARD_BODY_SHA256)
        .map(|(_, v)| v.as_str())
        .expect("v3 body sha256 header");
    assert_eq!(body_sha, sha256_hex_lowercase(b"{\"q\":\"hello\"}"));
    let sig = signed
        .iter()
        .find(|(k, _)| *k == "x-aiguard-auth-sig")
        .map(|(_, v)| v.as_str())
        .expect("v3 auth sig");
    assert!(
        crate::aifm::persistent_workspaces::verify_proxy_request_signature_v3(
            &session.proxy_hmac_key,
            tenant,
            &session.owner_principal_id,
            &session.owner_display_name,
            session.workspace_id,
            Some(dws),
            session.generation,
            1_700_000_000,
            nonce,
            "POST",
            "/api/v1/query?scope=a",
            body_sha,
            sig,
        )
    );
    // Changing method, target, or body digest MUST fail closed.
    assert!(
        !crate::aifm::persistent_workspaces::verify_proxy_request_signature_v3(
            &session.proxy_hmac_key,
            tenant,
            &session.owner_principal_id,
            &session.owner_display_name,
            session.workspace_id,
            Some(dws),
            session.generation,
            1_700_000_000,
            nonce,
            "DELETE",
            "/api/v1/query?scope=a",
            body_sha,
            sig,
        )
    );
    assert!(
        !crate::aifm::persistent_workspaces::verify_proxy_request_signature_v3(
            &session.proxy_hmac_key,
            tenant,
            &session.owner_principal_id,
            &session.owner_display_name,
            session.workspace_id,
            Some(dws),
            session.generation,
            1_700_000_000,
            nonce,
            "POST",
            "/api/v1/other",
            body_sha,
            sig,
        )
    );
    assert!(
        !crate::aifm::persistent_workspaces::verify_proxy_request_signature_v3(
            &session.proxy_hmac_key,
            tenant,
            &session.owner_principal_id,
            &session.owner_display_name,
            session.workspace_id,
            Some(dws),
            session.generation,
            1_700_000_000,
            nonce,
            "POST",
            "/api/v1/query?scope=a",
            crate::aifm::persistent_workspaces::EMPTY_BODY_SHA256_HEX,
            sig,
        )
    );
}
