#!/usr/bin/env python3
"""Estado durável, fila de envio externo e retenção segura de backups da intranet.

Nenhuma credencial, senha ou chave privada é gravada aqui. Toda escrita usa arquivo
temporário no mesmo diretório + fsync + os.replace (chmod 600) para resistir a reinícios
e quedas abruptas de energia.
"""
import argparse
import datetime as dt
import hashlib
import json
import os
import re
import shutil
import sys
import tempfile
from pathlib import Path

STAMP_RE = re.compile(r"^20\d{6}T\d{6}Z$")
SECRET_RE = re.compile(
    r"(AGE-SECRET-KEY-[A-Za-z0-9]+|RCLONE_[A-Z0-9_]+=[^\s]+|"
    r"(?:password|secret|token|access[_-]?key)[=:\s]+\S+)",
    re.IGNORECASE,
)


def utc_now(epoch: float | None = None) -> dt.datetime:
    if epoch is not None:
        return dt.datetime.fromtimestamp(epoch, tz=dt.timezone.utc)
    return dt.datetime.now(tz=dt.timezone.utc)


def iso_utc(t: dt.datetime) -> str:
    return t.strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_stamp(stamp: str) -> dt.datetime:
    if not STAMP_RE.fullmatch(stamp):
        raise ValueError(f"carimbo inválido: {stamp}")
    return dt.datetime.strptime(stamp, "%Y%m%dT%H%M%SZ").replace(tzinfo=dt.timezone.utc)


def sanitize_error(text: str) -> str:
    clean = " ".join((text or "").split())
    clean = SECRET_RE.sub("[redigido]", clean)
    return clean[:240]


def atomic_write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent))
    try:
        os.chmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False, indent=2, sort_keys=True)
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_name, path)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def load_json(path: Path, default: dict) -> dict:
    if not path.is_file():
        return dict(default)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else dict(default)
    except (OSError, json.JSONDecodeError):
        return dict(default)


def dir_size_bytes(path: Path) -> int:
    total = 0
    for item in path.rglob("*"):
        if item.is_file():
            total += item.stat().st_size
    return total


def sums_hash(backup_path: Path) -> str:
    sums = backup_path / "SHA256SUMS"
    if not sums.is_file():
        raise FileNotFoundError(f"SHA256SUMS ausente em {backup_path}")
    return hashlib.sha256(sums.read_bytes()).hexdigest()[:16]


def load_pending(backup_dir: Path) -> list[dict]:
    pdir = backup_dir / "pending"
    if not pdir.is_dir():
        return []
    items: list[dict] = []
    for f in sorted(pdir.glob("*.json")):
        if not STAMP_RE.fullmatch(f.stem):
            continue
        item = load_json(f, {"stamp": f.stem})
        item["stamp"] = f.stem
        items.append(item)
    return items


def load_state(backup_dir: Path) -> dict:
    state = load_json(backup_dir / "state.json", {"version": 1, "lastLocal": None, "lastOffsite": None, "pending": []})
    state["version"] = 1
    state.setdefault("lastLocal", None)
    state.setdefault("lastOffsite", None)
    state["pending"] = load_pending(backup_dir)
    return state


def save_state(backup_dir: Path, state: dict) -> None:
    state["pending"] = load_pending(backup_dir)
    state["updatedAt"] = iso_utc(utc_now())
    atomic_write_json(backup_dir / "state.json", state)


def build_local_record(backup_dir: Path, stamp: str, mode: str, now: dt.datetime) -> dict:
    bdir = backup_dir / stamp
    if not bdir.is_dir():
        raise FileNotFoundError(f"diretório de backup ausente: {bdir}")
    created = parse_stamp(stamp)
    return {
        "stamp": stamp,
        "createdAt": iso_utc(created),
        "verifiedAt": iso_utc(now),
        "mode": mode,
        "sizeBytes": dir_size_bytes(bdir),
        "sha256sumsHash": sums_hash(bdir),
    }


def cmd_record_local(args: argparse.Namespace) -> int:
    bdir = Path(args.backup_dir)
    now = utc_now(args.now_epoch)
    rec = build_local_record(bdir, args.stamp, args.mode, now)
    state = load_state(bdir)
    state["lastLocal"] = rec
    save_state(bdir, state)
    return 0


