//! CLDUT-042 : vérification hors ligne des points de contrôle signés — ancre de confiance,
//! enchaînement, fourche, retour arrière, divergence sous la référence, clé hors fenêtre,
//! rotation en attente, genèse de contrôle, documents de clé publique. Tout est en mémoire :
//! les enregistrements sont scellés par de vraies clés Ed25519 dérivées de graines fixes.
use super::{
    ANCHOR_FORMAT, CHAIN_ALGORITHM, MAX_RETAINED_CHECKPOINTS, SIGNATURE_ALGORITHM, STATEMENT_TYPE,
    anchor::{
        APPROVAL_ENDORSED_ROTATION, APPROVAL_INITIAL, AnchorCheckpoint, AnchorKey, AnchorReference,
        TrustAnchor,
    },
    format::{
        CheckpointStatement, ENDORSEMENT_NONE, ENDORSEMENT_RETIRING_KEY, KIND_CHECKPOINT,
        KIND_KEY_ROTATION, Position, RecordSignature, RotationStatement, SignedRecord, Statement,
        ZERO_HASH, encode_base64url, parse_record_file_name,
    },
    keys::{PublicKeyDocument, SigningKey, verify_signature},
    log::{IncompleteRecord, RecordSet, refuse_renamed_records},
    verify::{ChainOutcome, check_records},
};
use ring::signature::KeyPair;

const TENANT: &str = "tenant-a";
const NAMESPACE: &str = "6f1c2a9e-3b7d-4c5e-8f90-1a2b3c4d5e6f";
const CREATED: &str = "2026-11-10T09:00:00.000Z";

/// Clé Ed25519 déterministe : document PKCS#8 v2 construit depuis une graine fixe.
fn cle(graine: u8) -> SigningKey {
    let seed = [graine; 32];
    let pair = ring::signature::Ed25519KeyPair::from_seed_unchecked(&seed).unwrap();
    let mut document = hex::decode("3051020101300506032b657004220420").unwrap();
    document.extend_from_slice(&seed);
    document.extend(hex::decode("812100").unwrap());
    document.extend_from_slice(pair.public_key().as_ref());
    SigningKey::from_pkcs8(&document).unwrap()
}

fn h(c: char) -> String {
    c.to_string().repeat(64)
}

struct Point {
    index: u64,
    precedent: String,
    avant: (u64, String),
    compte: u64,
    tete: String,
    genese: (u64, String),
}

fn point(signataire: &SigningKey, p: Point) -> Statement {
    Statement::Checkpoint(CheckpointStatement {
        statement_type: STATEMENT_TYPE.into(),
        version: 1,
        kind: KIND_CHECKPOINT.into(),
        tenant_id: TENANT.into(),
        namespace_uuid: NAMESPACE.into(),
        log_index: p.index,
        previous_statement_sha256: p.precedent,
        created_at: CREATED.into(),
        signing_key_id: signataire.key_id().into(),
        audit_schema_version: 11,
        chain_algorithm: CHAIN_ALGORITHM.into(),
        event_count: p.compte,
        head_hash: p.tete,
        control_genesis_seq: p.genese.0,
        control_genesis_hash: p.genese.1,
        previous_event_count: p.avant.0,
        previous_head_hash: p.avant.1,
    })
}

fn rotation(
    index: u64,
    precedent: &str,
    sortante: &SigningKey,
    entrante: &SigningKey,
    endossement: &str,
    avant: (u64, String),
) -> Statement {
    Statement::KeyRotation(RotationStatement {
        statement_type: STATEMENT_TYPE.into(),
        version: 1,
        kind: KIND_KEY_ROTATION.into(),
        tenant_id: TENANT.into(),
        namespace_uuid: NAMESPACE.into(),
        log_index: index,
        previous_statement_sha256: precedent.into(),
        created_at: CREATED.into(),
        retiring_key_id: sortante.key_id().into(),
        successor_key_id: entrante.key_id().into(),
        endorsement: endossement.into(),
        previous_event_count: avant.0,
        previous_head_hash: avant.1,
    })
}

