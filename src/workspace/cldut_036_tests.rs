//! CLDUT-036 : frontières d'import/export d'espace de travail (`src/workspace.rs`) — chemins
//! hostiles, noms réservés repliés Unicode, liens symboliques et durs, fichiers spéciaux,
//! bornes de taille et de nombre, archives tar malformées et détection de secrets connus.
use super::*;
use std::{
    ffi::OsStr,
    io::Cursor,
    os::unix::{
        ffi::OsStrExt,
        fs::{PermissionsExt, symlink},
    },
};

const MARQUEUR: &str = "MARQUEUR-CANARI-AAAA-BBBB";

fn limites(max_files: usize, max_bytes: u64, max_file_bytes: u64) -> Limits {
    Limits {
        max_files,
        max_bytes,
        max_file_bytes,
    }
}

/// Entrée tar écrite octet par octet : le nom n'est pas validé par la bibliothèque, ce qui
/// permet de fabriquer des archives hostiles (`../`, chemin absolu, nom vide, lien).
fn entree_brute(
    builder: &mut tar::Builder<Vec<u8>>,
    nom: &[u8],
    kind: tar::EntryType,
    data: &[u8],
    mode: u32,
) {
    let mut header = tar::Header::new_gnu();
    {
        let old = header.as_old_mut();
        old.name = [0; 100];
        old.name[..nom.len()].copy_from_slice(nom);
    }
    header.set_entry_type(kind);
    header.set_size(data.len() as u64);
    header.set_mode(mode);
    header.set_mtime(0);
    header.set_cksum();
    builder.append(&header, data).unwrap();
}

fn archive(entrees: &[(&[u8], tar::EntryType, &[u8])]) -> Vec<u8> {
    let mut builder = tar::Builder::new(Vec::new());
    for (nom, kind, data) in entrees {
        let mode = if *kind == tar::EntryType::Directory {
            0o755
        } else {
            0o644
        };
        entree_brute(&mut builder, nom, *kind, data, mode);
    }
    builder.into_inner().unwrap()
}

fn scan(
    bytes: &[u8],
    limits: Limits,
    secrets: &[String],
) -> Result<(Manifest, BTreeSet<String>, u64)> {
    let scanned = read_workspace_archive_scanned(Cursor::new(bytes), limits, None, secrets)?;
    Ok((
        scanned.report.manifest,
        scanned.directories,
        scanned.report.omitted_entries,
    ))
}

fn erreur<T>(result: Result<T>) -> String {
    match result {
        Ok(_) => panic!("un refus était attendu"),
        Err(error) => format!("{error:#}"),
    }
}

#[test]
fn cldut_036_validate_relative_path_refuse_traversee_separateurs_controles_et_bidi() {
    assert_eq!(
        validate_relative_path(Path::new("a/./b")).unwrap(),
        PathBuf::from("a/b")
    );
    assert_eq!(
        validate_relative_path(Path::new("./x.txt")).unwrap(),
        PathBuf::from("x.txt")
    );
    assert_eq!(
        validate_relative_path(Path::new(&"a".repeat(4096)))
            .unwrap()
            .as_os_str()
            .len(),
        4096
    );

    let hostiles = [
        "a\\b".to_owned(),
        "c:windows".to_owned(),
        "a\u{1}b".to_owned(),
        "a\u{7f}b".to_owned(),
        "nom\u{202E}gpj.exe".to_owned(),
        "nom\u{2066}x".to_owned(),
        "nom\u{061C}x".to_owned(),
        "nom\u{200E}x".to_owned(),
        "nom\u{200F}x".to_owned(),
        "a".repeat(4097),
    ];
    for hostile in &hostiles {
        let message = erreur(validate_relative_path(Path::new(hostile)));
        assert!(
            message.contains("unsafe archive path"),
            "chemin hostile accepté ou mauvaise raison ({hostile:?}) : {message}"
        );
    }
    for evasion in ["../x", "a/../../x", "/etc/passwd"] {
        let message = erreur(validate_relative_path(Path::new(evasion)));
        assert!(
            message.contains("escapes its destination"),
            "évasion acceptée ({evasion}) : {message}"
        );
    }
    let non_utf8 = OsStr::from_bytes(b"nom-\xff");
    assert!(erreur(validate_relative_path(Path::new(non_utf8))).contains("UTF-8"));
}