def cmd_enqueue(args: argparse.Namespace) -> int:
    bdir = Path(args.backup_dir)
    now = utc_now(args.now_epoch)
    rec = build_local_record(bdir, args.stamp, args.mode, now)
    pfile = bdir / "pending" / f"{args.stamp}.json"
    existing = load_json(pfile, {})
    pending_entry = {
        "stamp": args.stamp,
        "createdAt": rec["createdAt"],
        "queuedAt": existing.get("queuedAt") or iso_utc(now),
        "mode": args.mode,
        "sizeBytes": rec["sizeBytes"],
        "sha256sumsHash": rec["sha256sumsHash"],
        "remote": args.remote or "",
        "attempts": int(existing.get("attempts", 0)),
        "lastAttemptAt": existing.get("lastAttemptAt"),
        "lastError": existing.get("lastError"),
    }
    atomic_write_json(pfile, pending_entry)
    state = load_state(bdir)
    state["lastLocal"] = rec
    save_state(bdir, state)
    return 0


def cmd_list_pending(args: argparse.Namespace) -> int:
    for item in load_pending(Path(args.backup_dir)):
        print(item["stamp"])
    return 0


def cmd_mark_failed(args: argparse.Namespace) -> int:
    bdir = Path(args.backup_dir)
    now = utc_now(args.now_epoch)
    pfile = bdir / "pending" / f"{args.stamp}.json"
    entry = load_json(pfile, {"stamp": args.stamp, "createdAt": iso_utc(parse_stamp(args.stamp)), "queuedAt": iso_utc(now)})
    entry["attempts"] = int(entry.get("attempts", 0)) + 1
    entry["lastAttemptAt"] = iso_utc(now)
    entry["lastError"] = sanitize_error(args.error)
    atomic_write_json(pfile, entry)
    state = load_state(bdir)
    save_state(bdir, state)
    return 0


def cmd_mark_synced(args: argparse.Namespace) -> int:
    bdir = Path(args.backup_dir)
    now = utc_now(args.now_epoch)
    created = parse_stamp(args.stamp)
    pfile = bdir / "pending" / f"{args.stamp}.json"
    try:
        pfile.unlink()
    except FileNotFoundError:
        pass
    stamp_dir = bdir / args.stamp
    if stamp_dir.is_dir():
        marker = {
            "stamp": args.stamp,
            "verifiedAt": iso_utc(now),
            "remote": args.remote,
            "checkedOneWay": True,
        }
        atomic_write_json(stamp_dir / ".offsite-verified.json", marker)
    state = load_state(bdir)
    state["lastOffsite"] = {
        "stamp": args.stamp,
        "createdAt": iso_utc(created),
        "verifiedAt": iso_utc(now),
        "remote": args.remote,
        "checkedOneWay": True,
    }
    save_state(bdir, state)
    return 0


def cmd_prune(args: argparse.Namespace) -> int:
    bdir = Path(args.backup_dir)
    if not bdir.is_dir():
        return 0
    now = utc_now(args.now_epoch)
    keep_days = max(0, int(args.keep_days))
    state = load_state(bdir)
    pending_stamps = {p["stamp"] for p in state["pending"]}

    valid_dirs: list[str] = []
    for child in sorted(bdir.iterdir()):
        if child.is_dir() and STAMP_RE.fullmatch(child.name) and (child / "SHA256SUMS").is_file():
            valid_dirs.append(child.name)

    protected = set(pending_stamps)
    if state.get("lastLocal") and state["lastLocal"].get("stamp"):
        protected.add(state["lastLocal"]["stamp"])
    if valid_dirs:
        protected.add(valid_dirs[-1])  # sempre preserva a cópia local íntegra mais recente
    if not valid_dirs and state.get("lastOffsite") and state["lastOffsite"].get("stamp"):
        protected.add(state["lastOffsite"]["stamp"])

    removed: list[str] = []
    kept_protected: list[str] = []
    for child in sorted(bdir.iterdir()):
        if not child.is_dir() or not STAMP_RE.fullmatch(child.name):
            continue
        age = (now - parse_stamp(child.name)).total_seconds() / 86400.0
        if age <= keep_days:
            continue
        if child.name in protected:
            kept_protected.append(child.name)
            continue
        shutil.rmtree(child)
        removed.append(child.name)

    if args.json:
        print(json.dumps({"removed": removed, "protected": kept_protected}, ensure_ascii=False))
    return 0


