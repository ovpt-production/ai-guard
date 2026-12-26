import { defineConfig } from "@playwright/test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { resolvePinnedLocalSpkiArgs } from "../helpers/local-tls-spki.ts";

/**
 * OVPT Pass 6 « Forensique 6 Maillons » live Homelab config (DEV + QA + local).
 * - Strict TLS (SPKI pinning on the Homelab CA, ignoreHTTPSErrors: false), zero mock.
 * - Playwright-level `video` stays "off": QA/local films are recorded by the kit only when
 *   OVPT_CAMPAIGN is not `dev-*` (0 .mp4 under dev-*), transcoded CRF 16 with 0 subtitle.
 * - trace/screenshot off: raw traces could carry OIDC codes, cookies or bearer headers.
 */
interface EnvProfileConfig {
  baseUrl: string;
  wsProxyUrl: string;
  ssoUrl: string;
  aifmUrl: string;
  caFile: string;
}

function expandHome(p: string): string {
  return p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

function resolveChromiumExecutable(): string | undefined {
  const override = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (override && existsSync(override)) return override;
  const cacheDirs = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    join(homedir(), "Library", "Caches", "ms-playwright"),
    join(homedir(), ".cache", "ms-playwright"),
  ].filter((d): d is string => Boolean(d && existsSync(d)));
  for (const dir of cacheDirs) {
    const entries = readdirSync(dir)
      .filter((name) => /^chromium-\d+$/.test(name))
      .sort((a, b) => Number(b.slice("chromium-".length)) - Number(a.slice("chromium-".length)));
    for (const entry of entries) {
      for (const candidate of [
        join(dir, entry, "chrome-mac-arm64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
        join(dir, entry, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
        join(dir, entry, "chrome-linux", "chrome"),
        join(dir, entry, "chrome-linux64", "chrome"),
      ]) {
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return undefined;
}

function resolveSpkiArgs(): string[] {
  const campaign = (process.env.OVPT_CAMPAIGN || "dev-cloud").trim();
  if (campaign === "local-sqlite" || campaign === "mysql-ha") return [];
  const raw = JSON.parse(readFileSync(resolve("./e2e/env-profiles.json"), "utf8")) as {
    profiles: Record<string, EnvProfileConfig>;
  };
  const found = raw.profiles[campaign];
  if (!found) throw new Error(`Unknown OVPT_CAMPAIGN profile ${campaign}`);
  return resolvePinnedLocalSpkiArgs(found.baseUrl, [found.ssoUrl, found.wsProxyUrl, found.aifmUrl], expandHome(found.caFile));
}

const executablePath = resolveChromiumExecutable();
const spkiArgs = resolveSpkiArgs();
const campaign = (process.env.OVPT_CAMPAIGN || "dev-cloud").trim();
const localCampaign = campaign === "local-sqlite" || campaign === "mysql-ha";

export default defineConfig({
  testDir: ".",
  // Kubernetes OIDC campaigns run 01..07; standalone local storage campaigns run 08 (no runtime skip).
  testMatch: localCampaign ? "**/08-*.spec.ts" : "**/0[1-7]-*.spec.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 900_000,
  expect: { timeout: 25_000 },
  reporter: [["list"]],
  outputDir: "../../test-results/pass6-artifacts",
  use: {
    headless: true,
    viewport: { width: 1920, height: 1080 },
    ignoreHTTPSErrors: false,
    trace: "off",
    screenshot: "off",
    video: "off",
    launchOptions: {
      ...(executablePath ? { executablePath } : {}),
      ...(spkiArgs.length > 0 ? { args: spkiArgs } : {}),
    },
  },
});
