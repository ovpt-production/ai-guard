use super::*;

#[test]
fn cldb_510_absolute_path_mappe_alias_macos_exact_et_sous_chemins() {
    assert_eq!(absolute_path(Path::new("/")).unwrap(), PathBuf::from("/"));
    assert!(absolute_path(Path::new("/tmp/../etc")).is_err());

    #[cfg(target_os = "macos")]
    {
        for (input, expected) in [
            ("/tmp", "/private/tmp"),
            ("/var", "/private/var"),
            ("/etc", "/private/etc"),
            ("/tmp/", "/private/tmp"),
            ("/var/", "/private/var"),
            ("/etc/", "/private/etc"),
            ("/tmp/sub/file", "/private/tmp/sub/file"),
            ("/var/db/x", "/private/var/db/x"),
            ("/etc/hosts", "/private/etc/hosts"),
        ] {
            let got = absolute_path(Path::new(input)).unwrap_or_else(|err| {
                panic!("CLDB-510: absolute_path({input:?}) doit réussir et rendre {expected:?}, obtenu Err({err})")
            });
            assert_eq!(
                got,
                PathBuf::from(expected),
                "CLDB-510: normalisation attendue pour {input:?}"
            );
        }
    }
}
