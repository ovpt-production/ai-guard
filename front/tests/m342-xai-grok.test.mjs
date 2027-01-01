import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PROVIDER_TEMPLATE_PRESETS, XAI_DEFAULT_ENDPOINT, XAI_DEFAULT_MODEL } from "../src/m321-suite-model.ts";
import { loadI18nMessages } from "./i18n-test-helper.mjs";
import {
  FALLBACK_EGRESS_PRESETS,
  EXTRA_CURATED_EGRESS_PRESETS,
  resolveEgressPresets,
} from "../src/components/egress/egress-ui-helpers.ts";

const read = (rel) => readFileSync(new URL("../" + rel, import.meta.url), "utf8");

test("M342 xAI preset parity: template, kind option, default endpoint and kebab-case test ids", () => {
  const preset = PROVIDER_TEMPLATE_PRESETS.find((item) => item.id === "xai");
  assert.ok(preset, "xAI template preset must exist");
  assert.equal(preset.kind, "xai");
  assert.equal(preset.endpoint, "https://api.x.ai/v1");
  assert.equal(XAI_DEFAULT_ENDPOINT, "https://api.x.ai/v1");
  assert.equal(XAI_DEFAULT_MODEL, "grok-4.20-non-reasoning");
  assert.equal(preset.placement, "cloud_external");
  assert.equal(preset.displayName, "xAI (Grok)");
  assert.equal(preset.labelKey, "m321.providers.template.xai");

  const view = read("src/views/ProvidersAdminView.tsx");
  assert.match(view, /dataTestId="providers-admin-select-provider-kind-select"/);
  assert.match(view, /data-testid=\{`m321-provider-tpl-\$\{tpl\.id\}`\}/);
  assert.match(view, /value: "xai"/);
  assert.match(view, /XAI_DEFAULT_ENDPOINT/);
  assert.match(view, /endpoint: XAI_DEFAULT_ENDPOINT/);
  assert.match(view, /leavingXai && staleXaiEndpoint \? "" : prev.endpoint/);
  assert.doesNotMatch(view, /https?:\/\//);
  assert.doesNotMatch(view, /locale === ['"]fr['"]/);
});

test("M342 xAI i18n FR/EN parity and no hardcoded provider label", () => {
  const { fr, en } = loadI18nMessages();
  assert.equal(fr["ProvidersAdminView.xai_grok_a1b2c3"], "xAI (Grok)");
  assert.equal(en["ProvidersAdminView.xai_grok_a1b2c3"], "xAI (Grok)");
  assert.equal(fr["m321.providers.template.xai"], "xAI (Grok)");
  assert.equal(en["m321.providers.template.xai"], "xAI (Grok)");
  assert.ok(fr["ProvidersAdminView.live_discovery_xai_grok_d4e5f6"]);
  assert.ok(en["ProvidersAdminView.live_discovery_xai_grok_d4e5f6"]);
  const view = read("src/views/ProvidersAdminView.tsx");
  assert.match(view, /ProvidersAdminView\.xai_grok_a1b2c3/);
  assert.doesNotMatch(view, /case "xai":\s*return "xAI \(Grok\)"/);
});

test("M342 Cloud egress presets include api.x.ai while local_only stays empty", () => {
  const localOnly = FALLBACK_EGRESS_PRESETS.find((preset) => preset.id === "local_only");
  assert.ok(localOnly);
  assert.equal(localOnly.destinations.length, 0);
  assert.ok(
    !localOnly.destinations.some((dest) => dest.host === "api.x.ai"),
    "Airgap/local_only must refuse api.x.ai",
  );
  for (const id of ["ai_dev", "enterprise_25"]) {
    const preset = EXTRA_CURATED_EGRESS_PRESETS.find((item) => item.id === id);
    assert.ok(preset, `${id} preset`);
    assert.ok(
      preset.destinations.some((dest) => dest.host === "api.x.ai" && dest.port === 443),
      `${id} Cloud preset must allow api.x.ai:443`,
    );
  }

  const cloudResolved = resolveEgressPresets({
    catalog: {
      security_presets: [],
      known_hosts: [
        { host: "api.openai.com", port: 443, protocol: "https", category: "ai", label_fr: "OpenAI", label_en: "OpenAI" },
        { host: "api.x.ai", port: 443, protocol: "https", category: "ai", label_fr: "xAI", label_en: "xAI" },
      ],
    },
  });
  assert.ok(
    cloudResolved.find((p) => p.id === "ai_dev")?.destinations.some((d) => d.host === "api.x.ai"),
    "Cloud capabilities with api.x.ai must preserve api.x.ai in curated presets",
  );

  const airgapResolved = resolveEgressPresets({
    catalog: {
      security_presets: [],
      known_hosts: [
        { host: "api.github.com", port: 443, protocol: "https", category: "code", label_fr: "GitHub", label_en: "GitHub" },
      ],
    },
  });
  for (const preset of airgapResolved) {
    assert.ok(
      !preset.destinations.some((dest) => dest.host === "api.x.ai"),
      `Airgap capabilities hiding api.x.ai must omit api.x.ai from preset ${preset.id}`,
    );
  }
});
