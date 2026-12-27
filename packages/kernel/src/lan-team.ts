import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual, X509Certificate } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  createServer as createHttpsServer,
  Agent as HttpsAgent,
  type RequestOptions as HttpsRequestOptions,
  request as httpsRequest,
} from 'node:https';
import { isIP } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import path from 'node:path';
import { type PeerCertificate, type TLSSocket, connect as tlsConnect } from 'node:tls';
import {
  type AgentDiscoveryReport,
  assertNoSecretsInReport,
  type CodingAgentId,
  type DiscoveredAgent,
} from './agent-discovery.js';
import { hashToken, safeEqual } from './hash.js';
import type { MachineCapacitySnapshot } from './machine-coordinator.js';

export type LanRole = 'owner' | 'agent-worker';

export interface LanProject {
  id: string;
  projectId: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  seq: number;
  latestSeq: number;
}

export interface LanIntentRecord {
  id: string;
  projectId: string;
  version: number;
  title: string | null;
  content: string | null;
  status: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
  [key: string]: unknown;
}

export interface LanIntentProposal {
  id: string;
  projectId: string;
  status: 'pending_human_approval';
  proposedBy: string;
  nodeId: string;
  agentId: string | null;
  title: string | null;
  content: string | null;
  rationale: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
  [key: string]: unknown;
}

export interface LanClaimRecord {
  id: string;
  claimId: string;
  projectId: string;
  nodeId: string;
  agentId: string;
  worktree: string;
  branch: string;
  files: string[];
  status: 'active' | 'released';
  version: number;
  ttlMs: number;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  releasedAt?: string;
}

export interface LanClaimConflict {
  claimId: string;
  id: string;
  nodeId: string;
  agentId: string;
  worktree: string;
  branch: string;
  files: string[];
  file: string;
  otherFile: string;
  claimedFile: string;
}

export interface LanTaskRecord {
  id: string;
  taskId: string;
  projectId: string;
  title: string;
  description: string | null;
  status: string;
  preferredAgent: CodingAgentId | null;
  assignedAgent: string | null;
  assignedNodeId: string | null;
  resultSummary: string | null;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  [key: string]: unknown;
}

export interface LanEvent {
  id: string;
  seq: number;
  projectId: string;
  type: string;
  kind?: string;
  summary?: string;
  paths?: string[];
  symbols?: string[];
  payload?: unknown;
  nodeId?: string;
  role?: LanRole;
  createdAt: string;
}

export type LanUpdate = LanEvent;

export interface TeamNode {
  nodeId: string;
  id: string;
  nodeName: string;
  name: string;
  hostname: string;
  platform: string;
  arch: string;
  agents: DiscoveredAgent[];
  role: LanRole;
  createdAt: string;
  lastSeenAt: string;
  revoked: boolean;
  capacity?: MachineCapacitySnapshot;
}

export type LanTeamNode = TeamNode;

export interface LanHeartbeatInput {
  agents?: AgentDiscoveryReport | DiscoveredAgent[] | unknown;
  report?: AgentDiscoveryReport | DiscoveredAgent[] | unknown;
  capacity?: MachineCapacitySnapshot;
  [key: string]: unknown;
}

export interface LanHeartbeatOptions {
  capacity?: MachineCapacitySnapshot;
}

export interface LanHeartbeatResult {
  ok: true;
  serverTime: string;
  latestSeqByProject: Record<string, number>;
  node?: TeamNode;
}

export interface LanPollEventsResult {
  projectId: string;
  events: LanEvent[];
  updates: LanEvent[];
  sinceSeq: number;
  latestSeq: number;
}

export interface LanPairCreateResult {
  pairingId: string;
  code: string;
  expiresAt: string;
  role: 'agent-worker';
}

export interface LanJoinCredentials {
  nodeId: string;
  token: string;
  role: LanRole;
  tlsFingerprint?: string;
  tlsCertPem?: string;
}

export interface LanPairExchangeResult extends LanJoinCredentials {
  projects: LanProject[];
  credentials: LanJoinCredentials;
  node: TeamNode;
}

export type LanTimeSource = string | Date | number | (() => string | Date | number);

export interface LanTeamServerOptions {
  dataDir?: string;
  dataDirectory?: string;
  dir?: string;
  storageDir?: string;
  host?: string;
  port?: number;
  allowLan?: boolean;
  allowNetwork?: boolean;
  lan?: boolean;
  ownerToken?: string;
  token?: string;
  ownerTokenHash?: string;
  seedProjects?: Array<string | { id?: string; projectId?: string; name?: string }>;
  projects?: Array<string | { id?: string; projectId?: string; name?: string }>;
  defaultProjects?: Array<string | { id?: string; projectId?: string; name?: string }>;
  seedDefaultProjects?: boolean;
  maxBodyBytes?: number;
  now?: LanTimeSource;
  /**
   * `true` loads/generates a per-host self-signed certificate in `dataDir`
   * (`lan-tls.key` / `lan-tls.crt`, mode 0o600) and serves HTTPS.
   * An object supplies PEM (or file-path) cert/key material directly.
   */
  tls?: boolean | { cert: string; key: string };
}

export interface ClaimInput {
  agentId?: string;
  agent?: string;
  worktree?: string;
  branch?: string;
  files?: string[];
  paths?: string[];
  ttlMs?: number;
  [key: string]: unknown;
}

export interface UpdateClaimInput extends ClaimInput {
  expectedVersion: number;
}

export interface TaskInput {
  title?: string;
  name?: string;
  summary?: string;
  description?: string;
  status?: string;
  preferredAgent?: CodingAgentId | string;
  assignedAgent?: string;
  assignedNodeId?: string;
  resultSummary?: string;
  expectedVersion?: number;
  [key: string]: unknown;
}

export interface UpdateTaskInput {
  status?: string;
  title?: string;
  description?: string;
  assignedNodeId?: string | null;
  assignedAgent?: string | null;
  agentId?: string;
  resultSummary?: string | null;
  preferredAgent?: CodingAgentId | string | null;
  expectedVersion: number;
  [key: string]: unknown;
}

export interface PublishUpdateInput {
  kind?: string;
  type?: string;
  summary?: string;
  message?: string;
  text?: string;
  paths?: string[];
  files?: string[];
  symbols?: string[];
  payload?: Record<string, unknown>;
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

const DEFAULT_BODY_LIMIT_BYTES = 256 * 1024;
const DEFAULT_CLAIM_TTL_MS = 15 * 60 * 1000;
const MAX_CLAIM_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_PAIRING_TTL_SECONDS = 300;
const MIN_PAIRING_TTL_SECONDS = 30;
const MAX_PAIRING_TTL_SECONDS = 900;
const PAIR_EXCHANGE_RATE_LIMIT = 5;
const PAIR_EXCHANGE_WINDOW_MS = 60_000;
const DEFAULT_SEED_PROJECTS: readonly string[] = ['openclinxr', 'opencloudxr', 'intent-means'];
const CODING_AGENT_IDS: ReadonlySet<string> = new Set([
  'claude',
  'codex',
  'grok',
  'opencode',
  'cursor',
  'antigravity',
]);

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost';
}

function parseIpv4(host: string): number[] | null {
  const parts = host.split('.');
  if (parts.length !== 4) {
    return null;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const value = Number(part);
    if (value < 0 || value > 255) {
      return null;
    }
    octets.push(value);
  }
  return octets;
}

export function isPrivateLanHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (normalized === '') {
    return false;
  }
  if (isLoopbackHost(normalized)) {
    return true;
  }
  if (normalized === '0.0.0.0' || normalized === '::') {
    return true;
  }
  // Tolerate bracketed IPv6 literals and an IPv6 zone id (fe80::1%en0).
  const unbracketed =
    normalized.startsWith('[') && normalized.endsWith(']') ? normalized.slice(1, -1) : normalized;
  const bareHost = unbracketed.split('%')[0] ?? unbracketed;
  if (bareHost === '0.0.0.0' || bareHost === '::' || bareHost === '::1') {
    return true;
  }
  const mappedPrefix = '::ffff:';
  if (bareHost.startsWith(mappedPrefix)) {
    return isPrivateLanHost(bareHost.slice(mappedPrefix.length));
  }
  // Only genuine IP literals can be private LAN hosts. Arbitrary hostnames
  // that merely start with fc/fd/fe80 (e.g. fc-public.example.com) are
  // rejected here via net.isIP().
  const ipKind = isIP(bareHost);
  if (ipKind === 0) {
    return false;
  }
  if (ipKind === 4) {
    const ipv4 = parseIpv4(bareHost);
    if (ipv4 === null) {
      return false;
    }
    const [a, b] = ipv4;
    if (a === undefined || b === undefined) {
      return false;
    }
    if (a === 10) {
      return true;
    }
    if (a === 192 && b === 168) {
      return true;
    }
    if (a === 172 && b >= 16 && b <= 31) {
      return true;
    }
    if (a === 169 && b === 254) {
      return true;
    }
    if (a === 127) {
      return true;
    }
    return false;
  }
  // IPv6: unique-local fc00::/7, link-local fe80::/10 (loopback and the
  // unspecified address were handled above).
  const firstHextetText = bareHost.startsWith(':') ? '' : (bareHost.split(':')[0] ?? '');
  const firstHextet = firstHextetText === '' ? 0 : Number.parseInt(firstHextetText, 16);
  if (Number.isNaN(firstHextet)) {
    return false;
  }
  if ((firstHextet & 0xfe00) === 0xfc00) {
    return true;
  }
  if ((firstHextet & 0xffc0) === 0xfe80) {
    return true;
  }
  return false;
}

export interface LanTlsCertificate {
  keyPath: string;
  certPath: string;
  key: string;
  cert: string;
  fingerprint: string;
  tlsFingerprint: string;
}

export interface PinnedHttpsResponse {
  status: number;
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  text: string;
}

/**
 * Normalize a SHA-256 certificate fingerprint to `sha256:<64 lowercase hex>`
 * (no colons). Accepts uppercase hex and optional `sha256:` prefix / colons.
 */
export function normalizeCertFingerprintSha256(input: string): string {
  if (typeof input !== 'string') {
    throw new Error(
      'Invalid TLS certificate fingerprint: expected "sha256:<64 hex>" with 64 hex characters',
    );
  }
  let value = input.trim().toLowerCase();
  if (value.startsWith('sha256:')) {
    value = value.slice('sha256:'.length);
  }
  value = value.replace(/[:\s]/g, '');
  if (!/^[0-9a-f]{64}$/.test(value)) {
    throw new Error(
      'Invalid TLS certificate fingerprint: expected "sha256:<64 hex>" with 64 hex characters',
    );
  }
  return `sha256:${value}`;
}

/**
 * SHA-256 fingerprint of a certificate, normalized to
 * `sha256:<64 lowercase hex, no colons>`. Accepts PEM text or DER bytes.
 */
export function computeCertFingerprintSha256(pemOrDer: string | Buffer | Uint8Array): string {
  if (typeof pemOrDer === 'string') {
    if (pemOrDer.includes('-----BEGIN')) {
      return normalizeCertFingerprintSha256(
        new X509Certificate(pemOrDer).fingerprint256.replace(/[:\s]/g, ''),
      );
    }
    const digest = createHash('sha256').update(Buffer.from(pemOrDer, 'binary')).digest('hex');
    return `sha256:${digest}`;
  }
  const buffer = Buffer.isBuffer(pemOrDer) ? pemOrDer : Buffer.from(pemOrDer);
  const asText = buffer.toString('utf8');
  if (asText.includes('-----BEGIN')) {
    return normalizeCertFingerprintSha256(
      new X509Certificate(asText).fingerprint256.replace(/[:\s]/g, ''),
    );
  }
  return `sha256:${createHash('sha256').update(buffer).digest('hex')}`;
}

const HOSTNAME_SAN_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

function sanitizeSanHosts(sanHosts: readonly string[] | undefined): string[] {
  const parts: string[] = ['IP:127.0.0.1', 'DNS:localhost'];
  const seen = new Set(parts);
  const add = (raw: string): void => {
    const host = raw.trim();
    if (host === '') {
      return;
    }
    const ipv4 = parseIpv4(host);
    let part: string | null = null;
    if (ipv4 !== null) {
      part = `IP:${ipv4.join('.')}`;
    } else if (host.length <= 253 && HOSTNAME_SAN_PATTERN.test(host)) {
      part = `DNS:${host.toLowerCase()}`;
    }
    if (part !== null && !seen.has(part)) {
      seen.add(part);
      parts.push(part);
    }
  };
  for (const host of sanHosts ?? []) {
    add(host);
  }
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      const isV4 = entry.family === 'IPv4';
      if (isV4 && !entry.internal && isPrivateLanHost(entry.address)) {
        add(entry.address);
      }
    }
  }
  return parts;
}

function chmodQuietFile(target: string, mode: number): void {
  try {
    chmodSync(target, mode);
  } catch {
    // Best-effort hardening for filesystems without POSIX modes.
  }
}

/**
 * Load the per-host TLS certificate in `dataDir` (`lan-tls.key` /
 * `lan-tls.crt`, mode 0o600), generating a self-signed EC P-256 certificate
 * (365 days, SANs for loopback/localhost plus any detected private LAN
 * IPv4 addresses) when either file is missing. OpenSSL is invoked with an
 * argv array (never shell interpolation) and SAN entries are sanitized to
 * strictly valid IPv4 addresses / hostnames first. Existing files are
 * tightened to 0o600 even when reused.
 */
export function ensureLanTlsCertificate(
  dataDir: string,
  sanHosts?: readonly string[],
): LanTlsCertificate {
  const resolvedDir = path.resolve(dataDir);
  mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
  const keyPath = path.join(resolvedDir, 'lan-tls.key');
  const certPath = path.join(resolvedDir, 'lan-tls.crt');
  if (!existsSync(keyPath) || !existsSync(certPath)) {
    const san = sanitizeSanHosts(sanHosts).join(',');
    try {
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'ec',
          '-pkeyopt',
          'ec_paramgen_curve:prime256v1',
          '-nodes',
          '-keyout',
          keyPath,
          '-out',
          certPath,
          '-days',
          '365',
          '-subj',
          '/CN=intentmeans-lan',
          '-addext',
          `subjectAltName=${san}`,
        ],
        { stdio: 'pipe' },
      );
    } catch (error) {
      const stderr =
        typeof error === 'object' && error !== null && 'stderr' in error
          ? String((error as { stderr?: unknown }).stderr ?? '')
          : '';
      const detail =
        stderr.trim() !== ''
          ? stderr.trim()
          : error instanceof Error
            ? error.message
            : String(error);
      throw new Error(
        `Failed to generate self-signed TLS certificate with openssl in ${resolvedDir}: ${detail}`,
      );
    }
  }
  chmodQuietFile(keyPath, 0o600);
  chmodQuietFile(certPath, 0o600);
  const key = readFileSync(keyPath, 'utf8');
  const cert = readFileSync(certPath, 'utf8');
  const fingerprint = computeCertFingerprintSha256(cert);
  return { keyPath, certPath, key, cert, fingerprint, tlsFingerprint: fingerprint };
}

function fingerprintMismatchError(expected: string, actual: string): Error {
  const error = new Error(
    `TLS certificate fingerprint mismatch: expected ${expected}, server presented ${actual}`,
  ) as Error & { code?: string; tlsFingerprintMismatch?: boolean };
  error.code = 'TLS_FINGERPRINT_MISMATCH';
  error.tlsFingerprintMismatch = true;
  return error;
}

function isFingerprintMismatchError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const record = error as { code?: unknown; tlsFingerprintMismatch?: unknown; message?: unknown };
  return (
    record.code === 'TLS_FINGERPRINT_MISMATCH' ||
    record.tlsFingerprintMismatch === true ||
    (typeof record.message === 'string' && /fingerprint mismatch/i.test(record.message))
  );
}

export type PinnedTlsCertificateInput = string | Buffer | Uint8Array;

interface ResolvedPinnedCert {
  pem: string;
  der: Buffer;
  fingerprint: string;
  digest: Buffer;
}

