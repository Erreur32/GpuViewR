// Trust in a hub reached by IP over its own HTTPS port: one certificate,
// fetched by the installer (which checked it against --pin), and nothing
// else (no CA, no name check).

import { X509Certificate } from "node:crypto";
import type { ConnectionOptions, PeerCertificate } from "node:tls";

/** `cert`: base64 DER, as in HUB_CERT. Throws when it is not a certificate. */
export function hubCertTlsOptions(cert: string): ConnectionOptions {
  const trusted = new X509Certificate(Buffer.from(cert, "base64"));
  return {
    ca: trusted.toString(),
    // The hub has no name to check: it must show that very certificate.
    checkServerIdentity: (_host: string, shown: PeerCertificate) =>
      trusted.raw.equals(shown.raw) ? undefined : new Error("the hub's certificate is not HUB_CERT"),
  };
}