#[test]
fn cldut_036_noms_reserves_replis_unicode_et_chemins_prives_exclus() {
    // Repli Unicode : chaque ligature ou lettre longue produit sa forme ASCII.
    assert_eq!(export_policy_name("\u{17f}ecrets"), "secrets");
    assert_eq!(export_policy_name("ma\u{df}e"), "masse");
    assert_eq!(export_policy_name("\u{fb00}"), "ff");
    assert_eq!(export_policy_name("\u{fb01}le"), "file");
    assert_eq!(export_policy_name("\u{fb02}ag"), "flag");
    assert_eq!(export_policy_name("\u{fb03}x"), "ffix");
    assert_eq!(export_policy_name("\u{fb04}y"), "ffly");
    assert_eq!(export_policy_name("\u{fb05}\u{fb06}"), "stst");
    // Caractères ignorés par HFS+ retirés ; Unicode ordinaire conservé.
    assert_eq!(export_policy_name(".g\u{200d}it\u{feff}"), ".git");
    assert_eq!(export_policy_name("\u{202a}A\u{206f}"), "a");
    assert_eq!(export_policy_name("Été"), "été");

    for exclu in [
        ".GIT",
        ".\u{df}h",
        "\u{feff}.ssh",
        ".g\u{200c}it",
        "\u{17f}ecrets",
        "Credentials",
        "node_modules",
        ".ENV",
        ".env.local",
        "prod.env",
        "credentials.json",
        "server.PEM",
        "tls.key",
        "store.p12",
        "store.pfx",
        "app.keystore",
        "id_ed25519",
        ".DS_Store",
    ] {
        assert!(excluded_name(exclu), "nom sensible non exclu : {exclu:?}");
    }
    for conserve in ["src", "environment", "my.envy", "keystore.txt", "audit"] {
        assert!(
            !excluded_name(conserve),
            "nom ordinaire exclu : {conserve:?}"
        );
    }

    // Archives d'audit Claude et configuration Docker privées.
    assert!(excluded_private_audit_path(Path::new(".claude/audit")));
    assert!(excluded_private_audit_path(Path::new(
        "p/.CLAUDE/Audit/x.jsonl"
    )));
    assert!(excluded_private_audit_path(Path::new(
        ".docker/config.json"
    )));
    assert!(!excluded_private_audit_path(Path::new("audit")));
    assert!(!excluded_private_audit_path(Path::new(
        ".claude/rules/audit.md"
    )));
    assert!(!excluded_private_audit_path(Path::new(".claude/x/audit")));
    assert!(!excluded_private_audit_path(Path::new(
        ".docker/other.json"
    )));
    assert!(!excluded_private_audit_path(Path::new("/.claude/../audit")));
    let non_utf8 = Path::new(OsStr::from_bytes(b".claude/\xff/audit"));
    assert!(!excluded_private_audit_path(non_utf8));

    // Politique d'export : métadonnées d'hôte et outillage local omis.
    for omis in [
        ".vscode/settings.json",
        "src/.husky/pre-commit",
        "a/.gitattributes",
        ".mise.toml",
        ".claude/audit/log",
        "sub/.ENVRC",
    ] {
        assert!(excluded_export_path(Path::new(omis)), "{omis} non omis");
    }
    assert!(!excluded_export_path(Path::new("src/main.rs")));
    assert!(excluded_export_path(Path::new(OsStr::from_bytes(
        b"src/\xff"
    ))));
}