function derToPem(der: Buffer): string {
  const base64 = der.toString('base64');
  const lines: string[] = [];
  for (let i = 0; i < base64.length; i += 64) {
    lines.push(base64.slice(i, i + 64));
  }
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`;
}

function isFingerprintLike(value: string): boolean {
  const trimmed = value.trim().toLowerCase();
  if (trimmed.startsWith('sha256:')) {
    return true;
  }
  const compact = trimmed.replace(/[:\s]/g, '');
  return /^[0-9a-f]{64}$/.test(compact);
}

function certInputToDer(input: PinnedTlsCertificateInput): Buffer {
  let der: Buffer;
  let x509Source: string | Buffer;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed === '') {
      throw new Error(
        'Invalid TLS certificate: expected a PEM certificate or compact base64url DER certificate',
      );
    }
    if (trimmed.includes('-----BEGIN')) {
      x509Source = trimmed;
      der = Buffer.alloc(0);
    } else if (isFingerprintLike(trimmed)) {
      // Validate the format (so a malformed sha256: pin keeps its precise
      // error), then fail closed: a fingerprint alone can no longer be used
      // to pin a self-signed certificate without disabling verification.
      normalizeCertFingerprintSha256(trimmed);
      throw new Error(
        'Pinned HTTPS requires the pinned TLS certificate (PEM or base64url DER), ' +
          'not only its SHA-256 fingerprint. Pass the certificate itself ' +
          '(--tls-cert <base64url-der> from `pair create`).',
      );
    } else {
      const compact = trimmed.replace(/\s+/g, '');
      if (!/^[A-Za-z0-9_-]+={0,2}$/.test(compact)) {
        throw new Error(
          'Invalid TLS certificate: expected a PEM certificate or compact base64url DER certificate',
        );
      }
      der = Buffer.from(compact, 'base64url');
      x509Source = der;
    }
  } else {
    const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
    const asText = buffer.toString('utf8');
    if (asText.includes('-----BEGIN')) {
      x509Source = asText;
      der = Buffer.alloc(0);
    } else {
      der = buffer;
      x509Source = buffer;
    }
  }
  try {
    return new X509Certificate(x509Source).raw;
  } catch (error) {
    throw new Error(
      `Invalid TLS certificate: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function resolvePinnedCert(
  input: PinnedTlsCertificateInput,
  expectedFingerprint?: string | null,
): ResolvedPinnedCert {
  const der = certInputToDer(input);
  const digest = createHash('sha256').update(der).digest();
  const fingerprint = `sha256:${digest.toString('hex')}`;
  if (
    expectedFingerprint !== undefined &&
    expectedFingerprint !== null &&
    expectedFingerprint !== ''
  ) {
    const normalized = normalizeCertFingerprintSha256(expectedFingerprint);
    const expectedBuffer = Buffer.from(normalized.slice('sha256:'.length), 'hex');
    if (expectedBuffer.length !== digest.length || !timingSafeEqual(expectedBuffer, digest)) {
      throw fingerprintMismatchError(normalized, fingerprint);
    }
  }
  return { pem: derToPem(der), der, fingerprint, digest };
}

function resolvePinnedCertArgs(
  first: PinnedTlsCertificateInput,
  second?: PinnedTlsCertificateInput | string | null,
): ResolvedPinnedCert {
  if (second !== undefined && second !== null && second !== '') {
    const firstIsFingerprint = typeof first === 'string' && isFingerprintLike(first);
    const secondIsFingerprint = typeof second === 'string' && isFingerprintLike(second);
    if (firstIsFingerprint && !secondIsFingerprint) {
      return resolvePinnedCert(second as PinnedTlsCertificateInput, first);
    }
    return resolvePinnedCert(first, typeof second === 'string' ? second : undefined);
  }
  return resolvePinnedCert(first);
}

/**
 * Encode a certificate (PEM text or DER bytes) as compact base64url DER
 * (about 450-550 characters for an EC P-256 certificate), suitable for a
 * single copy-pasteable `--tls-cert <base64url-der>` join command. Validates
 * that the material really is an X.509 certificate.
 */
export function encodeCertDerBase64Url(certPem: PinnedTlsCertificateInput): string {
  return certInputToDer(certPem).toString('base64url');
}

/**
 * Decode compact base64url DER (as produced by
 * {@link encodeCertDerBase64Url}) back to canonical PEM text, validating
 * that it really is an X.509 certificate. PEM input is validated and
 * canonicalized the same way.
 */
export function decodeCertDerBase64Url(encoded: string): string {
  if (typeof encoded !== 'string') {
    throw new Error(
      'Invalid TLS certificate: expected a PEM certificate or compact base64url DER certificate',
    );
  }
  return derToPem(certInputToDer(encoded));
}

function createPinnedCheckServerIdentity(resolved: ResolvedPinnedCert) {
  return (_hostname: string, peerCert: PeerCertificate): undefined => {
    const raw =
      peerCert !== null &&
      typeof peerCert === 'object' &&
      Buffer.isBuffer(peerCert.raw) &&
      peerCert.raw.length > 0
        ? peerCert.raw
        : undefined;
    if (raw === undefined) {
      throw fingerprintMismatchError(resolved.fingerprint, 'unknown (no peer certificate)');
    }
    const actual = createHash('sha256').update(raw).digest();
    if (actual.length !== resolved.digest.length || !timingSafeEqual(actual, resolved.digest)) {
      throw fingerprintMismatchError(resolved.fingerprint, `sha256:${actual.toString('hex')}`);
    }
    return undefined;
  };
}

const TLS_CERT_VERIFICATION_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_UNTRUSTED',
  'CERT_REJECTED',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_TLS_CERT_ALTNAME_MISMATCH',
  'HOSTNAME_MISMATCH',
]);

function isTlsCertificateVerificationError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const record = error as { code?: unknown; message?: unknown };
  if (typeof record.code === 'string' && TLS_CERT_VERIFICATION_CODES.has(record.code)) {
    return true;
  }
  return (
    typeof record.message === 'string' &&
    /self-signed certificate|unable to verify|certificate has expired|certificate is not yet valid|Hostname\/IP doesn't match|ERR_TLS_CERT/i.test(
      record.message,
    )
  );
}

function mapPinnedTlsError(error: Error, resolved: ResolvedPinnedCert): Error {
  if (isFingerprintMismatchError(error)) {
    return error;
  }
  if (isTlsCertificateVerificationError(error)) {
    // The pinned certificate is the only trust anchor (`ca: [certPem]` with
    // `rejectUnauthorized: true`), so OpenSSL rejecting the peer certificate
    // means the presented certificate is not the pinned one (or it is
    // expired/invalid). Surface that as a fingerprint mismatch — preserving
    // the underlying OpenSSL detail — and never retry it or send HTTP.
    const mapped = fingerprintMismatchError(
      resolved.fingerprint,
      `unknown (certificate rejected by pinned CA: ${error.message})`,
    ) as Error & { cause?: unknown };
    mapped.cause = error;
    return mapped;
  }
  return error;
}

/**
 * An `https.Agent` pinned to an exact self-signed certificate. The TLS
 * handshake runs with `rejectUnauthorized: true` and `ca: [certPem]`, so
 * OpenSSL performs full X.509 chain/signature/validity validation against
 * the pinned certificate as the sole trust anchor, and a
 * `checkServerIdentity` callback additionally requires the peer leaf
 * certificate's SHA-256 DER digest to equal the pinned digest
 * (constant-time) for any hostname/IP. `callback(null, socket)` is only
 * invoked after the handshake succeeds, so Node's HTTP client never writes
 * a single byte of HTTP headers or body (which may carry a bearer token or
 * pairing code) until the server's certificate is verified.
 */
export function createPinnedHttpsAgent(
  certPemOrDerBase64Url: PinnedTlsCertificateInput,
  expectedFingerprint?: string,
): HttpsAgent {
  const resolved = resolvePinnedCertArgs(certPemOrDerBase64Url, expectedFingerprint);
  const checkServerIdentity = createPinnedCheckServerIdentity(resolved);

  class PinnedHttpsAgent extends HttpsAgent {
    override createConnection(
      options: HttpsRequestOptions,
      callback?: (err: Error | null, stream: import('node:stream').Duplex) => void,
    ): import('node:stream').Duplex {
      const host = options.host ?? options.hostname ?? '127.0.0.1';
      const port = options.port ?? 443;
      const servername =
        typeof options.servername === 'string' && options.servername !== ''
          ? options.servername
          : isIP(host) === 0
            ? host
            : undefined;
      const sock: TLSSocket = tlsConnect({
        host,
        port: Number(port),
        ...(servername !== undefined ? { servername } : {}),
        ca: [resolved.pem],
        rejectUnauthorized: true,
        checkServerIdentity,
        minVersion: 'TLSv1.2',
      });
      let settled = false;
      const fail = (error: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        sock.destroy(error);
        if (callback !== undefined) {
          callback(error, sock);
        }
      };
      sock.once('secureConnect', (): void => {
        if (settled) {
          return;
        }
        const peer = sock.getPeerCertificate(true);
        const raw: Buffer | undefined =
          peer !== null &&
          typeof peer === 'object' &&
          'raw' in peer &&
          Buffer.isBuffer((peer as { raw?: unknown }).raw)
            ? ((peer as { raw: Buffer }).raw as Buffer)
            : undefined;
        if (raw === undefined || raw.length === 0) {
          fail(fingerprintMismatchError(resolved.fingerprint, 'unknown (no peer certificate)'));
          return;
        }
        const actual = createHash('sha256').update(raw).digest();
        if (actual.length !== resolved.digest.length || !timingSafeEqual(actual, resolved.digest)) {
          fail(fingerprintMismatchError(resolved.fingerprint, `sha256:${actual.toString('hex')}`));
          return;
        }
        settled = true;
        if (callback !== undefined) {
          callback(null, sock);
        }
      });
      sock.once('error', (error: Error): void => {
        if (!settled) {
          settled = true;
          const mapped = mapPinnedTlsError(error, resolved);
          if (callback !== undefined) {
            callback(mapped, sock);
          }
        }
      });
      if (callback !== undefined) {
        return undefined as unknown as import('node:stream').Duplex;
      }
      return sock;
    }
  }

  return new PinnedHttpsAgent({
    keepAlive: false,
    ca: [resolved.pem],
    rejectUnauthorized: true,
    checkServerIdentity,
    minVersion: 'TLSv1.2' as never,
  });
}

export interface PinnedHttpsRequestOptions
  extends Omit<HttpsRequestOptions, 'body' | 'createConnection'> {
  body?: string | Buffer | Uint8Array;
}

/**
 * HTTPS request pinned to an exact self-signed certificate (PEM or
 * base64url DER). If `expectedFingerprint` is also supplied, the pinned
 * certificate's SHA-256 fingerprint must match it before any socket is
 * opened. No HTTP bytes are sent unless the TLS handshake verifies under
 * `rejectUnauthorized: true` with the pinned certificate as `ca`.
 */
export function pinnedHttpsRequest(
  url: string | URL,
  options: PinnedHttpsRequestOptions,
  certPemOrDerBase64Url: PinnedTlsCertificateInput,
  expectedFingerprint?: string,
): Promise<PinnedHttpsResponse> {
  const resolved = resolvePinnedCertArgs(certPemOrDerBase64Url, expectedFingerprint);
  const agent = createPinnedHttpsAgent(resolved.pem, resolved.fingerprint);
  const parsed = typeof url === 'string' ? new URL(url) : url;
  if (parsed.protocol !== 'https:') {
    throw new Error(
      `Pinned HTTPS requires an https:// URL, got "${parsed.protocol}//${parsed.host}"`,
    );
  }
  const { body, ...requestOptions } = options;
  // Send a Content-Length for bodies (as global fetch does) instead of
  // chunked transfer-encoding: Node's HTTP parser rejects chunked bodies
  // on DELETE requests (used by claim release) with an empty 400.
  if (body !== undefined) {
    const byteLength = Buffer.isBuffer(body)
      ? body.length
      : body instanceof Uint8Array
        ? body.byteLength
        : Buffer.byteLength(body);
    const existingHeaders = requestOptions.headers;
    let hasContentLength = false;
    if (Array.isArray(existingHeaders)) {
      hasContentLength = existingHeaders.some(
        (entry, index) => index % 2 === 0 && entry.toLowerCase() === 'content-length',
      );
    } else if (existingHeaders !== undefined && typeof existingHeaders === 'object') {
      hasContentLength = Object.keys(existingHeaders).some(
        (key) => key.toLowerCase() === 'content-length',
      );
    }
    if (!hasContentLength) {
      if (Array.isArray(existingHeaders)) {
        requestOptions.headers = [...existingHeaders, 'content-length', String(byteLength)];
      } else {
        requestOptions.headers = {
          ...(existingHeaders as Record<string, string> | undefined),
          'content-length': String(byteLength),
        };
      }
    }
  }
  return new Promise<PinnedHttpsResponse>((resolve, reject) => {
    let settled = false;
    const finishResolve = (value: PinnedHttpsResponse): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(value);
    };
    const finishReject = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      reject(err);
    };
    const req = httpsRequest(
      {
        ...requestOptions,
        protocol: 'https:',
        hostname: parsed.hostname.replace(/^\[|\]$/g, ''),
        port: parsed.port === '' ? 443 : Number(parsed.port),
        path: `${parsed.pathname}${parsed.search}`,
        agent,
        ca: [resolved.pem],
        rejectUnauthorized: true,
        checkServerIdentity: createPinnedCheckServerIdentity(resolved),
        minVersion: 'TLSv1.2',
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
        });
        res.on('error', finishReject);
        res.on('aborted', () => {
          finishReject(new Error('Pinned HTTPS response aborted before completion'));
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          finishResolve({
            status: res.statusCode ?? 0,
            statusCode: res.statusCode ?? 0,
            headers: { ...res.headers },
            body: text,
            text,
          });
        });
      },
    );
    req.setTimeout(requestOptions.timeout ?? 30_000, () => {
      req.destroy(new Error('Pinned HTTPS request timed out'));
    });
    req.on('error', finishReject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

function requestInitBodyToBuffer(body: unknown): Buffer | undefined {
  if (body === undefined || body === null) {
    return undefined;
  }
  if (typeof body === 'string') {
    return Buffer.from(body, 'utf8');
  }
  if (Buffer.isBuffer(body)) {
    return body;
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body);
  }
  if (body instanceof ArrayBuffer) {
    return Buffer.from(new Uint8Array(body));
  }
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
    return Buffer.from(body.toString(), 'utf8');
  }
  throw new Error('pinnedFetch only supports string/Buffer/Uint8Array request bodies');
}

function requestInitHeadersToRecord(
  headers: RequestInit['headers'],
): Record<string, string> | undefined {
  if (headers === undefined || headers === null) {
    return undefined;
  }
  const record: Record<string, string> = {};
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    headers.forEach((value, key) => {
      record[key] = value;
    });
    return record;
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      record[key] = value;
    }
    return record;
  }
  if (typeof headers === 'object') {
    for (const [key, value] of Object.entries(headers as Record<string, string>)) {
      record[key] = value;
    }
    return record;
  }
  return undefined;
}

