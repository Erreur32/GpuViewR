// HTTPS for agents that reach the hub by IP, without a domain or a
// certificate authority. The hub makes its own certificate once; an agent
// trusts that certificate only, fetched by its installer and checked against
// the pin carried in the install command. Nobody on
// the way can then read the traffic, pose as the hub or alter the installer.
// This port serves what agents and installers need and nothing else.

import { createHash, generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, RequestListener } from 'node:http';
import https from 'node:https';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { logger } from '../utils/logger.js';

const HTTP_PATHS = /^\/(install\.sh|install\.mac\.sh|install\.ps1|install-agent\.sh|agent\.mjs|api\/agent-enroll)(\?|$)/;

// A few DER pieces, enough for one self-signed certificate
function length(n: number) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag: number, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), length(body.length), body]);
};
const seq = (...parts: Buffer[]) => tlv(0x30, ...parts);
function oid(dotted: string) {
  const [a = 0, b = 0, ...rest] = dotted.split('.').map(Number);
  const bytes = [a * 40 + b];
  for (const n of rest) {
    const chunk = [n & 0x7f];
    for (let v = Math.floor(n / 128); v > 0; v = Math.floor(v / 128)) chunk.unshift((v & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
}
// UTCTime, YYMMDDHHMMSSZ: enough until 2049
const utcTime = (d: Date) => tlv(0x17, Buffer.from(`${d.toISOString().slice(2, 19).replace(/[-:T]/g, '')}Z`));

const ECDSA_SHA256 = seq(oid('1.2.840.10045.4.3.2'));
const YEARS = 10;

// A self-signed ECDSA P-256 certificate, CA:true so that the agent can hold it as its only trust anchor
export function makeCertificate() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const name = seq(tlv(0x31, seq(oid('2.5.4.3'), tlv(0x0c, Buffer.from('GpuViewR hub')))));
  const now = new Date();
  const until = new Date(now);
  until.setUTCFullYear(now.getUTCFullYear() + YEARS);
  const serial = randomBytes(16);
  // DER wants the shortest positive integer: a first byte of 0x40 to 0x7f is never a sign byte nor a
  // leading zero (a zero there made about one certificate in 256 unreadable)
  serial[0] = ((serial[0] ?? 0) & 0x3f) | 0x40;
  const basicConstraints = seq(
    oid('2.5.29.19'),
    tlv(0x01, Buffer.from([0xff])),
    tlv(0x04, seq(tlv(0x01, Buffer.from([0xff])))),
  );
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))),
    tlv(0x02, serial),
    ECDSA_SHA256,
    name,
    seq(utcTime(new Date(now.getTime() - 60_000)), utcTime(until)),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    tlv(0xa3, seq(basicConstraints)),
  );
  const signature = sign('sha256', tbs, privateKey);
  const der = seq(tbs, ECDSA_SHA256, tlv(0x03, Buffer.from([0]), signature));
  return {
    cert: new X509Certificate(der).toString(),
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

/** What an agent needs to connect: external port, and the base64 SHA-256 of
 *  the public key (same format as curl --pinnedpubkey). */
export interface AgentTlsInfo { port: number; pin: string }

let info: AgentTlsInfo | null = null;
/** Null when the port is not configured or could not be opened. */
export const agentTlsInfo = (): AgentTlsInfo | null => info;

/** Made on the first start and kept: a new key would cut every pinned agent. */
export function loadCertificate(dataDir: string): { key: string; cert: string; der: string; pin: string } {
  const dir = path.join(dataDir, 'agent-tls');
  const keyFile = path.join(dir, 'key.pem');
  const certFile = path.join(dir, 'cert.pem');
  if (!fs.existsSync(keyFile) || !fs.existsSync(certFile)) {
    const made = makeCertificate();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(certFile, made.cert);
    fs.writeFileSync(keyFile, made.key, { mode: 0o600 });
  }
  const cert = fs.readFileSync(certFile, 'utf8');
  const x509 = new X509Certificate(cert);
  const spki = x509.publicKey.export({ type: 'spki', format: 'der' });
  return {
    key: fs.readFileSync(keyFile, 'utf8'),
    cert,
    der: x509.raw.toString('base64'),
    pin: createHash('sha256').update(spki).digest('base64'),
  };
}

interface AgentTlsOptions {
  dataDir: string;
  listenPort: number;
  /** Port agents connect to (the host side of the Docker mapping). */
  publicPort: number;
  onRequest: RequestListener;
  onAgentUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
}

/** No proxy stands in front of this port: forwarded headers are forged. */
function dropForwarded(req: IncomingMessage): void {
  for (const name of Object.keys(req.headers)) {
    if (name === 'forwarded' || name.startsWith('x-forwarded-')) delete req.headers[name];
  }
}

export function startAgentTls(o: AgentTlsOptions): https.Server {
  const { key, cert, der, pin } = loadCertificate(o.dataDir);
  const server = https.createServer({ key, cert, minVersion: 'TLSv1.2' }, (req, res) => {
    dropForwarded(req);
    // Read by the installers over a pinned connection, becomes HUB_CERT.
    if (req.url === '/agent-cert') res.setHeader('Content-Type', 'text/plain').end(der);
    else if (HTTP_PATHS.test(req.url ?? '')) o.onRequest(req, res);
    else res.writeHead(404).end();
  });
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    dropForwarded(req);
    if ((req.url ?? '').split('?')[0] === '/agent') o.onAgentUpgrade(req, socket, head);
    else socket.destroy();
  });
  server.on('error', (err) => {
    info = null;
    logger.error('agent', `Agent HTTPS port ${o.listenPort} unavailable:`, err.message);
  });
  server.listen(o.listenPort, '0.0.0.0', () => {
    info = { port: o.publicPort, pin };
    logger.success('agent', `Agent HTTPS ready on port ${o.publicPort} (pinned certificate)`);
  });
  return server;
}
