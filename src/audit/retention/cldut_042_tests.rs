//! CLDUT-042 : rétention d'audit — politique explicite, pavage des segments, vérification
//! d'une chaîne au préfixe clairsemé (frontière, comptabilité, condensé des lignes gardées)
//! et sélection des événements récupérables. Fonctions pures, sans fichier ni base.
use super::{
    chain::{RetainedChain, RetainedDigest, SegmentBound, ZERO_HASH, valid_segments},
    classify::{ReclaimClassV1, ReclaimSelector, Selection, sighted_resources},
    failure::code,
    policy::{AuditRetentionPolicyV1, MAX_SEGMENT_EVENTS, MIN_AGE_FLOOR_SECONDS},
};
use crate::{audit::event_codec::digest, model::Event};
use std::collections::BTreeSet;

type Ligne = (i64, String, String, String, String);

fn ligne(seq: i64, prev: &str) -> Ligne {
    let received = format!("2026-11-0{}T00:00:00.000Z", 1 + seq % 9);
    let payload = format!("{{\"n\":{seq}}}");
    let hash = digest(seq, &received, prev, &payload);
    (seq, received, prev.to_owned(), hash, payload)
}

fn chaine(n: i64) -> Vec<Ligne> {
    let mut lignes = Vec::new();
    let mut prev = ZERO_HASH.to_owned();
    for seq in 1..=n {
        let l = ligne(seq, &prev);
        prev = l.3.clone();
        lignes.push(l);
    }
    lignes
}

fn accepte(verifier: &mut RetainedChain, lignes: &[&Ligne]) -> bool {
    lignes.iter().all(|(seq, received, prev, hash, payload)| {
        verifier.accept(*seq, received, prev, hash, payload)
    })
}

fn segment(index: i64, first: i64, last: i64, rows: &[Ligne], kept: &[i64]) -> SegmentBound {
    let mut condense = RetainedDigest::new();
    for seq in kept {
        condense.add(*seq, &rows[*seq as usize - 1].3);
    }
    SegmentBound {
        index,
        first_seq: first,
        last_seq: last,
        last_hash: rows[last as usize - 1].3.clone(),
        archived_events: last - first + 1,
        reclaimed_events: last - first + 1 - kept.len() as i64,
        retained_sha256: condense.finish(),
    }
}

#[test]
fn cldut_042_politique_de_retention_bornes_exactes_et_empreinte() {
    let max_age = 100 * 366 * 86_400;
    let base = AuditRetentionPolicyV1 {
        version: 1,
        min_age_seconds: MIN_AGE_FLOOR_SECONDS,
        keep_recent_events: 1,
        max_segment_events: MAX_SEGMENT_EVENTS,
        classes: vec![ReclaimClassV1::Ordinary],
    };
    assert!(base.validate().is_ok());
    let mut aux_maxima = base.clone();
    aux_maxima.min_age_seconds = max_age;
    aux_maxima.keep_recent_events = MAX_SEGMENT_EVENTS;
    aux_maxima.max_segment_events = 1;
    assert!(aux_maxima.validate().is_ok());

    let cas: Vec<(&str, AuditRetentionPolicyV1)> = vec![
        (
            "version 2",
            AuditRetentionPolicyV1 {
                version: 2,
                ..base.clone()
            },
        ),
        (
            "âge sous le plancher",
            AuditRetentionPolicyV1 {
                min_age_seconds: MIN_AGE_FLOOR_SECONDS - 1,
                ..base.clone()
            },
        ),
        (
            "âge au-delà du maximum",
            AuditRetentionPolicyV1 {
                min_age_seconds: max_age + 1,
                ..base.clone()
            },
        ),
        (
            "aucun événement récent gardé",
            AuditRetentionPolicyV1 {
                keep_recent_events: 0,
                ..base.clone()
            },
        ),
        (
            "trop d'événements récents",
            AuditRetentionPolicyV1 {
                keep_recent_events: MAX_SEGMENT_EVENTS + 1,
                ..base.clone()
            },
        ),
        (
            "segment vide",
            AuditRetentionPolicyV1 {
                max_segment_events: 0,
                ..base.clone()
            },
        ),
        (
            "segment trop grand",
            AuditRetentionPolicyV1 {
                max_segment_events: MAX_SEGMENT_EVENTS + 1,
                ..base.clone()
            },
        ),
        (
            "aucune classe",
            AuditRetentionPolicyV1 {
                classes: vec![],
                ..base.clone()
            },
        ),
        (
            "ordre non canonique",
            AuditRetentionPolicyV1 {
                classes: vec![ReclaimClassV1::WorkloadRead, ReclaimClassV1::HumanRead],
                ..base.clone()
            },
        ),
    ];
    for (libelle, politique) in cas {
        let failure = politique.validate().expect_err(libelle);
        assert_eq!(failure.code, code::POLICY_INVALID, "{libelle}");
    }
    assert_eq!(base.fingerprint(), base.clone().fingerprint());
    assert_ne!(base.fingerprint(), aux_maxima.fingerprint());
    assert_eq!(base.fingerprint().len(), 64);
}

