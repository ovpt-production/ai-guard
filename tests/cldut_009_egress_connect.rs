//! CLDUT-009 : frontière de sortie réseau.
//!
//! Le médiateur CONNECT ne résout aucun nom qu'il refuse, ne joint que les IP épinglées par la
//! passerelle et coupe un tunnel dès que le droit tombe. `Exterieur` remplace seulement ce qui est
//! hors du produit (TokenReview, DNS, passerelle, réseau, horloge) et note chaque appel reçu, dans
//! l'ordre : l'absence d'un appel est donc vérifiable.

use agentsandbox::{
    aifm::MediatedConnectDecisionV1,
    egress::{
        Authority, EgressPolicyV1, EgressTransport, PolicyLimits, ResolutionError,
        ValidatedResolution,
        frontend::FrontendError::{self, Header, PrematureData, Size, Syntax},
        proxy_env::{parse_marker, proxy_url},
        web_mediator::{
            AuthenticatedHead, BoxFuture, Clock, Dialer, Evaluator,
            HandleOutcome::{self, *},
            MediatorConfig, MediatorError, Resolver, TokenReviewer, WebEgressMediator,
            parse_authenticated_connect_head,
        },
    },
};
use std::{
    collections::VecDeque,
    net::IpAddr,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering::SeqCst},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, DuplexStream, duplex},
    task::JoinHandle,
};

const CIBLE: &str = "docs.example.org:443";
/// Seul ordre permis des appels vers l'extérieur.
const CHAINE: [&str; 4] = ["jeton", "dns", "passerelle", "connexion"];
/// Heure de départ. Tous les instants de ce fichier sont des millisecondes comptées depuis elle.
const T0: u64 = 1_000_000;

type Decision = Result<MediatedConnectDecisionV1, MediatorError>;

struct Exterieur {
    horloge: AtomicU64,
    lectures_horloge: AtomicU64,
    journal: Mutex<Vec<String>>,
    pod: Result<Option<String>, MediatorError>,
    dns: Result<Vec<IpAddr>, MediatorError>,
    decisions: Mutex<VecDeque<Decision>>,
    amont: Mutex<Option<DuplexStream>>,
    connexion_ms: u64,
}

impl Exterieur {
    /// Tout fonctionne ; `decisions` sont les réponses successives de la passerelle.
    fn new<const N: usize>(decisions: [Decision; N]) -> Self {
        Self {
            horloge: AtomicU64::new(0),
            lectures_horloge: AtomicU64::new(0),
            journal: Mutex::default(),
            pod: Ok(Some("pod-1".into())),
            dns: Ok(vec![ip("93.184.216.34"), ip("8.8.8.8")]),
            decisions: Mutex::new(decisions.into()),
            amont: Mutex::new(Some(duplex(64).0)),
            connexion_ms: 0,
        }
    }

    fn note(&self, appel: String) {
        self.journal.lock().unwrap().push(appel);
    }

    fn journal(&self) -> Vec<String> {
        self.journal.lock().unwrap().clone()
    }

    /// Nature de chaque appel reçu : le premier mot de sa ligne de journal.
    fn appels(&self) -> Vec<String> {
        let nature = |ligne: String| ligne.split(' ').next().unwrap().to_owned();
        self.journal().into_iter().map(nature).collect()
    }
}

impl TokenReviewer for Exterieur {
    fn review_token<'a>(
        &'a self,
        token: &'a str,
    ) -> BoxFuture<'a, Result<Option<String>, MediatorError>> {
        self.note(format!("jeton {token}"));
        Box::pin(async move { self.pod.clone() })
    }
}

impl Resolver for Exterieur {
    fn resolve<'a>(
        &'a self,
        host: &'a str,
        port: u16,
    ) -> BoxFuture<'a, Result<Vec<IpAddr>, MediatorError>> {
        self.note(format!("dns {host}:{port}"));
        Box::pin(async move { self.dns.clone() })
    }
}

