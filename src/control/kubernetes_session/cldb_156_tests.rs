//! CLDB-156: `KubernetesSessionDeadlineArmV2` must allow an absent/empty
//! `enforcer_receipt_sha256` (omitting it in JSON), remain backward-compatible
//! with historical 64-hex receipts, and still reject malformed non-empty values.
use super::*;

#[test]
fn cldb_156_recu_facultatif_omis_en_json_et_compatibilite_retroactive() {
    let honest = KubernetesSessionDeadlineArmV2 {
        version: 1,
        arm_id: ARM.into(),
        deadline_at: "2099-11-21T19:10:00.000Z".into(),
        enforcer_receipt_sha256: String::new(),
    };
    assert!(
        honest.validate().is_ok(),
        "levée sans faux reçu d’enforcer refusée par le contrat : {:?}",
        honest.validate().err()
    );
    let serialized = serde_json::to_value(&honest).unwrap();
    assert!(
        serialized.get("enforcer_receipt_sha256").is_none(),
        "enforcer_receipt_sha256 vide doit être omis du JSON d’audit : {serialized}"
    );
    let roundtrip: KubernetesSessionDeadlineArmV2 =
        serde_json::from_value(serialized).expect("désérialisation sans enforcer_receipt_sha256");
    assert_eq!(roundtrip, honest);

    let legacy: KubernetesSessionDeadlineArmV2 = serde_json::from_str(&format!(
        r#"{{"version":1,"arm_id":"{ARM}","deadline_at":"2026-11-21T19:10:00.000Z","enforcer_receipt_sha256":"{}"}}"#,
        "c".repeat(64)
    ))
    .unwrap();
    assert!(legacy.validate().is_ok());

    let bad = KubernetesSessionDeadlineArmV2 {
        enforcer_receipt_sha256: "not-hex".into(),
        ..honest
    };
    assert!(bad.validate().is_err());
}
