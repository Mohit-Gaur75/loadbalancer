import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface SelfSignedCertBundle {
  readonly certPem: string;
  readonly keyPem: string;
}

export interface TempTlsCertFiles extends SelfSignedCertBundle {
  readonly dir: string;
  readonly certPath: string;
  readonly keyPath: string;
  readonly cleanup: () => void;
}

function encodeLength(length: number): Buffer {
  if (length < 0x80) {
    return Buffer.from([length]);
  }
  const bytes: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), encodeLength(content.length), content]);
}

function derSequence(items: readonly Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(items: readonly Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derInteger(bytes: Buffer): Buffer {
  const needsLeadingZero = (bytes[0] ?? 0) >= 0x80;
  const content = needsLeadingZero ? Buffer.concat([Buffer.from([0x00]), bytes]) : bytes;
  return derTag(0x02, content);
}

function derBitString(bytes: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), bytes]));
}

function derOctetString(bytes: Buffer): Buffer {
  return derTag(0x04, bytes);
}

function derBoolean(value: boolean): Buffer {
  return derTag(0x01, Buffer.from([value ? 0xff : 0x00]));
}

function derUtf8String(text: string): Buffer {
  return derTag(0x0c, Buffer.from(text, 'utf8'));
}

function derUtcTime(date: Date): Buffer {
  const yy = String(date.getUTCFullYear() % 100).padStart(2, '0');
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const min = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${min}${ss}Z`, 'ascii'));
}

function derOid(encodedBytes: readonly number[]): Buffer {
  return derTag(0x06, Buffer.from(encodedBytes));
}

function derExplicit(tagNumber: number, inner: Buffer): Buffer {
  return derTag(0xa0 | tagNumber, inner);
}

// OIDs
const OID_SHA256_WITH_RSA = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]; // 1.2.840.113549.1.1.11
const OID_COMMON_NAME = [0x55, 0x04, 0x03]; // 2.5.4.3
const OID_SUBJECT_ALT_NAME = [0x55, 0x1d, 0x11]; // 2.5.29.17
const OID_BASIC_CONSTRAINTS = [0x55, 0x1d, 0x13]; // 2.5.29.19
const OID_EXT_KEY_USAGE = [0x55, 0x1d, 0x25]; // 2.5.29.37
const OID_SERVER_AUTH = [0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x01]; // 1.3.6.1.5.5.7.3.1

/**
 * Generates an RSA-2048 self-signed X.509 v3 certificate and private key in PEM format
 * using pure Node.js node:crypto primitives (no external openssl binary required).
 */
export function generateSelfSignedCert(commonName = 'localhost'): SelfSignedCertBundle {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const serial = crypto.randomBytes(8);
  serial[0] = (serial[0] ?? 0) & 0x7f;
  if (serial[0] === 0) {
    serial[0] = 1;
  }

  const sha256AlgId = derSequence([derOid(OID_SHA256_WITH_RSA), derTag(0x05, Buffer.alloc(0))]);
  const name = derSequence([
    derSet([derSequence([derOid(OID_COMMON_NAME), derUtf8String(commonName)])]),
  ]);

  const now = new Date();
  const notBefore = new Date(now.getTime() - 60_000);
  const notAfter = new Date(now.getTime() + 86_400_000);
  const validity = derSequence([derUtcTime(notBefore), derUtcTime(notAfter)]);

  const basicConstraintsExt = derSequence([
    derOid(OID_BASIC_CONSTRAINTS),
    derBoolean(true),
    derOctetString(derSequence([derBoolean(true)])),
  ]);

  const sanExt = derSequence([
    derOid(OID_SUBJECT_ALT_NAME),
    derOctetString(
      derSequence([
        derTag(0x82, Buffer.from('localhost', 'ascii')),
        derTag(0x87, Buffer.from([127, 0, 0, 1])),
      ]),
    ),
  ]);

  const ekuExt = derSequence([
    derOid(OID_EXT_KEY_USAGE),
    derOctetString(derSequence([derOid(OID_SERVER_AUTH)])),
  ]);

  const extensions = derExplicit(3, derSequence([basicConstraintsExt, sanExt, ekuExt]));

  const tbsCertificate = derSequence([
    derExplicit(0, derInteger(Buffer.from([0x02]))),
    derInteger(serial),
    sha256AlgId,
    name,
    validity,
    name,
    publicKey,
    extensions,
  ]);

  const signature = crypto.sign('sha256', tbsCertificate, privateKey);
  const fullCertDer = derSequence([tbsCertificate, sha256AlgId, derBitString(signature)]);

  const base64Body = fullCertDer
    .toString('base64')
    .replace(/(.{64})/g, '$1\n')
    .trimEnd();
  const certPem = `-----BEGIN CERTIFICATE-----\n${base64Body}\n-----END CERTIFICATE-----\n`;

  return {
    certPem,
    keyPem: privateKey,
  };
}

export function writeTempTlsCertFiles(commonName = 'localhost'): TempTlsCertFiles {
  const bundle = generateSelfSignedCert(commonName);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexuslb-tls-'));
  const certPath = path.join(dir, 'server.crt');
  const keyPath = path.join(dir, 'server.key');

  fs.writeFileSync(certPath, bundle.certPem, 'utf8');
  fs.writeFileSync(keyPath, bundle.keyPem, 'utf8');

  return {
    ...bundle,
    dir,
    certPath,
    keyPath,
    cleanup: () => {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