#[test]
fn cldut_036_refus_des_repertoires_git_et_worktrees_dans_une_archive() {
    let dirs = |paths: &[&str]| paths.iter().map(PathBuf::from).collect::<BTreeSet<_>>();
    let files = |paths: &[(&str, bool)]| {
        paths
            .iter()
            .map(|(path, is_dir)| (PathBuf::from(path), *is_dir))
            .collect::<BTreeMap<_, _>>()
    };

    // HEAD + objects + refs (casse indifférente) : dépôt Git refusé.
    let refus = refuse_export_git_directories(
        &files(&[("proj/head", false)]),
        &dirs(&["proj/Objects", "proj/REFS"]),
    );
    assert!(erreur(refus).contains("Git directory"));
    // HEAD + commondir : gitdir de worktree lié refusé.
    let refus = refuse_export_git_directories(
        &files(&[("w/HEAD", false), ("w/commondir", false)]),
        &BTreeSet::new(),
    );
    assert!(erreur(refus).contains("Git directory"));
    // Forme incomplète, HEAD répertoire ou forme sous un chemin omis : accepté.
    assert!(
        refuse_export_git_directories(&files(&[("p/HEAD", false)]), &dirs(&["p/objects"])).is_ok()
    );
    assert!(
        refuse_export_git_directories(&files(&[("p/HEAD", true)]), &dirs(&["p/objects", "p/refs"]))
            .is_ok()
    );
    assert!(
        refuse_export_git_directories(
            &files(&[(".vscode/HEAD", false)]),
            &dirs(&[".vscode/objects", ".vscode/refs"])
        )
        .is_ok()
    );
    // HEAD à la racine de l'archive avec objects/refs de premier niveau.
    let refus =
        refuse_export_git_directories(&files(&[("HEAD", false)]), &dirs(&["objects", "refs"]));
    assert!(refus.is_err());
}

#[test]
fn cldut_036_scanner_de_secrets_chevauchement_de_blocs_et_chemins() {
    let vide: Vec<String> = vec![String::new()];
    let inactif = SecretScanner::new(vide.iter());
    assert!(!inactif.is_active());
    assert!(!inactif.check_path_bytes(b"x", Path::new("x")));
    assert!(!inactif.check_chunk(&mut Vec::new(), b"x"));

    let secrets = ["ABCDEF".to_owned(), "Z".to_owned()];
    let scanner = SecretScanner::new(secrets.iter());
    assert_eq!(scanner.overlap_cap(), 5);
    let mut fenetre = Vec::new();
    assert!(!scanner.check_chunk(&mut fenetre, b"xxABC"));
    assert!(scanner.check_chunk(&mut fenetre, b"DEFyy"));
    let mut fenetre = Vec::new();
    assert!(!scanner.check_chunk(&mut fenetre, b"aaaaaaaaaa"));
    assert_eq!(fenetre.len(), 5, "la fenêtre est bornée à len(secret) - 1");
    assert!(!scanner.check_chunk(&mut fenetre, b""));
    assert!(scanner.check_path_bytes(b"dir/xABCDEFx", Path::new("dir/other")));
    assert!(scanner.check_path_bytes(b"raw", Path::new("norm/ABCDEF")));
    assert!(!scanner.check_path_bytes(b"raw", Path::new("norm/ABCDE")));

    let court = ["Q".to_owned()];
    let scanner = SecretScanner::new(court.iter());
    assert_eq!(scanner.overlap_cap(), 0);
    let mut fenetre = Vec::new();
    assert!(!scanner.check_chunk(&mut fenetre, b"abc"));
    assert!(fenetre.is_empty());
}

struct LecteurInterrompu {
    interrompu: bool,
    data: Cursor<Vec<u8>>,
}
impl Read for LecteurInterrompu {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if !self.interrompu {
            self.interrompu = true;
            return Err(std::io::ErrorKind::Interrupted.into());
        }
        self.data.read(buf)
    }
}
struct LecteurEnPanne;
impl Read for LecteurEnPanne {
    fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
        Err(std::io::Error::other("disque perdu"))
    }
}