export function pinnedFetch(
  input: string | URL,
  certPemOrDerBase64Url: PinnedTlsCertificateInput,
  expectedFingerprint?: string,
): Promise<Response>;
export function pinnedFetch(
  input: string | URL,
  init: RequestInit | undefined,
  certPemOrDerBase64Url: PinnedTlsCertificateInput,
  expectedFingerprint?: string,
): Promise<Response>;
export async function pinnedFetch(
  input: string | URL,
  initOrCert?: RequestInit | PinnedTlsCertificateInput,
  maybeCertOrFingerprint?: PinnedTlsCertificateInput | string,
  maybeFingerprint?: string,
): Promise<Response> {
  let init: RequestInit | undefined;
  let certInput: PinnedTlsCertificateInput;
  let expectedFingerprint: string | undefined;
  if (
    typeof initOrCert === 'string' ||
    Buffer.isBuffer(initOrCert) ||
    initOrCert instanceof Uint8Array
  ) {
    init = undefined;
    certInput = initOrCert;
    expectedFingerprint =
      typeof maybeCertOrFingerprint === 'string' ? maybeCertOrFingerprint : undefined;
    if (
      maybeCertOrFingerprint !== undefined &&
      !(typeof certInput === 'string' && isFingerprintLike(certInput)) &&
      typeof maybeCertOrFingerprint !== 'string'
    ) {
      throw new Error('pinnedFetch requires a pinned TLS certificate (PEM or base64url DER)');
    }
  } else {
    init = initOrCert;
    if (maybeCertOrFingerprint === undefined) {
      throw new Error(
        'pinnedFetch requires a pinned TLS certificate (PEM or base64url DER); ' +
          'a SHA-256 fingerprint alone is not sufficient',
      );
    }
    certInput = maybeCertOrFingerprint;
    expectedFingerprint = maybeFingerprint;
  }
  const resolved = resolvePinnedCertArgs(certInput, expectedFingerprint);
  const method = (init?.method ?? 'GET').toUpperCase();
  const bodyBuffer = requestInitBodyToBuffer(init?.body);
  const headers = requestInitHeadersToRecord(init?.headers);
  const result = await pinnedHttpsRequest(
    input,
    {
      method,
      ...(headers !== undefined ? { headers } : {}),
      ...(bodyBuffer !== undefined ? { body: bodyBuffer } : {}),
    },
    resolved.pem,
    resolved.fingerprint,
  );
  const responseHeaders = new Headers();
  for (const [key, value] of Object.entries(result.headers)) {
    if (value === undefined) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const entry of value) {
        responseHeaders.append(key, entry);
      }
    } else {
      responseHeaders.set(key, value);
    }
  }
  const hasBody =
    result.body !== '' && result.status !== 204 && result.status !== 205 && result.status !== 304;
  return new Response(hasBody ? result.body : null, {
    status: result.statusCode,
    headers: responseHeaders,
  });
}

/**
 * A `fetch`-compatible function pinned to an exact certificate (PEM or
 * base64url DER). If `expectedFingerprint` is also supplied, the
 * certificate's SHA-256 fingerprint must match it eagerly, before any
 * socket is opened.
 */
export function createPinnedFetch(
  certPemOrDerBase64Url: PinnedTlsCertificateInput,
  expectedFingerprint?: string,
): FetchFn {
  const resolved = resolvePinnedCertArgs(certPemOrDerBase64Url, expectedFingerprint);
  return (input, init) => pinnedFetch(input, init, resolved.pem, resolved.fingerprint);
}

class HttpError extends Error {
  readonly status: number;
  readonly payload: Record<string, unknown>;

  constructor(status: number, payload: Record<string, unknown>) {
    super(typeof payload.message === 'string' ? payload.message : `HTTP ${status}`);
    this.name = 'HttpError';
    this.status = status;
    this.payload = payload;
  }
}

export class LanTeamError extends Error {
  readonly status: number;
  readonly body: unknown;
  readonly code: string | undefined;

  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = 'LanTeamError';
    this.status = status;
    this.body = body;
    this.code =
      typeof body === 'object' && body !== null && !Array.isArray(body)
        ? typeof (body as Record<string, unknown>).error === 'string'
          ? ((body as Record<string, unknown>).error as string)
          : undefined
        : undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function bodyRecord(value: unknown): Record<string, unknown> {
  if (isRecord(value)) {
    return value;
  }
  if (value === null || value === undefined) {
    return {};
  }
  throw new HttpError(400, {
    error: 'VALIDATION_ERROR',
    message: 'Request body must be a JSON object',
  });
}

function stringField(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim();
    }
  }
  return undefined;
}

function numberField(record: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === 'string' && value.trim() !== '') {
      const parsed = Number(value.trim());
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  return undefined;
}

function cloneJson<T>(value: T): T {
  if (value === undefined) {
    return value;
  }
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    // Fail closed: never hand back the original (possibly circular or
    // otherwise non-serializable) value to be stored in durable state.
    throw new Error('Value is not JSON-serializable');
  }
  if (serialized === undefined) {
    throw new Error('Value is not JSON-serializable');
  }
  return JSON.parse(serialized) as T;
}

const MAX_JSON_DEPTH = 32;

function exceedsJsonDepth(value: unknown, limit: number): boolean {
  // Iterative walk so adversarial nesting cannot overflow the call stack.
  const stack: Array<{ entry: unknown; depth: number }> = [
    { entry: value, depth: typeof value === 'object' && value !== null ? 1 : 0 },
  ];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) {
      break;
    }
    if (current.depth > limit) {
      return true;
    }
    if (typeof current.entry !== 'object' || current.entry === null) {
      continue;
    }
    const children: unknown[] = Array.isArray(current.entry)
      ? current.entry
      : Object.values(current.entry);
    for (const child of children) {
      if (typeof child === 'object' && child !== null) {
        stack.push({ entry: child, depth: current.depth + 1 });
      }
    }
  }
  return false;
}

function normalizeRepoFile(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const unified = value.trim().replace(/\\/g, '/');
  if (unified === '' || unified.startsWith('/')) {
    return null;
  }
  const segments = unified.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (segments.length === 0 || segments.some((segment) => segment === '..')) {
    return null;
  }
  return segments.join('/');
}

function normalizeFilesStrict(value: unknown, field: string): string[] {
  const raw: unknown[] = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const normalized = normalizeRepoFile(entry);
    if (normalized === null) {
      throw new HttpError(400, {
        error: 'VALIDATION_ERROR',
        message: `Invalid ${field}: expected repo-relative file paths`,
      });
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
}

function normalizeFilesTolerant(value: unknown): string[] {
  const raw: unknown[] = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  const result: string[] = [];
  for (const entry of raw) {
    const normalized = normalizeRepoFile(entry);
    if (normalized !== null && !result.includes(normalized)) {
      result.push(normalized);
    }
  }
  return result;
}

function filesOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function slugifyProjectId(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/\.\./g, '.')
    .slice(0, 64)
    .replace(/^-+|-+$/g, '');
  return slug;
}

function projectIdFromInput(raw: string | undefined): string | null {
  if (raw === undefined) {
    return null;
  }
  if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(raw) && !raw.includes('..')) {
    return raw;
  }
  const slug = slugifyProjectId(raw);
  return slug === '' ? null : slug;
}

function clampPairingTtlSeconds(body: Record<string, unknown>): number {
  let seconds = numberField(body, [
    'ttlSeconds',
    'expiresInSeconds',
    'ttlSec',
    'pairingTtlSeconds',
    'ttl',
    'expiresIn',
  ]);
  if (seconds === undefined) {
    const ttlMs = numberField(body, ['ttlMs', 'expiresInMs', 'pairingTtlMs']);
    if (ttlMs !== undefined) {
      seconds = ttlMs / 1000;
    }
  }
  if (seconds === undefined || !Number.isFinite(seconds)) {
    seconds = DEFAULT_PAIRING_TTL_SECONDS;
  }
  return Math.min(MAX_PAIRING_TTL_SECONDS, Math.max(MIN_PAIRING_TTL_SECONDS, Math.round(seconds)));
}

const UPDATE_KIND_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const RESERVED_UPDATE_KIND_PREFIXES = ['intent_', 'claim_', 'task_', 'project_', 'node_'] as const;
const SAFE_PLATFORM_ARCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

function assertSafePlatformArchToken(value: string | undefined, field: string): void {
  if (value !== undefined && !SAFE_PLATFORM_ARCH_PATTERN.test(value)) {
    throw new HttpError(400, {
      error: 'VALIDATION_ERROR',
      message: `${field} must be a short token (letters, digits, '.', '_' or '-' up to 32 characters)`,
    });
  }
}

function rawStringFieldValues(record: Record<string, unknown>, keys: readonly string[]): string[] {
  const values: string[] = [];
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string') {
      values.push(value);
    }
  }
  return values;
}

function assertValidClientUpdateKind(candidate: string): void {
  if (!UPDATE_KIND_PATTERN.test(candidate)) {
    throw new HttpError(400, {
      error: 'BAD_REQUEST',
      message: 'kind is invalid',
    });
  }
  const normalized = candidate.replace(/-/g, '_');
  if (RESERVED_UPDATE_KIND_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
    throw new HttpError(400, {
      error: 'BAD_REQUEST',
      message: 'kind uses a reserved prefix',
    });
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

function randomHex(byteCount: number): string {
  return randomBytes(byteCount).toString('hex');
}

function timeToMs(value: LanTimeSource | undefined): number {
  try {
    const resolved = typeof value === 'function' ? value() : value;
    if (resolved instanceof Date) {
      const ms = resolved.getTime();
      return Number.isNaN(ms) ? Date.now() : ms;
    }
    if (typeof resolved === 'number' && Number.isFinite(resolved)) {
      return resolved;
    }
    if (typeof resolved === 'string' && resolved.trim() !== '') {
      const ms = Date.parse(resolved);
      return Number.isNaN(ms) ? Date.now() : ms;
    }
  } catch {
    // Fall through to wall-clock time.
  }
  return Date.now();
}

function extractAgentList(input: unknown): DiscoveredAgent[] {
  if (Array.isArray(input)) {
    return input
      .filter((entry) => isRecord(entry))
      .map((entry) => cloneJson(entry) as unknown as DiscoveredAgent);
  }
  if (isRecord(input)) {
    if (Array.isArray(input.agents)) {
      return extractAgentList(input.agents);
    }
    if (typeof input.id === 'string') {
      return [cloneJson(input) as unknown as DiscoveredAgent];
    }
  }
  return [];
}

function capacityNumberField(
  record: Record<string, unknown>,
  key: string,
  fallback: number,
): number {
  const value = record[key];
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new HttpError(400, {
      error: 'BAD_REQUEST',
      message: `capacity.${key} must be a finite number`,
    });
  }
  return value;
}

function capacityStringField(
  record: Record<string, unknown>,
  key: string,
  fallback: string,
): string {
  const value = record[key];
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'string') {
    throw new HttpError(400, {
      error: 'BAD_REQUEST',
      message: `capacity.${key} must be a string`,
    });
  }
  return value;
}

function sanitizeCapacitySnapshot(input: unknown, fallbackTime: string): MachineCapacitySnapshot {
  if (!isRecord(input)) {
    throw new HttpError(400, {
      error: 'BAD_REQUEST',
      message: 'capacity must be a plain object',
    });
  }
  try {
    assertNoSecretsInReport(input);
  } catch {
    throw new HttpError(400, {
      error: 'SECRET_DETECTED',
      message: 'Capacity snapshot contains a forbidden secret pattern',
    });
  }
  const quiesced = input.quiesced;
  if (quiesced !== undefined && typeof quiesced !== 'boolean') {
    throw new HttpError(400, {
      error: 'BAD_REQUEST',
      message: 'capacity.quiesced must be a boolean',
    });
  }
  let pools: MachineCapacitySnapshot['pools'] = [];
  if (input.pools !== undefined) {
    if (!Array.isArray(input.pools)) {
      throw new HttpError(400, {
        error: 'BAD_REQUEST',
        message: 'capacity.pools must be an array',
      });
    }
    pools = input.pools.map((entry, index) => {
      if (!isRecord(entry)) {
        throw new HttpError(400, {
          error: 'BAD_REQUEST',
          message: `capacity.pools[${index}] must be a plain object`,
        });
      }
      return {
        pool: capacityStringField(entry, 'pool', ''),
        size: capacityNumberField(entry, 'size', 0),
        active: capacityNumberField(entry, 'active', 0),
        waiting: capacityNumberField(entry, 'waiting', 0),
      };
    });
  }
  const snapshot: MachineCapacitySnapshot = {
    updatedAt: capacityStringField(input, 'updatedAt', fallbackTime),
    hostname: capacityStringField(input, 'hostname', ''),
    cpuCount: capacityNumberField(input, 'cpuCount', 0),
    loadAvg1m: capacityNumberField(input, 'loadAvg1m', 0),
    freeMemMb: capacityNumberField(input, 'freeMemMb', 0),
    totalMemMb: capacityNumberField(input, 'totalMemMb', 0),
    quiesced: quiesced ?? false,
    activeSlots: capacityNumberField(input, 'activeSlots', 0),
    waitingJobs: capacityNumberField(input, 'waitingJobs', 0),
    pools,
  };
  if (input.diskFreeGb !== undefined) {
    snapshot.diskFreeGb = capacityNumberField(input, 'diskFreeGb', 0);
  }
  return snapshot;
}

interface PairingRecord {
  pairingId: string;
  codeHash: string;
  role: 'agent-worker';
  createdAt: string;
  expiresAt: string;
  expiresAtMs: number;
  usedAt: string | null;
}

interface InternalNode {
  nodeId: string;
  nodeName: string;
  hostname: string;
  platform: string;
  arch: string;
  agents: DiscoveredAgent[];
  role: LanRole;
  tokenHash: string;
  createdAt: string;
  lastSeenAt: string;
  revoked: boolean;
  capacity?: MachineCapacitySnapshot;
}

interface InternalProject {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  intent: LanIntentRecord | null;
  proposals: LanIntentProposal[];
  claims: LanClaimRecord[];
  tasks: LanTaskRecord[];
  events: LanEvent[];
  seq: number;
}

interface PersistedState {
  version: 1;
  ownerTokenHash: string | null;
  projects: InternalProject[];
  pairings: PairingRecord[];
  nodes: InternalNode[];
}

interface Principal {
  role: LanRole;
  nodeId: string;
}

interface RequestContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  segments: string[];
  method: string;
}

export class LanTeamServer {
  readonly server: Server;
  readonly dataDir: string;
  readonly host: string;
  readonly ownerTokenPath: string;
  readonly protocol: 'https' | 'http';
  readonly tlsFingerprint: string | null;
  readonly tlsCertPem: string | null;
  readonly tlsCertPath: string | null;
  readonly tlsKeyPath: string | null;
  private readonly requestedPort: number;
  private boundHost: string;
  private boundPort: number;
  private readonly maxBodyBytes: number;
  private readonly timeSource: LanTimeSource | undefined;
  private readonly allowLanEnabled: boolean;
  private state: PersistedState;
  private readonly pairExchangeAttempts = new Map<string, number[]>();