fn scelle(statement: Statement, signataires: &[&SigningKey]) -> SignedRecord {
    let bytes = statement.canonical_bytes().unwrap();
    let signatures = signataires.iter().map(|key| key.sign(&bytes)).collect();
    SignedRecord::seal(statement, signatures).unwrap()
}

const TETES: [char; 5] = ['a', 'b', 'c', 'd', 'e'];

/// Journal valide de `n` points signés par `signataire`, genèse (1, 9…9).
fn journal(signataire: &SigningKey, n: u64) -> Vec<SignedRecord> {
    let mut records: Vec<SignedRecord> = Vec::new();
    let mut avant = (0, ZERO_HASH.to_owned());
    for index in 1..=n {
        let precedent = records
            .last()
            .map_or(ZERO_HASH.to_owned(), |r| r.statement_sha256().to_owned());
        let record = scelle(
            point(
                signataire,
                Point {
                    index,
                    precedent,
                    avant: avant.clone(),
                    compte: index * 10,
                    tete: h(TETES[index as usize - 1]),
                    genese: (1, h('9')),
                },
            ),
            &[signataire],
        );
        avant = (index * 10, h(TETES[index as usize - 1]));
        records.push(record);
    }
    records
}

fn cle_ancree(key: &SigningKey, depuis: u64, jusqua: Option<u64>) -> AnchorKey {
    AnchorKey {
        key_id: key.key_id().into(),
        algorithm: SIGNATURE_ALGORITHM.into(),
        public_key: encode_base64url(key.public_key()),
        valid_from_log_index: depuis,
        valid_through_log_index: jusqua,
        approval: APPROVAL_INITIAL.into(),
    }
}

fn ancre(keys: Vec<AnchorKey>, reference: Option<AnchorReference>) -> TrustAnchor {
    TrustAnchor {
        format: ANCHOR_FORMAT.into(),
        revision: 1,
        previous_anchor_sha256: None,
        tenant_id: TENANT.into(),
        namespace_uuid: NAMESPACE.into(),
        keys,
        reference,
        updated_at: CREATED.into(),
    }
}

fn checkpoint_de(record: &SignedRecord) -> AnchorCheckpoint {
    let position = record.statement().signed_position();
    AnchorCheckpoint {
        log_index: record.log_index(),
        event_count: position.event_count,
        head_hash: position.head_hash,
    }
}

fn reference(record: &SignedRecord) -> AnchorReference {
    AnchorReference {
        log_index: record.log_index(),
        statement_sha256: record.statement_sha256().into(),
        checkpoint: checkpoint_de(record),
        retained_checkpoints: vec![],
    }
}

fn ensemble(records: &[&SignedRecord]) -> RecordSet {
    let mut set = RecordSet::default();
    for record in records {
        set.insert((*record).clone());
    }
    set
}

fn codes(outcome: &ChainOutcome) -> Vec<&'static str> {
    outcome.errors.iter().map(|error| error.code).collect()
}

fn refus(anchor: &TrustAnchor, records: &[&SignedRecord]) -> (&'static str, String) {
    let outcome = check_records(anchor, &ensemble(records));
    assert_eq!(outcome.errors.len(), 1, "un seul refus attendu");
    (outcome.errors[0].code, outcome.errors[0].message.clone())
}

