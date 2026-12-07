import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '..');
const intranet = join(repo, 'deploy/intranet');
const queuePy = join(intranet, 'ops/backup-queue.py');

function makeBackupStamp(backupDir: string, stamp: string, payload = 'encrypted-bytes') {
 const dir = join(backupDir, stamp);
 mkdirSync(dir, { recursive: true });
 writeFileSync(join(dir, 'vapt_vupt.dump.age'), payload);
 writeFileSync(join(dir, 'keycloak.dump.age'), payload);
 writeFileSync(join(dir, 'manifest.json.age'), payload);
 writeFileSync(join(dir, 'SHA256SUMS'), 'deadbeef  vapt_vupt.dump.age\n');
 return dir;
}

function runQueue(args: string[]) {
 return execFileSync('python3', ['-I', queuePy, ...args], { encoding: 'utf8' });
}

test('fila durável de backup da intranet separa cópia local/externa, redige segredos e protege pendentes na retenção', () => {
 const dir = mkdtempSync(join(tmpdir(), 'vv-intranet-backup-queue-'));
 try {
  const backupDir = join(dir, 'backups');
  mkdirSync(backupDir, { recursive: true });

  const oldSynced = '20261101T060000Z';
  const oldPending = '20261110T060000Z';
  const latestLocal = '20261112T060000Z';
  makeBackupStamp(backupDir, oldSynced);
  makeBackupStamp(backupDir, oldPending);
  makeBackupStamp(backupDir, latestLocal);

  const nowEpoch = String(Date.parse('2026-12-01T12:00:00Z') / 1000);

  // 1. Enfileira oldSynced e marca como enviado/verificado
  runQueue(['enqueue', '--backup-dir', backupDir, '--stamp', oldSynced, '--mode', 'online', '--remote', 'offsite:bucket/loja', '--now-epoch', nowEpoch]);
  runQueue(['mark-synced', '--backup-dir', backupDir, '--stamp', oldSynced, '--remote', 'offsite:bucket/loja/' + oldSynced, '--now-epoch', nowEpoch]);

  // 2. Enfileira oldPending, simula falha de envio contendo segredo na mensagem de erro (deve ser redigido)
  runQueue(['enqueue', '--backup-dir', backupDir, '--stamp', oldPending, '--mode', 'online', '--remote', 'offsite:bucket/loja', '--now-epoch', nowEpoch]);
  runQueue([
   'mark-failed',
   '--backup-dir', backupDir,
   '--stamp', oldPending,
   '--error', 'dial tcp failed RCLONE_CONFIG_OFFSITE_SECRET_ACCESS_KEY=SuperSecret123 AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ',
   '--now-epoch', nowEpoch
  ]);

  // 3. Registra latestLocal somente local (mais recente, porém > 7 dias antes de nowEpoch)
  runQueue(['record-local', '--backup-dir', backupDir, '--stamp', latestLocal, '--mode', 'maintenance', '--now-epoch', nowEpoch]);

  // Fila pendente lista apenas oldPending em ordem cronológica
  const pendingList = runQueue(['list-pending', '--backup-dir', backupDir]).trim().split('\n').filter(Boolean);
  assert.deepEqual(pendingList, [oldPending]);

  // state.json e pending/*.json têm permissão 600 e ZERO segredos
  const statePath = join(backupDir, 'state.json');
  const pendingPath = join(backupDir, 'pending', `${oldPending}.json`);
  assert.equal(statSync(statePath).mode & 0o777, 0o600);
  assert.equal(statSync(pendingPath).mode & 0o777, 0o600);
  const rawState = readFileSync(statePath, 'utf8') + readFileSync(pendingPath, 'utf8');
  assert.doesNotMatch(rawState, /SuperSecret123/);
  assert.doesNotMatch(rawState, /AGE-SECRET-KEY-/);
  assert.match(rawState, /\[redigido\]/);

  // Status separa claramente último local vs último externo verificado vs pendentes
  const st = JSON.parse(runQueue(['status', '--backup-dir', backupDir, '--json']));
  assert.equal(st.lastLocal.stamp, latestLocal);
  assert.equal(st.lastLocal.mode, 'maintenance');
  assert.equal(st.lastOffsite.stamp, oldSynced);
  assert.equal(st.lastOffsite.checkedOneWay, true);
  assert.equal(st.pendingCount, 1);
  assert.equal(st.pending[0].stamp, oldPending);
  assert.equal(st.pending[0].attempts, 1);

  // 4. Retenção (keep-days=7): remove oldSynced, MAS preserva oldPending (pendente!) e latestLocal (última cópia íntegra!)
  const pruned = JSON.parse(runQueue(['prune', '--backup-dir', backupDir, '--keep-days', '7', '--now-epoch', nowEpoch, '--json']));
  assert.deepEqual(pruned.removed, [oldSynced]);
  assert.equal(existsSync(join(backupDir, oldSynced)), false);
  assert.equal(existsSync(join(backupDir, oldPending)), true);
  assert.equal(existsSync(join(backupDir, latestLocal)), true);

  // 5. Quando oldPending sincroniza depois, sai da fila e atualiza lastOffsite
  runQueue(['mark-synced', '--backup-dir', backupDir, '--stamp', oldPending, '--remote', 'offsite:bucket/loja/' + oldPending, '--now-epoch', nowEpoch]);
  assert.equal(runQueue(['list-pending', '--backup-dir', backupDir]).trim(), '');
  const stAfter = JSON.parse(runQueue(['status', '--backup-dir', backupDir, '--json']));
  assert.equal(stAfter.pendingCount, 0);
  assert.equal(stAfter.lastOffsite.stamp, oldPending);
  assert.equal(existsSync(join(backupDir, oldPending, '.offsite-verified.json')), true);
 } finally {
  rmSync(dir, { recursive: true, force: true });
 }
});

