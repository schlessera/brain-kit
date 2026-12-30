/** One disposable, sandboxed Chromium controlled over a private pipe. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer, { type Browser } from "puppeteer-core";

export interface OwnedBrowser {
  browser: Browser;
  pid: number;
  profile: string;
  dispose(): Promise<void>;
}

export async function launchBrowser(extraArgs: string[] = []): Promise<OwnedBrowser> {
  const executablePath = process.env.LIVE_BROWSER_CHROME;
  if (!executablePath) throw new Error("Set LIVE_BROWSER_CHROME to a Chromium executable");
  const profile = await mkdtemp(join(tmpdir(), "live-browser-"));
  // `pipe` keeps DevTools off every TCP port. The sandbox stays on.
  const browser = await puppeteer.launch({
    executablePath,
    pipe: true,
    headless: true,
    userDataDir: profile,
    defaultViewport: null,
    args: [
      ...(extraArgs.some((arg) => arg.startsWith("--host-resolver-rules"))
        ? []
        : ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost"]),
      "--disable-quic",
      ...(extraArgs.some((arg) => arg.startsWith("--webrtc-ip"))
        ? []
        : ["--webrtc-ip-handling-policy=disable_non_proxied_udp"]),
      ...extraArgs,
    ],
  });
  const child = browser.process();
  if (!child?.pid) throw new Error("Chromium did not start");
  return {
    browser,
    pid: child.pid,
    profile,
    async dispose() {
      await browser.close().catch(() => child.kill("SIGKILL"));
      await rm(profile, { recursive: true, force: true });
    },
  };
}
