#!/usr/bin/env bun
/**
 * Exact 3 Ed25519-signed OTA bundle builder, verifier, and stager.
 *
 * Builds two generations (recovery generation N and candidate generation N+1)
 * of an Exact 3 app's Contract / assets, signs Exact 3 trust-v1 metadata
 * (root, targets, timestamp), and runs `exact push --check` + `exact push --stage`.
 */
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
const opt = (flag, fallback) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const appDir = resolve(opt('--app', 'apps/apps'));
const outDir = resolve(opt('--out', join(appDir, '.exact/ota-run')));
const target = opt('--target', 'ios');
const channel = opt('--channel', 'stable');
const origin = opt('--origin', 'https://updates.disposabl.dev/exact3');

const manifest = JSON.parse(readFileSync(join(appDir, 'app.json'), 'utf8'));
const domain = manifest.app?.id || manifest.id || 'dev.disposabl.exact3';
const contractBytes = readFileSync(join(appDir, 'app.contract'));

const sha256Buf = (data) => createHash('sha256').update(data).digest();
const sha256Hex = (data) => sha256Buf(data).toString('hex');

// Generate ephemeral Ed25519 signing keypair (or load from env in production).
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
const rawPub = spkiDer.subarray(-32);
const pubHex = rawPub.toString('hex');
const keyId = sha256Hex(rawPub);

function signEnvelope(payload) {
  const sig = sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('hex');
  return `${payload}\n---\nsig ${keyId} ${sig}\n`;
}

const now = Math.floor(Date.now() / 1000);
const rootPayload = [
  'exact-trust-v1:root',
  `domain ${domain}`,
  `channel ${channel}`,
  'version 1',
  `issued_at ${now - 30}`,
  `expires_at ${now + 86400 * 30}`,
  'freshness automated:86400',
  'max_targets_validity 86400',
  'root_threshold 1',
  'root_keys 1',
  `${keyId} ${pubHex}`,
  'targets_threshold 1',
  'targets_keys 1',
  `${keyId} ${pubHex}`,
  'timestamp_threshold 1',
  'timestamp_keys 1',
  `${keyId} ${pubHex}`,
].join('\n');

const rootText = signEnvelope(rootPayload);
const runtimeAbi = 1;
const planFormat = 7;
const schemaVersion = 1;

const deliveryJson = {
  domain,
  channel,
  origin,
  root_version: 1,
  root_text: rootText,
  target,
  runtime_abi: runtimeAbi,
  plan_format: planFormat,
  schema_version: schemaVersion,
  grants: [],
  linked_capabilities: [],
};

const evolutionBytes = Buffer.from(
  JSON.stringify({
    collections: {},
    byte_store: { min_reader_version: 1, written_version: 1 },
    game_save: null,
  }),
  'utf8',
);

function buildGeneration(dir, seq, planBytes, issuedOffset) {
  mkdirSync(join(dir, 'blobs'), { recursive: true });
  const assets = {
    'evolution.json': {
      sha256: Array.from(sha256Buf(evolutionBytes)),
      bytes: evolutionBytes.length,
    },
    'app.plan': {
      sha256: Array.from(sha256Buf(planBytes)),
      bytes: planBytes.length,
    },
  };
  writeFileSync(join(dir, 'blobs', sha256Hex(evolutionBytes)), evolutionBytes);
  writeFileSync(join(dir, 'blobs', sha256Hex(planBytes)), planBytes);

  const bundleManifest = {
    target,
    runtime_abi: runtimeAbi,
    plan_format: planFormat,
    grants: [],
    linked_capabilities: [],
    schema: { min_read: schemaVersion, max_read: schemaVersion, writes: schemaVersion },
    assets,
  };
  const manifestText = JSON.stringify(bundleManifest);
  const manifestBytes = Buffer.from(manifestText, 'utf8');
  writeFileSync(join(dir, 'manifest.json'), manifestBytes);

  const then = now + issuedOffset;
  const targetsPayload = [
    'exact-trust-v1:targets',
    `domain ${domain}`,
    `channel ${channel}`,
    `sequence ${seq}`,
    `issued_at ${then - 2}`,
    `expires_at ${now + 3600}`,
    `target ${target}`,
    `commit release-${seq}`,
    `manifest_sha256 ${sha256Hex(manifestBytes)}`,
    `manifest_bytes ${manifestBytes.length}`,
  ].join('\n');
  const targetsText = signEnvelope(targetsPayload);
  const targetsBytes = Buffer.from(targetsText, 'utf8');

  const timestampPayload = [
    'exact-trust-v1:timestamp',
    `domain ${domain}`,
    `channel ${channel}`,
    `timestamp_seq ${seq}`,
    `issued_at ${then - 1}`,
    `expires_at ${seq === 1 ? then + 2 : now + 3600}`,
    `targets_sequence ${seq}`,
    `targets_sha256 ${sha256Hex(targetsBytes)}`,
  ].join('\n');
  const timestampText = signEnvelope(timestampPayload);

  const updateMeta = {
    root_chain: [],
    timestamp: timestampText,
    targets: targetsText,
    manifest: manifestText,
  };
  writeFileSync(join(dir, 'update.json'), JSON.stringify(updateMeta));
  return { manifestBytes: manifestBytes.length, totalBlobBytes: evolutionBytes.length + planBytes.length };
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'delivery.json'), JSON.stringify(deliveryJson, null, 2));

const priorPlan = Buffer.concat([contractBytes, Buffer.from('\n// gen 1\n')]);
const nextPlan = Buffer.concat([contractBytes, Buffer.from('\n// gen 2 (OTA update)\n')]);

const t0 = performance.now();
const priorStats = buildGeneration(join(outDir, 'prior'), 1, priorPlan, -10);
const nextStats = buildGeneration(join(outDir, 'next'), 2, nextPlan, 0);
const signMs = Math.round(performance.now() - t0);

const runExact = (subargs) => {
  const start = performance.now();
  const r = spawnSync('exact', subargs, { cwd: outDir, encoding: 'utf8' });
  const elapsedMs = Math.round(performance.now() - start);
  if (r.status !== 0) {
    console.error(`exact ${subargs.join(' ')} failed (exit ${r.status}):\n${r.stdout}\n${r.stderr}`);
    process.exit(r.status ?? 1);
  }
  return { json: JSON.parse(r.stdout), elapsedMs };
};

const check = runExact([
  'push', '--check',
  '--bootstrap', 'delivery.json',
  '--recovery', 'prior/update.json',
  '--candidate', 'next/manifest.json',
  '--json',
]);

const comparison = check.json.result.comparison;
const stage = runExact([
  'push', '--stage',
  '--bootstrap', 'delivery.json',
  '--recovery', 'prior/update.json',
  '--candidate', 'next/update.json',
  '--expect', comparison,
  '--out', 'stage',
  '--json',
]);

const summary = {
  domain,
  target,
  channel,
  sign_ms: signMs,
  check_ms: check.elapsedMs,
  stage_ms: stage.elapsedMs,
  total_ota_ms: signMs + check.elapsedMs + stage.elapsedMs,
  manifest_bytes: nextStats.manifestBytes,
  payload_bytes: nextStats.totalBlobBytes,
  comparison,
  staged: stage.json.verdict,
};
console.log(JSON.stringify(summary, null, 2));
