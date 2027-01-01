(function () {
  "use strict";

  var MAX_WAIT_MS = 60000;
  var INITIAL_DELAY_MS = 500;
  var MAX_DELAY_MS = 2000;

  var I18N = {
    fr: {
      pageTitle: "OVPT · AI-Guard — Ouverture de l’espace Unleash",
      pill: "Connexion sécurisée",
      heading: "Ouverture de votre espace Unleash",
      defaultContext: "Espace Unleash isolé",
      workspaceContextPrefix: "Espace : ",
      subtitle:
        "Vérification de la disponibilité de l’espace et établissement de votre session.",
      returnLink: "Retour vers AI-Guard",
      detailsSummary: "Détails techniques",
      detailsIdLabel: "Identifiant de l’espace",
      detailsModeLabel: "Mode de transfert",
      detailsModeValue: "Même origine (ticket à usage unique)",
      stageLabels: {
        checking: "Vérification de la disponibilité de l’espace…",
        pod_starting: "Démarrage du conteneur isolé…",
        workspace_mounting: "Montage du volume persistant et des compétences…",
        ui_booting: "Initialisation de l’interface Unleash…",
        exchanging: "Établissement de la session sécurisée…",
        ready: "Espace prêt, redirection en cours…",
        error: "Ouverture interrompue"
      },
      stepLabels: {
        checking: "Vérification de la disponibilité de l’espace",
        pod_starting: "Démarrage du conteneur isolé",
        workspace_mounting: "Montage du volume persistant et des compétences",
        ui_booting: "Démarrage de l’interface Unleash",
        ready: "Validation du ticket à usage unique"
      },
      stepStates: {
        done: " — Terminé",
        active: " — En cours",
        pending: " — En attente",
        error: " — Échec"
      },
      errMissingTicketTitle: "Ticket d’accès manquant",
      errMissingTicketDetail:
        "Aucun ticket de connexion valide n’a été transmis. Ouvrez votre espace directement depuis le tableau de bord AI-Guard.",
      errKilledTitle: "Espace définitivement fermé",
      errKilledDetail:
        "Cet espace a été arrêté définitivement et ne peut plus être ouvert. Retournez sur AI-Guard pour choisir un autre espace.",
      errExpiredTitle: "Espace expiré",
      errExpiredDetail:
        "La durée de validité de cet espace est expirée et il ne peut plus être démarré. Retournez sur AI-Guard pour choisir un autre espace.",
      errPausedTitle: "Espace en veille",
      errPausedDetail:
        "Cet espace est actuellement en veille. Retournez sur AI-Guard pour le réveiller avant de l’ouvrir.",
      errIncidentTitle: "Incident sur l’espace",
      errIncidentDetail:
        "Cet espace rencontre un incident technique et ne peut pas être ouvert pour le moment. Retournez sur AI-Guard pour vérifier son état.",
      errNotFoundTitle: "Espace introuvable ou accès refusé",
      errNotFoundDetail:
        "Cet espace n’est plus disponible ou votre accès a été révoqué. Retournez sur AI-Guard.",
      errTimeoutTitle: "Délai d’attente dépassé",
      errTimeoutDetail:
        "L’espace n’a pas répondu dans les 60 secondes imparties. Retournez sur AI-Guard pour vérifier son état puis réessayez.",
      errTicketExpiredTitle: "Ticket de connexion expiré ou déjà utilisé",
      errTicketExpiredDetail:
        "Les tickets d’accès sont à usage unique et valables quelques instants. Revenez sur AI-Guard pour relancer l’ouverture de l’espace.",
      errForbiddenTitle: "Accès refusé ou espace indisponible",
      errForbiddenDetail:
        "Cet espace n’est plus actif ou son accès a été révoqué. Vérifiez son état depuis AI-Guard avant de réessayer.",
      errUnavailableTitle: "Service momentanément indisponible",
      errUnavailableDetail:
        "La passerelle de l’espace ne répond pas encore. Revenez sur AI-Guard puis réessayez dans quelques secondes.",
      errExchangeGenericTitle: "Impossible d’ouvrir cet espace",
      errExchangeGenericDetailPrefix:
        "La validation sécurisée de la session a échoué (HTTP ",
      errExchangeGenericDetailSuffix:
        "). Retournez sur AI-Guard pour générer un nouveau lien.",
      errNetworkTitle: "Erreur réseau pendant la connexion",
      errNetworkDetail:
        "Impossible de joindre la passerelle de l’espace. Vérifiez votre connexion et relancez depuis AI-Guard."
    },
    en: {
      pageTitle: "OVPT · AI-Guard — Opening Unleash Workspace",
      pill: "Secure connection",
      heading: "Opening your Unleash workspace",
      defaultContext: "Isolated Unleash workspace",
      workspaceContextPrefix: "Workspace: ",
      subtitle: "Checking workspace availability and establishing your session.",
      returnLink: "Back to AI-Guard",
      detailsSummary: "Technical details",
      detailsIdLabel: "Workspace identifier",
      detailsModeLabel: "Transfer mode",
      detailsModeValue: "Same-origin (single-use ticket)",
      stageLabels: {
        checking: "Checking workspace availability…",
        pod_starting: "Starting isolated container…",
        workspace_mounting: "Mounting persistent storage and skills…",
        ui_booting: "Starting Unleash interface…",
        exchanging: "Establishing secure session…",
        ready: "Workspace ready, redirecting…",
        error: "Launch interrupted"
      },
      stepLabels: {
        checking: "Checking workspace availability",
        pod_starting: "Starting isolated container",
        workspace_mounting: "Mounting persistent storage and skills",
        ui_booting: "Starting Unleash interface",
        ready: "Validating single-use access ticket"
      },
      stepStates: {
        done: " — Completed",
        active: " — In progress",
        pending: " — Pending",
        error: " — Failed"
      },
      errMissingTicketTitle: "Missing access ticket",
      errMissingTicketDetail:
        "No valid launch ticket was provided. Open your workspace directly from the AI-Guard dashboard.",
      errKilledTitle: "Workspace permanently closed",
      errKilledDetail:
        "This workspace has been permanently closed and can no longer be opened. Return to AI-Guard to choose another workspace.",
      errExpiredTitle: "Workspace expired",
      errExpiredDetail:
        "This workspace has expired and can no longer be started. Return to AI-Guard to choose another workspace.",
      errPausedTitle: "Workspace paused",
      errPausedDetail:
        "This workspace is currently paused. Return to AI-Guard to wake it before opening.",
      errIncidentTitle: "Workspace error",
      errIncidentDetail:
        "This workspace encountered a technical error and cannot be opened right now. Return to AI-Guard to check its status.",
      errNotFoundTitle: "Workspace not found or access denied",
      errNotFoundDetail:
        "This workspace is no longer available or your access has been revoked. Return to AI-Guard.",
      errTimeoutTitle: "Connection timed out",
      errTimeoutDetail:
        "The workspace did not become ready within 60 seconds. Return to AI-Guard to check its status and try again.",
      errTicketExpiredTitle: "Access ticket expired or already used",
      errTicketExpiredDetail:
        "Access tickets are single-use and short-lived. Return to AI-Guard to start a new launch.",
      errForbiddenTitle: "Access denied or workspace unavailable",
      errForbiddenDetail:
        "This workspace is not active or your access has been revoked. Check its status in AI-Guard before trying again.",
      errUnavailableTitle: "Service temporarily unavailable",
      errUnavailableDetail:
        "The workspace gateway is not responding yet. Return to AI-Guard and try again in a few seconds.",
      errExchangeGenericTitle: "Unable to open this workspace",
      errExchangeGenericDetailPrefix:
        "Secure session validation failed (HTTP ",
      errExchangeGenericDetailSuffix:
        "). Return to AI-Guard to generate a new launch link.",
      errNetworkTitle: "Network error during connection",
      errNetworkDetail:
        "Unable to reach the workspace gateway. Check your network connection and relaunch from AI-Guard."
    }
  };

  function readCookie(cookieName) {
    var raw = "";
    try {
      raw = document.cookie || "";
    } catch (_err) {
      return null;
    }
    var parts = raw ? raw.split(";") : [];
    for (var i = 0; i < parts.length; i += 1) {
      var item = parts[i].trim();
      var eq = item.indexOf("=");
      if (eq === -1) {
        continue;
      }
      var name = item.slice(0, eq).trim();
      if (name === cookieName) {
        var val = item.slice(eq + 1).trim();
        try {
          return decodeURIComponent(val);
        } catch (_decodeErr) {
          return val;
        }
      }
    }
    return null;
  }

  function isValidThemePref(val) {
    return val === "light" || val === "dark" || val === "system";
  }

  function readThemeStorage() {
    try {
      var stored = window.localStorage && window.localStorage.getItem("ovpt_theme");
      if (typeof stored === "string") {
        var norm = stored.trim().toLowerCase();
        if (isValidThemePref(norm)) {
          return norm;
        }
      }
    } catch (_err) {
      // Ignore restricted storage contexts.
    }
    return null;
  }

  function getSystemTheme() {
    if (typeof window.matchMedia === "function") {
      return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    }
    return "light";
  }

  function setColorSchemeMeta(pref, resolved) {
    var content = pref === "system" ? "light dark" : resolved;
    var meta = document.querySelector('meta[name="color-scheme"]');
    if (!meta && document.head) {
      meta = document.createElement("meta");
      meta.setAttribute("name", "color-scheme");
      document.head.appendChild(meta);
    }
    if (meta) {
      meta.setAttribute("content", content);
    }
  }

  function resolveThemePreference(fragmentTheme) {
    if (isValidThemePref(fragmentTheme)) {
      return fragmentTheme;
    }
    var cookieVal = readCookie("ovpt_theme");
    if (cookieVal) {
      var cookieNorm = cookieVal.toLowerCase();
      if (isValidThemePref(cookieNorm)) {
        return cookieNorm;
      }
    }
    var storageVal = readThemeStorage();
    if (storageVal) {
      return storageVal;
    }
    var attrPref = (document.documentElement.getAttribute("data-theme-preference") || "")
      .trim()
      .toLowerCase();
    if (isValidThemePref(attrPref)) {
      return attrPref;
    }
    var attrTheme = (document.documentElement.getAttribute("data-theme") || "")
      .trim()
      .toLowerCase();
    if (attrTheme === "dark" || attrTheme === "light") {
      return attrTheme;
    }
    return "light";
  }

  function applyTheme(fragmentTheme) {
    var root = document.documentElement;
    var pref = resolveThemePreference(fragmentTheme);
    var resolved = pref === "system" ? getSystemTheme() : pref;
    root.setAttribute("data-theme-preference", pref);
    root.setAttribute("data-theme", resolved);
    setColorSchemeMeta(pref, resolved);

    if (pref === "system" && typeof window.matchMedia === "function") {
      var mql = window.matchMedia("(prefers-color-scheme: dark)");
      var onMediaChange = function () {
        if (root.getAttribute("data-theme-preference") === "system") {
          var next = mql.matches ? "dark" : "light";
          root.setAttribute("data-theme", next);
          setColorSchemeMeta("system", next);
        }
      };
      if (typeof mql.addEventListener === "function") {
        mql.addEventListener("change", onMediaChange);
      } else if (typeof mql.addListener === "function") {
        mql.addListener(onMediaChange);
      }
    }
  }

  function normalizeLang(raw) {
    if (typeof raw !== "string") {
      return null;
    }
    var norm = raw.trim().toLowerCase();
    if (norm === "en" || norm.indexOf("en-") === 0) {
      return "en";
    }
    if (norm === "fr" || norm.indexOf("fr-") === 0) {
      return "fr";
    }
    return null;
  }

  function resolveLang(fragmentLang) {
    return (
      normalizeLang(fragmentLang) ||
      normalizeLang(readCookie("ovpt_locale")) ||
      normalizeLang(readCookie("ovpt_lang")) ||
      normalizeLang(document.documentElement.getAttribute("lang")) ||
      "fr"
    );
  }

  function sanitizeLabel(raw) {
    if (typeof raw !== "string") {
      return "";
    }
    var cleaned = raw.replace(/[\u0000-\u001F\u007F]/g, "").trim();
    if (cleaned.length > 120) {
      cleaned = cleaned.slice(0, 120).trim();
    }
    return cleaned;
  }

  function parseFragment() {
    var raw = window.location.hash || "";
    if (raw.charAt(0) === "#") {
      raw = raw.slice(1);
    }
    var params = new URLSearchParams(raw);
    var ticket = (params.get("ticket") || "").trim();
    var dws = (params.get("dws") || "").trim();
    var lang = normalizeLang(params.get("lang") || "");
    var theme = (params.get("theme") || "").trim().toLowerCase();
    if (!isValidThemePref(theme)) {
      theme = null;
    }
    var label = sanitizeLabel(params.get("label") || params.get("name") || "");
    // PISTE-GUARD-04: strip single-use ticket from browser URL & history immediately.
    if (window.location.hash) {
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    }
    return {
      ticket: ticket,
      dws: dws,
      lang: lang,
      theme: theme,
      label: label
    };
  }

  function applyStaticCopy(card, lang, label) {
    var dict = I18N[lang] || I18N.fr;
    document.documentElement.setAttribute("lang", lang);
    document.title = dict.pageTitle;

    var textTargets = [
      ["launch-pill", dict.pill],
      ["launch-title", dict.heading],
      ["launch-subtitle", dict.subtitle],
      ["launch-return-link", dict.returnLink],
      ["launch-details-summary", dict.detailsSummary],
      ["launch-details-id-label", dict.detailsIdLabel],
      ["launch-details-mode-label", dict.detailsModeLabel],
      ["launch-details-mode-value", dict.detailsModeValue]
    ];
    for (var i = 0; i < textTargets.length; i += 1) {
      var el = document.getElementById(textTargets[i][0]);
      if (el) {
        el.textContent = textTargets[i][1];
      }
    }

    var ctxEl = document.getElementById("launch-workspace-context");
    if (ctxEl) {
      ctxEl.textContent = label
        ? dict.workspaceContextPrefix + label
        : dict.defaultContext;
    }

    var steps = card.querySelectorAll(".launch-step");
    for (var j = 0; j < steps.length; j += 1) {
      var stepKey = steps[j].getAttribute("data-step");
      var labelEl = steps[j].querySelector(".launch-step-label");
      if (labelEl && stepKey && dict.stepLabels[stepKey]) {
        labelEl.textContent = dict.stepLabels[stepKey];
      }
    }
  }

  var STAGE_ORDER = [
    "checking",
    "pod_starting",
    "workspace_mounting",
    "ui_booting",
    "exchanging"
  ];
  var OPTIONAL_WAKE_STEPS = {
    pod_starting: true,
    workspace_mounting: true,
    ui_booting: true
  };

  function stageIndexForStep(stepKey) {
    if (stepKey === "ready") {
      return STAGE_ORDER.indexOf("exchanging");
    }
    return STAGE_ORDER.indexOf(stepKey);
  }

  function createStageTracker(card, statusEl, lang) {
    var dict = I18N[lang] || I18N.fr;
    var observed = { checking: true, ready: true };
    var lastReachedStage = "checking";

    function updateStepStatus(stepEl, status) {
      stepEl.setAttribute("data-status", status);
      if (status === "active") {
        stepEl.setAttribute("aria-current", "step");
      } else {
        stepEl.removeAttribute("aria-current");
      }
      var stateEl = stepEl.querySelector(".launch-step-state");
      if (stateEl && dict.stepStates[status]) {
        stateEl.textContent = dict.stepStates[status];
      }
    }

    function setStage(stage) {
      if (stage !== "error" && stage !== "ready") {
        if (STAGE_ORDER.indexOf(stage) !== -1) {
          lastReachedStage = stage;
          if (OPTIONAL_WAKE_STEPS[stage]) {
            observed[stage] = true;
          }
        }
      }

      card.setAttribute("data-stage", stage);
      if (stage === "error") {
        card.setAttribute("data-error-stage", lastReachedStage);
      } else {
        card.removeAttribute("data-error-stage");
      }

      if (statusEl && dict.stageLabels[stage]) {
        statusEl.textContent = dict.stageLabels[stage];
      }

      var targetStage = stage === "error" ? lastReachedStage : stage;
      var activeIndex = STAGE_ORDER.indexOf(targetStage);
      var steps = card.querySelectorAll(".launch-step");

      for (var i = 0; i < steps.length; i += 1) {
        var stepEl = steps[i];
        var stepKey = stepEl.getAttribute("data-step");
        if (OPTIONAL_WAKE_STEPS[stepKey]) {
          stepEl.hidden = !observed[stepKey];
        }
        if (stepEl.hidden) {
          updateStepStatus(stepEl, "pending");
          continue;
        }
        var idx = stageIndexForStep(stepKey);
        if (stage === "ready") {
          updateStepStatus(stepEl, "done");
        } else if (stage === "error") {
          if (idx >= 0 && idx < activeIndex) {
            updateStepStatus(stepEl, "done");
          } else if (idx === activeIndex) {
            updateStepStatus(stepEl, "error");
          } else {
            updateStepStatus(stepEl, "pending");
          }
        } else if (idx >= 0 && idx < activeIndex) {
          updateStepStatus(stepEl, "done");
        } else if (idx === activeIndex) {
          updateStepStatus(stepEl, "active");
        } else {
          updateStepStatus(stepEl, "pending");
        }
      }
    }

    return {
      setStage: setStage,
      getLastReachedStage: function () {
        return lastReachedStage;
      }
    };
  }

  function showError(tracker, errorBox, errorTitle, errorDetail, title, detail) {
    tracker.setStage("error");
    errorTitle.textContent = title;
    errorDetail.textContent = detail;
    errorBox.hidden = false;
  }

  function makeTimeoutError() {
    var err = new Error("launch_timeout");
    err.name = "LaunchTimeoutError";
    return err;
  }

  function isTimeoutError(err) {
    return Boolean(
      err && (err.name === "LaunchTimeoutError" || err.name === "AbortError")
    );
  }

  function createGlobalDeadline(timeoutMs) {
    var controller =
      typeof AbortController === "function" ? new AbortController() : null;
    var timedOut = false;
    var timerId = null;
    var promise = new Promise(function (_resolve, reject) {
      timerId = window.setTimeout(function () {
        timedOut = true;
        if (controller) {
          try {
            controller.abort();
          } catch (_abortErr) {
            // Ignore abort failures.
          }
        }
        reject(makeTimeoutError());
      }, timeoutMs);
    });
    // Prevent unhandled rejection if deadline resolves after caller finishes.
    promise.catch(function () {});

    return {
      signal: controller ? controller.signal : undefined,
      promise: promise,
      isTimedOut: function () {
        return timedOut || Boolean(controller && controller.signal.aborted);
      },
      remainingMs: function (startedAt) {
        return Math.max(0, timeoutMs - (Date.now() - startedAt));
      },
      clear: function () {
        if (timerId !== null) {
          window.clearTimeout(timerId);
          timerId = null;
        }
      }
    };
  }

  async function fetchJsonWithDeadline(url, init, deadline) {
    if (deadline.isTimedOut()) {
      throw makeTimeoutError();
    }
    var opts = {};
    for (var key in init) {
      if (Object.prototype.hasOwnProperty.call(init, key)) {
        opts[key] = init[key];
      }
    }
    if (deadline.signal) {
      opts.signal = deadline.signal;
    }

    var resp = await Promise.race([window.fetch(url, opts), deadline.promise]);
    if (deadline.isTimedOut()) {
      throw makeTimeoutError();
    }

    var rawText = "";
    try {
      rawText = await Promise.race([resp.text(), deadline.promise]);
    } catch (readErr) {
      if (deadline.isTimedOut() || isTimeoutError(readErr)) {
        throw makeTimeoutError();
      }
      rawText = "";
    }

    var data = null;
    if (rawText) {
      try {
        data = JSON.parse(rawText);
      } catch (_jsonErr) {
        data = null;
      }
    }

    return {
      ok: resp.ok,
      status: resp.status,
      data: data
    };
  }

  function sleepWithDeadline(ms, deadline) {
    if (deadline.isTimedOut()) {
      return Promise.reject(makeTimeoutError());
    }
    var timerId = null;
    var sleepPromise = new Promise(function (resolve) {
      timerId = window.setTimeout(resolve, ms);
    });
    return Promise.race([sleepPromise, deadline.promise]).finally(function () {
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
    });
  }

  function describeExchangeError(status, payload, dict) {
    var reason =
      payload && typeof payload.reason === "string" ? payload.reason : "";
    if (
      status === 401 ||
      reason.indexOf("ticket") !== -1 ||
      reason.indexOf("expired") !== -1
    ) {
      return {
        title: dict.errTicketExpiredTitle,
        detail: dict.errTicketExpiredDetail
      };
    }
    if (
      status === 403 ||
      reason.indexOf("revoked") !== -1 ||
      reason.indexOf("stopped") !== -1
    ) {
      return {
        title: dict.errForbiddenTitle,
        detail: dict.errForbiddenDetail
      };
    }
    if (status === 503) {
      return {
        title: dict.errUnavailableTitle,
        detail: dict.errUnavailableDetail
      };
    }
    return {
      title: dict.errExchangeGenericTitle,
      detail:
        dict.errExchangeGenericDetailPrefix +
        String(status) +
        dict.errExchangeGenericDetailSuffix
    };
  }

  function describeTerminalReadinessState(state, expired, dict) {
    if (
      state === "KILLED" ||
      state === "DESTROYED" ||
      state === "TERMINATED" ||
      state === "REVOKED"
    ) {
      return {
        title: dict.errKilledTitle,
        detail: dict.errKilledDetail
      };
    }
    if (expired === true) {
      return {
        title: dict.errExpiredTitle,
        detail: dict.errExpiredDetail
      };
    }
    if (state === "PAUSED" || state === "STOPPED") {
      return {
        title: dict.errPausedTitle,
        detail: dict.errPausedDetail
      };
    }
    if (state === "ERROR") {
      return {
        title: dict.errIncidentTitle,
        detail: dict.errIncidentDetail
      };
    }
    return null;
  }

  async function waitForReadiness(workspaceId, tracker, dict, deadline, startedAt) {
    var readinessUrl =
      "/ui-proxy/workspaces/" +
      encodeURIComponent(workspaceId) +
      "/_auth/readiness";
    var delayMs = INITIAL_DELAY_MS;

    while (!deadline.isTimedOut() && deadline.remainingMs(startedAt) > 0) {
      var res = null;
      try {
        res = await fetchJsonWithDeadline(
          readinessUrl,
          {
            method: "GET",
            credentials: "same-origin",
            cache: "no-store",
            headers: { Accept: "application/json" }
          },
          deadline
        );
      } catch (err) {
        if (deadline.isTimedOut() || isTimeoutError(err)) {
          return {
            ok: false,
            title: dict.errTimeoutTitle,
            detail: dict.errTimeoutDetail
          };
        }
        res = null;
      }

      if (res && res.ok) {
        var data = res.data;
        if (data && typeof data === "object") {
          var state =
            typeof data.state === "string" ? data.state.toUpperCase() : "";
          var stage = typeof data.stage === "string" ? data.stage : "";
          if (data.ready === true) {
            tracker.setStage("exchanging");
            return { ok: true };
          }
          var terminalErr = describeTerminalReadinessState(
            state,
            data.expired === true,
            dict
          );
          if (terminalErr) {
            return {
              ok: false,
              title: terminalErr.title,
              detail: terminalErr.detail
            };
          }
          if (OPTIONAL_WAKE_STEPS[stage]) {
            tracker.setStage(stage);
          }
        }
      } else if (res && (res.status === 403 || res.status === 404)) {
        return {
          ok: false,
          title: dict.errNotFoundTitle,
          detail: dict.errNotFoundDetail
        };
      }

      var remaining = deadline.remainingMs(startedAt);
      if (remaining <= 0 || deadline.isTimedOut()) {
        break;
      }
      try {
        await sleepWithDeadline(Math.min(delayMs, remaining), deadline);
      } catch (_sleepErr) {
        break;
      }
      delayMs = Math.min(Math.round(delayMs * 1.5), MAX_DELAY_MS);
    }

    return {
      ok: false,
      title: dict.errTimeoutTitle,
      detail: dict.errTimeoutDetail
    };
  }

  async function exchangeAndRedirect(workspaceId, ticket, dws, dict, deadline) {
    var exchangeUrl =
      "/ui-proxy/workspaces/" +
      encodeURIComponent(workspaceId) +
      "/_auth/exchange";
    var bodyObj = { ticket: ticket };
    if (dws) {
      bodyObj.data_workspace_id = dws;
    }

    var res = await fetchJsonWithDeadline(
      exchangeUrl,
      {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bodyObj)
      },
      deadline
    );

    if (res.ok) {
      window.location.replace(
        "/ui-proxy/workspaces/" + encodeURIComponent(workspaceId) + "/"
      );
      return { ok: true };
    }

    var err = describeExchangeError(res.status, res.data, dict);
    return { ok: false, title: err.title, detail: err.detail };
  }

  async function run() {
    var card = document.getElementById("launch-card");
    var statusEl = document.getElementById("launch-status-text");
    var errorBox = document.getElementById("launch-error");
    var errorTitle = document.getElementById("launch-error-title");
    var errorDetail = document.getElementById("launch-error-detail");
    if (!card || !statusEl || !errorBox || !errorTitle || !errorDetail) {
      return;
    }

    card.classList.add("js-active");

    var workspaceId = (card.getAttribute("data-workspace-id") || "").trim();
    var parsed = parseFragment();
    applyTheme(parsed.theme);

    var lang = resolveLang(parsed.lang);
    var dict = I18N[lang] || I18N.fr;
    applyStaticCopy(card, lang, parsed.label);

    var tracker = createStageTracker(card, statusEl, lang);
    tracker.setStage("checking");

    if (!workspaceId || !parsed.ticket) {
      showError(
        tracker,
        errorBox,
        errorTitle,
        errorDetail,
        dict.errMissingTicketTitle,
        dict.errMissingTicketDetail
      );
      return;
    }

    var startedAt = Date.now();
    var deadline = createGlobalDeadline(MAX_WAIT_MS);

    try {
      var readyResult = await waitForReadiness(
        workspaceId,
        tracker,
        dict,
        deadline,
        startedAt
      );
      if (!readyResult.ok) {
        showError(
          tracker,
          errorBox,
          errorTitle,
          errorDetail,
          readyResult.title,
          readyResult.detail
        );
        return;
      }

      var exchangeResult = await exchangeAndRedirect(
        workspaceId,
        parsed.ticket,
        parsed.dws,
        dict,
        deadline
      );
      if (!exchangeResult.ok) {
        showError(
          tracker,
          errorBox,
          errorTitle,
          errorDetail,
          exchangeResult.title,
          exchangeResult.detail
        );
        return;
      }
      tracker.setStage("ready");
    } catch (err) {
      if (deadline.isTimedOut() || isTimeoutError(err)) {
        showError(
          tracker,
          errorBox,
          errorTitle,
          errorDetail,
          dict.errTimeoutTitle,
          dict.errTimeoutDetail
        );
      } else {
        showError(
          tracker,
          errorBox,
          errorTitle,
          errorDetail,
          dict.errNetworkTitle,
          dict.errNetworkDetail
        );
      }
    } finally {
      deadline.clear();
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", run);
  } else {
    run();
  }
})();