def cmd_status(args: argparse.Namespace) -> int:
    bdir = Path(args.backup_dir)
    state = load_state(bdir) if bdir.is_dir() else {"version": 1, "lastLocal": None, "lastOffsite": None, "pending": []}
    target = bdir if bdir.exists() else bdir.parent
    while not target.exists() and target != target.parent:
        target = target.parent
    du = shutil.disk_usage(target)
    used_pct = int(round((du.used / du.total) * 100)) if du.total else 0
    max_pct = int(args.max_disk_pct)
    report = {
        "backupDir": str(bdir),
        "lastLocal": state.get("lastLocal"),
        "lastOffsite": state.get("lastOffsite"),
        "pendingCount": len(state["pending"]),
        "pending": state["pending"],
        "disk": {
            "usedPct": used_pct,
            "freeMb": int(du.free // (1024 * 1024)),
            "totalMb": int(du.total // (1024 * 1024)),
            "maxPct": max_pct,
            "ok": used_pct < max_pct,
        },
    }
    if args.cert_not_after:
        report["tlsCert"] = {
            "path": args.cert_path or "",
            "notAfter": args.cert_not_after,
            "daysRemaining": args.cert_days_remaining,
        }
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0

    ll = report["lastLocal"]
    lo = report["lastOffsite"]
    print(f"Diretório de backups:     {report['backupDir']}")
    if ll:
        print(f"Último backup local:      {ll['stamp']} ({ll['createdAt']}, modo={ll.get('mode','?')}, {ll.get('sizeBytes',0)} bytes)")
    else:
        print("Último backup local:      nenhum registrado")
    if lo:
        print(f"Último backup externo:    {lo['stamp']} (verificado em {lo['verifiedAt']} em {lo['remote']})")
    else:
        print("Último backup externo:    nenhum verificado")
    print(f"Envios externos pendentes:{' '}{report['pendingCount']}")
    for p in report["pending"]:
        err = f" | último erro: {p['lastError']}" if p.get("lastError") else ""
        print(f"  - {p['stamp']} (criado em {p.get('createdAt','?')}, tentativas={p.get('attempts',0)}{err})")
    d = report["disk"]
    print(f"Disco:                    {d['usedPct']}% usado ({d['freeMb']} MB livres; limite < {d['maxPct']}%)")
    if "tlsCert" in report:
        c = report["tlsCert"]
        print(f"Certificado TLS/CA:       expira em {c['notAfter']} ({c['daysRemaining']} dias restantes)")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="Fila durável e estado de backups da intranet")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("record-local")
    p.add_argument("--backup-dir", required=True)
    p.add_argument("--stamp", required=True)
    p.add_argument("--mode", default="online")
    p.add_argument("--now-epoch", type=float, default=None)
    p.set_defaults(fn=cmd_record_local)

    p = sub.add_parser("enqueue")
    p.add_argument("--backup-dir", required=True)
    p.add_argument("--stamp", required=True)
    p.add_argument("--mode", default="online")
    p.add_argument("--remote", default="")
    p.add_argument("--now-epoch", type=float, default=None)
    p.set_defaults(fn=cmd_enqueue)

    p = sub.add_parser("list-pending")
    p.add_argument("--backup-dir", required=True)
    p.set_defaults(fn=cmd_list_pending)

    p = sub.add_parser("mark-failed")
    p.add_argument("--backup-dir", required=True)
    p.add_argument("--stamp", required=True)
    p.add_argument("--error", required=True)
    p.add_argument("--now-epoch", type=float, default=None)
    p.set_defaults(fn=cmd_mark_failed)

    p = sub.add_parser("mark-synced")
    p.add_argument("--backup-dir", required=True)
    p.add_argument("--stamp", required=True)
    p.add_argument("--remote", required=True)
    p.add_argument("--now-epoch", type=float, default=None)
    p.set_defaults(fn=cmd_mark_synced)

    p = sub.add_parser("prune")
    p.add_argument("--backup-dir", required=True)
    p.add_argument("--keep-days", type=int, default=7)
    p.add_argument("--now-epoch", type=float, default=None)
    p.add_argument("--json", action="store_true")
    p.set_defaults(fn=cmd_prune)

    p = sub.add_parser("status")
    p.add_argument("--backup-dir", required=True)
    p.add_argument("--max-disk-pct", type=int, default=85)
    p.add_argument("--cert-path", default="")
    p.add_argument("--cert-not-after", default="")
    p.add_argument("--cert-days-remaining", type=int, default=None)
    p.add_argument("--json", action="store_true")
    p.set_defaults(fn=cmd_status)

    args = ap.parse_args()
    return args.fn(args)


if __name__ == "__main__":
    sys.exit(main())