#[test]
fn cldut_042_journal_valide_sans_reference_puis_ruptures_detectees() {
    let a = cle(7);
    let r = journal(&a, 3);
    let ancre_a = ancre(vec![cle_ancree(&a, 1, None)], None);

    let ok = check_records(&ancre_a, &ensemble(&[&r[0], &r[1], &r[2]]));
    assert!(ok.errors.is_empty(), "{:?}", codes(&ok));
    assert_eq!(ok.entries_checked, 3);
    assert_eq!(ok.signatures_verified, 3);
    assert_eq!(ok.verified_through, Some(3));
    assert_eq!(ok.verified_sha256.as_deref(), Some(r[2].statement_sha256()));
    assert_eq!(ok.positions.len(), 3);
    assert_eq!(
        ok.position,
        Some(Position {
            event_count: 30,
            head_hash: h('c')
        })
    );
    assert_eq!(ok.genesis.as_ref().map(|g| g.sequence), Some(1));
    assert_eq!(ok.head.as_ref().map(|head| head.log_index), Some(3));

    // Ensemble vide : le premier enregistrement manque.
    assert_eq!(refus(&ancre_a, &[]).0, "log_discontinuous");
    // Trou au milieu du journal.
    assert_eq!(refus(&ancre_a, &[&r[0], &r[2]]).0, "log_discontinuous");

    // Fourche : deux enregistrements complets à la même position.
    let autre2 = scelle(
        point(
            &a,
            Point {
                index: 2,
                precedent: r[0].statement_sha256().into(),
                avant: (10, h('a')),
                compte: 25,
                tete: h('f'),
                genese: (1, h('9')),
            },
        ),
        &[&a],
    );
    assert_eq!(refus(&ancre_a, &[&r[0], &r[1], &autre2]).0, "log_forked");

    // Maillon rompu : previous_statement_sha256 ne nomme pas le précédent.
    let rompu = scelle(
        point(
            &a,
            Point {
                index: 2,
                precedent: h('7'),
                avant: (10, h('a')),
                compte: 20,
                tete: h('b'),
                genese: (1, h('9')),
            },
        ),
        &[&a],
    );
    let (code, message) = refus(&ancre_a, &[&r[0], &rompu]);
    assert_eq!(code, "log_discontinuous");
    assert!(message.contains("does not link"), "{message}");

    // Régression : la position précédente rappelée n'est pas la dernière position signée.
    let regresse = scelle(
        point(
            &a,
            Point {
                index: 2,
                precedent: r[0].statement_sha256().into(),
                avant: (5, h('f')),
                compte: 20,
                tete: h('b'),
                genese: (1, h('9')),
            },
        ),
        &[&a],
    );
    assert_eq!(
        refus(&ancre_a, &[&r[0], &regresse]).0,
        "checkpoint_regression"
    );

    // Changement de genèse de contrôle entre deux points de confiance.
    let autre_genese = scelle(
        point(
            &a,
            Point {
                index: 2,
                precedent: r[0].statement_sha256().into(),
                avant: (10, h('a')),
                compte: 20,
                tete: h('b'),
                genese: (1, h('8')),
            },
        ),
        &[&a],
    );
    let (code, message) = refus(&ancre_a, &[&r[0], &autre_genese]);
    assert_eq!(code, "scope_mismatch");
    assert!(message.contains("another control genesis"), "{message}");

    // Ancre d'un autre locataire.
    let mut etrangere = ancre_a.clone();
    etrangere.tenant_id = "tenant-b".into();
    assert_eq!(refus(&etrangere, &[&r[0]]).0, "scope_mismatch");
}

