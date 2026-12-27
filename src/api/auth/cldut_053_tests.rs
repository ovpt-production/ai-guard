//! CLDUT-053 : contrôle des jetons Bearer et de l'index de crédentiels (`src/api/auth.rs`).
use super::*;
use axum::http::HeaderValue;

#[test]
fn cldut_053_bearer_refuse_doublons_espaces_et_jetons_hors_borne() {
    assert!(!valid_credential(""));
    assert!(valid_credential(&"k".repeat(MAX_CREDENTIAL_BYTES)));
    assert!(!valid_credential(&"k".repeat(MAX_CREDENTIAL_BYTES + 1)));
    assert!(!valid_credential("abc def"));
    assert!(!valid_credential("abc\tdef"));
    assert!(!valid_credential("abc\ndef"));

    let mut headers = HeaderMap::new();
    assert_eq!(bearer(&headers), None);

    headers.insert(header::AUTHORIZATION, HeaderValue::from_static("Basic abc"));
    assert_eq!(bearer(&headers), None);

    headers.insert(header::AUTHORIZATION, HeaderValue::from_static("Bearer "));
    assert_eq!(bearer(&headers), None);

    headers.insert(
        header::AUTHORIZATION,
        HeaderValue::from_static("Bearer tok with-space"),
    );
    assert_eq!(bearer(&headers), None);

    headers.insert(
        header::AUTHORIZATION,
        HeaderValue::from_bytes(b"Bearer \xff").unwrap(),
    );
    assert_eq!(bearer(&headers), None);

    headers.insert(
        header::AUTHORIZATION,
        HeaderValue::from_static("Bearer tok-valide-1"),
    );
    assert_eq!(bearer(&headers), Some("tok-valide-1"));

    // Deux en-têtes Authorization : ambiguïté refusée même si le premier est valide.
    headers.append(
        header::AUTHORIZATION,
        HeaderValue::from_static("Bearer tok-valide-2"),
    );
    assert_eq!(bearer(&headers), None);
}

#[test]
fn cldut_053_credential_index_refuse_configuration_ambigue_ou_incomplete() {
    let ordre = vec!["tenant-a".to_owned(), "tenant-b".to_owned()];
    let entree = |tenant_id: &'static str, role: CredentialRole, token: &'static str| {
        ControlCredentialInput {
            tenant_id,
            role,
            token,
        }
    };

    // Nominal : deux tenants, quatre jetons distincts.
    let index = CredentialIndex::from_configured_inputs(
        &ordre,
        [
            entree("tenant-a", CredentialRole::Runner, "val-run-a"),
            entree("tenant-a", CredentialRole::Viewer, "val-view-a"),
            entree("tenant-b", CredentialRole::Runner, "val-run-b"),
            entree("tenant-b", CredentialRole::Viewer, "val-view-b"),
        ]
        .into_iter(),
    )
    .unwrap();
    let bind_a = index.lookup("val-run-a").unwrap();
    assert_eq!(bind_a.tenant_index, 0);
    assert!(bind_a.role == CredentialRole::Runner);
    assert_eq!(bind_a.role.as_str(), "runner");
    let bind_b = index.lookup("val-view-b").unwrap();
    assert_eq!(bind_b.tenant_index, 1);
    assert!(bind_b.role == CredentialRole::Viewer);
    assert_eq!(bind_b.role.as_str(), "viewer");
    assert!(index.lookup("inconnu").is_none());

    // Liste vide ou > 256 tenants.
    assert!(CredentialIndex::from_configured_inputs(&[], std::iter::empty()).is_err());
    let trop: Vec<String> = (0..257).map(|i| format!("tenant-{i}")).collect();
    assert!(CredentialIndex::from_configured_inputs(&trop, std::iter::empty()).is_err());

    // Tenant invalide ou dupliqué.
    assert!(
        CredentialIndex::from_configured_inputs(&["BAD TENANT".into()], std::iter::empty())
            .is_err()
    );
    assert!(
        CredentialIndex::from_configured_inputs(
            &["tenant-a".into(), "tenant-a".into()],
            std::iter::empty(),
        )
        .is_err()
    );

    // Tenant inconnu dans les entrées.
    assert!(
        CredentialIndex::from_configured_inputs(
            &["tenant-a".into()],
            [entree("tenant-inconnu", CredentialRole::Runner, "val-1")].into_iter(),
        )
        .is_err()
    );

    // Jeton invalide ou couple (tenant, rôle) dupliqué.
    assert!(
        CredentialIndex::from_configured_inputs(
            &["tenant-a".into()],
            [
                entree("tenant-a", CredentialRole::Runner, "val invalide"),
                entree("tenant-a", CredentialRole::Viewer, "val-2"),
            ]
            .into_iter(),
        )
        .is_err()
    );
    assert!(
        CredentialIndex::from_configured_inputs(
            &["tenant-a".into()],
            [
                entree("tenant-a", CredentialRole::Runner, "val-1"),
                entree("tenant-a", CredentialRole::Runner, "val-2"),
            ]
            .into_iter(),
        )
        .is_err()
    );

    // Même jeton partagé entre deux rôles / deux tenants : collision refusée.
    assert!(
        CredentialIndex::from_configured_inputs(
            &ordre,
            [
                entree("tenant-a", CredentialRole::Runner, "val-commun"),
                entree("tenant-a", CredentialRole::Viewer, "val-view-a"),
                entree("tenant-b", CredentialRole::Runner, "val-commun"),
                entree("tenant-b", CredentialRole::Viewer, "val-view-b"),
            ]
            .into_iter(),
        )
        .is_err()
    );

    // Configuration incomplète (rôle viewer manquant).
    assert!(
        CredentialIndex::from_configured_inputs(
            &["tenant-a".into()],
            [entree("tenant-a", CredentialRole::Runner, "val-1")].into_iter(),
        )
        .is_err()
    );
}
