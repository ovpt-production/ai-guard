//! CLDUT-048 : validation pure de `src/gateway_config/human_sources.rs` —
//! modes humains V1, filtrage des erreurs de démarrage sans fuite de chemin et résolution publique.
use super::*;

#[test]
fn cldut_048_validate_human_mode_et_owned_startup_refused_ferment_les_modes_obsoletes() {
    let manifest = Path::new("/etc/aiguard/manifest.json");
    let tenants = Path::new("/etc/aiguard/tenants.json");
    let envelope = Path::new("/etc/aiguard/envelope.json");

    // Mode owned_sources valide ssi manifest + tenants présents et aucune enveloppe technique.
    assert!(validate_human_mode("owned_sources", Some(manifest), None, Some(tenants)).is_ok());
    assert!(
        validate_human_mode(
            "owned_sources",
            Some(manifest),
            Some(envelope),
            Some(tenants)
        )
        .is_err()
    );
    assert!(validate_human_mode("owned_sources", None, None, Some(tenants)).is_err());
    assert!(validate_human_mode("owned_sources", Some(manifest), None, None).is_err());
    assert!(validate_human_mode("legacy", Some(manifest), None, Some(tenants)).is_err());
    assert!(validate_human_mode("inconnu", Some(manifest), None, Some(tenants)).is_err());

    // owned_startup_refused : préserve les refus typés, masque tout détail de chemin interne.
    let e_oidc = owned_startup_refused(OwnedMysqlOidcUnavailable.into());
    assert!(e_oidc.is::<OwnedMysqlOidcUnavailable>());
    assert_eq!(
        OwnedMysqlOidcUnavailable.code(),
        "owned_mysql_oidc_unavailable"
    );
    assert!(e_oidc.to_string().contains("owned_mysql_oidc_unavailable"));

    let e_maint = owned_startup_refused(OwnedMysqlMaintenanceUnavailable.into());
    assert!(e_maint.is::<OwnedMysqlMaintenanceUnavailable>());
    assert_eq!(
        OwnedMysqlMaintenanceUnavailable.code(),
        "owned_mysql_maintenance_unavailable"
    );
    assert!(
        e_maint
            .to_string()
            .contains("owned_mysql_maintenance_unavailable")
    );

    let e_cred = owned_startup_refused(OwnedTechnicalCredentialRefused.into());
    assert!(e_cred.is::<OwnedTechnicalCredentialRefused>());

    let e_contended = owned_startup_refused(
        anyhow::Error::new(agentsandbox::human_authority::HumanAuthorityFailure::OwnerContended)
            .context("/secret/private/path.sqlite"),
    );
    assert!(e_contended.chain().any(|c| c.downcast_ref()
        == Some(&agentsandbox::human_authority::HumanAuthorityFailure::OwnerContended)));
    assert!(!format!("{e_contended:#}").contains("/secret/private/path.sqlite"));

    let e_mismatch = owned_startup_refused(anyhow::Error::new(
        agentsandbox::human_authority::HumanAuthorityFailure::StorageBindingMismatch,
    ));
    assert!(e_mismatch.chain().any(|c| {
        c.downcast_ref()
            == Some(&agentsandbox::human_authority::HumanAuthorityFailure::StorageBindingMismatch)
    }));

    let e_interne = owned_startup_refused(anyhow::anyhow!("échec interne /var/lib/secret.db"));
    assert_eq!(e_interne.to_string(), OWNED_STARTUP_REFUSED);
    assert!(!e_interne.to_string().contains("/var/lib/secret.db"));
}