impl Evaluator for Exterieur {
    fn evaluate<'a>(
        &'a self,
        pod: &'a str,
        url: &'a str,
        ips: &'a [IpAddr],
    ) -> BoxFuture<'a, Decision> {
        self.note(format!("passerelle {pod} {url} {ips:?}"));
        let decision = self.decisions.lock().unwrap().pop_front();
        Box::pin(async move { decision.expect("appel à la passerelle non prévu par le test") })
    }
}

impl Dialer for Exterieur {
    type Stream = DuplexStream;

    fn dial_pinned<'a>(
        &'a self,
        ips: &'a [IpAddr],
        port: u16,
    ) -> BoxFuture<'a, Result<DuplexStream, MediatorError>> {
        self.note(format!("connexion {ips:?} port {port}"));
        self.horloge.fetch_add(self.connexion_ms, SeqCst);
        let amont = self.amont.lock().unwrap().take();
        Box::pin(async move { amont.ok_or_else(panne) })
    }
}

impl Clock for Exterieur {
    fn now_ms(&self) -> u64 {
        self.lectures_horloge.fetch_add(1, SeqCst);
        T0 + self.horloge.load(SeqCst)
    }
}

fn ip(texte: &str) -> IpAddr {
    texte.parse().unwrap()
}

fn panne() -> MediatorError {
    MediatorError::Io("panne simulée".into())
}

/// Accord de la passerelle : une seule des deux IP résolues est épinglée.
fn accord(echeance: Option<u64>) -> MediatedConnectDecisionV1 {
    MediatedConnectDecisionV1 {
        allowed: true,
        reason_code: "test".into(),
        pinned_resolved_ips: vec![ip("8.8.8.8")],
        permit_id: None,
        permit_expires_at_ms: echeance.map(|ms| (T0 + ms).try_into().unwrap()),
        tenant_id: None,
    }
}