#[test]
fn cldut_036_copie_de_checkpoint_bornee_manifestes_et_differences() {
    let data = b"0123456789".to_vec();
    let mut sortie = Vec::new();
    let (sha, len) = copy_checkpoint(data.as_slice(), &mut sortie, 10)
        .unwrap()
        .unwrap();
    assert_eq!(len, 10);
    assert_eq!(sha, hex::encode(Sha256::digest(&data)));
    assert_eq!(sortie, data);
    assert!(
        copy_checkpoint(data.as_slice(), Vec::new(), 9)
            .unwrap()
            .is_none(),
        "un octet au-delà de la borne doit être refusé"
    );
    let (sha_vide, len_vide) = copy_checkpoint(&b""[..], Vec::new(), 0).unwrap().unwrap();
    assert_eq!((sha_vide, len_vide), (hex::encode(Sha256::digest(b"")), 0));
    let interrompu = LecteurInterrompu {
        interrompu: false,
        data: Cursor::new(data.clone()),
    };
    assert_eq!(
        copy_checkpoint(interrompu, Vec::new(), 10)
            .unwrap()
            .unwrap()
            .1,
        10
    );
    assert!(copy_checkpoint(LecteurEnPanne, Vec::new(), 10).is_err());

    let empreinte = |sha: &str, mode: Option<u32>| Fingerprint {
        sha256: sha.into(),
        bytes: 1,
        mode,
    };
    let enregistre = Manifest::from([
        ("ancien".into(), empreinte("a", None)),
        ("connu".into(), empreinte("b", Some(0o644))),
    ]);
    let observe = Manifest::from([
        ("ancien".into(), empreinte("a", Some(0o755))),
        ("connu".into(), empreinte("b", Some(0o755))),
        ("nouveau".into(), empreinte("c", Some(0o644))),
    ]);
    let projete = manifest_at_recorded_coverage(&enregistre, &observe);
    assert_eq!(projete["ancien"].mode, None);
    assert_eq!(projete["connu"].mode, Some(0o755));
    assert_eq!(projete["nouveau"].mode, Some(0o644));

    let changements = diff_manifests(&enregistre, &observe);
    let resume: Vec<_> = changements
        .iter()
        .map(|change| (change.path.as_str(), change.change))
        .collect();
    assert_eq!(resume, vec![("connu", "modified"), ("nouveau", "created")]);
    let supprime = diff_manifests(&observe, &Manifest::new());
    assert!(supprime.iter().all(|change| change.change == "deleted"));
    assert_eq!(
        limites(usize::MAX, u64::MAX, 1).max_archive_bytes(),
        usize::MAX
    );
}

