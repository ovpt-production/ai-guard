use std::path::Path;

use super::kubernetes_session::{
    EVENT_CLAIM, EVENT_CLOSE, EVENT_RESERVE, EVENT_RESOLVE_UNCERTAIN, EVENT_RESULT, EVENT_SETTLE,
    EVENT_TERMINAL,
};

#[test]
fn cldb_508_docs_ne_revendiquent_pas_les_sessions_k8s_v2_sur_mysql_refusees_au_demarrage() {
    // Vérification sur le vrai code produit : aucun des 7 événements du ledger MySQL
    // n'est accepté par la liste fermée control_delivery_kind.
    for kind in [
        EVENT_RESERVE,
        EVENT_CLOSE,
        EVENT_CLAIM,
        EVENT_RESULT,
        EVENT_RESOLVE_UNCERTAIN,
        EVENT_TERMINAL,
        EVENT_SETTLE,
    ] {
        assert!(
            !crate::audit::control_delivery_kind(kind),
            "Hypothèse CLDB-508 : {kind} ne devrait pas être admis sans câblage complet"
        );
    }

    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let gateway_config = std::fs::read_to_string(root.join("src/gateway_config.rs")).unwrap();
    assert!(
        gateway_config.contains("\"session_reservation_policy\"")
            && gateway_config.contains("requires SQLite storage"),
        "gateway_config.rs refuse les politiques de session Kubernetes sur MySQL"
    );

    let checks: [(&str, &[&str]); 9] = [
        (
            "docs/guides/choosing-your-deployment.md",
            &["OIDC + K8s V2"],
        ),
        ("README.md", &["event-sourced Kubernetes V2 session ledger"]),
        (
            "README.fr.md",
            &["ledger de sessions Kubernetes V2 event-sourcé"],
        ),
        (
            "docs/setup/kubernetes-runtime/README.md",
            &[
                "MySQL owned tenants support Kubernetes V2 sessions",
                "SQLite owned & MySQL owned tenants",
                "`mysql_storage::kubernetes_session::tests` PASS",
            ],
        ),
        (
            "docs/setup/kubernetes-runtime/README.fr.md",
            &[
                "les tenants MySQL owned prennent en charge les sessions Kubernetes V2",
                "Tenants SQLite owned et MySQL owned",
                "`mysql_storage::kubernetes_session::tests` PASS",
            ],
        ),
        (
            "docs/providers-backends-matrix.md",
            &[
                "Kubernetes V2 sessions (`control.kubernetes.session.mysql.*`)",
                "K8s V2 sessions, and ACID audit storage",
            ],
        ),
        (
            "docs/engineering/PRODUCTION_READINESS.md",
            &[
                "ledger de sessions Kubernetes V2 event-sourcé ACID ajouté sur `MysqlAuditStore` (`control.kubernetes.session.mysql.*`, zéro DDL runtime, formats 14/15),",
            ],
        ),
        (
            "docs/V1-SIGN-OFF-REPORT.md",
            &["les lectures humaines OIDC/locales, les sessions K8s V2 et l'audit ACID"],
        ),
        (
            "src/mysql_storage/kubernetes_session.rs",
            &["inside `MysqlAuditStore`'s ACID\n//! transaction (under `LOCK_STATE`"],
        ),
    ];

    let mut violations = Vec::new();
    for (rel, forbidden_phrases) in checks {
        let content = std::fs::read_to_string(root.join(rel))
            .unwrap_or_else(|e| panic!("lecture impossible de {rel}: {e}"));
        for phrase in forbidden_phrases {
            if content.contains(phrase) {
                violations.push(format!(
                    "{rel} contient encore la promesse fausse: {phrase}"
                ));
            }
        }
    }

    assert!(
        violations.is_empty(),
        "CLDB-508: la documentation annonce encore les sessions Kubernetes V2 comme prises en charge sur MySQL alors que la passerelle les refuse au démarrage :\n{}",
        violations.join("\n")
    );
}