#[test]
fn cldut_042_signatures_cles_non_epinglees_hors_fenetre_et_rotation_en_attente() {
    let a = cle(7);
    let b = cle(8);
    let r = journal(&a, 2);

    // Clé non épinglée par l'ancre.
    let r_b = journal(&b, 1);
    let (code, _) = refus(&ancre(vec![cle_ancree(&a, 1, None)], None), &[&r_b[0]]);
    assert_eq!(code, "untrusted_key");

    // Clé épinglée mais hors de sa fenêtre de positions (valide seulement à partir de 2).
    let (code, _) = refus(&ancre(vec![cle_ancree(&a, 2, None)], None), &[&r[0]]);
    assert_eq!(code, "key_not_valid_at_index");
    // Clé retirée avant la position 2.
    let retiree = ancre(
        vec![cle_ancree(&a, 1, Some(1)), cle_ancree(&b, 2, None)],
        None,
    );
    assert_eq!(refus(&retiree, &[&r[0], &r[1]]).0, "key_not_valid_at_index");

    // Ensemble de signataires différent de celui qu'exige l'énoncé.
    let statement = r[0].statement().clone();
    let bytes = statement.canonical_bytes().unwrap();
    let mauvais_signataire = SignedRecord::seal(statement.clone(), vec![b.sign(&bytes)]).unwrap();
    let ancre_ab = ancre(
        vec![cle_ancree(&b, 1, Some(5)), cle_ancree(&a, 1, None)],
        None,
    );
    let (code, message) = refus(&ancre_ab, &[&mauvais_signataire]);
    assert_eq!(code, "signature_invalid");
    assert!(message.contains("exactly the signatures"), "{message}");

    // Signature qui nomme la clé attendue mais a été produite par une autre.
    let usurpee = SignedRecord::seal(
        statement,
        vec![RecordSignature {
            key_id: a.key_id().into(),
            signature: b.sign(&bytes).signature,
        }],
    )
    .unwrap();
    let (code, message) = refus(&ancre_ab, &[&usurpee]);
    assert_eq!(code, "signature_invalid");
    assert!(message.contains("does not verify"), "{message}");

    // Rotation endossée après la référence : en attente d'approbation explicite.
    let rot = scelle(
        rotation(
            3,
            r[1].statement_sha256(),
            &a,
            &b,
            ENDORSEMENT_RETIRING_KEY,
            (20, h('b')),
        ),
        &[&a, &b],
    );
    let ancre_a = ancre(vec![cle_ancree(&a, 1, None)], None);
    let outcome = check_records(&ancre_a, &ensemble(&[&r[0], &r[1], &rot]));
    assert_eq!(codes(&outcome), vec!["untrusted_key"]);
    assert_eq!(
        outcome
            .pending_rotation
            .as_ref()
            .map(SignedRecord::log_index),
        Some(3)
    );
    assert_eq!(outcome.verified_through, Some(2));
    assert_eq!(
        rot.statement().required_signers(),
        vec![a.key_id(), b.key_id()]
    );
    assert_eq!(rot.statement().next_signer(), b.key_id());
    assert_eq!(
        rot.statement().signed_position(),
        Position {
            event_count: 20,
            head_hash: h('b')
        }
    );
    let sans_endossement = rotation(
        3,
        r[1].statement_sha256(),
        &a,
        &b,
        ENDORSEMENT_NONE,
        (20, h('b')),
    );
    assert_eq!(sans_endossement.required_signers(), vec![b.key_id()]);
}