test('preflight.sh e modelos da intranet validam backup cifrado, rejeitam chave privada no servidor e preservam modo sem WAN', () => {
 const backupExample = readFileSync(join(intranet, 'backup.env.example'), 'utf8');
 assert.match(backupExample, /RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID=REPLACE/);
 assert.doesNotMatch(backupExample, /dev-only/);

 const backupSvc = readFileSync(join(intranet, 'ops/systemd/vapt-vupt-intranet-backup.service'), 'utf8');
 const backupSvcActive = backupSvc.split('\n').filter(l => !l.trim().startsWith('#')).join('\n');
 const syncTimer = readFileSync(join(intranet, 'ops/systemd/vapt-vupt-intranet-backup-sync.timer'), 'utf8');
 assert.doesNotMatch(backupSvcActive, /network-online\.target/);
 assert.match(syncTimer, /OnBootSec=/);

 const dir = mkdtempSync(join(tmpdir(), 'vv-intranet-backup-preflight-'));
 try {
  const tlsDir = join(dir, 'tls');
  const backupDir = join(dir, 'backups');
  mkdirSync(backupDir, { recursive: true });
  execFileSync('bash', [join(intranet, 'ops/init-ca.sh'), '--dir', tlsDir, '--name', 'Backup Preflight CA', '--days', '30'], { stdio: 'pipe' });

  const validPub = 'age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p';
  const backupEnv = join(dir, 'backup.env');
  writeFileSync(backupEnv, [
   'RCLONE_CONFIG_OFFSITE_TYPE=s3',
   'RCLONE_CONFIG_OFFSITE_PROVIDER=Rclone',
   'RCLONE_CONFIG_OFFSITE_ENDPOINT=http://127.0.0.1:19000',
   'RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID=unitkey',
   'RCLONE_CONFIG_OFFSITE_SECRET_ACCESS_KEY=unitsecret',
   'RCLONE_CONFIG_OFFSITE_NO_CHECK_BUCKET=true'
  ].join('\n') + '\n');
  chmodSync(backupEnv, 0o600);

  const makeEnv = (overrides: Record<string, string>) => {
   const vals: Record<string, string> = {
    VV_PROJECT: 'vv-unit-intranet-c',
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
    VV_BACKUP_DIR: backupDir,
    VV_BACKUP_AGE_RECIPIENT: validPub,
    VV_BACKUP_REMOTE: 'offsite:vv-unit/vapt-vupt',
    ...overrides
   };
   const file = join(dir, `env-${Math.random().toString(36).slice(2)}.env`);
   writeFileSync(file, Object.entries(vals).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
   chmodSync(file, 0o600);
   return file;
  };

  const runPreflight = (envPath: string, bEnv = backupEnv) => {
   try {
    const out = execFileSync('bash', [join(intranet, 'ops/preflight.sh')], {
     env: { ...process.env, VV_ENV_FILE: envPath, VV_BACKUP_ENV_FILE: bEnv },
     encoding: 'utf8',
     stdio: 'pipe'
    });
    return { ok: true, out };
   } catch (e) {
    const err = e as { stdout?: string; stderr?: string };
    return { ok: false, out: (err.stdout ?? '') + (err.stderr ?? '') };
   }
  };

  // Configuração válida de backup (sem chave privada no servidor) -> se `age` estiver instalado, aprova; se não, só acusa age ausente
  const rValid = runPreflight(makeEnv({}));
  assert.doesNotMatch(rValid.out, /VV_BACKUP_AGE_RECIPIENT inválido/);
  assert.doesNotMatch(rValid.out, /chave privada age encontrada/);
  assert.doesNotMatch(rValid.out, /credencial de backup externo ausente/);

  // Rejeita chave pública inválida
  const rBadAge = runPreflight(makeEnv({ VV_BACKUP_AGE_RECIPIENT: 'not-an-age-key' }));
  assert.equal(rBadAge.ok, false);
  assert.match(rBadAge.out, /VV_BACKUP_AGE_RECIPIENT inválido/);

  // Rejeita destino remoto sem cifra (VV_BACKUP_AGE_RECIPIENT vazio)
  const rNoAge = runPreflight(makeEnv({ VV_BACKUP_AGE_RECIPIENT: '' }));
  assert.equal(rNoAge.ok, false);
  assert.match(rNoAge.out, /VV_BACKUP_REMOTE exige VV_BACKUP_AGE_RECIPIENT/);

  // Rejeita backup.env ausente
  const rNoBEnv = runPreflight(makeEnv({}), join(dir, 'missing.env'));
  assert.equal(rNoBEnv.ok, false);
  assert.match(rNoBEnv.out, /credencial de backup externo ausente/);

  // Rejeita chave privada age deixada dentro do diretório de backups
  const leakedKey = join(backupDir, 'age-identity.txt');
  writeFileSync(leakedKey, 'AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ\n');
  const rLeaked = runPreflight(makeEnv({}));
  assert.equal(rLeaked.ok, false);
  assert.match(rLeaked.out, /chave privada age encontrada/);
  rmSync(leakedKey);

  // ops/backup-status.sh --json devolve diagnóstico completo (incluindo validade da CA)
  const statusOut = execFileSync('bash', [join(intranet, 'ops/backup-status.sh'), '--json'], {
   env: { ...process.env, VV_ENV_FILE: makeEnv({}), VV_BACKUP_ENV_FILE: backupEnv },
   encoding: 'utf8'
  });
  const parsed = JSON.parse(statusOut);
  assert.equal(parsed.backupDir, backupDir);
  assert.equal(parsed.pendingCount, 0);
  assert.equal(typeof parsed.disk.usedPct, 'number');
  assert.ok(parsed.tlsCert && parsed.tlsCert.daysRemaining >= 28 && parsed.tlsCert.daysRemaining <= 31);
 } finally {
  rmSync(dir, { recursive: true, force: true });
 }
});
