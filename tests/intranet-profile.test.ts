import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '..');
const intranet = join(repo, 'deploy/intranet');

test('perfil de intranet compartilha assets de produção e não exige ACME público nem guarda segredos', () => {
 const compose = readFileSync(join(intranet, 'compose.yaml'), 'utf8');
 const example = readFileSync(join(intranet, '.env.example'), 'utf8');
 const caddy = readFileSync(join(intranet, 'caddy/Caddyfile'), 'utf8');

 assert.match(compose, /\.\.\/cloud\/caddy\/sites\.caddy/);
 assert.match(compose, /\.\.\/cloud\/postgres\/init/);
 assert.match(compose, /\.\.\/cloud\/keycloak\/realm-vapt\.json/);
 assert.match(compose, /command:\s*\["start",\s*"--import-realm"\]/);
 assert.match(compose, /pull_policy:\s*\$\{VV_PULL_POLICY:-never\}/);
 assert.doesNotMatch(compose, /VV_ACME_EMAIL/);
 assert.doesNotMatch(compose, /start-dev/);

 assert.match(example, /VV_POSTGRES_PASSWORD='REPLACE'/);
 assert.match(example, /VV_OIDC_CLIENT_SECRET='REPLACE'/);
 assert.doesNotMatch(example, /dev-only/);
 assert.doesNotMatch(example, /VV_ACME_EMAIL/);

 assert.match(caddy, /local_certs/);
 assert.match(caddy, /import \/etc\/caddy\/sites\.caddy/);
});

