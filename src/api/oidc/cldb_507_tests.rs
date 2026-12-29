use super::*;

#[test]
fn cldb_507_allows_str_echoue_ferme_sur_identifiant_non_uuid_ou_nil() {
    let finance_id = Uuid::parse_str("11111111-1111-4111-8111-111111111111").unwrap();
    let other_id = Uuid::parse_str("22222222-2222-4222-8222-222222222222").unwrap();
    let allowed = AuthorizedDataWorkspacesV1 {
        allowed_slugs: ["finance", "ops", "public"]
            .into_iter()
            .map(String::from)
            .collect(),
        allowed_ids: [finance_id].into_iter().collect(),
        matched_claim_paths: vec!["groups".to_owned()],
    };

    assert!(
        !allowed.allows_str(Some("not-a-uuid"), None),
        "CLDB-507: un data_workspace_id non-UUID ne doit jamais replier vers l'espace public"
    );
    assert!(
        !allowed.allows_str(Some("not-a-uuid"), Some("forbidden")),
        "CLDB-507: un data_workspace_id non-UUID avec slug interdit doit échouer fermé"
    );
    assert!(
        !allowed.allows_str(Some("not-a-uuid"), Some("public")),
        "CLDB-507: un data_workspace_id non-UUID doit échouer fermé même avec slug public"
    );
    assert!(
        !allowed.allows_str(Some(""), None),
        "CLDB-507: un data_workspace_id vide doit échouer fermé"
    );
    let nil_str = Uuid::nil().to_string();
    assert!(
        !allowed.allows_str(Some(&nil_str), Some("finance")),
        "CLDB-507: un UUID nil doit échouer fermé même si le slug appartient au périmètre"
    );
    assert!(
        !allowed.allows(Some(Uuid::nil()), Some("finance")),
        "CLDB-507: allows(Some(Uuid::nil()), ...) doit aussi échouer fermé"
    );
    for malformed in [
        " 11111111-1111-4111-8111-111111111111 ",
        "data_workspace:11111111-1111-4111-8111-111111111111",
        "00000000000000000000000000000000",
        "{00000000-0000-0000-0000-000000000000}",
    ] {
        assert!(
            !allowed.allows_str(Some(malformed), Some("finance")),
            "CLDB-507: format non canonique ou nil ({malformed}) doit échouer fermé"
        );
    }

    // Témoins nominaux préservés
    assert!(allowed.allows_str(None, None));
    assert!(allowed.allows_str(Some(&finance_id.to_string()), None));
    assert!(allowed.allows_str(Some(&other_id.to_string()), Some("finance")));
    assert!(!allowed.allows_str(Some(&other_id.to_string()), Some("forbidden")));

    let no_public = AuthorizedDataWorkspacesV1 {
        allowed_slugs: ["finance"].into_iter().map(String::from).collect(),
        allowed_ids: [finance_id].into_iter().collect(),
        matched_claim_paths: vec!["groups".to_owned()],
    };
    assert!(!no_public.allows_str(None, None));
}
