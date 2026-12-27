//! CLDUT-036 : validateurs purs de `control_fs` (chemins absolus canoniques, noms d'enfant,
//! invariants d'une entrée privée). Aucun `Directory` n'est ouvert : ces fonctions décident
//! avant tout accès disque et restent vérifiables sur un volume `noowners`.
use super::*;

fn stat_prive() -> libc::stat {
    // SAFETY: `libc::stat` est une structure C sans invariant ; tous les octets à zéro sont valides.
    let mut facts: libc::stat = unsafe { std::mem::zeroed() };
    facts.st_mode = libc::S_IFREG | 0o600;
    facts.st_uid = effective_uid();
    facts.st_nlink = 1;
    facts
}

#[test]
fn cldut_036_absolute_path_normalise_et_refuse_la_remontee() {
    assert_eq!(
        absolute_path(Path::new("/srv/./ai-guard/control")).unwrap(),
        PathBuf::from("/srv/ai-guard/control")
    );
    assert_eq!(absolute_path(Path::new("/")).unwrap(), PathBuf::from("/"));
    let relatif = absolute_path(Path::new("relatif/x")).unwrap();
    assert!(relatif.is_absolute() && relatif.ends_with("relatif/x"));
    for remontee in ["/srv/../etc", "../x", "a/../../b"] {
        let message = absolute_path(Path::new(remontee)).unwrap_err().to_string();
        assert!(
            message.contains("parent traversal"),
            "remontée acceptée ({remontee}) : {message}"
        );
    }
}

#[cfg(target_os = "macos")]
#[test]
fn cldut_036_absolute_path_mappe_seulement_les_alias_systeme_macos() {
    for (entree, attendu) in [
        ("/var/db/x", "/private/var/db/x"),
        ("/tmp/x", "/private/tmp/x"),
        ("/etc/hosts", "/private/etc/hosts"),
        ("/variable/x", "/variable/x"),
        ("/private/tmp/x", "/private/tmp/x"),
        ("/usr/tmp", "/usr/tmp"),
    ] {
        assert_eq!(
            absolute_path(Path::new(entree)).unwrap(),
            PathBuf::from(attendu),
            "{entree}"
        );
    }
}

#[test]
fn cldut_036_validate_absolute_et_child_name_refusent_les_composants_ambigus() {
    assert!(validate_absolute(Path::new("/")).is_ok());
    assert!(validate_absolute(Path::new("/a/b")).is_ok());
    for refuse in [
        "a/b", "/a//b", "/a/./b", "/a/../b", "/a/b/", "/a/b/.", "/a/b/..",
    ] {
        assert!(
            validate_absolute(Path::new(refuse)).is_err(),
            "chemin non canonique accepté : {refuse:?}"
        );
    }
    let nul = Path::new(OsStr::from_bytes(b"/a/b\0c"));
    assert!(validate_absolute(nul).is_err());

    assert_eq!(child_name(OsStr::new("ok")).unwrap().as_bytes(), b"ok");
    assert_eq!(child_name(OsStr::new("...")).unwrap().as_bytes(), b"...");
    for refuse in ["", ".", "..", "a/b", "/"] {
        assert!(
            child_name(OsStr::new(refuse)).is_err(),
            "nom d'enfant accepté : {refuse:?}"
        );
    }
    let message = child_name(OsStr::from_bytes(b"a\0b"))
        .unwrap_err()
        .to_string();
    assert!(message.contains("NUL"), "{message}");
}

#[test]
fn cldut_036_entree_privee_exige_fichier_regulier_proprietaire_mode_0600_et_lien_unique() {
    assert!(is_private_regular_entry(&stat_prive()));

    let mut repertoire = stat_prive();
    repertoire.st_mode = libc::S_IFDIR | 0o600;
    let mut lien = stat_prive();
    lien.st_mode = libc::S_IFLNK | 0o600;
    let mut lisible_groupe = stat_prive();
    lisible_groupe.st_mode = libc::S_IFREG | 0o640;
    let mut setuid = stat_prive();
    setuid.st_mode = libc::S_IFREG | 0o4600;
    let mut autre_uid = stat_prive();
    autre_uid.st_uid = effective_uid().wrapping_add(1);
    let mut lien_dur = stat_prive();
    lien_dur.st_nlink = 2;
    for (libelle, facts) in [
        ("répertoire", repertoire),
        ("lien symbolique", lien),
        ("mode 0640", lisible_groupe),
        ("set-uid", setuid),
        ("autre propriétaire", autre_uid),
        ("lien dur", lien_dur),
    ] {
        assert!(
            !is_private_regular_entry(&facts),
            "entrée non privée acceptée : {libelle}"
        );
    }
}