#[test]
fn cldut_042_reference_de_l_ancre_detecte_retour_arriere_divergence_et_rattachement() {
    let a = cle(7);
    let r = journal(&a, 3);
    let keys = vec![cle_ancree(&a, 1, None)];

    // Référence au point 2 : seul le point 3 est vérifié par signature.
    let mut avec_ref = ancre(keys.clone(), Some(reference(&r[1])));
    avec_ref
        .reference
        .as_mut()
        .unwrap()
        .retained_checkpoints
        .push(checkpoint_de(&r[0]));
    let ok = check_records(&avec_ref, &ensemble(&[&r[0], &r[1], &r[2]]));
    assert!(ok.errors.is_empty(), "{:?}", codes(&ok));
    assert_eq!(ok.signatures_verified, 1);
    assert_eq!(ok.entries_checked, 1);
    assert_eq!(ok.verified_through, Some(3));
    let sources: Vec<_> = ok.positions.iter().map(|p| p.source).collect();
    assert_eq!(
        sources,
        vec!["anchor_retained", "anchor_reference", "checkpoint_record"]
    );

    // Rien au-delà de la référence : accepté, tête = enregistrement de référence.
    let a_ref = ancre(keys.clone(), Some(reference(&r[1])));
    let rien = check_records(&a_ref, &ensemble(&[&r[0], &r[1]]));
    assert!(rien.errors.is_empty());
    assert_eq!(rien.entries_checked, 0);
    assert_eq!(rien.head.as_ref().map(|head| head.log_index), Some(2));
    assert_eq!(rien.genesis.as_ref().map(|g| g.log_index), Some(2));

    // Retour arrière : le journal s'arrête avant la référence.
    assert_eq!(refus(&a_ref, &[&r[0]]).0, "log_rolled_back");
    assert_eq!(refus(&a_ref, &[]).0, "log_rolled_back");

    // Divergence à la position de référence, puis sous la référence.
    let autre = |index: u64, precedent: String, avant: (u64, String), compte: u64| {
        scelle(
            point(
                &a,
                Point {
                    index,
                    precedent,
                    avant,
                    compte,
                    tete: h('f'),
                    genese: (1, h('9')),
                },
            ),
            &[&a],
        )
    };
    let autre2 = autre(2, r[0].statement_sha256().into(), (10, h('a')), 25);
    let (code, message) = refus(&a_ref, &[&r[0], &autre2]);
    assert_eq!(code, "log_diverged_from_reference");
    assert!(
        message.contains("at the anchor reference position"),
        "{message}"
    );
    let autre1 = autre(1, ZERO_HASH.into(), (0, ZERO_HASH.into()), 5);
    let (code, message) = refus(&a_ref, &[&autre1, &r[1]]);
    assert_eq!(code, "log_diverged_from_reference");
    assert!(message.contains("below the anchor reference"), "{message}");
    // Fourche sous la référence.
    assert_eq!(refus(&a_ref, &[&r[0], &autre1, &r[1]]).0, "log_forked");
    // Enregistrement complet non rattaché sous un trou.
    let a_ref3 = ancre(keys.clone(), Some(reference(&r[2])));
    let (code, message) = refus(&a_ref3, &[&r[0], &r[2]]);
    assert_eq!(code, "log_discontinuous");
    assert!(message.contains("no chain attaches them"), "{message}");

    // Continuation sans point sous la référence : une genèse postérieure à la position
    // de référence est refusée.
    let tardive = scelle(
        point(
            &a,
            Point {
                index: 3,
                precedent: r[1].statement_sha256().into(),
                avant: (20, h('b')),
                compte: 30,
                tete: h('c'),
                genese: (25, h('9')),
            },
        ),
        &[&a],
    );
    let (code, message) = refus(&a_ref, &[&tardive]);
    assert_eq!(code, "scope_mismatch");
    assert!(message.contains("stands after"), "{message}");
}

