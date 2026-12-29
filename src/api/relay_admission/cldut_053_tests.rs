//! CLDUT-053 : traduction d'erreurs et validation de chemin de `src/api/relay_admission.rs`.
use super::*;

#[test]
fn cldut_053_relay_admission_failure_et_path_traduisent_chaque_variante() {
    for (err, attendu_statut, attendu_code) in [
        (
            RelayAdmissionFailure::InvalidRequest,
            StatusCode::BAD_REQUEST,
            "invalid_relay_channel_request",
        ),
        (
            RelayAdmissionFailure::Conflict,
            StatusCode::CONFLICT,
            "relay_channel_conflict",
        ),
        (
            RelayAdmissionFailure::Forbidden,
            StatusCode::FORBIDDEN,
            "relay_channel_forbidden",
        ),
        (
            RelayAdmissionFailure::NotFound,
            StatusCode::NOT_FOUND,
            "relay_channel_not_found",
        ),
        (
            RelayAdmissionFailure::Capacity,
            StatusCode::TOO_MANY_REQUESTS,
            "relay_channel_capacity",
        ),
    ] {
        let (statut, Json(corps)) = failure(err.into());
        assert_eq!(statut, attendu_statut);
        assert_eq!(corps["error"]["code"], attendu_code);
    }

    // Erreur générique : jamais d'information interne exposée.
    let (statut, Json(corps)) = failure(anyhow::anyhow!("erreur interne sql"));
    assert_eq!(statut, StatusCode::SERVICE_UNAVAILABLE);
    assert!(!corps.to_string().contains("sql"));

    // Erreur de capacité d'audit propagée avec son statut 429 et son code métier.
    let (statut_cap, Json(corps_cap)) =
        failure(AuditCapacityFailureV1::OrdinaryWriteBudgetExhausted.into());
    assert_eq!(statut_cap, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(corps_cap["error"]["code"], "audit_write_budget_exhausted");

    // path() : égalité exacte requise.
    assert!(path("chan-1", "chan-1").is_ok());
    let (statut_path, Json(corps_path)) = path("chan-1", "chan-2").unwrap_err();
    assert_eq!(statut_path, StatusCode::BAD_REQUEST);
    assert_eq!(corps_path["error"]["code"], "invalid_relay_channel_request");

    // parse() : OK retourne la valeur interne.
    assert_eq!(parse::<u32>(Ok(Json(42))).unwrap(), 42);
}