  constructor(options: LanTeamServerOptions = {}) {
    this.host = options.host ?? '127.0.0.1';
    this.requestedPort = options.port ?? 0;
    this.boundHost = this.host;
    this.boundPort = this.requestedPort;
    this.maxBodyBytes =
      typeof options.maxBodyBytes === 'number' &&
      Number.isInteger(options.maxBodyBytes) &&
      options.maxBodyBytes > 0
        ? options.maxBodyBytes
        : DEFAULT_BODY_LIMIT_BYTES;
    this.timeSource = options.now;
    this.allowLanEnabled =
      options.allowLan === true || options.allowNetwork === true || options.lan === true;
    this.assertBindAllowed(this.host);

    const requestedDataDir =
      options.dataDir ?? options.dataDirectory ?? options.dir ?? options.storageDir;
    this.dataDir =
      requestedDataDir !== undefined && requestedDataDir.trim() !== ''
        ? path.resolve(requestedDataDir)
        : mkdtempSync(path.join(tmpdir(), 'intentmeans-lan-team-'));
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    this.ownerTokenPath = path.join(this.dataDir, 'owner-token.txt');
    // Tighten any pre-existing state files/directory created by an older,
    // looser build before they are read or appended to.
    this.chmodQuiet(this.dataDir, 0o700);
    if (existsSync(this.statePath())) {
      this.chmodQuiet(this.statePath(), 0o600);
    }
    if (existsSync(this.eventsPath())) {
      this.chmodQuiet(this.eventsPath(), 0o600);
    }
    if (existsSync(this.ownerTokenPath)) {
      this.chmodQuiet(this.ownerTokenPath, 0o600);
    }

    // Resolve TLS material before creating the HTTP(S) server. With
    // `tls: true` the per-host certificate in dataDir is loaded/generated
    // (and any existing lan-tls.key/lan-tls.crt tightened to 0o600).
    let tlsMaterial: { cert: string; key: string } | null = null;
    let resolvedCertPath: string | null = null;
    let resolvedKeyPath: string | null = null;
    if (options.tls === true) {
      const generated = ensureLanTlsCertificate(this.dataDir);
      tlsMaterial = { cert: generated.cert, key: generated.key };
      resolvedCertPath = generated.certPath;
      resolvedKeyPath = generated.keyPath;
    } else if (
      options.tls !== undefined &&
      options.tls !== false &&
      typeof options.tls === 'object'
    ) {
      const resolvePem = (value: string): { pem: string; filePath: string | null } => {
        if (value.includes('-----BEGIN')) {
          return { pem: value, filePath: null };
        }
        const filePath = path.resolve(value);
        return { pem: readFileSync(filePath, 'utf8'), filePath };
      };
      const certResolved = resolvePem(options.tls.cert);
      const keyResolved = resolvePem(options.tls.key);
      if (certResolved.filePath !== null) {
        this.chmodQuiet(certResolved.filePath, 0o600);
        resolvedCertPath = certResolved.filePath;
      }
      if (keyResolved.filePath !== null) {
        this.chmodQuiet(keyResolved.filePath, 0o600);
        resolvedKeyPath = keyResolved.filePath;
      }
      tlsMaterial = { cert: certResolved.pem, key: keyResolved.pem };
    }
    this.protocol = tlsMaterial !== null ? 'https' : 'http';
    this.tlsFingerprint =
      tlsMaterial !== null ? computeCertFingerprintSha256(tlsMaterial.cert) : null;
    this.tlsCertPem = tlsMaterial !== null ? tlsMaterial.cert : null;
    this.tlsCertPath = resolvedCertPath;
    this.tlsKeyPath = resolvedKeyPath;

    const loaded = this.loadState();
    this.state = loaded.state;

    const ownerChanged = this.ensureOwnerToken(options);
    if (ownerChanged || loaded.missing) {
      this.persistState();
    }

    const seeded = this.seedProjects(options);
    if (seeded) {
      this.persistState();
    }

    const requestHandler = (req: IncomingMessage, res: ServerResponse): void => {
      void this.handle(req, res).catch(() => {
        if (!res.headersSent) {
          sendJson(res, 500, {
            error: 'INTERNAL_ERROR',
            message: 'Internal server error',
          });
        } else if (!res.writableEnded) {
          res.end();
        }
      });
    };
    this.server =
      tlsMaterial !== null
        ? (createHttpsServer(
            { cert: tlsMaterial.cert, key: tlsMaterial.key, minVersion: 'TLSv1.2' },
            requestHandler,
          ) as unknown as Server)
        : createServer(requestHandler);
  }

  get port(): number {
    const address = this.server.address();
    if (address !== null && typeof address === 'object') {
      return address.port;
    }
    return this.boundPort;
  }

  get url(): string {
    const hostForUrl =
      this.boundHost === '0.0.0.0' || this.boundHost === '::' ? '127.0.0.1' : this.boundHost;
    const rendered = hostForUrl.includes(':') ? `[${hostForUrl}]` : hostForUrl;
    return `${this.protocol}://${rendered}:${this.port}`;
  }

  address(): { host: string; port: number; url: string } {
    return { host: this.boundHost, port: this.port, url: this.url };
  }