#[test]
fn cldut_042_segments_doivent_paver_le_prefixe_sans_debordement() {
    let rows = chaine(9);
    let s1 = segment(1, 1, 5, &rows, &[2, 5]);
    let s2 = segment(2, 6, 9, &rows, &[9]);
    assert!(valid_segments(&[]));
    assert!(valid_segments(&[s1.clone(), s2.clone()]));
    assert_eq!(s1.retained_events(), 2);

    let mut court = s1.clone();
    court.last_hash.pop();
    let mut condense_court = s1.clone();
    condense_court.retained_sha256.push('0');
    let mut compte_faux = s1.clone();
    compte_faux.archived_events = 4;
    let debordement = SegmentBound {
        index: 1,
        first_seq: 1,
        last_seq: i64::MAX,
        last_hash: "a".repeat(64),
        archived_events: i64::MAX,
        reclaimed_events: 1,
        retained_sha256: "a".repeat(64),
    };
    let mut renumerote = s2.clone();
    renumerote.index = 3;
    for (libelle, segments) in [
        ("hash de frontière tronqué", vec![court]),
        ("condensé gardé trop long", vec![condense_court]),
        ("archivés incohérents", vec![compte_faux]),
        ("séquence maximale", vec![debordement]),
        ("index sauté", vec![s1.clone(), renumerote]),
    ] {
        assert!(!valid_segments(&segments), "{libelle}");
        assert!(RetainedChain::new(segments).is_none(), "{libelle}");
    }
}