#[test]
fn cldut_042_validation_stricte_de_l_ancre_de_confiance() {
    let a = cle(7);
    let b = cle(8);
    let r = journal(&a, 2);
    let mut base = ancre(
        vec![cle_ancree(&b, 1, Some(1)), cle_ancree(&a, 2, None)],
        Some(reference(&r[1])),
    );
    base.keys[1].approval = APPROVAL_ENDORSED_ROTATION.into();
    base.reference
        .as_mut()
        .unwrap()
        .retained_checkpoints
        .push(checkpoint_de(&r[0]));
    base.validate().unwrap();
    assert!(base.to_bytes().unwrap().ends_with(b"\n"));
    assert_eq!(
        base.current_key().map(|k| k.key_id.as_str()),
        Some(a.key_id())
    );

    let trop = vec![checkpoint_de(&r[0]); MAX_RETAINED_CHECKPOINTS + 1];
    type AnchorMutator<'a> = (&'a str, Box<dyn Fn(&mut TrustAnchor) + 'a>);
    let cas: Vec<AnchorMutator<'_>> = vec![
        ("format", Box::new(|t| t.format = "autre".into())),
        ("révision 0", Box::new(|t| t.revision = 0)),
        (
            "révision 1 avec précédent",
            Box::new(|t| t.previous_anchor_sha256 = Some(h('1'))),
        ),
        ("révision 2 sans précédent", Box::new(|t| t.revision = 2)),
        (
            "précédent majuscule",
            Box::new(|t| {
                t.revision = 2;
                t.previous_anchor_sha256 = Some("A".repeat(64));
            }),
        ),
        ("locataire", Box::new(|t| t.tenant_id = "tenant a".into())),
        (
            "espace de noms",
            Box::new(|t| t.namespace_uuid = NAMESPACE.to_uppercase()),
        ),
        ("aucune clé", Box::new(|t| t.keys.clear())),
        (
            "algorithme",
            Box::new(|t| t.keys[1].algorithm = "rsa".into()),
        ),
        (
            "empreinte",
            Box::new(|t| t.keys[1].public_key = t.keys[0].public_key.clone()),
        ),
        (
            "fenêtre 0",
            Box::new(|t| t.keys[1].valid_from_log_index = 0),
        ),
        (
            "approbation",
            Box::new(|t| t.keys[1].approval = "auto".into()),
        ),
        (
            "doublon",
            Box::new(|t| {
                let mut first = t.keys[1].clone();
                first.valid_through_log_index = Some(1);
                t.keys.insert(0, first);
            }),
        ),
        (
            "deux clés courantes",
            Box::new(|t| t.keys[0].valid_through_log_index = None),
        ),
        ("dernière non courante", Box::new(|t| t.keys.swap(0, 1))),
        (
            "point après la référence",
            Box::new(|t| t.reference.as_mut().unwrap().checkpoint.log_index = 3),
        ),
        (
            "point sans événement",
            Box::new(|t| t.reference.as_mut().unwrap().checkpoint.event_count = 0),
        ),
        (
            "retenu non antérieur",
            Box::new(|t| {
                let reference = t.reference.as_mut().unwrap();
                reference.retained_checkpoints[0].log_index = reference.checkpoint.log_index;
            }),
        ),
        (
            "retenu même compte autre tête",
            Box::new(|t| {
                let reference = t.reference.as_mut().unwrap();
                reference.retained_checkpoints[0].event_count = reference.checkpoint.event_count;
            }),
        ),
        (
            "trop de retenus",
            Box::new(move |t| {
                t.reference.as_mut().unwrap().retained_checkpoints = trop.clone();
            }),
        ),
        (
            "heure non canonique",
            Box::new(|t| t.updated_at = "2026-11-10T09:00:00Z".into()),
        ),
    ];
    for (libelle, mutation) in cas {
        let mut anchor = base.clone();
        mutation(&mut anchor);
        let failure = anchor.validate().expect_err(libelle);
        assert_eq!(failure.code(), "anchor_invalid", "{libelle}");
    }

    // Fenêtre de validité d'une clé épinglée, bornes incluses.
    let fenetre = cle_ancree(&a, 2, Some(4));
    assert!(!fenetre.valid_at(1));
    assert!(fenetre.valid_at(2));
    assert!(fenetre.valid_at(4));
    assert!(!fenetre.valid_at(5));
    assert!(cle_ancree(&a, 1, None).valid_at(u64::MAX));
}