  listen(...args: unknown[]): Promise<{ host: string; port: number; url: string }> {
    let port = this.requestedPort;
    let host = this.host;
    let callback: (() => void) | undefined;
    for (const arg of args) {
      if (typeof arg === 'number') {
        port = arg;
      } else if (typeof arg === 'string') {
        host = arg;
      } else if (typeof arg === 'function') {
        callback = arg as () => void;
      }
    }
    // Enforce the bind guard here as well as in the constructor so a
    // listen(port, host) override cannot bypass it.
    try {
      this.assertBindAllowed(host);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    if (this.server.listening) {
      callback?.();
      return Promise.resolve(this.address());
    }
    this.boundHost = host;
    this.boundPort = port;
    return new Promise((resolve, reject) => {
      const onError = (error: Error) => {
        this.server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        this.server.off('error', onError);
        callback?.();
        resolve(this.address());
      };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(port, host);
    });
  }

  start(): Promise<{ host: string; port: number; url: string }> {
    return this.listen();
  }

  close(): Promise<void> {
    if (!this.server.listening) {
      return Promise.resolve();
    }
    try {
      this.server.closeAllConnections();
    } catch {
      // Older runtimes may not expose closeAllConnections.
    }
    return new Promise((resolve, reject) => {
      this.server.close((error?: Error) => {
        if (error !== undefined) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
  }

  private nowMs(): number {
    return timeToMs(this.timeSource);
  }

  private nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  private assertBindAllowed(host: string): void {
    if (isLoopbackHost(host)) {
      return;
    }
    if (!isPrivateLanHost(host)) {
      throw new Error(
        `Refusing to bind LAN team server to non-private host "${host}". ` +
          'Only loopback or RFC1918/link-local/ULA private addresses may be bound.',
      );
    }
    if (!this.allowLanEnabled) {
      throw new Error(
        `Refusing to bind LAN team server to non-loopback host "${host}" without allowLan: true.`,
      );
    }
  }

  private chmodQuiet(target: string, mode: number): void {
    try {
      chmodSync(target, mode);
    } catch {
      // Best-effort hardening for filesystems without POSIX modes.
    }
  }

  private statePath(): string {
    return path.join(this.dataDir, 'lan-state.json');
  }

  private eventsPath(): string {
    return path.join(this.dataDir, 'lan-events.ndjson');
  }

  private loadState(): { state: PersistedState; missing: boolean } {
    const empty: PersistedState = {
      version: 1,
      ownerTokenHash: null,
      projects: [],
      pairings: [],
      nodes: [],
    };
    const target = this.statePath();
    if (!existsSync(target)) {
      return { state: empty, missing: true };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(target, 'utf8')) as unknown;
    } catch (error) {
      throw new Error(
        `Failed to load durable LAN state at ${target}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!isRecord(parsed)) {
      throw new Error(`Failed to load durable LAN state at ${target}: expected a JSON object`);
    }
    const projects = Array.isArray(parsed.projects)
      ? (parsed.projects.filter((entry) => isRecord(entry)) as unknown as InternalProject[])
      : [];
    for (const project of projects) {
      project.intent = isRecord(project.intent) ? (project.intent as LanIntentRecord) : null;
      project.proposals = Array.isArray(project.proposals) ? project.proposals : [];
      project.claims = Array.isArray(project.claims) ? project.claims : [];
      project.tasks = Array.isArray(project.tasks) ? project.tasks : [];
      project.events = Array.isArray(project.events) ? project.events : [];
      project.seq =
        typeof project.seq === 'number' && Number.isInteger(project.seq)
          ? project.seq
          : project.events.reduce((max, event) => Math.max(max, event.seq ?? 0), 0);
    }
    return {
      missing: false,
      state: {
        version: 1,
        ownerTokenHash: typeof parsed.ownerTokenHash === 'string' ? parsed.ownerTokenHash : null,
        projects,
        pairings: Array.isArray(parsed.pairings)
          ? (parsed.pairings.filter((entry) => isRecord(entry)) as unknown as PairingRecord[])
          : [],
        nodes: Array.isArray(parsed.nodes)
          ? (parsed.nodes.filter((entry) => isRecord(entry)) as unknown as InternalNode[])
          : [],
      },
    };
  }

  private ensureOwnerToken(options: LanTeamServerOptions): boolean {
    let changed = false;
    const explicitOwnerToken =
      typeof options.ownerToken === 'string' && options.ownerToken.trim() !== ''
        ? options.ownerToken
        : typeof options.token === 'string' && options.token.trim() !== ''
          ? options.token
          : undefined;
    if (explicitOwnerToken !== undefined) {
      const token = explicitOwnerToken.trim();
      this.state.ownerTokenHash = hashToken(token);
      changed = true;
      if (!existsSync(this.ownerTokenPath)) {
        this.writeOwnerTokenFile(token);
      }
      return changed;
    }
    if (typeof options.ownerTokenHash === 'string' && options.ownerTokenHash.trim() !== '') {
      this.state.ownerTokenHash = options.ownerTokenHash.trim().toLowerCase();
      return true;
    }
    if (existsSync(this.ownerTokenPath)) {
      try {
        const existing = readFileSync(this.ownerTokenPath, 'utf8').trim();
        if (existing !== '') {
          this.chmodQuiet(this.ownerTokenPath, 0o600);
          this.state.ownerTokenHash = hashToken(existing);
          return true;
        }
      } catch {
        // Regenerate below when the existing file cannot be read.
      }
    }
    // First boot: mint the owner token, persist only its hash in state and
    // the token itself solely in the 0o600 owner-token.txt file. It is
    // never logged to stdout or stderr.
    const token = `im_lan_${randomHex(32)}`;
    this.writeOwnerTokenFile(token);
    this.state.ownerTokenHash = hashToken(token);
    return true;
  }

  private writeOwnerTokenFile(token: string): void {
    writeFileSync(this.ownerTokenPath, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(this.ownerTokenPath, 0o600);
    } catch {
      // Mode was already requested at creation time.
    }
  }

  private seedProjects(options: LanTeamServerOptions): boolean {
    const seeds =
      options.seedProjects ??
      options.projects ??
      options.defaultProjects ??
      (options.seedDefaultProjects === true ? [...DEFAULT_SEED_PROJECTS] : undefined);
    if (seeds === undefined || seeds.length === 0) {
      return false;
    }
    let changed = false;
    for (const seed of seeds) {
      const rawId = typeof seed === 'string' ? seed : (seed.id ?? seed.projectId ?? seed.name);
      const id = projectIdFromInput(rawId);
      if (id === null) {
        continue;
      }
      if (this.findProject(id) !== undefined) {
        continue;
      }
      const name =
        typeof seed === 'object' && typeof seed.name === 'string' && seed.name.trim() !== ''
          ? seed.name.trim()
          : id;
      this.state.projects.push(this.newProject(id, name));
      changed = true;
    }
    return changed;
  }

  private newProject(id: string, name: string): InternalProject {
    return {
      id,
      name,
      createdAt: this.nowIso(),
      updatedAt: this.nowIso(),
      intent: null,
      proposals: [],
      claims: [],
      tasks: [],
      events: [],
      seq: 0,
    };
  }

  private findProject(projectId: string): InternalProject | undefined {
    return this.state.projects.find((project) => project.id === projectId);
  }

  private requireProject(projectId: string): InternalProject {
    const project = this.findProject(projectId);
    if (project === undefined) {
      throw new HttpError(404, {
        error: 'PROJECT_NOT_FOUND',
        message: `Project "${projectId}" was not found`,
      });
    }
    return project;
  }

  private persistState(): void {
    // Serialize first, before touching the filesystem or mutating anything
    // on disk: a non-serializable (poisoned) state fails here without
    // leaving a partial temp file behind. Mutations run inside the
    // synchronous commitMutation() block, which rolls back to its own
    // snapshot if this write fails, so a failed persist never leaves
    // corrupted in-memory state behind.
    const serialized = `${JSON.stringify(this.state, null, 2)}\n`;
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const target = this.statePath();
    const tmpPath = `${target}.tmp-${process.pid}-${randomHex(8)}`;
    try {
      writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
      const fd = openSync(tmpPath, 'r+');
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmpPath, target);
      this.chmodQuiet(target, 0o600);
      try {
        const dirFd = openSync(this.dataDir, 'r');
        try {
          fsyncSync(dirFd);
        } finally {
          closeSync(dirFd);
        }
      } catch {
        // Directory fsync is best-effort on some filesystems.
      }
    } catch (error) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Best-effort temp cleanup.
      }
      throw error;
    }
  }

  private commitMutation<T>(mutation: () => T): T {
    // Synchronous-only commit: snapshot, mutate, and persist with no
    // `await` in between, so no other request can interleave. A failure
    // rolls back only this block's snapshot — never a stale request-wide
    // snapshot over commits made by concurrent requests while this
    // request's body was still in flight.
    let snapshot: string | undefined;
    try {
      snapshot = JSON.stringify(this.state);
    } catch {
      snapshot = undefined;
    }
    try {
      const result = mutation();
      this.persistState();
      return result;
    } catch (error) {
      if (snapshot !== undefined) {
        try {
          this.state = JSON.parse(snapshot) as PersistedState;
        } catch {
          // The snapshot was serialized from live state, so this cannot
          // fail in practice; keep the original error as the response.
        }
      }
      throw error;
    }
  }

  private appendNdjson(record: unknown): void {
    const eventsPath = this.eventsPath();
    const fd = openSync(eventsPath, 'a', 0o600);
    try {
      writeSync(fd, `${JSON.stringify(record)}\n`, null, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    this.chmodQuiet(eventsPath, 0o600);
  }

  private appendProjectEvent(
    project: InternalProject,
    type: string,
    payload: Record<string, unknown>,
    actor: Principal | undefined,
  ): LanEvent {
    project.seq += 1;
    const event: LanEvent = {
      id: `evt_${randomHex(12)}`,
      seq: project.seq,
      projectId: project.id,
      type,
      createdAt: this.nowIso(),
    };
    const summary = stringField(payload, ['summary', 'message', 'text']);
    if (summary !== undefined) {
      event.summary = summary;
    }
    const kind = stringField(payload, ['kind', 'type']);
    if (kind !== undefined) {
      event.kind = kind;
    }
    const paths = normalizeFilesTolerant(payload.paths ?? payload.files);
    if (paths.length > 0) {
      event.paths = paths;
    }
    if (Array.isArray(payload.symbols)) {
      event.symbols = payload.symbols.filter((entry): entry is string => typeof entry === 'string');
    }
    event.payload = cloneJson(payload);
    if (actor !== undefined) {
      event.nodeId = actor.nodeId;
      event.role = actor.role;
    }
    project.events.push(event);
    project.updatedAt = event.createdAt;
    try {
      this.appendNdjson(event);
    } catch {
      // The authoritative state file still persists the event; the NDJSON
      // log is an append-only audit mirror.
    }
    return event;
  }

  private publicProject(project: InternalProject): LanProject {
    return {
      id: project.id,
      projectId: project.id,
      name: project.name,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
      seq: project.seq,
      latestSeq: project.seq,
    };
  }

  private publicNode(node: InternalNode): TeamNode {
    return {
      nodeId: node.nodeId,
      id: node.nodeId,
      nodeName: node.nodeName,
      name: node.nodeName,
      hostname: node.hostname,
      platform: node.platform,
      arch: node.arch,
      agents: cloneJson(node.agents),
      role: node.role,
      createdAt: node.createdAt,
      lastSeenAt: node.lastSeenAt,
      revoked: node.revoked === true,
      ...(node.capacity !== undefined ? { capacity: cloneJson(node.capacity) } : {}),
    };
  }

  private latestSeqByProject(): Record<string, number> {
    const result: Record<string, number> = {};
    for (const project of this.state.projects) {
      result[project.id] = project.seq;
    }
    return result;
  }

  private authenticate(req: IncomingMessage): Principal | null {
    const header = req.headers.authorization;
    if (typeof header !== 'string') {
      return null;
    }
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (match === null || match[1] === undefined || match[1].trim() === '') {
      return null;
    }
    const presentedHash = hashToken(match[1].trim());
    const ownerHash = this.state.ownerTokenHash;
    if (ownerHash !== null && ownerHash !== '' && safeEqual(presentedHash, ownerHash)) {
      return { role: 'owner', nodeId: 'owner' };
    }
    for (const node of this.state.nodes) {
      if (node.revoked === true) {
        continue;
      }
      if (node.tokenHash !== '' && safeEqual(presentedHash, node.tokenHash)) {
        return { role: node.role, nodeId: node.nodeId };
      }
    }
    return null;
  }

  private requireAuth(ctx: RequestContext): Principal {
    const principal = this.authenticate(ctx.req);
    if (principal === null) {
      throw new HttpError(401, {
        error: 'UNAUTHORIZED',
        message: 'A valid bearer token is required',
      });
    }
    return principal;
  }

  private requireOwner(ctx: RequestContext, message: string): Principal {
    const principal = this.requireAuth(ctx);
    if (principal.role !== 'owner') {
      throw new HttpError(403, { error: 'FORBIDDEN_ROLE', message });
    }
    return principal;
  }

  private async readBody(ctx: RequestContext): Promise<unknown> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of ctx.req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      total += buffer.length;
      if (total > this.maxBodyBytes) {
        throw new HttpError(413, {
          error: 'PAYLOAD_TOO_LARGE',
          message: `Request body exceeds the ${this.maxBodyBytes} byte limit`,
        });
      }
      chunks.push(buffer);
    }
    const text = Buffer.concat(chunks).toString('utf8').trim();
    if (text === '') {
      return {};
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw new HttpError(400, {
        error: 'INVALID_JSON',
        message: 'Request body must be valid JSON',
      });
    }
    if (exceedsJsonDepth(parsed, MAX_JSON_DEPTH)) {
      throw new HttpError(400, {
        error: 'BAD_REQUEST',
        message: 'JSON nesting depth exceeds limit',
      });
    }
    return parsed;
  }

  private queryVersion(ctx: RequestContext, body: Record<string, unknown>): number | undefined {
    const fromBody = numberField(body, ['expectedVersion', 'version']);
    if (fromBody !== undefined) {
      return fromBody;
    }
    const raw = ctx.url.searchParams.get('expectedVersion');
    if (raw === null) {
      return undefined;
    }
    const parsed = Number(raw);
    if (!Number.isInteger(parsed)) {
      throw new HttpError(400, {
        error: 'VALIDATION_ERROR',
        message: 'expectedVersion query parameter must be an integer',
      });
    }
    return parsed;
  }

  private expectVersion(
    ctx: RequestContext,
    body: Record<string, unknown>,
    currentVersion: number,
    current: unknown,
  ): number {
    const expected = this.queryVersion(ctx, body);
    if (expected === undefined) {
      throw new HttpError(400, {
        error: 'EXPECTED_VERSION_REQUIRED',
        message: 'expectedVersion is required for optimistic concurrency control',
        currentVersion,
        current,
      });
    }
    if (expected !== currentVersion) {
      throw new HttpError(409, {
        error: 'VERSION_CONFLICT',
        message: `Stale expectedVersion ${expected}; current version is ${currentVersion}`,
        currentVersion,
        current,
      });
    }
    return expected;
  }

  private isClaimActive(claim: LanClaimRecord): boolean {
    if (claim.status !== 'active') {
      return false;
    }
    const expires = Date.parse(claim.expiresAt);
    return Number.isNaN(expires) || expires > this.nowMs();
  }

  private claimConflicts(
    project: InternalProject,
    requestedFiles: string[],
    agentId: string,
    principalNodeId: string,
    excludeClaimId?: string,
  ): LanClaimConflict[] {
    const conflicts: LanClaimConflict[] = [];
    for (const claim of project.claims) {
      if (claim.id === excludeClaimId || !this.isClaimActive(claim)) {
        continue;
      }
      const sameHolder = claim.nodeId === principalNodeId && claim.agentId === agentId;
      if (sameHolder) {
        continue;
      }
      for (const file of requestedFiles) {
        for (const otherFile of claim.files) {
          if (filesOverlap(file, otherFile)) {
            conflicts.push({
              claimId: claim.id,
              id: claim.id,
              nodeId: claim.nodeId,
              agentId: claim.agentId,
              worktree: claim.worktree,
              branch: claim.branch,
              files: [...claim.files],
              file,
              otherFile,
              claimedFile: otherFile,
            });
          }
        }
      }
    }
    return conflicts;
  }

  private enforceClaimOwnership(claim: LanClaimRecord, principal: Principal): void {
    if (principal.role !== 'owner' && principal.nodeId !== claim.nodeId) {
      throw new HttpError(403, {
        error: 'FORBIDDEN',
        message: 'This claim belongs to another node',
      });
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      sendJson(res, 400, { error: 'BAD_REQUEST', message: 'Invalid request URL' });
      return;
    }
    const segments = url.pathname
      .split('/')
      .filter((segment) => segment !== '')
      .map((segment) => {
        try {
          return decodeURIComponent(segment);
        } catch {
          return segment;
        }
      });
    const ctx: RequestContext = { req, res, url, segments, method };
    try {
      if (method === 'OPTIONS') {
        // No CORS wildcard headers are ever emitted.
        res.writeHead(204, { 'cache-control': 'no-store' });
        res.end();
        return;
      }
      // No request-wide snapshot here: handlers read and validate the
      // body first, re-verify auth, and only then mutate inside the
      // synchronous commitMutation() block (which snapshots and rolls
      // back only its own block). A request whose body is still in
      // flight therefore can never roll back commits made meanwhile.
      await this.route(ctx);
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(res, error.status, error.payload);
        return;
      }
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: 'INTERNAL_ERROR',
          message: 'Internal server error',
        });
      }
    }
  }

  private async route(ctx: RequestContext): Promise<void> {
    const { segments, method } = ctx;
    if (segments.length === 1 && segments[0] === 'health' && method === 'GET') {
      // Minimal unauthenticated probe: no project IDs, node counts, or
      // sequence numbers leak to anonymous callers.
      sendJson(ctx.res, 200, { ok: true, status: 'ok' });
      return;
    }
    if (segments[0] !== 'api' || segments[1] !== 'lan') {
      throw new HttpError(404, { error: 'NOT_FOUND', message: 'Route not found' });
    }
    const rest = segments.slice(2);

    if (rest.length === 1 && rest[0] === 'pair' && method === 'POST') {
      await this.handlePairCreate(ctx);
      return;
    }
    if (rest.length === 2 && rest[0] === 'pair' && rest[1] === 'exchange' && method === 'POST') {
      await this.handlePairExchange(ctx);
      return;
    }
    if (rest.length === 1 && rest[0] === 'projects') {
      if (method === 'POST') {
        await this.handleCreateProject(ctx);
        return;
      }
      if (method === 'GET') {
        this.requireAuth(ctx);
        sendJson(ctx.res, 200, { projects: this.state.projects.map((p) => this.publicProject(p)) });
        return;
      }
    }
    if (rest.length === 1 && rest[0] === 'nodes' && method === 'GET') {
      this.requireAuth(ctx);
      sendJson(ctx.res, 200, { nodes: this.state.nodes.map((n) => this.publicNode(n)) });
      return;
    }
    if (rest.length === 1 && rest[0] === 'heartbeat' && method === 'POST') {
      await this.handleHeartbeat(ctx, undefined);
      return;
    }
    if (rest.length === 2 && rest[0] === 'nodes') {
      const nodeId = rest[1] ?? '';
      if (method === 'GET') {
        this.requireAuth(ctx);
        const node = this.state.nodes.find((entry) => entry.nodeId === nodeId);
        if (node === undefined) {
          throw new HttpError(404, { error: 'NODE_NOT_FOUND', message: 'Node was not found' });
        }
        sendJson(ctx.res, 200, { node: this.publicNode(node) });
        return;
      }
      if (method === 'DELETE') {
        await this.handleRevokeNode(ctx, nodeId);
        return;
      }
    }
    if (
      rest.length === 3 &&
      rest[0] === 'nodes' &&
      (rest[2] === 'heartbeat' || rest[2] === 'revoke') &&
      method === 'POST'
    ) {
      const nodeId = rest[1] ?? '';
      if (rest[2] === 'heartbeat') {
        await this.handleHeartbeat(ctx, nodeId);
      } else {
        await this.handleRevokeNode(ctx, nodeId);
      }
      return;
    }
    if (rest.length >= 2 && rest[0] === 'projects') {
      const projectId = rest[1] ?? '';
      await this.routeProject(ctx, projectId, rest.slice(2));
      return;
    }
    throw new HttpError(404, { error: 'NOT_FOUND', message: 'Route not found' });
  }

  private async routeProject(
    ctx: RequestContext,
    projectId: string,
    tail: string[],
  ): Promise<void> {
    const { method } = ctx;
    if (tail.length === 0 && method === 'GET') {
      this.requireAuth(ctx);
      sendJson(ctx.res, 200, { project: this.publicProject(this.requireProject(projectId)) });
      return;
    }
    if (tail.length === 1 && (tail[0] === 'intent' || tail[0] === 'intents')) {
      if (method === 'GET') {
        this.requireAuth(ctx);
        const project = this.requireProject(projectId);
        sendJson(ctx.res, 200, { projectId, intent: project.intent });
        return;
      }
      if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
        await this.handleUpsertIntent(ctx, projectId);
        return;
      }
    }
    if (tail.length === 1 && tail[0] === 'intent-proposals') {
      if (method === 'POST') {
        await this.handleCreateProposal(ctx, projectId);
        return;
      }
      if (method === 'GET') {
        this.requireAuth(ctx);
        const project = this.requireProject(projectId);
        sendJson(ctx.res, 200, { proposals: project.proposals, projectId });
        return;
      }
    }
    if (tail.length === 1 && tail[0] === 'claims') {
      if (method === 'POST') {
        await this.handleCreateClaim(ctx, projectId);
        return;
      }
      if (method === 'GET') {
        this.requireAuth(ctx);
        const project = this.requireProject(projectId);
        sendJson(ctx.res, 200, {
          claims: project.claims.filter((claim) => this.isClaimActive(claim)),
          projectId,
        });
        return;
      }
    }
    if (tail.length === 2 && tail[0] === 'claims') {
      const claimId = tail[1] ?? '';
      if (method === 'PATCH' || method === 'PUT') {
        await this.handlePatchClaim(ctx, projectId, claimId);
        return;
      }
      if (method === 'DELETE') {
        await this.handleDeleteClaim(ctx, projectId, claimId);
        return;
      }
    }
    if (tail.length === 3 && tail[0] === 'claims' && tail[2] === 'release' && method === 'POST') {
      await this.handleDeleteClaim(ctx, projectId, tail[1] ?? '');
      return;
    }
    if (tail.length === 1 && tail[0] === 'tasks') {
      if (method === 'POST') {
        await this.handleCreateTask(ctx, projectId);
        return;
      }
      if (method === 'GET') {
        this.requireAuth(ctx);
        const project = this.requireProject(projectId);
        sendJson(ctx.res, 200, { tasks: project.tasks, projectId });
        return;
      }
    }
    if (tail.length === 2 && tail[0] === 'tasks') {
      const taskId = tail[1] ?? '';
      if (method === 'GET') {
        this.requireAuth(ctx);
        const project = this.requireProject(projectId);
        const task = project.tasks.find((entry) => entry.id === taskId);
        if (task === undefined) {
          throw new HttpError(404, { error: 'TASK_NOT_FOUND', message: 'Task was not found' });
        }
        sendJson(ctx.res, 200, { ...task, task });
        return;
      }
      if (method === 'PATCH' || method === 'PUT') {
        await this.handlePatchTask(ctx, projectId, taskId);
        return;
      }
    }
    if (tail.length === 1 && tail[0] === 'updates' && method === 'POST') {
      await this.handlePublishUpdate(ctx, projectId);
      return;
    }
    if (tail.length === 1 && (tail[0] === 'events' || tail[0] === 'updates') && method === 'GET') {
      this.requireAuth(ctx);
      const project = this.requireProject(projectId);
      const raw =
        ctx.url.searchParams.get('sinceSeq') ??
        ctx.url.searchParams.get('since') ??
        ctx.url.searchParams.get('cursor') ??
        '0';
      const sinceSeq = Number(raw);
      if (!Number.isInteger(sinceSeq) || sinceSeq < 0) {
        throw new HttpError(400, {
          error: 'VALIDATION_ERROR',
          message: 'sinceSeq must be a non-negative integer',
        });
      }
      const events = project.events.filter((event) => event.seq > sinceSeq);
      sendJson(ctx.res, 200, {
        projectId,
        events,
        updates: events,
        sinceSeq,
        latestSeq: project.seq,
      });
      return;
    }
    throw new HttpError(404, { error: 'NOT_FOUND', message: 'Route not found' });
  }

  private async handlePairCreate(ctx: RequestContext): Promise<void> {
    const body = bodyRecord(await this.readBody(ctx));
    const ttlSeconds = clampPairingTtlSeconds(body);
    const created = this.commitMutation(() => {
      this.requireOwner(ctx, 'Owner role required to create pairing codes');
      const pairingId = `pair_${randomHex(12)}`;
      const code = randomHex(12);
      const expiresAtMs = this.nowMs() + ttlSeconds * 1000;
      const record: PairingRecord = {
        pairingId,
        codeHash: hashToken(code),
        role: 'agent-worker',
        createdAt: this.nowIso(),
        expiresAt: new Date(expiresAtMs).toISOString(),
        expiresAtMs,
        usedAt: null,
      };
      this.state.pairings.push(record);
      return {
        pairingId,
        code,
        expiresAt: record.expiresAt,
        expiresAtMs,
        createdAt: record.createdAt,
      };
    });
    try {
      this.appendNdjson({
        type: 'pairing_created',
        pairingId: created.pairingId,
        expiresAt: created.expiresAt,
        at: created.createdAt,
      });
    } catch {
      // Audit log is best-effort relative to durable state.
    }
    sendJson(ctx.res, 201, {
      pairingId: created.pairingId,
      code: created.code,
      expiresAt: created.expiresAt,
      expiresAtMs: created.expiresAtMs,
      role: 'agent-worker',
    } satisfies LanPairCreateResult & { expiresAtMs: number });
  }

  private checkPairExchangeRateLimit(ctx: RequestContext): void {
    const ip = ctx.req.socket.remoteAddress ?? 'unknown';
    const now = Date.now();
    const recent = (this.pairExchangeAttempts.get(ip) ?? []).filter(
      (timestamp) => now - timestamp < PAIR_EXCHANGE_WINDOW_MS,
    );
    if (recent.length >= PAIR_EXCHANGE_RATE_LIMIT) {
      this.pairExchangeAttempts.set(ip, recent);
      throw new HttpError(429, {
        error: 'RATE_LIMITED',
        message: 'Too many pairing exchange attempts; retry after the rate-limit window',
      });
    }
    recent.push(now);
    this.pairExchangeAttempts.set(ip, recent);
  }

  private async handlePairExchange(ctx: RequestContext): Promise<void> {
    this.checkPairExchangeRateLimit(ctx);
    const body = bodyRecord(await this.readBody(ctx));
    const code = stringField(body, ['code', 'pairingCode']);
    if (code === undefined) {
      throw new HttpError(400, { error: 'VALIDATION_ERROR', message: 'Pairing code is required' });
    }
    const agentsInput =
      body.agents ?? body.report ?? body.discovery ?? body.agentReport ?? body.agentDiscovery ?? [];
    const platform =
      stringField(body, ['platform']) ??
      (isRecord(agentsInput) ? stringField(agentsInput, ['platform']) : undefined);
    const arch =
      stringField(body, ['arch']) ??
      (isRecord(agentsInput) ? stringField(agentsInput, ['arch']) : undefined);
    try {
      assertNoSecretsInReport(agentsInput);
      if (body.report !== undefined && body.agents !== undefined) {
        assertNoSecretsInReport(body.report);
      }
      // nodeName, hostname, platform, and arch are stored on the node, so
      // scan them explicitly even when the agents payload is clean.
      assertNoSecretsInReport({
        nodeName: stringField(body, ['nodeName', 'name']) ?? '',
        hostname:
          stringField(body, ['hostname']) ??
          (isRecord(agentsInput) ? stringField(agentsInput, ['hostname']) : undefined) ??
          '',
        platform: platform ?? '',
        arch: arch ?? '',
      });
    } catch {
      throw new HttpError(400, {
        error: 'SECRET_DETECTED',
        message: 'Pairing payload contains a forbidden secret pattern',
      });
    }
    assertSafePlatformArchToken(platform, 'platform');
    assertSafePlatformArchToken(arch, 'arch');
    const result = this.commitMutation(() => {
      const presentedHash = hashToken(code);
      const pairing = this.state.pairings.find((entry) => safeEqual(presentedHash, entry.codeHash));
      if (pairing === undefined) {
        throw new HttpError(401, {
          error: 'INVALID_PAIRING_CODE',
          message: 'Pairing code is invalid',
        });
      }
      if (pairing.usedAt !== null) {
        throw new HttpError(410, {
          error: 'PAIRING_CODE_USED',
          message: 'Pairing code has already been used',
        });
      }
      if (pairing.expiresAtMs <= this.nowMs()) {
        throw new HttpError(410, {
          error: 'PAIRING_CODE_EXPIRED',
          message: 'Pairing code has expired',
        });
      }
      // Consume the code in the same synchronous step as node creation so a
      // code can never be redeemed twice.
      pairing.usedAt = this.nowIso();
      const nodeId = `node_${randomHex(12)}`;
      const token = `im_lan_${randomHex(32)}`;
      const now = this.nowIso();
      const hostname =
        stringField(body, ['hostname']) ??
        (isRecord(agentsInput) ? stringField(agentsInput, ['hostname']) : undefined) ??
        '';
      const node: InternalNode = {
        nodeId,
        nodeName: stringField(body, ['nodeName', 'name']) ?? 'unknown-node',
        hostname,
        platform: platform ?? '',
        arch: arch ?? '',
        agents: extractAgentList(agentsInput),
        role: 'agent-worker',
        tokenHash: hashToken(token),
        createdAt: now,
        lastSeenAt: now,
        revoked: false,
      };
      this.state.nodes.push(node);
      const payload: LanPairExchangeResult = {
        nodeId,
        token,
        role: 'agent-worker',
        projects: this.state.projects.map((project) => this.publicProject(project)),
        credentials: { nodeId, token, role: 'agent-worker' },
        node: this.publicNode(node),
      };
      return { payload, nodeId, now };
    });
    try {
      this.appendNdjson({ type: 'node_joined', nodeId: result.nodeId, at: result.now });
    } catch {
      // Audit log is best-effort relative to durable state.
    }
    sendJson(ctx.res, 201, result.payload);
  }

  private async handleCreateProject(ctx: RequestContext): Promise<void> {
    const body = bodyRecord(await this.readBody(ctx));
    const result = this.commitMutation(() => {
      const principal = this.requireOwner(ctx, 'Owner role required to create projects');
      const rawId =
        stringField(body, ['id', 'projectId', 'slug']) ?? stringField(body, ['name', 'title']);
      const id = projectIdFromInput(rawId);
      if (id === null) {
        throw new HttpError(400, {
          error: 'VALIDATION_ERROR',
          message: 'Project id or name is required',
        });
      }
      if (this.findProject(id) !== undefined) {
        throw new HttpError(409, {
          error: 'PROJECT_EXISTS',
          message: `Project "${id}" already exists`,
          project: this.publicProject(this.requireProject(id)),
        });
      }
      const name = stringField(body, ['name', 'title']) ?? id;
      const project = this.newProject(id, name);
      this.state.projects.push(project);
      this.appendProjectEvent(project, 'project_created', { name }, principal);
      return {
        ...this.publicProject(project),
        project: this.publicProject(project),
      };
    });
    sendJson(ctx.res, 201, result);
  }

  private intentContent(body: Record<string, unknown>): string | null {
    const direct = stringField(body, ['content', 'summary', 'description', 'text', 'body']);
    if (direct !== undefined) {
      return direct;
    }
    if (isRecord(body.intent)) {
      return (
        stringField(body.intent, ['content', 'summary', 'description', 'text', 'body']) ?? null
      );
    }
    return null;
  }

  private async handleUpsertIntent(ctx: RequestContext, projectId: string): Promise<void> {
    const rawBody = bodyRecord(await this.readBody(ctx));
    const body: Record<string, unknown> = isRecord(rawBody.intent)
      ? { ...rawBody.intent, ...rawBody }
      : rawBody;
    if (isRecord(body.intent)) {
      delete body.intent;
    }
    const result = this.commitMutation(() => {
      const principal = this.requireOwner(ctx, 'Intent changes require human owner approval');
      const project = this.requireProject(projectId);
      const existing = project.intent;
      const currentVersion = existing?.version ?? 0;
      const expected = numberField(body, ['expectedVersion']);
      if (expected !== undefined && expected !== currentVersion) {
        throw new HttpError(409, {
          error: 'VERSION_CONFLICT',
          message: `Stale expectedVersion ${expected}; current version is ${currentVersion}`,
          currentVersion,
          current: existing,
        });
      }
      const now = this.nowIso();
      const status =
        stringField(body, ['status']) ??
        (body.action === 'approve' || body.approve === true ? 'approved' : 'active');
      const intent: LanIntentRecord = {
        ...(cloneJson(body) as Record<string, unknown>),
        id: stringField(body, ['id']) ?? existing?.id ?? `intent_${randomHex(12)}`,
        projectId,
        version: currentVersion + 1,
        title: stringField(body, ['title', 'name']) ?? existing?.title ?? null,
        content: this.intentContent(body) ?? existing?.content ?? null,
        status,
        updatedBy: principal.nodeId,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      delete intent.expectedVersion;
      project.intent = intent;
      this.appendProjectEvent(
        project,
        'intent_updated',
        { intentId: intent.id, version: intent.version, status: intent.status },
        principal,
      );
      return { status: existing === null ? 201 : 200, payload: { ...intent, intent, projectId } };
    });
    sendJson(ctx.res, result.status, result.payload);
  }

  private async handleCreateProposal(ctx: RequestContext, projectId: string): Promise<void> {
    const rawBody = bodyRecord(await this.readBody(ctx));
    const body: Record<string, unknown> = isRecord(rawBody.intent)
      ? { ...rawBody.intent, ...rawBody }
      : rawBody;
    if (isRecord(body.intent)) {
      delete body.intent;
    }
    const result = this.commitMutation(() => {
      const principal = this.requireAuth(ctx);
      const project = this.requireProject(projectId);
      const now = this.nowIso();
      const rationale = stringField(body, ['rationale']) ?? null;
      // Strict allowlist: the id is always minted here and every other
      // client-supplied field (approvedBy, a forged status/proposedBy,
      // arbitrary extras) is ignored so a worker cannot forge the human
      // approval gate by smuggling fields into the stored proposal.
      const proposal: LanIntentProposal = {
        id: `proposal_${randomHex(12)}`,
        projectId,
        status: 'pending_human_approval',
        proposedBy: principal.nodeId,
        nodeId: principal.nodeId,
        agentId: stringField(body, ['agentId', 'agent']) ?? null,
        title: stringField(body, ['title', 'name']) ?? null,
        content: this.intentContent(body) ?? rationale,
        rationale,
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      project.proposals.push(proposal);
      this.appendProjectEvent(
        project,
        'intent_proposal_created',
        { proposalId: proposal.id, agentId: proposal.agentId },
        principal,
      );
      return { ...proposal, proposal, projectId };
    });
    sendJson(ctx.res, 201, result);
  }

  private claimFilesFromBody(body: Record<string, unknown>): string[] {
    const files = normalizeFilesStrict(body.files ?? body.paths ?? body.path ?? body.file, 'files');
    if (files.length === 0) {
      throw new HttpError(400, {
        error: 'VALIDATION_ERROR',
        message: 'At least one file path is required to create a claim',
      });
    }
    return files;
  }

  private claimTtlFromBody(body: Record<string, unknown>): number {
    const ttl = numberField(body, ['ttlMs', 'expiresInMs']);
    if (ttl === undefined) {
      return DEFAULT_CLAIM_TTL_MS;
    }
    if (!Number.isInteger(ttl) || ttl <= 0) {
      throw new HttpError(400, {
        error: 'VALIDATION_ERROR',
        message: 'ttlMs must be a positive integer number of milliseconds',
      });
    }
    return Math.min(ttl, MAX_CLAIM_TTL_MS);
  }

  private async handleCreateClaim(ctx: RequestContext, projectId: string): Promise<void> {
    const body = bodyRecord(await this.readBody(ctx));
    const result = this.commitMutation(() => {
      const principal = this.requireAuth(ctx);
      const project = this.requireProject(projectId);
      const files = this.claimFilesFromBody(body);
      const agentId = stringField(body, ['agentId', 'agent']) ?? principal.nodeId;
      const conflicts = this.claimConflicts(project, files, agentId, principal.nodeId);
      if (conflicts.length > 0) {
        throw new HttpError(409, {
          error: 'CLAIM_CONFLICT',
          message: 'One or more requested files are already claimed by another node or agent',
          conflicts,
        });
      }
      const ttlMs = this.claimTtlFromBody(body);
      const now = this.nowIso();
      const claim: LanClaimRecord = {
        id: `claim_${randomHex(12)}`,
        claimId: '',
        projectId,
        nodeId: principal.nodeId,
        agentId,
        worktree: stringField(body, ['worktree']) ?? '',
        branch: stringField(body, ['branch']) ?? '',
        files,
        status: 'active',
        version: 1,
        ttlMs,
        createdAt: now,
        updatedAt: now,
        expiresAt: new Date(this.nowMs() + ttlMs).toISOString(),
      };
      claim.claimId = claim.id;
      project.claims.push(claim);
      this.appendProjectEvent(
        project,
        'claim_created',
        { claimId: claim.id, agentId, branch: claim.branch, files },
        principal,
      );
      return { ...claim, claim, projectId };
    });
    sendJson(ctx.res, 201, result);
  }

  private findClaim(project: InternalProject, claimId: string): LanClaimRecord {
    const claim = project.claims.find((entry) => entry.id === claimId);
    if (claim === undefined) {
      throw new HttpError(404, { error: 'CLAIM_NOT_FOUND', message: 'Claim was not found' });
    }
    return claim;
  }

  private async handlePatchClaim(
    ctx: RequestContext,
    projectId: string,
    claimId: string,
  ): Promise<void> {
    const body = bodyRecord(await this.readBody(ctx));
    const result = this.commitMutation(() => {
      const principal = this.requireAuth(ctx);
      const project = this.requireProject(projectId);
      const claim = this.findClaim(project, claimId);
      this.enforceClaimOwnership(claim, principal);
      if (claim.status === 'released') {
        throw new HttpError(409, {
          error: 'CLAIM_RELEASED',
          message: 'Cannot patch a released claim',
        });
      }
      this.expectVersion(ctx, body, claim.version, claim);
      const nextFiles =
        body.files !== undefined || body.paths !== undefined || body.path !== undefined
          ? this.claimFilesFromBody(body)
          : claim.files;
      const nextAgentId = stringField(body, ['agentId', 'agent']) ?? claim.agentId;
      // Recheck overlap on every patch (not only when files change): an
      // agent-only change can move this claim into another holder's files.
      const conflicts = this.claimConflicts(
        project,
        nextFiles,
        nextAgentId,
        claim.nodeId,
        claim.id,
      );
      if (conflicts.length > 0) {
        throw new HttpError(409, {
          error: 'CLAIM_CONFLICT',
          message: 'One or more requested files are already claimed by another node or agent',
          conflicts,
        });
      }
      const branch = stringField(body, ['branch']);
      if (branch !== undefined) {
        claim.branch = branch;
      }
      const worktree = stringField(body, ['worktree']);
      if (worktree !== undefined) {
        claim.worktree = worktree;
      }
      claim.agentId = nextAgentId;
      claim.files = nextFiles;
      const ttl = numberField(body, ['ttlMs', 'expiresInMs']);
      if (ttl !== undefined) {
        const ttlMs = this.claimTtlFromBody(body);
        claim.ttlMs = ttlMs;
        claim.expiresAt = new Date(this.nowMs() + ttlMs).toISOString();
      }
      claim.version += 1;
      claim.updatedAt = this.nowIso();
      this.appendProjectEvent(
        project,
        'claim_updated',
        { claimId: claim.id, version: claim.version, files: claim.files, branch: claim.branch },
        principal,
      );
      return { ...claim, claim, projectId };
    });
    sendJson(ctx.res, 200, result);
  }

  private async handleDeleteClaim(
    ctx: RequestContext,
    projectId: string,
    claimId: string,
  ): Promise<void> {
    const body = bodyRecord(await this.readBody(ctx));
    const result = this.commitMutation(() => {
      const principal = this.requireAuth(ctx);
      const project = this.requireProject(projectId);
      const claim = this.findClaim(project, claimId);
      this.enforceClaimOwnership(claim, principal);
      this.expectVersion(ctx, body, claim.version, claim);
      claim.status = 'released';
      claim.releasedAt = this.nowIso();
      claim.version += 1;
      claim.updatedAt = claim.releasedAt;
      this.appendProjectEvent(
        project,
        'claim_released',
        { claimId: claim.id, version: claim.version },
        principal,
      );
      return { ok: true, claim, projectId };
    });
    sendJson(ctx.res, 200, result);
  }

  private async handleCreateTask(ctx: RequestContext, projectId: string): Promise<void> {
    const body = bodyRecord(await this.readBody(ctx));
    const result = this.commitMutation(() => {
      const principal = this.requireAuth(ctx);
      const project = this.requireProject(projectId);
      const title =
        stringField(body, ['title', 'name', 'summary']) ?? stringField(body, ['description']);
      if (title === undefined) {
        throw new HttpError(400, {
          error: 'VALIDATION_ERROR',
          message: 'Task title is required',
        });
      }
      const preferredRaw = stringField(body, ['preferredAgent']);
      if (preferredRaw !== undefined && !CODING_AGENT_IDS.has(preferredRaw)) {
        throw new HttpError(400, {
          error: 'VALIDATION_ERROR',
          message:
            'preferredAgent must be one of claude, codex, grok, opencode, cursor, antigravity',
        });
      }
      const now = this.nowIso();
      const taskId = `task_${randomHex(12)}`;
      const task: LanTaskRecord = {
        ...(cloneJson(body) as Record<string, unknown>),
        id: taskId,
        taskId,
        projectId,
        title,
        description: stringField(body, ['description']) ?? null,
        status: stringField(body, ['status']) ?? 'pending',
        preferredAgent: (preferredRaw as CodingAgentId | undefined) ?? null,
        assignedAgent: stringField(body, ['assignedAgent', 'agentId', 'agent']) ?? null,
        assignedNodeId: stringField(body, ['assignedNodeId']) ?? null,
        resultSummary: stringField(body, ['resultSummary']) ?? null,
        version: 1,
        createdBy: principal.nodeId,
        createdAt: now,
        updatedAt: now,
      };
      project.tasks.push(task);
      this.appendProjectEvent(
        project,
        'task_created',
        { taskId, title, status: task.status },
        principal,
      );
      return { ...task, task, projectId };
    });
    sendJson(ctx.res, 201, result);
  }

  private async handlePatchTask(
    ctx: RequestContext,
    projectId: string,
    taskId: string,
  ): Promise<void> {
    const body = bodyRecord(await this.readBody(ctx));
    const result = this.commitMutation(() => {
      const principal = this.requireAuth(ctx);
      const project = this.requireProject(projectId);
      const task = project.tasks.find((entry) => entry.id === taskId);
      if (task === undefined) {
        throw new HttpError(404, { error: 'TASK_NOT_FOUND', message: 'Task was not found' });
      }
      this.expectVersion(ctx, body, task.version, task);
      const status = stringField(body, ['status']);
      if (status !== undefined) {
        task.status = status;
      }
      const title = stringField(body, ['title', 'name']);
      if (title !== undefined) {
        task.title = title;
      }
      const description = stringField(body, ['description']);
      if (description !== undefined) {
        task.description = description;
      }
      if ('assignedNodeId' in body) {
        task.assignedNodeId =
          body.assignedNodeId === null
            ? null
            : (stringField(body, ['assignedNodeId']) ?? task.assignedNodeId);
      }
      const assignedAgent = stringField(body, ['assignedAgent', 'agentId', 'agent']);
      if (assignedAgent !== undefined) {
        task.assignedAgent = assignedAgent;
      }
      if ('resultSummary' in body) {
        task.resultSummary =
          body.resultSummary === null
            ? null
            : (stringField(body, ['resultSummary']) ?? task.resultSummary);
      }
      if ('preferredAgent' in body) {
        const preferred = body.preferredAgent;
        if (preferred === null) {
          task.preferredAgent = null;
        } else if (typeof preferred === 'string' && CODING_AGENT_IDS.has(preferred)) {
          task.preferredAgent = preferred as CodingAgentId;
        } else {
          throw new HttpError(400, {
            error: 'VALIDATION_ERROR',
            message:
              'preferredAgent must be one of claude, codex, grok, opencode, cursor, antigravity',
          });
        }
      }
      task.version += 1;
      task.updatedAt = this.nowIso();
      this.appendProjectEvent(
        project,
        'task_updated',
        { taskId, version: task.version, status: task.status },
        principal,
      );
      return { ...task, task, projectId };
    });
    sendJson(ctx.res, 200, result);
  }

  private async handlePublishUpdate(ctx: RequestContext, projectId: string): Promise<void> {
    const parsed = await this.readBody(ctx);
    const body: Record<string, unknown> = isRecord(parsed)
      ? parsed
      : typeof parsed === 'string' && parsed.trim() !== ''
        ? { summary: parsed }
        : {};
    const payloadRecord: Record<string, unknown> = isRecord(body.payload)
      ? body.payload
      : isRecord(body.data)
        ? body.data
        : body;
    const summary =
      stringField(body, ['summary', 'message', 'text', 'title']) ??
      stringField(payloadRecord, ['summary', 'message', 'text', 'title']) ??
      '';
    const paths = normalizeFilesTolerant(
      body.paths ?? body.files ?? payloadRecord.paths ?? payloadRecord.files,
    );
    const symbols = Array.isArray(body.symbols)
      ? body.symbols.filter((entry): entry is string => typeof entry === 'string')
      : Array.isArray(payloadRecord.symbols)
        ? payloadRecord.symbols.filter((entry): entry is string => typeof entry === 'string')
        : [];
    const kind =
      stringField(body, ['kind', 'type']) ??
      stringField(payloadRecord, ['kind', 'type']) ??
      'update';
    const result = this.commitMutation(() => {
      const principal = this.requireAuth(ctx);
      const project = this.requireProject(projectId);
      // Workers must not spoof server/owner event kinds (intent_updated,
      // claim_created, ...) through the free-form updates endpoint. Every
      // client-supplied kind/type string — at the top level or nested in
      // payload/data — must match the strict kind pattern and, after
      // normalizing '-' to '_', must not start with a reserved prefix.
      // This rejects newline/space/control/zero-width smuggling and a
      // forged `type` such as { kind: "note", type: "intent_updated" }.
      const suppliedKinds = [
        ...rawStringFieldValues(body, ['kind', 'type']),
        ...(payloadRecord !== body ? rawStringFieldValues(payloadRecord, ['kind', 'type']) : []),
      ];
      for (const candidate of suppliedKinds) {
        assertValidClientUpdateKind(candidate);
      }
      assertValidClientUpdateKind(kind);
      const eventPayload: Record<string, unknown> = {
        ...cloneJson(payloadRecord),
        summary,
        kind,
        paths,
        symbols,
      };
      // Never store a client-supplied `type`: the server-stamped event
      // type is authoritative and a smuggled payload.type must not be
      // able to masquerade as one in stored/poll output.
      delete eventPayload.type;
      const event = this.appendProjectEvent(project, 'update', eventPayload, principal);
      return { ok: true, update: event, event, seq: event.seq, projectId };
    });
    sendJson(ctx.res, 201, result);
  }

  private async handleHeartbeat(ctx: RequestContext, nodeId: string | undefined): Promise<void> {
    const body = bodyRecord(await this.readBody(ctx));
    const agentsInput =
      body.agents ??
      body.report ??
      body.discovery ??
      body.agentReport ??
      body.agentDiscovery ??
      body;
    const platform =
      stringField(body, ['platform']) ??
      (isRecord(agentsInput) ? stringField(agentsInput, ['platform']) : undefined);
    const arch =
      stringField(body, ['arch']) ??
      (isRecord(agentsInput) ? stringField(agentsInput, ['arch']) : undefined);
    const extracted = extractAgentList(agentsInput);
    const result = this.commitMutation((): LanHeartbeatResult => {
      const principal = this.requireAuth(ctx);
      const targetNodeId = nodeId ?? principal.nodeId;
      if (principal.role !== 'owner' && principal.nodeId !== targetNodeId) {
        throw new HttpError(403, {
          error: 'FORBIDDEN',
          message: 'A node may only heartbeat as itself',
        });
      }
      try {
        assertNoSecretsInReport(agentsInput);
        assertNoSecretsInReport({
          nodeName: stringField(body, ['nodeName', 'name']) ?? '',
          hostname: stringField(body, ['hostname']) ?? '',
          platform: platform ?? '',
          arch: arch ?? '',
        });
      } catch {
        throw new HttpError(400, {
          error: 'SECRET_DETECTED',
          message: 'Heartbeat payload contains a forbidden secret pattern',
        });
      }
      const capacity =
        body.capacity !== undefined
          ? sanitizeCapacitySnapshot(body.capacity, this.nowIso())
          : undefined;
      assertSafePlatformArchToken(platform, 'platform');
      assertSafePlatformArchToken(arch, 'arch');
      let publicNode: TeamNode | undefined;
      if (targetNodeId !== 'owner') {
        const node = this.state.nodes.find((entry) => entry.nodeId === targetNodeId);
        if (node === undefined) {
          throw new HttpError(404, { error: 'NODE_NOT_FOUND', message: 'Node was not found' });
        }
        if (extracted.length > 0 || 'agents' in body || 'report' in body) {
          node.agents = extracted;
        }
        if (capacity !== undefined) {
          node.capacity = capacity;
        }
        node.lastSeenAt = this.nowIso();
        publicNode = this.publicNode(node);
      }
      return {
        ok: true,
        serverTime: this.nowIso(),
        latestSeqByProject: this.latestSeqByProject(),
        ...(publicNode !== undefined ? { node: publicNode } : {}),
      };
    });
    sendJson(ctx.res, 200, result);
  }

  private async handleRevokeNode(ctx: RequestContext, nodeId: string): Promise<void> {
    // Drain an optional body first so keep-alive connections stay
    // consistent, then re-verify owner auth before mutating.
    await this.readBody(ctx).catch(() => undefined);
    const result = this.commitMutation(() => {
      this.requireOwner(ctx, 'Owner role required to revoke nodes');
      const node = this.state.nodes.find((entry) => entry.nodeId === nodeId);
      if (node === undefined) {
        throw new HttpError(404, { error: 'NODE_NOT_FOUND', message: 'Node was not found' });
      }
      node.revoked = true;
      return { ok: true, node: this.publicNode(node) };
    });
    sendJson(ctx.res, 200, result);
  }
}

export type LanTeamServerHandle = LanTeamServer;

export function createLanTeamServer(options: LanTeamServerOptions = {}): LanTeamServer {
  return new LanTeamServer(options);
}

export async function startLanTeamServer(
  options: LanTeamServerOptions = {},
): Promise<LanTeamServer> {
  const server = new LanTeamServer(options);
  await server.listen();
  return server;
}

export function createLanServer(options: LanTeamServerOptions = {}): LanTeamServer {
  return createLanTeamServer(options);
}

export function startLanServer(options: LanTeamServerOptions = {}): Promise<LanTeamServer> {
  return startLanTeamServer(options);
}

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface LanTeamClientOptions {
  serverUrl?: string;
  baseUrl?: string;
  url?: string;
  token?: string;
  nodeId?: string;
  role?: LanRole;
  tlsFingerprint?: string | null;
  tlsPin?: string | null;
  tlsCertPem?: string | null;
  tlsCert?: string | null;
  maxRetries?: number;
  baseDelayMs?: number;
  fetchFn?: FetchFn;
  fetch?: FetchFn;
  sleep?: (ms: number) => Promise<void>;
  sleepFn?: (ms: number) => Promise<void>;
  random?: () => number;
}

export interface LanJoinOptions {
  serverUrl?: string;
  baseUrl?: string;
  url?: string;
  code: string;
  pairingCode?: string;
  nodeName?: string;
  name?: string;
  hostname?: string;
  platform?: string;
  arch?: string;
  report?: AgentDiscoveryReport | DiscoveredAgent[] | unknown;
  agents?: AgentDiscoveryReport | DiscoveredAgent[] | unknown;
  tlsFingerprint?: string | null;
  tlsPin?: string | null;
  tlsCertPem?: string | null;
  tlsCert?: string | null;
  maxRetries?: number;
  baseDelayMs?: number;
  fetchFn?: FetchFn;
  fetch?: FetchFn;
  sleep?: (ms: number) => Promise<void>;
  sleepFn?: (ms: number) => Promise<void>;
  random?: () => number;
}

export interface LanTeamClientJoinResult extends LanJoinCredentials {
  credentials: LanJoinCredentials;
  client: LanTeamClient;
  projects: LanProject[];
}

export interface LanRequestInit {
  method?: string;
  body?: unknown;
  headers?: Record<string, string> | Headers | Array<[string, string]>;
  unauthenticated?: boolean;
  [key: string]: unknown;
}

interface RequestCall {
  path: string;
  init: RequestInit | undefined;
  unauthenticated: boolean;
}

function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/g, '');
}

function sleepDefault(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export class LanTeamClient {
  readonly serverUrl: string;
  readonly baseUrl: string;
  token: string | undefined;
  nodeId: string | undefined;
  role: LanRole | undefined;
  credentials: LanJoinCredentials | undefined;
  projects: LanProject[] | undefined;
  client: LanTeamClient | undefined;
  readonly tlsFingerprint: string | null;
  readonly tlsCertPem: string | null;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly fetchFn: FetchFn;
  private readonly hasCustomFetchFn: boolean;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly randomFn: () => number;
  private readonly cursors = new Map<string, number>();

  constructor(
    options?: LanTeamClientOptions | string,
    token?: string | LanTeamClientOptions,
    maybeOptions?: LanTeamClientOptions | string,
  ) {
    const extraOptions: LanTeamClientOptions =
      typeof maybeOptions === 'string' ? { nodeId: maybeOptions } : (maybeOptions ?? {});
    const tokenOptions: LanTeamClientOptions =
      typeof token === 'object' && token !== null ? token : {};
    const opts: LanTeamClientOptions =
      typeof options === 'string'
        ? {
            ...tokenOptions,
            ...extraOptions,
            serverUrl: options,
            token:
              (typeof token === 'string' ? token : undefined) ??
              tokenOptions.token ??
              extraOptions.token,
            nodeId: extraOptions.nodeId ?? tokenOptions.nodeId,
          }
        : { ...(options ?? {}), ...tokenOptions, ...extraOptions };
    const rawUrl = opts.serverUrl ?? opts.baseUrl ?? opts.url ?? 'http://127.0.0.1:0';
    this.serverUrl = normalizeBaseUrl(rawUrl);
    this.baseUrl = this.serverUrl;
    this.token = opts.token;
    this.nodeId = opts.nodeId;
    this.role = opts.role;
    this.maxRetries = Math.max(
      0,
      Math.floor(
        typeof opts.maxRetries === 'number' && Number.isFinite(opts.maxRetries)
          ? opts.maxRetries
          : 3,
      ),
    );
    this.baseDelayMs =
      typeof opts.baseDelayMs === 'number' &&
      Number.isFinite(opts.baseDelayMs) &&
      opts.baseDelayMs >= 0
        ? opts.baseDelayMs
        : 100;
    const rawTlsPin = opts.tlsFingerprint ?? opts.tlsPin ?? null;
    const rawTlsCert = opts.tlsCertPem ?? opts.tlsCert ?? null;
    let resolvedTlsCert: ResolvedPinnedCert | null = null;
    let tlsFingerprint: string | null = null;
    let tlsCertPem: string | null = null;
    if (rawTlsCert !== null && rawTlsCert !== undefined && rawTlsCert !== '') {
      // Throws before any socket is opened when the supplied fingerprint
      // does not match the supplied certificate.
      resolvedTlsCert = resolvePinnedCert(
        rawTlsCert,
        rawTlsPin === null || rawTlsPin === undefined || rawTlsPin === '' ? null : rawTlsPin,
      );
      tlsCertPem = resolvedTlsCert.pem;
      tlsFingerprint = resolvedTlsCert.fingerprint;
    } else if (rawTlsPin !== null && rawTlsPin !== undefined && rawTlsPin !== '') {
      tlsFingerprint = normalizeCertFingerprintSha256(rawTlsPin);
    }
    this.tlsFingerprint = tlsFingerprint;
    this.tlsCertPem = tlsCertPem;
    const customFetch = opts.fetchFn ?? opts.fetch;
    this.hasCustomFetchFn = customFetch !== undefined;
    this.fetchFn =
      customFetch ??
      (tlsCertPem !== null
        ? createPinnedFetch(tlsCertPem, tlsFingerprint ?? undefined)
        : (input, init) => fetch(input, init));
    this.sleepFn = opts.sleepFn ?? opts.sleep ?? sleepDefault;
    this.randomFn = opts.random ?? Math.random;
  }

  static async join(options: LanJoinOptions): Promise<LanTeamClient & LanTeamClientJoinResult> {
    const serverUrl = options.serverUrl ?? options.baseUrl ?? options.url ?? '';
    if (serverUrl.trim() === '') {
      throw new Error('LanTeamClient.join requires a serverUrl');
    }
    const code = options.code ?? options.pairingCode ?? '';
    if (code.trim() === '') {
      throw new Error('LanTeamClient.join requires a pairing code');
    }
    const tlsFingerprint = options.tlsFingerprint ?? options.tlsPin ?? null;
    const tlsCertPem = options.tlsCertPem ?? options.tlsCert ?? null;
    const probeClient = new LanTeamClient({
      serverUrl,
      tlsFingerprint,
      tlsCertPem,
      maxRetries: options.maxRetries,
      baseDelayMs: options.baseDelayMs,
      fetchFn: options.fetchFn ?? options.fetch,
      sleep: options.sleep ?? options.sleepFn,
      random: options.random,
    });
    const report = options.report ?? options.agents;
    const reportRecord = isRecord(report) ? report : undefined;
    const hostname =
      options.hostname ??
      (reportRecord !== undefined ? stringField(reportRecord, ['hostname']) : undefined) ??
      '';
    const platform =
      options.platform ??
      (reportRecord !== undefined ? stringField(reportRecord, ['platform']) : undefined) ??
      '';
    const arch =
      options.arch ??
      (reportRecord !== undefined ? stringField(reportRecord, ['arch']) : undefined) ??
      '';
    const body: Record<string, unknown> = {
      code,
      nodeName: options.nodeName ?? options.name ?? 'unknown-node',
      hostname,
      platform,
      arch,
      agents: report ?? [],
    };
    const response = (await probeClient.requestInternal({
      path: '/api/lan/pair/exchange',
      init: { method: 'POST', body: JSON.stringify(body) },
      unauthenticated: true,
    })) as Record<string, unknown>;
    const credentialsRecord = isRecord(response.credentials) ? response.credentials : response;
    const nodeId =
      typeof credentialsRecord.nodeId === 'string' ? credentialsRecord.nodeId : undefined;
    const token = typeof credentialsRecord.token === 'string' ? credentialsRecord.token : undefined;
    const role =
      credentialsRecord.role === 'owner' || credentialsRecord.role === 'agent-worker'
        ? (credentialsRecord.role as LanRole)
        : 'agent-worker';
    if (token === undefined || nodeId === undefined) {
      throw new LanTeamError(
        'Pairing exchange response did not include credentials',
        502,
        response,
      );
    }
    const projects = Array.isArray(response.projects) ? (response.projects as LanProject[]) : [];
    const client = new LanTeamClient({
      serverUrl,
      token,
      nodeId,
      role,
      tlsFingerprint,
      tlsCertPem,
      maxRetries: options.maxRetries,
      baseDelayMs: options.baseDelayMs,
      fetchFn: options.fetchFn ?? options.fetch,
      sleep: options.sleep ?? options.sleepFn,
      random: options.random,
    });
    const credentials: LanJoinCredentials = {
      nodeId,
      token,
      role,
      ...(client.tlsCertPem !== null
        ? {
            tlsCertPem: client.tlsCertPem,
            ...(client.tlsFingerprint !== null ? { tlsFingerprint: client.tlsFingerprint } : {}),
          }
        : client.tlsFingerprint !== null
          ? { tlsFingerprint: client.tlsFingerprint }
          : {}),
    };
    client.credentials = credentials;
    client.projects = projects;
    const joined = Object.assign(client, credentials, { credentials, projects }) as LanTeamClient &
      LanTeamClientJoinResult;
    // `client` is exposed for destructuring callers (`const { client } = …`)
    // but defined non-enumerably so the joined client stays serializable.
    Object.defineProperty(joined, 'client', {
      value: client,
      enumerable: false,
      writable: true,
      configurable: true,
    });
    return joined;
  }

  async join(options: LanJoinOptions): Promise<LanTeamClient & LanTeamClientJoinResult> {
    return LanTeamClient.join({
      ...options,
      serverUrl: options.serverUrl ?? this.serverUrl,
      tlsFingerprint: options.tlsFingerprint ?? options.tlsPin ?? this.tlsFingerprint,
      tlsCertPem: options.tlsCertPem ?? options.tlsCert ?? this.tlsCertPem,
    });
  }

  request<T = unknown>(path: string, init?: LanRequestInit): Promise<T>;
  request<T = unknown>(method: string, path: string, body?: unknown): Promise<T>;
  async request(pathOrMethod: string, pathOrInit?: unknown, maybeBody?: unknown): Promise<unknown> {
    const call = this.parseRequestCall(pathOrMethod, pathOrInit, maybeBody);
    return this.requestInternal(call);
  }

  private parseRequestCall(
    pathOrMethod: string,
    pathOrInit: unknown,
    maybeBody: unknown,
  ): RequestCall {
    const upper = pathOrMethod.trim().toUpperCase();
    const isMethodCall =
      typeof pathOrInit === 'string' &&
      (upper === 'GET' ||
        upper === 'POST' ||
        upper === 'PUT' ||
        upper === 'PATCH' ||
        upper === 'DELETE' ||
        upper === 'HEAD');
    if (isMethodCall) {
      const init: RequestInit = { method: upper };
      if (maybeBody !== undefined) {
        init.body = typeof maybeBody === 'string' ? maybeBody : JSON.stringify(maybeBody);
      }
      return { path: pathOrInit as string, init, unauthenticated: false };
    }
    const initRecord = isRecord(pathOrInit) ? pathOrInit : undefined;
    const init: RequestInit = initRecord !== undefined ? { ...(initRecord as RequestInit) } : {};
    if (maybeBody !== undefined) {
      init.body = typeof maybeBody === 'string' ? maybeBody : JSON.stringify(maybeBody);
    } else if (init.body !== undefined && typeof init.body !== 'string') {
      init.body = JSON.stringify(init.body);
    }
    const unauthenticated = initRecord !== undefined && initRecord.unauthenticated === true;
    delete (init as Record<string, unknown>).unauthenticated;
    return { path: pathOrMethod, init, unauthenticated };
  }

  private urlFor(requestPath: string): string {
    if (/^https?:\/\//i.test(requestPath)) {
      return requestPath;
    }
    const suffix = requestPath.startsWith('/') ? requestPath : `/${requestPath}`;
    return `${this.serverUrl}${suffix}`;
  }

  private delayForAttempt(attempt: number): number {
    const exponential = this.baseDelayMs * 2 ** attempt;
    const jitter = this.randomFn() * this.baseDelayMs;
    return exponential + jitter;
  }

  private async requestInternal(call: RequestCall): Promise<unknown> {
    const headers = new Headers(call.init?.headers ?? {});
    if (!headers.has('content-type') && call.init?.body !== undefined) {
      headers.set('content-type', 'application/json');
    }
    if (!call.unauthenticated && this.token !== undefined && this.token !== '') {
      headers.set('authorization', `Bearer ${this.token}`);
    }
    const init: RequestInit = { ...(call.init ?? {}), headers };
    const targetUrl = this.urlFor(call.path);
    // Fail closed before sending any credential: an https:// server with a
    // self-signed certificate must be reached only with the exact pinned
    // certificate (`ca` + `rejectUnauthorized: true` + SHA-256 pin check).
    // A fingerprint alone is not sufficient, and the default global fetch
    // must not silently downgrade this either.
    let targetProtocol: string | null = null;
    try {
      targetProtocol = new URL(targetUrl).protocol;
    } catch {
      targetProtocol = null;
    }
    if (targetProtocol === 'https:' && this.tlsCertPem === null && !this.hasCustomFetchFn) {
      throw new LanTeamError(
        'Refusing to contact https:// LAN team server without a pinned TLS certificate. ' +
          'Pass tlsCertPem / tlsCert / --tls-cert <base64url-der> (printed by `serve --lan` / `pair create`); ' +
          'a tlsFingerprint / --tls-pin alone is not sufficient.',
        0,
        {
          error: 'TLS_PIN_REQUIRED',
          message:
            'https:// LAN team server requires a pinned TLS certificate (tlsCertPem / --tls-cert)',
        },
      );
    }
    if (
      targetProtocol === 'http:' &&
      (this.tlsCertPem !== null || this.tlsFingerprint !== null) &&
      !this.hasCustomFetchFn
    ) {
      throw new LanTeamError(
        'Refusing to send credentials over cleartext http:// when a pinned TLS certificate is configured. ' +
          'Use the https:// server URL with --tls-cert, a loopback http:// URL through an SSH tunnel without a pin, or remove tlsCertPem/tlsFingerprint.',
        0,
        {
          error: 'TLS_PIN_REQUIRES_HTTPS',
          message: 'tlsCertPem/tlsFingerprint requires an https:// server URL',
        },
      );
    }
    let lastNetworkError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      let response: Response;
      try {
        response = await this.fetchFn(this.urlFor(call.path), init);
      } catch (error) {
        lastNetworkError = error;
        if (isFingerprintMismatchError(error)) {
          // A pin mismatch is never retryable and no HTTP was sent: fail
          // immediately with the mismatch preserved in the message.
          const detail = error instanceof Error ? error.message : String(error);
          const wrapped = new LanTeamError(
            `Network request to LAN team server failed: ${detail}`,
            0,
            { error: 'TLS_FINGERPRINT_MISMATCH', message: detail },
          ) as LanTeamError & { cause?: unknown; code?: string };
          wrapped.cause = error;
          wrapped.code = 'TLS_FINGERPRINT_MISMATCH';
          throw wrapped;
        }
        if (attempt < this.maxRetries) {
          await this.sleepFn(this.delayForAttempt(attempt));
          continue;
        }
        const detail = error instanceof Error ? error.message : String(error);
        const wrapped = new LanTeamError(
          `Network request to LAN team server failed: ${detail}`,
          0,
          { error: 'NETWORK_ERROR', message: detail },
        );
        (wrapped as LanTeamError & { cause?: unknown }).cause = error;
        throw wrapped;
      }
      const retryable =
        response.status === 502 || response.status === 503 || response.status === 504;
      if (retryable && attempt < this.maxRetries) {
        await response.text().catch(() => '');
        await this.sleepFn(this.delayForAttempt(attempt));
        continue;
      }
      const text = await response.text().catch(() => '');
      let parsed: unknown = null;
      if (text.trim() !== '') {
        try {
          parsed = JSON.parse(text) as unknown;
        } catch {
          parsed = text;
        }
      }
      if (!response.ok) {
        throw new LanTeamError(
          `LAN team request failed with status ${response.status}`,
          response.status,
          parsed,
        );
      }
      return parsed;
    }
    // Unreachable in practice; kept for exhaustiveness.
    throw lastNetworkError instanceof Error ? lastNetworkError : new Error('LAN request failed');
  }

  private unwrap<T>(result: unknown, key: string): T {
    if (isRecord(result) && key in result) {
      return result[key] as T;
    }
    return result as T;
  }

  private projectPath(projectId: string, suffix = ''): string {
    return `/api/lan/projects/${encodeURIComponent(projectId)}${suffix}`;
  }

  sinceSeqFor(projectId: string): number {
    return this.cursors.get(projectId) ?? 0;
  }

  getCursor(projectId: string): number {
    return this.sinceSeqFor(projectId);
  }

  setCursor(projectId: string, seq: number): void {
    if (Number.isInteger(seq) && seq >= 0) {
      this.cursors.set(projectId, seq);
    }
  }

  async heartbeat(
    agentsOrInput: AgentDiscoveryReport | DiscoveredAgent[] | LanHeartbeatInput | unknown,
    optionsOrCapacity?: LanHeartbeatOptions | MachineCapacitySnapshot,
  ): Promise<LanHeartbeatResult> {
    let agents: unknown = agentsOrInput;
    let capacity: MachineCapacitySnapshot | undefined;
    if (isRecord(agentsOrInput) && ('capacity' in agentsOrInput || 'agents' in agentsOrInput)) {
      const input = agentsOrInput as LanHeartbeatInput;
      // A discovery report also carries `agents` (plus hostname/platform/
      // arch) but never a top-level `capacity`; only treat the object as a
      // LanHeartbeatInput wrapper when it carries capacity or when its
      // agents value is not a discovery report shape. Report objects keep
      // their original pass-through behaviour.
      const looksLikeReport =
        'hostname' in agentsOrInput || 'platform' in agentsOrInput || 'detectedAt' in agentsOrInput;
      if (input.capacity !== undefined || !looksLikeReport) {
        capacity = input.capacity;
        agents = input.agents ?? input.report;
      }
    }
    if (optionsOrCapacity !== undefined) {
      if (isRecord(optionsOrCapacity) && 'capacity' in optionsOrCapacity) {
        capacity = (optionsOrCapacity as LanHeartbeatOptions).capacity;
      } else {
        capacity = optionsOrCapacity as MachineCapacitySnapshot;
      }
    }
    const nodeId = this.nodeId ?? 'owner';
    const result = await this.request<unknown>(
      `/api/lan/nodes/${encodeURIComponent(nodeId)}/heartbeat`,
      {
        method: 'POST',
        body: { agents, ...(capacity !== undefined ? { capacity } : {}) },
      },
    );
    return result as LanHeartbeatResult;
  }

  async claim(projectId: string, input: ClaimInput): Promise<LanClaimRecord> {
    const result = await this.request<unknown>(this.projectPath(projectId, '/claims'), {
      method: 'POST',
      body: input,
    });
    return this.unwrap<LanClaimRecord>(result, 'claim');
  }

  async updateClaim(
    projectId: string,
    claimId: string,
    input: UpdateClaimInput,
  ): Promise<LanClaimRecord> {
    const result = await this.request<unknown>(
      this.projectPath(projectId, `/claims/${encodeURIComponent(claimId)}`),
      { method: 'PATCH', body: input },
    );
    return this.unwrap<LanClaimRecord>(result, 'claim');
  }

  async releaseClaim(
    projectId: string,
    claimId: string,
    expectedVersion: number,
  ): Promise<LanClaimRecord> {
    const result = await this.request<unknown>(
      this.projectPath(projectId, `/claims/${encodeURIComponent(claimId)}`),
      { method: 'DELETE', body: { expectedVersion } },
    );
    return this.unwrap<LanClaimRecord>(result, 'claim');
  }

  async listClaims(projectId: string): Promise<LanClaimRecord[]> {
    const result = await this.request<unknown>(this.projectPath(projectId, '/claims'));
    return this.unwrap<LanClaimRecord[]>(result, 'claims');
  }

  async publishUpdate(projectId: string, payload: PublishUpdateInput | string): Promise<LanEvent> {
    const body = typeof payload === 'string' ? { summary: payload } : payload;
    const result = await this.request<unknown>(this.projectPath(projectId, '/updates'), {
      method: 'POST',
      body,
    });
    const record = isRecord(result) ? result : {};
    const event = (record.update ?? record.event ?? result) as LanEvent;
    // Deliberately do not advance the poll cursor here: pollEvents owns the
    // cursor so a publish-then-poll flow still observes every missed event.
    return event;
  }

  async pollEvents(
    projectId: string,
    options?: { sinceSeq?: number } | number,
  ): Promise<LanPollEventsResult> {
    const sinceSeq =
      (typeof options === 'number' ? options : options?.sinceSeq) ?? this.sinceSeqFor(projectId);
    const result = await this.request<unknown>(
      `${this.projectPath(projectId, '/events')}?sinceSeq=${encodeURIComponent(String(sinceSeq))}`,
    );
    const record = isRecord(result) ? result : {};
    const events = (
      Array.isArray(record.events)
        ? record.events
        : Array.isArray(record.updates)
          ? record.updates
          : Array.isArray(result)
            ? result
            : []
    ) as LanEvent[];
    const latestFromEvents = events.reduce(
      (max, event) => Math.max(max, typeof event.seq === 'number' ? event.seq : 0),
      0,
    );
    const latestSeq = typeof record.latestSeq === 'number' ? record.latestSeq : latestFromEvents;
    // The server is authoritative after a restart: adopt its latestSeq even
    // when it is behind a stale local cursor so missed events resync cleanly
    // because events are filtered by seq > sinceSeq on the server.
    this.cursors.set(projectId, Math.max(latestSeq, latestFromEvents));
    return { projectId, events, updates: events, sinceSeq, latestSeq };
  }

  async createTask(projectId: string, input: TaskInput): Promise<LanTaskRecord> {
    const result = await this.request<unknown>(this.projectPath(projectId, '/tasks'), {
      method: 'POST',
      body: input,
    });
    return this.unwrap<LanTaskRecord>(result, 'task');
  }

  async updateTask(
    projectId: string,
    taskId: string,
    input: UpdateTaskInput,
  ): Promise<LanTaskRecord> {
    const result = await this.request<unknown>(
      this.projectPath(projectId, `/tasks/${encodeURIComponent(taskId)}`),
      { method: 'PATCH', body: input },
    );
    return this.unwrap<LanTaskRecord>(result, 'task');
  }

  async listTasks(projectId: string): Promise<LanTaskRecord[]> {
    const result = await this.request<unknown>(this.projectPath(projectId, '/tasks'));
    return this.unwrap<LanTaskRecord[]>(result, 'tasks');
  }

  async proposeIntent(
    projectId: string,
    input: Record<string, unknown>,
  ): Promise<LanIntentProposal> {
    const result = await this.request<unknown>(this.projectPath(projectId, '/intent-proposals'), {
      method: 'POST',
      body: input,
    });
    return this.unwrap<LanIntentProposal>(result, 'proposal');
  }

  async listProposals(projectId: string): Promise<LanIntentProposal[]> {
    const result = await this.request<unknown>(this.projectPath(projectId, '/intent-proposals'));
    return this.unwrap<LanIntentProposal[]>(result, 'proposals');
  }

  async createIntent(projectId: string, input: Record<string, unknown>): Promise<LanIntentRecord> {
    const result = await this.request<unknown>(this.projectPath(projectId, '/intents'), {
      method: 'POST',
      body: input,
    });
    return this.unwrap<LanIntentRecord>(result, 'intent');
  }

  async getIntent(projectId: string): Promise<LanIntentRecord | null> {
    const result = await this.request<unknown>(this.projectPath(projectId, '/intent'));
    return this.unwrap<LanIntentRecord | null>(result, 'intent');
  }

  async listNodes(): Promise<TeamNode[]> {
    const result = await this.request<unknown>('/api/lan/nodes');
    return this.unwrap<TeamNode[]>(result, 'nodes');
  }

  async listProjects(): Promise<LanProject[]> {
    const result = await this.request<unknown>('/api/lan/projects');
    return this.unwrap<LanProject[]>(result, 'projects');
  }

  async createProject(input: string | Record<string, unknown>): Promise<LanProject> {
    const body = typeof input === 'string' ? { id: input, name: input } : input;
    const result = await this.request<unknown>('/api/lan/projects', {
      method: 'POST',
      body,
    });
    return this.unwrap<LanProject>(result, 'project');
  }

  async getProject(projectId: string): Promise<LanProject> {
    const result = await this.request<unknown>(this.projectPath(projectId));
    return this.unwrap<LanProject>(result, 'project');
  }

  async revokeNode(nodeId: string): Promise<TeamNode> {
    const result = await this.request<unknown>(`/api/lan/nodes/${encodeURIComponent(nodeId)}`, {
      method: 'DELETE',
    });
    return this.unwrap<TeamNode>(result, 'node');
  }
}

export function createLanTeamClient(
  options: LanTeamClientOptions | string,
  token?: string,
  maybeOptions?: LanTeamClientOptions,
): LanTeamClient {
  return new LanTeamClient(options as LanTeamClientOptions, token, maybeOptions);
}
