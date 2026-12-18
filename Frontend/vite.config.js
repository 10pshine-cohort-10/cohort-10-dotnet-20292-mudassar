import { execFileSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function isHttpsUrl(targetUrl) {
  try {
    return new URL(targetUrl).protocol === "https:";
  } catch {
    return false;
  }
}

function isLoopbackUrl(targetUrl) {
  try {
    return LOOPBACK_HOSTS.has(new URL(targetUrl).hostname.toLowerCase());
  } catch {
    return false;
  }
}

function validateApiTarget(targetUrl) {
  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch {
    throw new Error(`[vite] Invalid VITE_DEV_API_TARGET URL: "${targetUrl}"`);
  }
  if (parsed.protocol === "https:") {
    return;
  }
  if (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return;
  }
  throw new Error(
    `[vite] Insecure VITE_DEV_API_TARGET "${targetUrl}". Plain HTTP is only allowed for localhost, 127.0.0.1, or [::1]; use HTTPS for remote hosts.`
  );
}

function resolveDotnetExecutable() {
  const exeName = process.platform === "win32" ? "dotnet.exe" : "dotnet";
  const candidates =
    process.platform === "win32"
      ? [
          path.join(process.env.ProgramFiles || String.raw`C:\Program Files`, "dotnet", exeName),
          path.join(process.env["ProgramFiles(x86)"] || String.raw`C:\Program Files (x86)`, "dotnet", exeName),
        ]
      : ["/usr/bin/dotnet", "/usr/local/share/dotnet/dotnet", "/usr/share/dotnet/dotnet"];

  return candidates.find((candidate) => fs.existsSync(candidate));
}

function ensureLocalAspNetDevCert() {
  const dotnetExe = resolveDotnetExecutable();
  if (!dotnetExe) {
    return undefined;
  }
  const certDir = path.join(os.homedir(), ".aspnet", "https");
  const certPath = path.join(certDir, "dev-cert.pem");
  const keyPath = path.join(certDir, "dev-cert.key");
  try {
    fs.mkdirSync(certDir, { recursive: true, mode: 0o700 });
    execFileSync(
      dotnetExe,
      ["dev-certs", "https", "-ep", certPath, "--format", "Pem"],
      { stdio: "ignore" }
    );
    fs.rmSync(keyPath, { force: true });
    return fs.existsSync(certPath) ? certPath : undefined;
  } catch (err) {
    console.warn(`[vite] Unable to export ASP.NET Core dev certificate: ${err.message}`);
    return undefined;
  }
}

function createProxyAgent(caPath, { supplementDefaultRoots = false } = {}) {
  if (!caPath) return undefined;
  try {
    const customCa = fs.readFileSync(caPath, "utf8");
    const ca = supplementDefaultRoots ? [...tls.rootCertificates, customCa] : customCa;
    return new https.Agent({ ca });
  } catch (err) {
    console.warn(`[vite] Unable to read CA certificate at "${caPath}": ${err.message}`);
    return undefined;
  }
}

export default defineConfig(({ command, mode, isPreview }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const apiTarget = env.VITE_DEV_API_TARGET || "https://localhost:5001";
  validateApiTarget(apiTarget);
  const explicitCaPath = env.VITE_DEV_CA_CERT || env.NODE_EXTRA_CA_CERTS;
  const autoCaPath =
    !explicitCaPath && command === "serve" && !isPreview && isHttpsUrl(apiTarget) && isLoopbackUrl(apiTarget)
      ? ensureLocalAspNetDevCert()
      : undefined;
  const proxyAgent = isHttpsUrl(apiTarget)
    ? createProxyAgent(explicitCaPath || autoCaPath, { supplementDefaultRoots: Boolean(autoCaPath) })
    : undefined;

  return {
    plugins: [react()],
    server: {
      port: 5173,
      proxy: {
        "/api": {
          target: apiTarget,
          changeOrigin: true,
          ...(proxyAgent ? { agent: proxyAgent } : {}),
        },
        "/hubs": {
          target: apiTarget,
          changeOrigin: true,
          ws: true,
          ...(proxyAgent ? { agent: proxyAgent } : {}),
        },
      },
    },
  };
});
