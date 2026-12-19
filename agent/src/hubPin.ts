// Trust in a hub reached by IP over HTTPS: one public key, whose SHA-256 came
// with the install command, and nothing else (no CA, no name check).

import { createHash, X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import { connect, type ConnectionOptions, type PeerCertificate } from "node:tls";

function pinOf(der: Buffer): string {
  const spki = new X509Certificate(der).publicKey.export({ type: "spki", format: "der" });
  return createHash("sha256").update(spki).digest("base64");
}

/** Certificate shown by the hub, if its key is the pinned one. Nothing is
 *  sent on this connection. */
function fetchPinnedCert(url: URL, pin: string, timeoutMs: number): Promise<string> {
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  return new Promise((resolve, reject) => {
    const socket = connect({
      host,
      port: Number(url.port) || 443,
      servername: isIP(host) ? undefined : host,
      rejectUnauthorized: false, // checked by its key just below
    });
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error("TLS handshake timeout")));
    socket.once("error", reject);
    socket.once("secureConnect", () => {
      const { raw } = socket.getPeerCertificate();
      socket.destroy();
      if (raw && pinOf(raw) === pin) resolve(new X509Certificate(raw).toString());
      else reject(new Error("the hub's key does not match HUB_PIN: wrong hub, or someone in between"));
    });
  });
}

/** TLS options that make the real connection accept that certificate only. */
export async function pinnedTlsOptions(hubUrl: string, pin: string, timeoutMs = 10_000): Promise<ConnectionOptions> {
  return {
    ca: await fetchPinnedCert(new URL(hubUrl), pin, timeoutMs),
    rejectUnauthorized: true,
    checkServerIdentity: (_host: string, cert: PeerCertificate) =>
      pinOf(cert.raw) === pin ? undefined : new Error("the hub's key changed"),
  };
}