#[test]
fn cldut_042_chaine_clairsemee_refuse_frontiere_falsifiee_et_lignes_hostiles() {
    let rows = chaine(9);
    let s1 = segment(1, 1, 5, &rows, &[2, 5]);
    let s2 = segment(2, 6, 9, &rows, &[9]);
    let gardees: Vec<&Ligne> = [2, 5, 9].iter().map(|s| &rows[*s - 1]).collect();

    // Deux segments : le curseur avance d'un segment à l'autre, la comptabilité est exacte.
    let mut verifier = RetainedChain::new(vec![s1.clone(), s2.clone()]).unwrap();
    assert_eq!(verifier.head(), (0, ZERO_HASH.to_owned()));
    assert_eq!(verifier.base(), &(9, rows[8].3.clone()));
    assert!(accepte(&mut verifier, &gardees));
    assert!(verifier.complete());
    assert_eq!(verifier.stored(), 3);
    assert_eq!(verifier.head(), (9, rows[8].3.clone()));

    // Hash de frontière enregistré falsifié : la ligne de frontière est refusée.
    let mut frontiere = s1.clone();
    frontiere.last_hash = "f".repeat(64);
    let mut verifier = RetainedChain::new(vec![frontiere]).unwrap();
    assert!(accepte(&mut verifier, &[&rows[1]]));
    assert!(!accepte(&mut verifier, &[&rows[4]]));

    // Frontière jamais vue : le segment n'est pas complet.
    let mut verifier = RetainedChain::new(vec![s1.clone()]).unwrap();
    assert!(accepte(&mut verifier, &[&rows[1]]));
    assert!(!verifier.complete());

    // Lignes hostiles sans segment.
    let mut verifier = RetainedChain::new(vec![]).unwrap();
    let (seq, received, prev, hash, payload) = rows[0].clone();
    assert!(
        !verifier.accept(0, &received, &prev, &hash, &payload),
        "séquence 0"
    );
    assert!(
        !verifier.accept(1, &received, &prev, &"0".repeat(64), &payload),
        "hash ne correspondant pas au contenu"
    );
    let mauvais_debut = ligne(1, &"1".repeat(64));
    assert!(
        !verifier.accept(
            1,
            &mauvais_debut.1,
            &mauvais_debut.2,
            &mauvais_debut.3,
            &mauvais_debut.4
        ),
        "première ligne non reliée à l'origine nulle"
    );
    assert!(verifier.accept(seq, &received, &prev, &hash, &payload));
    assert!(
        !verifier.accept(seq, &received, &prev, &hash, &payload),
        "séquence rejouée"
    );
    let saut = &rows[2];
    assert!(
        !verifier.accept(saut.0, &saut.1, &saut.2, &saut.3, &saut.4),
        "trou au-dessus de la base"
    );
    let mauvais_lien = ligne(2, &"2".repeat(64));
    assert!(
        !verifier.accept(
            2,
            &mauvais_lien.1,
            &mauvais_lien.2,
            &mauvais_lien.3,
            &mauvais_lien.4
        ),
        "ligne suivante non reliée à la précédente"
    );
    assert!(verifier.complete());
}

#[test]
fn cldut_042_selection_epingle_premieres_apparitions_et_respecte_les_classes() {
    let toutes = BTreeSet::from([
        ReclaimClassV1::Ordinary,
        ReclaimClassV1::HumanRead,
        ReclaimClassV1::WorkloadRead,
    ]);
    let mut evenement = Event::new("command.requested");
    evenement.session_id = Some("s".into());
    evenement.agent_id = Some("a".into());
    evenement.sandbox_id = Some("b".into());
    evenement.project_id = Some("p".into());
    assert_eq!(sighted_resources(&evenement).len(), 4);
    let mut identite = Event::new("control.identity.grant");
    identite.agent_id = Some("a".into());
    assert!(sighted_resources(&identite).is_empty());

    // Une ressource vue sous la plage n'est pas épinglée à nouveau.
    let mut selecteur = ReclaimSelector::default();
    selecteur.observe_retained(&evenement);
    assert_eq!(
        selecteur.select(&evenement, false, &toutes),
        Selection::Reclaim(ReclaimClassV1::Ordinary)
    );
    let mut nouvel_agent = Event::new("agent.declared");
    nouvel_agent.agent_id = Some("a2".into());
    assert_eq!(
        selecteur.select(&nouvel_agent, false, &toutes),
        Selection::FirstSighting
    );
    // Événements structurels jamais récupérés, même en frontière.
    for structurel in ["worker.started", "usage.allocation", "security.decision"] {
        assert_eq!(
            selecteur.select(&Event::new(structurel), true, &toutes),
            Selection::Structural,
            "{structurel}"
        );
    }
    assert_eq!(
        selecteur.select(&Event::new("control.relay.read"), false, &toutes),
        Selection::Reclaim(ReclaimClassV1::WorkloadRead)
    );
    assert_eq!(
        selecteur.select(&Event::new("control.identity.access"), true, &toutes),
        Selection::Boundary
    );
    assert_eq!(
        selecteur.select(&Event::new("note"), false, &BTreeSet::new()),
        Selection::Structural
    );
}
