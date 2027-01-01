import { defineConfig, devices } from "@playwright/test";

// Product specs behind the two proxies Quiltor is hosted with, against the large test world
// (T-339). tests/e2e-proxy/support/proxy_stack.py starts one Quiltor and one proxy container per
// project, on loopback ports of their own. QUILTOR_PROXIES=caddy runs one of them alone.
const ports = { caddy: 8041, nginx: 8043 };
const wanted = (process.env.QUILTOR_PROXIES || "caddy,nginx").split(",");
const proxies = (["caddy", "nginx"] as const).filter((name) => wanted.includes(name));
if (proxies.length !== wanted.length) throw new Error(`Unknown proxy in ${wanted.join(",")}.`);

export default defineConfig({
  testDir: "./tests/e2e-proxy",
  workers: 1,
  fullyParallel: false,
  // A novel opens, saves and exports here, on a runner that renders it too.
  timeout: 180_000,
  expect: { timeout: 20_000 },
  use: {
    locale: "de-DE",
    timezoneId: "Europe/Berlin",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: proxies.map((name) => ({
    name,
    use: {
      ...devices["Desktop Chrome"],
      viewport: { width: 1440, height: 900 },
      baseURL: `http://127.0.0.1:${ports[name]}`,
    },
  })),
  webServer: proxies.map((name) => ({
    command:
      "node tools/dev/python.mjs --needs jwt tests/e2e-proxy/support/proxy_stack.py" +
      ` --proxy ${name} --port ${ports[name]} --app-port ${ports[name] + 1}`,
    // Through the proxy, and answered by Quiltor: the proxy alone would say 502.
    url: `http://127.0.0.1:${ports[name]}/api/version`,
    reuseExistingServer: false,
    timeout: 180_000,
    gracefulShutdown: { signal: "SIGTERM" as const, timeout: 20_000 },
    stdout: "pipe" as const,
    stderr: "pipe" as const,
  })),
});