/// Toutes les réponses de la passerelle qui ne donnent aucun droit à `instant`, avec l'issue
/// attendue pour un tunnel déjà ouvert.
fn reponses_sans_droit(instant: u64) -> [(&'static str, Decision, HandleOutcome); 5] {
    let (mut refus, mut sans_ip, mut negative) = (accord(None), accord(None), accord(None));
    refus.allowed = false;
    sans_ip.pinned_resolved_ips.clear();
    negative.permit_expires_at_ms = Some(-1);
    [
        ("passerelle en panne", Err(panne()), TunnelRevoked),
        ("refus avec une IP épinglée", Ok(refus), TunnelRevoked),
        ("accord sans IP épinglée", Ok(sans_ip), TunnelRevoked),
        ("échéance négative", Ok(negative), TunnelExpired),
        ("permis échu", Ok(accord(Some(instant))), TunnelExpired),
    ]
}

fn requete(cible: &str) -> String {
    format!(
        "CONNECT {cible} HTTP/1.1\r\nHost: {cible}\r\nProxy-Authorization: Bearer jeton-factice\r\n\r\n"
    )
}

/// Un médiateur cassé doit faire échouer un test, jamais le bloquer.
async fn borne<T>(attente: impl Future<Output = T>) -> T {
    let reponse = tokio::time::timeout(Duration::from_secs(10), attente).await;
    reponse.expect("le médiateur ne rend pas la main")
}

/// Lance le médiateur sur une connexion entrante.
fn sert(
    ext: &Arc<Exterieur>,
    config: MediatorConfig,
    entrant: DuplexStream,
) -> JoinHandle<HandleOutcome> {
    let e = || Arc::clone(ext);
    let mediateur = WebEgressMediator::new(e(), e(), e(), e(), e(), config);
    tokio::spawn(async move { mediateur.handle_connection(entrant).await.unwrap() })
}

/// Envoie `octets`, ferme l'émission, puis rend l'issue du médiateur et le statut HTTP reçu.
async fn echange(ext: &Arc<Exterieur>, octets: &str) -> (HandleOutcome, String) {
    let (mut client, entrant) = duplex(32 * 1024);
    let tache = sert(ext, MediatorConfig::default(), entrant);
    client.write_all(octets.as_bytes()).await.unwrap();
    client.shutdown().await.unwrap();
    let mut reponse = String::new();
    borne(client.read_to_string(&mut reponse)).await.unwrap();
    let statut = reponse.split(' ').nth(1).unwrap_or("aucun");
    (tache.await.unwrap(), statut.to_owned())
}

struct Tunnel {
    ext: Arc<Exterieur>,
    client: DuplexStream,
    amont: DuplexStream,
    tache: JoinHandle<HandleOutcome>,
}

impl Tunnel {
    /// Ouvre un tunnel dont la garde regarde l'heure à chaque milliseconde. La cadence d'une heure
    /// demandée ici doit être ramenée à 30 s par le médiateur.
    async fn ouvre(mut ext: Exterieur, cible: &str) -> Self {
        let (sortant, amont) = duplex(64);
        *ext.amont.get_mut().unwrap() = Some(sortant);
        let ext = Arc::new(ext);
        let config = MediatorConfig {
            reeval_interval_ms: 3_600_000,
            reeval_tick_sleep: Duration::from_millis(1),
        };
        // Tampon de 16 octets : l'en-tête arrive en fragments, comme sur un vrai réseau.
        let (mut client, entrant) = duplex(16);
        let tache = sert(&ext, config, entrant);
        let demande = requete(cible);
        client.write_all(demande.as_bytes()).await.unwrap();
        let mut reponse = [0; 39];
        borne(client.read_exact(&mut reponse)).await.unwrap();
        assert_eq!(&reponse, b"HTTP/1.1 200 Connection Established\r\n\r\n");
        let tunnel = Self {
            ext,
            client,
            amont,
            tache,
        };
        // La garde a démarré avant que le test ne déplace l'horloge.
        assert!(tunnel.ouvert_a(tunnel.ext.horloge.load(SeqCst)).await);
        tunnel
    }

    /// Règle l'horloge et laisse la garde la lire deux fois : à la seconde lecture, elle a tiré
    /// toutes les conséquences de la première. Dit alors si le tunnel est encore ouvert.
    async fn ouvert_a(&self, instant: u64) -> bool {
        self.ext.horloge.store(instant, SeqCst);
        let attendues = self.lectures() + 2;
        borne(async {
            while !self.tache.is_finished() && self.lectures() < attendues {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        })
        .await;
        !self.tache.is_finished()
    }

    fn lectures(&self) -> u64 {
        self.ext.lectures_horloge.load(SeqCst)
    }

    fn evaluations(&self) -> usize {
        let appels = self.ext.appels();
        appels.iter().filter(|n| *n == "passerelle").count()
    }

    /// Issue d'un tunnel coupé, une fois vérifié que ses deux extrémités sont fermées.
    async fn issue(mut self) -> HandleOutcome {
        let client = borne(self.client.read(&mut [0])).await.unwrap();
        let amont = borne(self.amont.read(&mut [0])).await.unwrap();
        assert_eq!((client, amont), (0, 0));
        self.tache.await.unwrap()
    }
}

#[test]
fn cldut_009_chaque_defaut_de_l_entete_connect_a_son_refus() {
    let refus = |octets: &[u8]| parse_authenticated_connect_head(octets).unwrap_err();
    let ligne = format!("CONNECT {CIBLE} HTTP/1.1\r\n");
    let hote = format!("Host: {CIBLE}");
    let nom = "Proxy-Authorization:";
    let jeton = format!("{nom} Bearer abc.DEF-1_2~3+/=");
    let second = jeton.to_lowercase();
    for (suite, raison) in [
        (format!("{hote}\r\n{jeton}\r\n\r\nGET /"), PrematureData),
        // La ligne du jeton est retirée avant la seconde analyse : personne d'autre ne la relit.
        (format!("{hote}\r\n{jeton}\n\r\n\r\n"), Syntax),
        (format!("{hote}\r\n{jeton}\r\r\n\r\n"), Syntax),
        (format!("{hote}\r\n{jeton}\r\nsans valeur\r\n\r\n"), Syntax),
        (format!("{hote}\r\n{jeton}\r\n{second}\r\n\r\n"), Header),
        (format!("{hote}\r\n{jeton} deux\r\n\r\n"), Header),
        (format!("{hote}\r\n{nom} Bearer \r\n\r\n"), Header),
        (format!("{hote}\r\n{nom} Basic a\r\n\r\n"), Header),
        (format!("Host: b.example:443\r\n{jeton}\r\n\r\n"), Header),
    ] {
        let entete = format!("{ligne}{suite}");
        assert_eq!(refus(entete.as_bytes()), raison, "{suite:?}");
    }
    let mut non_utf8 = format!("{ligne}{hote}\r\n{jeton}\r\nA: ").into_bytes();
    non_utf8.extend_from_slice(b"\xff\r\n\r\n");
    assert_eq!(refus(&non_utf8), Syntax, "octet non UTF-8");
    assert_eq!(refus(b"\nCONNECT"), Syntax, "saut de ligne en tête");
    for cible in [
        "[::1]:443",
        "[::ffff:127.0.0.1]:443",
        "::1:443",
        "fe80::1:443",
        "127%2e0.0.1:443",
        "compte:secret@docs.example.org:443",
        "docs.example.org",
        "docs.example.org:https",
    ] {
        let raison = refus(requete(cible).as_bytes());
        assert_eq!(raison, FrontendError::Authority, "{cible}");
    }
}

#[test]
fn cldut_009_le_jeton_est_retire_de_l_entete_et_les_tailles_sont_bornees_a_l_octet() {
    let lit = |entete: &str| parse_authenticated_connect_head(entete.as_bytes());
    let pret = |entete: &str| matches!(lit(entete), Ok(AuthenticatedHead::Ready { .. }));
    let debut = format!("CONNECT {CIBLE} HTTP/1.1\r\nHost: {CIBLE}\r\n");
    let entete = |jeton: &str, remplissage: usize| {
        let a = "a".repeat(remplissage);
        format!("{debut}PROXY-authorization: bearer {jeton}\r\nX-A: {a}\r\n\r\n")
    };

    let complet = entete("abc", 1);
    let attendu = AuthenticatedHead::Ready {
        bearer_token: "abc".into(),
        sanitized_head: format!("{debut}X-A: a\r\n\r\n").into_bytes(),
    };
    assert_eq!(lit(&complet), Ok(attendu));
    // Un segment TCP peut s'arrêter n'importe où : ce n'est jamais une erreur.
    for coupure in 0..complet.len() {
        let lu = lit(&complet[..coupure]);
        assert_eq!(lu, Ok(AuthenticatedHead::Incomplete), "{coupure}");
    }

    assert!(pret(&entete(&"a".repeat(8_192), 1)));
    assert_eq!(lit(&entete(&"a".repeat(8_193), 1)), Err(Header));

    let marge = 16_384 - entete("abc", 0).len();
    assert!(pret(&entete("abc", marge)));
    assert_eq!(lit(&entete("abc", marge + 1)), Err(Size));
    let sans_fin = "a".repeat(16_384);
    assert_eq!(lit(&sans_fin[1..]), Ok(AuthenticatedHead::Incomplete));
    assert_eq!(lit(&sans_fin), Err(Size));
}

#[tokio::test]
async fn cldut_009_un_entete_refuse_ne_declenche_aucun_appel() {
    let complet = requete(CIBLE);
    let collees = format!("{complet}GET / HTTP/1.1\r\n\r\n");
    let sans_fin = "a".repeat(20_000);
    for (cas, octets, statut) in [
        ("client parti", &complet[..complet.len() - 2], "aucun"),
        ("données collées", collees.as_str(), "400"),
        ("en-tête sans fin", sans_fin.as_str(), "400"),
    ] {
        let ext = Arc::new(Exterieur::new([]));
        let (issue, recu) = echange(&ext, octets).await;
        assert_eq!((issue, recu.as_str()), (BadRequest, statut), "{cas}");
        assert!(ext.journal().is_empty(), "{cas}");
    }
}

#[tokio::test]
async fn cldut_009_aucune_ip_litterale_ni_nom_ambigu_n_atteint_le_dns() {
    for cible in [
        "127.0.0.1:443",
        "127.1:443",
        "2130706433:443",
        "0177.0.0.1:443",
        "0x7f.0x0.0x0.0x1:443",
        "0x7f000001:443",
        "169.254.169.254:80",
        "8.8.8.8:443",
        "docs.example.org.:443",
        "docs..example.org:443",
        "-docs.example.org:443",
        "localhost:443",
        "docs.example.org:0",
        "docs.example.org:0443",
        "docs.example.org:65536",
    ] {
        let ext = Arc::new(Exterieur::new([]));
        let (issue, statut) = echange(&ext, &requete(cible)).await;
        assert_eq!((issue, statut.as_str()), (PolicyDenied, "403"), "{cible}");
        assert_eq!(ext.appels(), CHAINE[..1], "{cible}");
    }
}

#[tokio::test]
async fn cldut_009_chaque_panne_arrete_la_chaine_avant_l_appel_suivant() {
    type Cas = (&'static str, fn(&mut Exterieur), HandleOutcome, usize);
    let cas: [Cas; 6] = [
        ("revue en panne", |e| e.pod = Err(panne()), AuthDenied, 1),
        ("pod vide", |e| e.pod = Ok(Some(" ".into())), AuthDenied, 1),
        ("DNS en panne", |e| e.dns = Err(panne()), PolicyDenied, 2),
        ("DNS vide", |e| e.dns = Ok(vec![]), PolicyDenied, 2),
        (
            "amont fermé",
            |e| e.amont = Mutex::default(),
            UpstreamDialFailed,
            4,
        ),
        ("amont lent", |e| e.connexion_ms = 10_000, PolicyDenied, 4),
    ];
    for (nom, casse, attendue, appels) in cas {
        let mut ext = Exterieur::new([Ok(accord(None))]);
        casse(&mut ext);
        let ext = Arc::new(ext);
        let (issue, statut) = echange(&ext, &requete(CIBLE)).await;
        let http = if attendue == UpstreamDialFailed {
            "502"
        } else {
            "403"
        };
        assert_eq!((issue, statut.as_str()), (attendue, http), "{nom}");
        assert_eq!(ext.appels(), CHAINE[..appels], "{nom}");
    }
}

#[tokio::test]
async fn cldut_009_rien_n_est_joint_sans_droit_entier_de_la_passerelle() {
    for (cas, reponse, _) in reponses_sans_droit(0) {
        let ext = Arc::new(Exterieur::new([reponse]));
        let (issue, statut) = echange(&ext, &requete(CIBLE)).await;
        assert_eq!((issue, statut.as_str()), (PolicyDenied, "403"), "{cas}");
        assert_eq!(ext.appels(), CHAINE[..3], "{cas}");
    }
}

#[tokio::test]
async fn cldut_009_seule_l_ip_epinglee_est_jointe_sous_le_nom_et_le_port_evalues() {
    for (demande, port, url) in [
        ("DOCS.Example.ORG:443", 443, "https://docs.example.org:443/"),
        ("docs.example.org:80", 80, "http://docs.example.org:80/"),
        ("docs.example.org:22", 22, "https://docs.example.org:22/"),
    ] {
        let mut ext = Exterieur::new([Ok(accord(None)), Ok(accord(None))]);
        ext.connexion_ms = 9_999;
        let tunnel = Tunnel::ouvre(ext, demande).await;
        assert!(tunnel.ouvert_a(9_999 + 30_000).await, "{demande}");
        assert_eq!(
            tunnel.ext.journal(),
            [
                "jeton jeton-factice".to_owned(),
                format!("dns docs.example.org:{port}"),
                format!("passerelle pod-1 {url} [93.184.216.34, 8.8.8.8]"),
                format!("connexion [8.8.8.8] port {port}"),
                format!("passerelle pod-1 {url} [8.8.8.8]"),
            ]
        );
    }
}

#[tokio::test]
async fn cldut_009_aucun_tunnel_ne_survit_a_l_echeance_de_son_permis() {
    // Échéance donnée à l'ouverture, puis à la réévaluation de 30 s, et coupure attendue.
    for (echeance, a_l_ouverture, a_30_s, coupure) in [
        ("avant 30 s", Some(10_000), None, 10_000),
        ("inchangée", Some(40_000), None, 40_000),
        ("jamais prolongée", Some(40_000), Some(900_000), 40_000),
        ("raccourcie", Some(40_000), Some(35_000), 35_000),
        ("ajoutée", None, Some(35_000), 35_000),
    ] {
        let decisions = [Ok(accord(a_l_ouverture)), Ok(accord(a_30_s))];
        let tunnel = Tunnel::ouvre(Exterieur::new(decisions), CIBLE).await;
        if coupure > 30_000 {
            assert!(tunnel.ouvert_a(30_000).await, "{echeance}");
            assert_eq!(tunnel.evaluations(), 2, "{echeance}");
        }
        assert!(tunnel.ouvert_a(coupure - 1).await, "{echeance}");
        assert!(!tunnel.ouvert_a(coupure).await, "{echeance}");
        assert_eq!(tunnel.issue().await, TunnelExpired, "{echeance}");
    }
}

#[tokio::test]
async fn cldut_009_la_premiere_reevaluation_sans_droit_coupe_le_tunnel_a_30_s() {
    for (cas, reponse, issue) in reponses_sans_droit(30_000) {
        let decisions = [Ok(accord(None)), reponse];
        let tunnel = Tunnel::ouvre(Exterieur::new(decisions), CIBLE).await;
        assert!(tunnel.ouvert_a(29_999).await, "{cas}");
        assert_eq!(tunnel.evaluations(), 1, "{cas}");
        let lectures = tunnel.lectures();
        assert!(!tunnel.ouvert_a(30_000).await, "{cas}");
        // Coupé sans attendre le battement suivant, qui viendrait 30 s plus tard en production.
        assert_eq!(tunnel.lectures(), lectures + 1, "{cas}");
        assert_eq!(tunnel.issue().await, issue, "{cas}");
    }
}

#[tokio::test]
async fn cldut_009_un_client_qui_a_fini_d_emettre_recoit_encore_la_reponse() {
    let mut tunnel = Tunnel::ouvre(Exterieur::new([Ok(accord(None))]), CIBLE).await;
    let (mut question, mut reponse) = (String::new(), String::new());
    tunnel.client.write_all(b"question").await.unwrap();
    tunnel.client.shutdown().await.unwrap();
    borne(tunnel.amont.read_to_string(&mut question))
        .await
        .unwrap();
    tunnel.amont.write_all(b"reponse").await.unwrap();
    tunnel.amont.shutdown().await.unwrap();
    borne(tunnel.client.read_to_string(&mut reponse))
        .await
        .unwrap();
    assert_eq!([question, reponse], ["question", "reponse"]);
    assert_eq!(borne(tunnel.tache).await.unwrap(), TunnelClosedCleanly);
}

#[tokio::test]
async fn cldut_009_un_client_parti_avant_l_accord_ne_laisse_rien_d_ouvert() {
    let (sortant, mut amont) = duplex(64);
    let mut ext = Exterieur::new([Ok(accord(None))]);
    ext.amont = Mutex::new(Some(sortant));
    let (mut client, entrant) = duplex(1024);
    client.write_all(requete(CIBLE).as_bytes()).await.unwrap();
    drop(client);
    let tache = sert(&Arc::new(ext), MediatorConfig::default(), entrant);
    assert_eq!(borne(tache).await.unwrap(), TunnelClosedCleanly);
    assert_eq!(borne(amont.read(&mut [0])).await.unwrap(), 0);
}

#[test]
fn cldut_009_la_cadence_de_reevaluation_reste_entre_1_ms_et_30_s() {
    for (demandee, retenue) in [
        (0, 1),
        (1, 1),
        (30_000, 30_000),
        (30_001, 30_000),
        (u64::MAX, 30_000),
    ] {
        let config = MediatorConfig::with_reeval_interval_ms(demandee);
        assert_eq!(config.reeval_interval_ms, retenue, "{demandee}");
        assert_eq!(config.reeval_tick_sleep, Duration::from_millis(retenue));
    }
}

fn autorite(nom: &str, port: u16) -> Authority {
    Authority::new(nom, port, EgressTransport::ConnectTcpOpaque).unwrap()
}

#[test]
fn cldut_009_chaque_plage_speciale_est_refusee_de_sa_premiere_a_sa_derniere_adresse() {
    let verdict = |ip: IpAddr| {
        let cible = autorite("docs.example.org", 443);
        ValidatedResolution::new(&cible, &[ip], PolicyLimits::default()).map(|_| ip)
    };
    let voisine = |ip: IpAddr, pas: i8| match ip {
        IpAddr::V4(v4) => u32::from(v4)
            .checked_add_signed(pas.into())
            .map(|n| IpAddr::V4(n.into())),
        IpAddr::V6(v6) => u128::from(v6)
            .checked_add_signed(pas.into())
            .map(|n| IpAddr::V6(n.into())),
    };
    // Les autres plages IPv6 ont déjà leurs bornes dans `src/egress/policy_tests.rs`.
    for (premiere, derniere) in [
        ("0.0.0.0", "0.255.255.255"),
        ("10.0.0.0", "10.255.255.255"),
        ("100.64.0.0", "100.127.255.255"),
        ("127.0.0.0", "127.255.255.255"),
        ("169.254.0.0", "169.254.255.255"),
        ("172.16.0.0", "172.31.255.255"),
        ("192.0.0.0", "192.0.0.255"),
        ("192.0.2.0", "192.0.2.255"),
        ("192.31.196.0", "192.31.196.255"),
        ("192.52.193.0", "192.52.193.255"),
        ("192.88.99.0", "192.88.99.255"),
        ("192.168.0.0", "192.168.255.255"),
        ("192.175.48.0", "192.175.48.255"),
        ("198.18.0.0", "198.19.255.255"),
        ("198.51.100.0", "198.51.100.255"),
        ("203.0.113.0", "203.0.113.255"),
        ("224.0.0.0", "255.255.255.255"),
        ("2001:db8::", "2001:db8:ffff:ffff:ffff:ffff:ffff:ffff"),
        ("2002::", "2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff"),
    ] {
        let (premiere, derniere) = (ip(premiere), ip(derniere));
        for ip in [premiere, derniere] {
            assert_eq!(verdict(ip), Err(ResolutionError::NonPublicAddress), "{ip}");
        }
        let voisines = [voisine(premiere, -1), voisine(derniere, 1)];
        for ip in voisines.into_iter().flatten() {
            assert_eq!(verdict(ip), Ok(ip));
        }
    }
}

#[test]
fn cldut_009_l_empreinte_d_une_politique_change_avec_le_port_le_nom_et_les_limites() {
    let empreinte = |nom, port, max_destinations| {
        let limites = PolicyLimits::new(max_destinations, 16).unwrap();
        let politique = EgressPolicyV1::new(1, 100, 200, &[autorite(nom, port)], limites);
        politique.unwrap().digest()
    };
    let reference = empreinte("docs.example.org", 443, 128);
    assert_eq!(reference, empreinte("DOCS.example.org", 443, 128));
    assert_ne!(reference, empreinte("docs.example.org", 22, 128), "port");
    assert_ne!(reference, empreinte("docs.example.net", 443, 128), "nom");
    assert_ne!(reference, empreinte("docs.example.org", 443, 127), "limite");
}

#[test]
fn cldut_009_le_marqueur_de_proxy_n_admet_que_la_boucle_locale_et_un_port_ordinaire() {
    for port in [1_024, 3_128, 65_535] {
        assert_eq!(parse_marker(&proxy_url(port)), Some(port));
    }
    for marqueur in [
        "http://127.0.0.1:1023",
        "http://127.0.0.1:",
        "http://127.0.0.1:3128\n",
        "http://127.0.0.1:3128@autre.example",
        "http://127.0.0.1.autre.example:3128",
        "http://0.0.0.0:3128",
        "http://[::1]:3128",
    ] {
        assert_eq!(parse_marker(marqueur), None, "{marqueur:?}");
    }
}