#[test]
fn cldut_036_archive_hostile_refusee_avec_la_bonne_raison() {
    use tar::EntryType::{Directory, Fifo, Link, Regular, Symlink};
    let large = limites(100, 1 << 20, 1 << 20);

    // Archive nominale : la racine `./` est ignorée, le mode observé est conservé en lecture seule.
    let mut builder = tar::Builder::new(Vec::new());
    entree_brute(&mut builder, b"./", Directory, b"", 0o755);
    entree_brute(&mut builder, b"src", Directory, b"", 0o755);
    entree_brute(&mut builder, b"src/run.sh", Regular, b"echo", 0o755);
    let (manifest, directories, omis) = scan(&builder.into_inner().unwrap(), large, &[]).unwrap();
    assert_eq!(manifest["src/run.sh"].mode, Some(0o755));
    assert_eq!(manifest["src/run.sh"].bytes, 4);
    assert!(directories.contains("src"));
    assert_eq!(omis, 0);

    let cas: Vec<(&str, Vec<u8>, Limits, &str)> = vec![
        (
            "lien symbolique",
            archive(&[(b"lien", Symlink, b"")]),
            large,
            "links, sparse files, and special files",
        ),
        (
            "lien dur",
            archive(&[(b"dur", Link, b"")]),
            large,
            "links, sparse files, and special files",
        ),
        (
            "fifo",
            archive(&[(b"tube", Fifo, b"")]),
            large,
            "links, sparse files, and special files",
        ),
        (
            "traversée",
            archive(&[(b"../evade", Regular, b"x")]),
            large,
            "escapes its destination",
        ),
        (
            "absolu",
            archive(&[(b"/etc/cron.d/x", Regular, b"x")]),
            large,
            "escapes its destination",
        ),
        (
            "antislash",
            archive(&[(b"a\\b", Regular, b"x")]),
            large,
            "unsafe archive path",
        ),
        (
            "nom vide",
            archive(&[(b"", Regular, b"x")]),
            large,
            "empty archive filename",
        ),
        (
            "doublon",
            archive(&[(b"a", Regular, b"1"), (b"a", Regular, b"2")]),
            large,
            "duplicate archive path",
        ),
        (
            "fichier puis enfant",
            archive(&[(b"a", Regular, b"1"), (b"a/b", Regular, b"2")]),
            large,
            "conflicts with a directory",
        ),
        (
            "enfant puis fichier",
            archive(&[(b"a/b", Regular, b"2"), (b"a", Regular, b"1")]),
            large,
            "conflicts with a directory",
        ),
        (
            "trop d'entrées",
            archive(&[(b"a", Regular, b"1"), (b"b", Regular, b"2")]),
            limites(1, 1 << 20, 1 << 20),
            "entry limit",
        ),
        (
            "parents implicites",
            archive(&[(b"a/b/c/d.txt", Regular, b"1")]),
            limites(2, 1 << 20, 1 << 20),
            "directory limit including implicit parents",
        ),
        (
            "fichier trop gros",
            archive(&[(b"a", Regular, b"12345")]),
            limites(10, 100, 4),
            "exceeds the byte limit",
        ),
        (
            "total trop gros",
            archive(&[(b"a", Regular, b"123"), (b"b", Regular, b"456")]),
            limites(10, 5, 100),
            "total byte limit",
        ),
    ];
    for (libelle, bytes, limits, raison) in cas {
        let message = erreur(scan(&bytes, limits, &[]));
        assert!(
            message.contains(raison),
            "{libelle} : raison attendue « {raison} », obtenu « {message} »"
        );
    }

    // Profondeur maximale : 64 composants acceptés, 65 refusés (nom long GNU).
    let profond = |n: usize| {
        let mut builder = tar::Builder::new(Vec::new());
        let mut header = tar::Header::new_gnu();
        header.set_size(1);
        header.set_mode(0o644);
        header.set_entry_type(Regular);
        builder
            .append_data(&mut header, vec!["d"; n].join("/"), &b"x"[..])
            .unwrap();
        builder.into_inner().unwrap()
    };
    assert!(scan(&profond(64), large, &[]).is_ok());
    assert!(erreur(scan(&profond(65), large, &[])).contains("path depth limit"));

    // Entrée tronquée : la taille déclarée n'est jamais atteinte.
    let mut tronquee = archive(&[(b"a", Regular, &[7u8; 100])]);
    tronquee.truncate(512 + 10);
    assert!(erreur(scan(&tronquee, large, &[])).contains("truncated archive entry"));

    // Secret connu dans un nom ou chevauchant la frontière de bloc de 16 Kio ; secret < 4 ignoré.
    let secrets = vec![MARQUEUR.to_owned(), "abc".to_owned()];
    let nom = format!("x-{MARQUEUR}.txt");
    assert!(
        erreur(scan(
            &archive(&[(nom.as_bytes(), Regular, b"x")]),
            large,
            &secrets
        ))
        .contains("archive path contains a known session credential")
    );
    let mut contenu = vec![b'a'; 16 * 1024 - 7];
    contenu.extend_from_slice(MARQUEUR.as_bytes());
    contenu.extend_from_slice(b"fin");
    assert!(
        erreur(scan(
            &archive(&[(b"f", Regular, &contenu)]),
            large,
            &secrets
        ))
        .contains("file contains a known session credential")
    );
    assert!(scan(&archive(&[(b"abc", Regular, b"abc")]), large, &secrets).is_ok());
}

