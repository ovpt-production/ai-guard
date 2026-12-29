//! CLDB-156: `build_deadline_arm` must not fabricate an `enforcer_receipt_sha256`
//! from public fields when no independent deadline enforcer exists.
use super::*;

#[test]
fn cldb_156_cli_ne_fabrique_aucun_recu_d_enforcer() {
    let arm = build_deadline_arm("11111111-1111-4111-8111-111111111111", 300);
    let mut forged = Sha256::new();
    forged.update(b"ai-guard:kubernetes-session-deadline-arm:v2\0");
    forged.update(b"11111111-1111-4111-8111-111111111111\0");
    forged.update(arm.arm_id.as_bytes());
    forged.update(b"\0");
    forged.update(arm.deadline_at.as_bytes());
    let forged_hex = hex::encode(forged.finalize());
    let json_arm = serde_json::to_value(&arm).unwrap();
    assert!(
        arm.enforcer_receipt_sha256.is_empty()
            && arm.enforcer_receipt_sha256 != forged_hex
            && json_arm.get("enforcer_receipt_sha256").is_none(),
        "la CLI a fabriqué un faux enforcer_receipt_sha256 : {json_arm}"
    );
}