test('ops/preflight.sh da intranet recusa modelo vazio, senha dev-only, origem localhost e chave CA ampla', () => {
 const dir = mkdtempSync(join(tmpdir(), 'vv-intranet-test-'));
 try {
  const runPreflight = (envPath: string) => {
   try {
    execFileSync('bash', [join(intranet, 'ops/preflight.sh')], { env: { ...process.env, VV_ENV_FILE: envPath }, encoding: 'utf8', stdio: 'pipe' });
    return { ok: true, out: '' };
   } catch (e) {
    const err = e as { stdout?: string; stderr?: string };
    return { ok: false, out: (err.stdout ?? '') + (err.stderr ?? '') };
   }
  };

  // 1. Modelo .env.example sem preencher
  const ex = join(dir, 'example.env');
  copyFileSync(join(intranet, '.env.example'), ex);
  chmodSync(ex, 0o600);
  const r1 = runPreflight(ex);
  assert.equal(r1.ok, false);
  assert.match(r1.out, /valor de modelo/);

  // 2. Gera CA descartável e .env quase válido, mas testa recusas específicas
  const tlsDir = join(dir, 'tls');
  execFileSync('bash', [join(intranet, 'ops/init-ca.sh'), '--dir', tlsDir, '--name', 'Unit Test CA', '--days', '30'], { stdio: 'pipe' });

  const baseEnv = (overrides: Record<string, string>) => {
   const vals: Record<string, string> = {
    VV_PROJECT: 'vv-unit-intranet',
    VV_APP_IMAGE: 'vapt-vupt-app:0.0.1-unit',
    VV_POSTGRES_IMAGE: 'postgres:17',
    VV_KEYCLOAK_IMAGE: 'keycloak/keycloak:26.4',
    VV_CADDY_IMAGE: 'caddy:2.11',
    VV_PULL_POLICY: 'missing',
    VV_APP_ORIGIN: 'https://estoque.loja-unit.internal',
    VV_AUTH_ORIGIN: 'https://login.loja-unit.internal',
    VV_TLS_MODE: 'internal-ca',
    VV_CADDYFILE: './caddy/Caddyfile',
    VV_TLS_DIR: tlsDir,
    VV_CA_CERT: join(tlsDir, 'root.crt'),
    VV_POSTGRES_PASSWORD: "'Abcd1234Efgh5678Ijkl9012/@:%$pg'",
    VV_MIGRATOR_PASSWORD: "'Abcd1234Efgh5678Ijkl9012/@:%$mg'",
    VV_RUNTIME_PASSWORD: "'Abcd1234Efgh5678Ijkl9012/@:%$rt'",
    VV_KEYCLOAK_DB_PASSWORD: "'Abcd1234Efgh5678Ijkl9012/@:%$kc'",
    VV_KEYCLOAK_BOOTSTRAP_ADMIN: 'bootstrap-admin',
    VV_KEYCLOAK_BOOTSTRAP_PASSWORD: "'Abcd1234Efgh5678Ijkl9012/@:%$ba'",
    VV_OIDC_CLIENT_SECRET: "'Abcd1234Efgh5678Ijkl9012/@:%$cs'",
    ...overrides
   };
   const file = join(dir, `case-${Math.random().toString(36).slice(2)}.env`);
   writeFileSync(file, Object.entries(vals).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
   chmodSync(file, 0o600);
   return file;
  };

  const rLocalhost = runPreflight(baseEnv({ VV_APP_ORIGIN: 'https://localhost' }));
  assert.equal(rLocalhost.ok, false);
  assert.match(rLocalhost.out, /não pode usar localhost/);

  const rDevPw = runPreflight(baseEnv({ VV_RUNTIME_PASSWORD: "'dev-only-runtime-0000000000000'" }));
  assert.equal(rDevPw.ok, false);
  assert.match(rDevPw.out, /credencial de desenvolvimento/);

  const rLatest = runPreflight(baseEnv({ VV_APP_IMAGE: 'vapt-vupt-app:latest' }));
  assert.equal(rLatest.ok, false);
  assert.match(rLatest.out, /não pode usar latest/);

  chmodSync(join(tlsDir, 'root.key'), 0o644);
  const rBroadKey = runPreflight(baseEnv({}));
  assert.equal(rBroadKey.ok, false);
  assert.match(rBroadKey.out, /permissão ampla em .*root\.key/);

  chmodSync(join(tlsDir, 'root.key'), 0o600);
  const rOk = runPreflight(baseEnv({}));
  assert.equal(rOk.ok, true, rOk.out);

  const rMissingCertfiles = runPreflight(baseEnv({ VV_TLS_MODE: 'certfiles', VV_CADDYFILE: './caddy/Caddyfile.certfiles', VV_CA_CERT: '' }));
  assert.equal(rMissingCertfiles.ok, false);
  assert.match(rMissingCertfiles.out, /certificado ausente ou inválido/);
 } finally {
  rmSync(dir, { recursive: true, force: true });
 }
});

test('perfil de nuvem permanece íntegro e compatível (compose.yaml, preflight e assets compartilhados)', () => {
 const cloud = join(repo, 'deploy/cloud');
 const compose = readFileSync(join(cloud, 'compose.yaml'), 'utf8');
 const example = readFileSync(join(cloud, '.env.example'), 'utf8');
 assert.match(compose, /VV_ACME_EMAIL/);
 assert.match(compose, /command:\s*\["start",\s*"--import-realm"\]/);
 assert.match(example, /VV_ACME_EMAIL=REPLACE/);

 const dir = mkdtempSync(join(tmpdir(), 'vv-cloud-test-'));
 try {
  const ex = join(dir, 'cloud-example.env');
  copyFileSync(join(cloud, '.env.example'), ex);
  chmodSync(ex, 0o600);
  let out = '';
  let ok = false;
  try {
   execFileSync('bash', [join(cloud, 'ops/preflight.sh')], { env: { ...process.env, VV_ENV_FILE: ex }, encoding: 'utf8', stdio: 'pipe' });
   ok = true;
  } catch (e) {
   const err = e as { stdout?: string; stderr?: string };
   out = (err.stdout ?? '') + (err.stderr ?? '');
  }
  assert.equal(ok, false);
  assert.match(out, /valor de modelo/);
  execFileSync('docker', ['compose', '--project-directory', cloud, '--env-file', ex, '-f', join(cloud, 'compose.yaml'), 'config', '-q'], { stdio: 'pipe' });
 } finally {
  rmSync(dir, { recursive: true, force: true });
 }
});