#[test]
fn cldut_036_preparation_refuse_liens_fichiers_speciaux_et_bornes_et_exclut_les_secrets() {
    let tmp = tempfile::tempdir().unwrap();
    let racine = tmp.path().join("projet");
    fs::create_dir_all(racine.join(".git")).unwrap();
    fs::create_dir_all(racine.join(".claude/audit")).unwrap();
    fs::create_dir_all(racine.join("sub")).unwrap();
    fs::write(racine.join("keep.txt"), b"garde").unwrap();
    fs::write(racine.join(".env"), b"VAR=1").unwrap();
    fs::write(racine.join(".git/HEAD"), b"ref").unwrap();
    fs::write(racine.join(".claude/audit/log.jsonl"), b"{}").unwrap();
    fs::write(racine.join("sub/run.sh"), b"#!/bin/sh").unwrap();
    fs::set_permissions(racine.join("sub/run.sh"), fs::Permissions::from_mode(0o750)).unwrap();
    let large = limites(100, 1 << 20, 1 << 20);
    let prepared = prepare_workspace(&racine, large).unwrap();
    let cles: Vec<_> = prepared.manifest.keys().cloned().collect();
    assert_eq!(cles, vec!["keep.txt", "sub/run.sh"]);
    assert_eq!(prepared.manifest["sub/run.sh"].mode, Some(0o755));
    assert_eq!(prepared.manifest["keep.txt"].mode, Some(0o644));
    assert_eq!(prepared.excluded_count, 3);
    for exclu in [".env", ".git", ".claude/audit"] {
        assert!(prepared.excluded.contains(&exclu.to_owned()), "{exclu}");
    }
    assert!(prepared.directories.contains("sub"));
    assert_eq!(prepared.bytes, 5 + 9);

    // Bornes : nombre d'entrées, taille unitaire, taille totale.
    assert!(
        erreur(prepare_workspace(&racine, limites(2, 1 << 20, 1 << 20))).contains("entry limit")
    );
    assert!(erreur(prepare_workspace(&racine, limites(100, 1 << 20, 6))).contains("size limit"));
    assert!(erreur(prepare_workspace(&racine, limites(100, 10, 100))).contains("total byte limit"));

    // Racine symbolique ou fichier ordinaire.
    let lien_racine = tmp.path().join("lien-racine");
    symlink(&racine, &lien_racine).unwrap();
    assert!(erreur(prepare_workspace(&lien_racine, large)).contains("must not be a symlink"));
    assert!(
        erreur(prepare_workspace(&racine.join("keep.txt"), large))
            .contains("project must be a directory")
    );

    // Lien symbolique, lien dur et FIFO dans le projet.
    let cas_lien = tmp.path().join("cas-lien");
    fs::create_dir(&cas_lien).unwrap();
    fs::write(cas_lien.join("cible"), b"x").unwrap();
    symlink("cible", cas_lien.join("raccourci")).unwrap();
    assert!(erreur(prepare_workspace(&cas_lien, large)).contains("source symlink refused"));

    let cas_dur = tmp.path().join("cas-dur");
    fs::create_dir(&cas_dur).unwrap();
    fs::write(cas_dur.join("a"), b"x").unwrap();
    fs::hard_link(cas_dur.join("a"), cas_dur.join("b")).unwrap();
    assert!(erreur(prepare_workspace(&cas_dur, large)).contains("hard link refused"));

    let cas_fifo = tmp.path().join("cas-fifo");
    fs::create_dir(&cas_fifo).unwrap();
    let chemin = std::ffi::CString::new(cas_fifo.join("tube").as_os_str().as_bytes()).unwrap();
    // SAFETY: chemin C valide terminé par NUL ; crée un FIFO dans un répertoire temporaire.
    assert_eq!(unsafe { libc::mkfifo(chemin.as_ptr(), 0o600) }, 0);
    assert!(erreur(prepare_workspace(&cas_fifo, large)).contains("special source file refused"));

    // Politique de secrets d'import : nom de fichier et contenu à cheval sur deux blocs.
    let staging = tempfile::tempdir().unwrap();
    let secrets = vec![MARQUEUR.to_owned()];
    let cas_nom = tmp.path().join("cas-nom");
    fs::create_dir(&cas_nom).unwrap();
    fs::write(cas_nom.join(format!("x-{MARQUEUR}")), b"x").unwrap();
    let refus = prepare_workspace_in_checking_secrets(&cas_nom, large, staging.path(), &secrets)
        .err()
        .unwrap();
    assert!(is_import_secret_policy_refusal(&refus));
    assert!(
        refus
            .to_string()
            .contains("path matches a protected control secret")
    );
    assert!(!refus.to_string().contains(MARQUEUR));

    let cas_contenu = tmp.path().join("cas-contenu");
    fs::create_dir(&cas_contenu).unwrap();
    let mut contenu = vec![b'z'; 16 * 1024 - 5];
    contenu.extend_from_slice(MARQUEUR.as_bytes());
    fs::write(cas_contenu.join("data.bin"), &contenu).unwrap();
    let refus =
        prepare_workspace_in_checking_secrets(&cas_contenu, large, staging.path(), &secrets)
            .err()
            .unwrap();
    assert!(is_import_secret_policy_refusal(&refus));
    assert!(
        refus
            .to_string()
            .contains("content matches a protected control secret")
    );
    assert!(
        prepare_workspace_in_checking_secrets(&racine, large, staging.path(), &secrets).is_ok()
    );
}