#[test]
fn cldut_042_enonces_noms_de_fichier_documents_de_cle_et_renommages() {
    let a = cle(7);
    let b = cle(8);
    let p = |index: u64, precedent: String, avant: (u64, String), compte, tete, genese| {
        point(
            &a,
            Point {
                index,
                precedent,
                avant,
                compte,
                tete,
                genese,
            },
        )
    };
    let z = || ZERO_HASH.to_owned();
    let refuses: Vec<(&str, Statement)> = vec![
        ("index 0", p(0, z(), (0, z()), 1, h('a'), (1, h('9')))),
        (
            "index 1 précédent non nul",
            p(1, h('1'), (0, z()), 1, h('a'), (1, h('9'))),
        ),
        (
            "index 2 précédent nul",
            p(2, z(), (1, h('a')), 2, h('b'), (1, h('9'))),
        ),
        (
            "position nulle incohérente",
            p(1, z(), (0, h('1')), 1, h('a'), (1, h('9'))),
        ),
        ("tête nulle", p(1, z(), (0, z()), 1, z(), (1, h('9')))),
        ("genèse 0", p(1, z(), (0, z()), 1, h('a'), (0, h('9')))),
        ("genèse après", p(1, z(), (0, z()), 3, h('a'), (4, h('9')))),
        (
            "même compte autre tête",
            p(2, h('1'), (3, h('b')), 3, h('a'), (1, h('9'))),
        ),
        (
            "rotation en premier",
            rotation(1, ZERO_HASH, &a, &b, ENDORSEMENT_NONE, (1, h('a'))),
        ),
        (
            "rotation vers elle-même",
            rotation(2, &h('1'), &a, &a, ENDORSEMENT_NONE, (1, h('a'))),
        ),
        (
            "endossement inconnu",
            rotation(2, &h('1'), &a, &b, "peut-etre", (1, h('a'))),
        ),
        (
            "rotation sans position",
            rotation(2, &h('1'), &a, &b, ENDORSEMENT_NONE, (0, ZERO_HASH.into())),
        ),
    ];
    for (libelle, statement) in refuses {
        let failure = statement.canonical_bytes().expect_err(libelle);
        assert_eq!(failure.code(), "record_malformed", "{libelle}");
    }
    let mut ancien_schema = p(1, z(), (0, z()), 1, h('a'), (1, h('9')));
    if let Statement::Checkpoint(statement) = &mut ancien_schema {
        statement.audit_schema_version = 1;
    }
    assert!(ancien_schema.canonical_bytes().is_err());
    let mut mauvais_genre = p(1, z(), (0, z()), 1, h('a'), (1, h('9')));
    if let Statement::Checkpoint(statement) = &mut mauvais_genre {
        statement.kind = KIND_KEY_ROTATION.into();
    }
    assert!(mauvais_genre.canonical_bytes().is_err());
    let mut heure = p(1, z(), (0, z()), 1, h('a'), (1, h('9')));
    if let Statement::Checkpoint(statement) = &mut heure {
        statement.created_at = "2026-11-10 09:00:00".into();
    }
    assert!(heure.canonical_bytes().is_err());

    // Noms de fichier adressés par contenu.
    let sha = h('a');
    assert_eq!(
        parse_record_file_name(&format!("cp-00000000000000000007-{sha}.json")),
        Some((7, sha.as_str()))
    );
    for invalide in [
        format!("xp-00000000000000000007-{sha}.json"),
        format!("cp-0000000000000000007-{sha}.json"),
        format!("cp-0000000000000000000x-{sha}.json"),
        format!("cp-00000000000000000000-{sha}.json"),
        format!("cp-99999999999999999999-{sha}.json"),
        format!("cp-00000000000000000007-{}.json", "A".repeat(64)),
        format!("cp-00000000000000000007-{sha}.jsn"),
    ] {
        assert_eq!(parse_record_file_name(&invalide), None, "{invalide}");
    }

    // Document de clé publique : seul l'exact document canonique est accepté.
    let document = a.public_document();
    let bytes = document.to_bytes().unwrap();
    assert_eq!(PublicKeyDocument::parse(&bytes).unwrap(), document);
    let texte = String::from_utf8(bytes).unwrap();
    let variantes = [
        (
            texte.replacen(&document.format, "autre-format", 1),
            "input_unavailable",
        ),
        (
            texte.replacen(&document.key_id, b.key_id(), 1),
            "key_id_mismatch",
        ),
        (
            texte.replacen(&document.key_id, &document.key_id.to_uppercase(), 1),
            "key_id_mismatch",
        ),
        (
            texte.replacen(
                &document.public_key,
                &format!("{}=", document.public_key),
                1,
            ),
            "input_unavailable",
        ),
        (
            texte.replacen("{", "{\"format\":\"x\",", 1),
            "input_unavailable",
        ),
        (
            texte.replacen("{", "{\"note\":\"x\",", 1),
            "input_unavailable",
        ),
    ];
    for (variante, code) in variantes {
        let failure = PublicKeyDocument::parse(variante.as_bytes()).expect_err(&variante);
        assert_eq!(failure.code(), code, "{variante}");
    }
    assert!(!verify_signature(a.public_key(), b"x", "pas-du-base64!"));
    assert_eq!(
        SigningKey::from_pkcs8(b"pas une cle").unwrap_err().code(),
        "key_invalid"
    );

    // Un fichier d'enregistrement qui contient un autre enregistrement complet est refusé.
    let incomplet = |holds_another_record| IncompleteRecord {
        name: "cp-x".into(),
        reason: "r".into(),
        holds_another_record,
    };
    assert!(refuse_renamed_records(&[incomplet(false)]).is_ok());
    assert_eq!(
        refuse_renamed_records(&[incomplet(false), incomplet(true)])
            .unwrap_err()
            .code(),
        "record_name_mismatch"
    );
}
