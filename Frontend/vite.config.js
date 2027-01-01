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

function resolveDotnetExecutables() {
  const exeName = process.platform === "win32" ? "dotnet.exe" : "dotnet";
  const pathDirs = (process.env.PATH || "")
    .split(path.delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
  const fixedFallbacks =
    process.platform === "win32"
      ? [
          path.join(process.env.ProgramFiles || String.raw`C:\Program Files`, "dotnet", exeName),
          path.join(process.env["ProgramFiles(x86)"] || String.raw`C:\Program Files (x86)`, "dotnet", exeName),
        ]
      : ["/usr/bin/dotnet", "/usr/local/share/dotnet/dotnet", "/usr/share/dotnet/dotnet"];
  const candidates = [
    ...(process.env.DOTNET_ROOT ? [path.join(process.env.DOTNET_ROOT, exeName)] : []),
    ...pathDirs.map((dir) => path.join(dir, exeName)),
    ...fixedFallbacks,
    path.join(os.homedir(), ".dotnet", exeName),
  ];

  return [...new Set(candidates)].filter((candidate) => {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}

function exportDevCertWithExecutable(dotnetExe) {
  let tempDir;
  try {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "taskflow-dev-cert-"));
    const certPath = path.join(tempDir, "dev-cert.pem");
    execFileSync(
      dotnetExe,
      ["dev-certs", "https", "-ep", certPath, "--format", "Pem"],
      { stdio: "ignore", timeout: 5000 }
    );
    return fs.existsSync(certPath) ? fs.readFileSync(certPath, "utf8") : undefined;
  } catch (err) {
    console.warn(`[vite] Unable to export ASP.NET Core dev certificate with "${dotnetExe}": ${err.message}`);
    return undefined;
  } finally {
    if (tempDir) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch (err) {
        console.warn(`[vite] Unable to remove temporary certificate directory: ${err.message}`);
      }
    }
  }
}

function loadLocalAspNetDevCertPem() {
  if (typeof tls.getCACertificates !== "function") {
    console.warn("[vite] Automatic dev certificate needs tls.getCACertificates (Node 22.15, 23.10 or later); skipping.");
    return undefined;
  }
  for (const dotnetExe of resolveDotnetExecutables()) {
    const pem = exportDevCertWithExecutable(dotnetExe);
    if (pem) {
      return pem;
    }
  }
  return undefined;
}

function createProxyAgent({ caPath, inlineCaPem }) {
  if (caPath) {
    try {
      return new https.Agent({ ca: fs.readFileSync(caPath, "utf8") });
    } catch (err) {
      console.warn(`[vite] Unable to read CA certificate at "${caPath}": ${err.message}`);
      return undefined;
    }
  }
  if (inlineCaPem) {
    if (typeof tls.getCACertificates !== "function") {
      console.warn("[vite] Automatic dev certificate needs tls.getCACertificates (Node 22.15, 23.10 or later); skipping.");
      return undefined;
    }
    return new https.Agent({ ca: [...tls.getCACertificates("default"), inlineCaPem] });
  }
  return undefined;
}

export default defineConfig(({ command, mode, isPreview }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const apiTarget = env.VITE_DEV_API_TARGET || "https://localhost:5001";
  validateApiTarget(apiTarget);
  const explicitCaPath = env.VITE_DEV_CA_CERT || env.NODE_EXTRA_CA_CERTS;
  const inlineCaPem =
    !explicitCaPath && command === "serve" && !isPreview && isHttpsUrl(apiTarget) && isLoopbackUrl(apiTarget)
      ? loadLocalAspNetDevCertPem()
      : undefined;
  const proxyAgent = isHttpsUrl(apiTarget)
    ? createProxyAgent({ caPath: explicitCaPath, inlineCaPem })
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
