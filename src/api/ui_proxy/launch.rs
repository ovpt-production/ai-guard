//! Launch page of a workspace UI (CLDB-063).
//!
//! Consoles live on other origins and cannot send the same-origin `POST` of the ticket exchange. They
//! open `…/_auth/exchange#ticket=<ticket>` instead, and this static page posts the ticket. The fragment
//! never reaches a server, and nothing is sent before a click: a hostile link stays without effect.

use super::apply_ui_proxy_security_headers;
use axum::{
    extract::RawQuery,
    http::{StatusCode, header},
    response::{Html, IntoResponse, Response},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use ring::digest::{SHA256, digest};

const STYLE: &str = ":root{color-scheme:light dark;font:16px/1.5 system-ui,sans-serif}\
body{display:grid;min-height:100dvh;margin:0;place-items:center}main{max-width:28rem;padding:1.5rem}\
button{padding:.6rem 1.2rem;font:inherit}";

const SCRIPT: &str = r#"
const say = (fr, en) => (navigator.language.startsWith("fr") ? fr : en);
const [title, text, button] = ["title", "text", "open"].map((id) => document.getElementById(id));
const ticket = new URLSearchParams(location.hash.slice(1)).get("ticket");
history.replaceState(null, "", location.pathname);

function show(message, canOpen) {
  text.textContent = message;
  button.hidden = !canOpen;
  button.disabled = false;
}
const refuse = () => show(say("Ce lien est incomplet, expiré ou déjà utilisé, ou le workspace est arrêté. Rouvrez-le depuis votre console.",
  "This link is incomplete, expired or already used, or the workspace is stopped. Open it again from your console."), false);

document.documentElement.lang = say("fr", "en");
document.title = title.textContent = say("Ouvrir le workspace", "Open the workspace");
button.textContent = say("Continuer", "Continue");
if (ticket) show(say("Continuez si vous venez de demander cette ouverture depuis votre console. Sinon, fermez cet onglet.",
  "Continue if you have just asked for this from your console. Otherwise, close this tab."), true);
else refuse();

button.onclick = async () => {
  button.disabled = true;
  const status = await fetch(location.pathname, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ticket }),
  }).then((response) => response.status, () => 0);
  if (status === 200) location.replace("../");
  else if ([400, 401, 403].includes(status)) refuse();
  else show(say("AI-Guard n’a pas pu ouvrir le workspace. Réessayez.", "AI-Guard could not open the workspace. Try again."), true);
};
"#;

pub(super) async fn page(RawQuery(query): RawQuery) -> Response {
    // PISTE-GUARD-04: a ticket in the query string would reach logs and `Referer`.
    if query.is_some() {
        return (StatusCode::METHOD_NOT_ALLOWED, [(header::ALLOW, "POST")]).into_response();
    }
    let hash = |inline: &str| STANDARD.encode(digest(&SHA256, inline.as_bytes()));
    let csp = format!(
        "default-src 'none'; script-src 'sha256-{}'; style-src 'sha256-{}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        hash(SCRIPT),
        hash(STYLE)
    );
    let mut page = Html(format!(
        r#"<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>AI-Guard</title><style>{STYLE}</style>
<main><h1 id="title"></h1><p id="text" role="status"></p><button id="open" hidden></button></main><script>{SCRIPT}</script></html>"#
    ))
    .into_response();
    apply_ui_proxy_security_headers(&mut page);
    ([(header::CONTENT_SECURITY_POLICY, csp)], page).into_response()
}
