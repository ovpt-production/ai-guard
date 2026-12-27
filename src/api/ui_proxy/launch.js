(function () {
  "use strict";

  var MAX_WAIT_MS = 60000;
  var INITIAL_DELAY_MS = 500;
  var MAX_DELAY_MS = 2000;

  function readThemeCookie() {
    var parts = document.cookie ? document.cookie.split(";") : [];
    for (var i = 0; i < parts.length; i += 1) {
      var item = parts[i].trim();
      var eq = item.indexOf("=");
      if (eq === -1) {
        continue;
      }
      var name = item.slice(0, eq).trim();
      if (name === "ovpt_theme") {
        var val = item.slice(eq + 1).trim().toLowerCase();
        if (val === "dark" || val === "light") {
          return val;
        }
      }
    }
    return null;
  }

  function applyTheme() {
    var root = document.documentElement;
    var cookieTheme = readThemeCookie();
    if (cookieTheme) {
      root.setAttribute("data-theme", cookieTheme);
      return;
    }
    if (!root.getAttribute("data-theme")) {
      var prefersDark =
        window.matchMedia &&
        window.matchMedia("(prefers-color-scheme: dark)").matches;
      root.setAttribute("data-theme", prefersDark ? "dark" : "light");
    }
  }

  function parseFragment() {
    var raw = window.location.hash || "";
    if (raw.charAt(0) === "#") {
      raw = raw.slice(1);
    }
    var params = new URLSearchParams(raw);
    var ticket = (params.get("ticket") || "").trim();
    var dws = (params.get("dws") || "").trim();
    // PISTE-GUARD-04: strip single-use ticket from browser URL & history immediately.
    if (window.location.hash) {
      window.history.replaceState(null, "", window.location.pathname);
    }
    return { ticket: ticket, dws: dws };
  }

  var STAGE_ORDER = ["pod_starting", "workspace_mounting", "ui_booting", "ready"];
  var STAGE_LABELS = {
    pod_starting: "Démarrage du conteneur isolé…",
    workspace_mounting: "Montage du volume persistant et des compétences…",
    ui_booting: "Initialisation de l'interface Unleash…",
    exchanging: "Établissement de la session sécurisée…",
    ready: "Espace prêt, redirection en cours…",
    error: "Ouverture interrompue"
  };

  function setStage(card, statusEl, stage) {
    card.setAttribute("data-stage", stage);
    if (statusEl && STAGE_LABELS[stage]) {
      statusEl.textContent = STAGE_LABELS[stage];
    }
    var activeIndex = STAGE_ORDER.indexOf(stage);
    if (stage === "exchanging") {
      activeIndex = 3;
    }
    var steps = card.querySelectorAll(".launch-step");
    for (var i = 0; i < steps.length; i += 1) {
      var stepStage = steps[i].getAttribute("data-step");
      var idx = STAGE_ORDER.indexOf(stepStage);
      if (stage === "ready") {
        steps[i].setAttribute("data-status", "done");
      } else if (stage === "error") {
        if (idx >= 0 && idx < activeIndex) {
          steps[i].setAttribute("data-status", "done");
        } else {
          steps[i].setAttribute("data-status", "pending");
        }
      } else if (idx >= 0 && idx < activeIndex) {
        steps[i].setAttribute("data-status", "done");
      } else if (idx === activeIndex) {
        steps[i].setAttribute("data-status", "active");
      } else {
        steps[i].setAttribute("data-status", "pending");
      }
    }
  }

  function showError(card, statusEl, errorBox, errorTitle, errorDetail, title, detail) {
    setStage(card, statusEl, "error");
    errorTitle.textContent = title;
    errorDetail.textContent = detail;
    errorBox.hidden = false;
  }

  function describeExchangeError(status, payload) {
    var reason = payload && typeof payload.reason === "string" ? payload.reason : "";
    if (status === 401 || reason.indexOf("ticket") !== -1 || reason.indexOf("expired") !== -1) {
      return {
        title: "Ticket de connexion expiré ou déjà utilisé",
        detail:
          "Les tickets d'accès sont à usage unique et valables quelques instants. Revenez sur AI-Guard pour relancer l'ouverture de l'espace."
      };
    }
    if (status === 403 || reason.indexOf("revoked") !== -1 || reason.indexOf("stopped") !== -1) {
      return {
        title: "Accès refusé ou espace arrêté",
        detail:
          "Cet espace est arrêté, en pause ou son accès a été révoqué. Vérifiez son état depuis AI-Guard avant de réessayer."
      };
    }
    if (status === 503) {
      return {
        title: "Service momentanément indisponible",
        detail:
          "La passerelle de l'espace ne répond pas encore. Revenez sur AI-Guard puis réessayez dans quelques secondes."
      };
    }
    return {
      title: "Impossible d'ouvrir cet espace",
      detail:
        "La validation sécurisée de la session a échoué (HTTP " +
        String(status) +
        "). Retournez sur AI-Guard pour générer un nouveau lien."
    };
  }

  function sleep(ms) {
    return new Promise(function (resolve) {
      window.setTimeout(resolve, ms);
    });
  }

  async function waitForReadiness(workspaceId, card, statusEl) {
    var readinessUrl =
      "/ui-proxy/workspaces/" + encodeURIComponent(workspaceId) + "/_auth/readiness";
    var startedAt = Date.now();
    var delayMs = INITIAL_DELAY_MS;

    while (Date.now() - startedAt < MAX_WAIT_MS) {
      var resp;
      try {
        resp = await window.fetch(readinessUrl, {
          method: "GET",
          credentials: "same-origin",
          cache: "no-store",
          headers: { Accept: "application/json" }
        });
      } catch (_err) {
        resp = null;
      }

      if (resp && resp.ok) {
        var data = null;
        try {
          data = await resp.json();
        } catch (_parseErr) {
          data = null;
        }
        if (data && typeof data === "object") {
          var state = typeof data.state === "string" ? data.state.toUpperCase() : "";
          var stage = typeof data.stage === "string" ? data.stage : "pod_starting";
          if (data.ready === true) {
            setStage(card, statusEl, "exchanging");
            return { ok: true };
          }
          if (
            state === "PAUSED" ||
            state === "STOPPED" ||
            state === "KILLED" ||
            state === "DESTROYED" ||
            state === "TERMINATED" ||
            state === "REVOKED" ||
            state === "ERROR"
          ) {
            return {
              ok: false,
              title: "Espace en pause ou arrêté",
              detail:
                "Cet espace est actuellement arrêté (" +
                state +
                "). Revenez sur AI-Guard pour le démarrer avant de l'ouvrir."
            };
          }
          setStage(card, statusEl, stage);
        }
      } else if (resp && (resp.status === 403 || resp.status === 404)) {
        return {
          ok: false,
          title: "Espace introuvable ou accès refusé",
          detail:
            "Cet espace n'est plus disponible ou votre accès a été révoqué. Retournez sur AI-Guard."
        };
      }

      var remaining = MAX_WAIT_MS - (Date.now() - startedAt);
      if (remaining <= 0) {
        break;
      }
      await sleep(Math.min(delayMs, remaining));
      delayMs = Math.min(Math.round(delayMs * 1.5), MAX_DELAY_MS);
    }

    return {
      ok: false,
      title: "Délai de démarrage dépassé",
      detail:
        "L'espace n'est pas devenu prêt dans les 60 secondes imparties. Retournez sur AI-Guard pour vérifier son état."
    };
  }

  async function exchangeAndRedirect(workspaceId, ticket, dws) {
    var exchangeUrl =
      "/ui-proxy/workspaces/" + encodeURIComponent(workspaceId) + "/_auth/exchange";
    var bodyObj = { ticket: ticket };
    if (dws) {
      bodyObj.data_workspace_id = dws;
    }

    var resp = await window.fetch(exchangeUrl, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bodyObj)
    });

    if (resp.ok) {
      window.location.replace(
        "/ui-proxy/workspaces/" + encodeURIComponent(workspaceId) + "/"
      );
      return { ok: true };
    }

    var payload = null;
    try {
      payload = await resp.json();
    } catch (_err) {
      payload = null;
    }
    var err = describeExchangeError(resp.status, payload);
    return { ok: false, title: err.title, detail: err.detail };
  }

  async function run() {
    applyTheme();
    var card = document.getElementById("launch-card");
    var statusEl = document.getElementById("launch-status-text");
    var errorBox = document.getElementById("launch-error");
    var errorTitle = document.getElementById("launch-error-title");
    var errorDetail = document.getElementById("launch-error-detail");
    if (!card || !statusEl || !errorBox || !errorTitle || !errorDetail) {
      return;
    }

    var workspaceId = (card.getAttribute("data-workspace-id") || "").trim();
    var parsed = parseFragment();

    if (!workspaceId || !parsed.ticket) {
      showError(
        card,
        statusEl,
        errorBox,
        errorTitle,
        errorDetail,
        "Ticket d'accès manquant",
        "Aucun ticket de connexion valide n'a été transmis. Ouvrez votre espace directement depuis le tableau de bord AI-Guard."
      );
      return;
    }

    setStage(card, statusEl, "pod_starting");
    var readyResult = await waitForReadiness(workspaceId, card, statusEl);
    if (!readyResult.ok) {
      showError(
        card,
        statusEl,
        errorBox,
        errorTitle,
        errorDetail,
        readyResult.title,
        readyResult.detail
      );
      return;
    }

    try {
      var exchangeResult = await exchangeAndRedirect(
        workspaceId,
        parsed.ticket,
        parsed.dws
      );
      if (!exchangeResult.ok) {
        showError(
          card,
          statusEl,
          errorBox,
          errorTitle,
          errorDetail,
          exchangeResult.title,
          exchangeResult.detail
        );
        return;
      }
      setStage(card, statusEl, "ready");
    } catch (_netErr) {
      showError(
        card,
        statusEl,
        errorBox,
        errorTitle,
        errorDetail,
        "Erreur réseau pendant la connexion",
        "Impossible de joindre la passerelle de l'espace. Vérifiez votre connexion et relancez depuis AI-Guard."
      );
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", run);
  } else {
    run();
  }
})();
