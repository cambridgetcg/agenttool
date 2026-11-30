#!/usr/bin/env python3
"""
Hosted-runner BitTorrent rehearsal harness and offline BEP 27 helper for
transport-hints/v1 (P5, D3, D4).

Hard execution boundary (owner decision D3, 2026-11-28):
  - Real BitTorrent clients (`run-libtorrent`, `run-cli-client`) run ONLY on
    Linux GitHub-hosted runners (`GITHUB_ACTIONS=true`, `sys.platform == linux`,
    explicit `--i-am-on-github-hosted-runner` flag). Any attempt to invoke a
    client locally or on macOS is refused immediately before importing
    `libtorrent` or executing any client binary.
  - Pure offline commands (`--offline-self-test`, `build-bep27-private`,
    `render-summary`) open zero sockets and run zero BitTorrent clients.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import urllib.parse
from pathlib import Path
from typing import Any, Dict, List, Mapping, Optional, Sequence, Tuple

MAX_BENCODE_DEPTH = 32
QBITTORRENT_MIN_VERSION = (5, 3, 0)
URL_RE = re.compile(r"https?://[^\s\"'<>]+", re.IGNORECASE)
SEMVER_RE = re.compile(r"(?<![0-9.])v?(\d+)\.(\d+)\.(\d+)\b", re.IGNORECASE)
FORBIDDEN_TORRENT_TOP_KEYS = (b"announce", b"announce-list", b"nodes")


# ---------------------------------------------------------------------------
# URL sanitization


def sanitize_url(raw_url: str) -> str:
    try:
        parsed = urllib.parse.urlsplit(raw_url)
    except ValueError:
        return "[invalid-url]"
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return "[non-http-url]"
    netloc = parsed.hostname
    if ":" in netloc and not netloc.startswith("["):
        netloc = f"[{netloc}]"
    if parsed.port is not None:
        netloc = f"{netloc}:{parsed.port}"
    return urllib.parse.urlunsplit((parsed.scheme, netloc, parsed.path, "", ""))


def sanitize_urls_in_text(text: str) -> str:
    return URL_RE.sub(lambda match: sanitize_url(match.group(0)), text)


# ---------------------------------------------------------------------------
# Strict canonical bencode codec (BEP 3)


class BencodeError(ValueError):
    """Raised on malformed or non-canonical bencode input."""


def _decode_at(data: bytes, idx: int, depth: int) -> Tuple[Any, int]:
    if depth > MAX_BENCODE_DEPTH:
        raise BencodeError("bencode nesting exceeds limit")
    if idx >= len(data):
        raise BencodeError("unexpected end of bencode input")
    token = data[idx : idx + 1]

    if token == b"i":
        end = data.find(b"e", idx + 1)
        if end == -1:
            raise BencodeError("unterminated bencode integer")
        raw_num = data[idx + 1 : end]
        if not raw_num:
            raise BencodeError("empty bencode integer")
        if raw_num == b"-0":
            raise BencodeError("non-canonical -0 integer")
        if raw_num.startswith(b"-"):
            digits = raw_num[1:]
            if not digits or not digits.isdigit() or digits.startswith(b"0"):
                raise BencodeError("malformed negative bencode integer")
        else:
            if not raw_num.isdigit() or (len(raw_num) > 1 and raw_num.startswith(b"0")):
                raise BencodeError("malformed bencode integer")
        return int(raw_num.decode("ascii")), end + 1

    if token == b"l":
        items: List[Any] = []
        pos = idx + 1
        while pos < len(data) and data[pos : pos + 1] != b"e":
            item, pos = _decode_at(data, pos, depth + 1)
            items.append(item)
        if pos >= len(data):
            raise BencodeError("unterminated bencode list")
        return items, pos + 1

    if token == b"d":
        result: Dict[bytes, Any] = {}
        pos = idx + 1
        prev_key: Optional[bytes] = None
        while pos < len(data) and data[pos : pos + 1] != b"e":
            key, pos = _decode_at(data, pos, depth + 1)
            if not isinstance(key, bytes):
                raise BencodeError("bencode dict key must be bytes")
            if prev_key is not None and key <= prev_key:
                raise BencodeError("bencode dict keys must be strictly sorted and unique")
            val, pos = _decode_at(data, pos, depth + 1)
            result[key] = val
            prev_key = key
        if pos >= len(data):
            raise BencodeError("unterminated bencode dict")
        return result, pos + 1

    if token.isdigit():
        colon = data.find(b":", idx)
        if colon == -1:
            raise BencodeError("missing colon in bencode byte string")
        raw_len = data[idx:colon]
        if not raw_len.isdigit() or (len(raw_len) > 1 and raw_len.startswith(b"0")):
            raise BencodeError("non-canonical byte string length")
        length = int(raw_len.decode("ascii"))
        start = colon + 1
        end = start + length
        if end > len(data):
            raise BencodeError("bencode byte string truncated")
        return data[start:end], end

    raise BencodeError(f"unexpected bencode token {token!r} at offset {idx}")


def bdecode(data: bytes) -> Any:
    if not isinstance(data, (bytes, bytearray)):
        raise BencodeError("bdecode input must be bytes")
    raw = bytes(data)
    value, end = _decode_at(raw, 0, 0)
    if end != len(raw):
        raise BencodeError("trailing bytes after bencode value")
    return value


def bencode(value: Any) -> bytes:
    if isinstance(value, bool):
        raise BencodeError("bool is not a valid bencode value; use int")
    if isinstance(value, int):
        return b"i" + str(value).encode("ascii") + b"e"
    if isinstance(value, (bytes, bytearray)):
        raw = bytes(value)
        return str(len(raw)).encode("ascii") + b":" + raw
    if isinstance(value, list):
        return b"l" + b"".join(bencode(item) for item in value) + b"e"
    if isinstance(value, dict):
        parts = [b"d"]
        for key in sorted(value.keys()):
            if not isinstance(key, bytes):
                raise BencodeError("bencode dict key must be bytes")
            parts.append(bencode(key))
            parts.append(bencode(value[key]))
        parts.append(b"e")
        return b"".join(parts)
    raise BencodeError(f"unsupported bencode type: {type(value).__name__}")


def make_bep27_private_torrent(torrent_bytes: bytes) -> Tuple[bytes, Dict[str, Any]]:
    """
    Build a BEP 27 `private: 1` trackerless web-seed-only variant from a
    single-file-hybrid/1 .torrent (owner decision D4, 2026-11-28).
    """
    decoded = bdecode(torrent_bytes)
    if not isinstance(decoded, dict) or b"info" not in decoded or not isinstance(decoded[b"info"], dict):
        raise BencodeError("torrent must be a bencoded dict containing an info dict")
    for forbidden in FORBIDDEN_TORRENT_TOP_KEYS:
        if forbidden in decoded:
            raise BencodeError(f"refused: tracker/node key {forbidden.decode('ascii')} must not be present")

    orig_info = decoded[b"info"]
    orig_info_encoded = bencode(orig_info)
    orig_btih = hashlib.sha1(orig_info_encoded).hexdigest()
    orig_v2 = hashlib.sha256(orig_info_encoded).hexdigest()
    orig_btmh = "1220" + orig_v2

    new_info = dict(orig_info)
    new_info[b"private"] = 1
    new_info_encoded = bencode(new_info)
    new_btih = hashlib.sha1(new_info_encoded).hexdigest()
    new_v2 = hashlib.sha256(new_info_encoded).hexdigest()
    new_btmh = "1220" + new_v2

    if new_btih == orig_btih or new_btmh == orig_btmh:
        raise BencodeError("BEP 27 private=1 must produce distinct v1 and v2 infohashes")

    new_top = dict(decoded)
    new_top[b"info"] = new_info
    out_bytes = bencode(new_top)

    # Round-trip verify canonical encoding
    verify = bdecode(out_bytes)
    assert isinstance(verify, dict) and verify[b"info"][b"private"] == 1

    url_list_raw = verify.get(b"url-list", [])
    url_list_sanitized: List[str] = []
    if isinstance(url_list_raw, list):
        url_list_sanitized = [sanitize_url(u.decode("utf-8", errors="replace")) for u in url_list_raw if isinstance(u, bytes)]
    elif isinstance(url_list_raw, bytes):
        url_list_sanitized = [sanitize_url(url_list_raw.decode("utf-8", errors="replace"))]

    summary: Dict[str, Any] = {
        "bep27_private": 1,
        "trackerless": True,
        "original_btih": orig_btih,
        "original_btmh": orig_btmh,
        "private_btih": new_btih,
        "private_btmh": new_btmh,
        "info_keys_sorted": [k.decode("ascii", errors="replace") for k in sorted(new_info.keys())],
        "has_piece_layers": b"piece layers" in verify,
        "url_list": url_list_sanitized,
        "torrent_size": len(out_bytes),
        "torrent_sha256": hashlib.sha256(out_bytes).hexdigest(),
    }
    return out_bytes, summary


# ---------------------------------------------------------------------------
# D3 Hosted-runner execution guard & settings packs


def check_hosted_runner_guard(
    explicit_flag: bool,
    env: Mapping[str, str],
    platform_name: str,
) -> None:
    if not explicit_flag:
        raise RuntimeError(
            "REFUSED (D3): pass --i-am-on-github-hosted-runner explicitly; "
            "real BitTorrent clients are forbidden outside GitHub-hosted runners"
        )
    if env.get("GITHUB_ACTIONS") != "true":
        raise RuntimeError(
            "REFUSED (D3): GITHUB_ACTIONS must equal 'true'; "
            "real BitTorrent clients never run on local operator machines"
        )
    if not platform_name.startswith("linux"):
        raise RuntimeError(
            f"REFUSED (D3): unsupported platform '{platform_name}'; "
            "real BitTorrent clients are restricted to Linux GitHub-hosted runners only (never macOS)"
        )


def build_libtorrent_settings_pack() -> Dict[str, Any]:
    """Strict zero-discovery, download-only, web-seed-only libtorrent settings."""
    return {
        "enable_dht": False,
        "enable_lsd": False,
        "enable_upnp": False,
        "enable_natpmp": False,
        "enable_incoming_tcp": False,
        "enable_incoming_utp": False,
        "enable_outgoing_utp": False,
        "enable_outgoing_tcp": True,
        "listen_interfaces": "127.0.0.1:0",
        "announce_to_all_trackers": False,
        "announce_to_all_tiers": False,
        "unchoke_slots_limit": 0,
        "allow_multiple_connections_per_ip": False,
        "connections_limit": 8,
        "urlseed_wait_retry": 5,
        "urlseed_timeout": 20,
        "urlseed_max_request_bytes": 1048576,
    }


def classify_libtorrent_outcome(
    *,
    lt_version: str,
    finished: bool,
    sha256_match: bool,
    size_match: bool,
    non_webseed_peer_count: int,
    total_payload_upload: int,
    url_seed_alerts: Sequence[str],
) -> Tuple[str, str]:
    if non_webseed_peer_count > 0:
        return ("fail", f"non-web-seed BitTorrent wire peer observed ({non_webseed_peer_count})")
    if total_payload_upload > 0:
        return ("fail", f"unexpected payload upload observed ({total_payload_upload} bytes)")
    if finished and sha256_match and size_match:
        return ("pass", "completed from web seed with zero BT peers, zero upload, and matching SHA-256")
    if finished and not (sha256_match and size_match):
        return ("fail", "downloaded file size or SHA-256 mismatch")
    if lt_version.startswith("2.1.1"):
        detail = (
            "libtorrent 2.1.1 did not finish from the web seed before timeout; "
            "2.1.1 predates libtorrent 2.1.2's v2 web-seed fix and post-2.1.2 redirect-slot work"
        )
        if url_seed_alerts:
            detail += f" (observed {len(url_seed_alerts)} url_seed alert(s))"
        return ("known_pre_2_1_2_webseed_defect", detail)
    return ("fail", "did not finish from web seed before timeout")


def parse_semver_tuple(version_text: str) -> Optional[Tuple[int, int, int]]:
    match = SEMVER_RE.search(version_text)
    if not match:
        return None
    return (int(match.group(1)), int(match.group(2)), int(match.group(3)))


def sha256_file(path: Path) -> Tuple[str, int]:
    digest = hashlib.sha256()
    size = 0
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(65536)
            if not chunk:
                break
            digest.update(chunk)
            size += len(chunk)
    return digest.hexdigest(), size


def inspect_binary(binary_path: str) -> Dict[str, Any]:
    resolved = Path(binary_path).resolve()
    binary_sha256, binary_size = sha256_file(resolved)
    info: Dict[str, Any] = {
        "binary_path": str(resolved),
        "binary_sha256": binary_sha256,
        "binary_size": binary_size,
        "linked_libtorrent": None,
    }
    ldd_bin = shutil.which("ldd")
    if ldd_bin:
        proc = subprocess.run([ldd_bin, str(resolved)], capture_output=True, text=True, check=False)
        for line in proc.stdout.splitlines():
            if "libtorrent-rasterbar" in line:
                parts = line.strip().split("=>")
                so_path_str: Optional[str] = None
                if len(parts) == 2:
                    token = parts[1].strip().split(" ")[0]
                    if token and Path(token).is_file():
                        so_path_str = str(Path(token).resolve())
                lt_info: Dict[str, Any] = {"ldd_line": line.strip(), "so_path": so_path_str}
                if so_path_str:
                    so_sha, _ = sha256_file(Path(so_path_str))
                    lt_info["so_sha256"] = so_sha
                info["linked_libtorrent"] = lt_info
                break
    return info


# ---------------------------------------------------------------------------
# Hosted-runner execution: Round 1 (libtorrent)


def run_libtorrent_command(args: argparse.Namespace) -> int:
    check_hosted_runner_guard(args.i_am_on_github_hosted_runner, os.environ, sys.platform)

    import libtorrent as lt  # noqa: PLC0415 (lazy import strictly after D3 guard)

    torrent_path = Path(args.torrent).resolve()
    torrent_bytes = torrent_path.read_bytes()
    decoded = bdecode(torrent_bytes)
    expected_name = decoded[b"info"][b"name"].decode("utf-8")

    desired_settings = build_libtorrent_settings_pack()
    alert_mask = (
        lt.alert.category_t.error_notification
        | lt.alert.category_t.status_notification
        | lt.alert.category_t.peer_notification
        | lt.alert.category_t.tracker_notification
    )
    desired_settings["alert_mask"] = alert_mask

    session = lt.session(desired_settings)
    effective_raw = session.get_settings()
    safety_keys = (
        "enable_dht",
        "enable_lsd",
        "enable_upnp",
        "enable_natpmp",
        "enable_incoming_tcp",
        "enable_incoming_utp",
        "enable_outgoing_utp",
        "enable_outgoing_tcp",
        "listen_interfaces",
        "announce_to_all_trackers",
        "announce_to_all_tiers",
        "unchoke_slots_limit",
        "connections_limit",
    )
    effective_settings = {k: effective_raw.get(k) for k in safety_keys}
    print(f"[libtorrent {lt.__version__}] effective settings: {json.dumps(effective_settings, sort_keys=True)}")

    for false_key in (
        "enable_dht",
        "enable_lsd",
        "enable_upnp",
        "enable_natpmp",
        "enable_incoming_tcp",
        "enable_incoming_utp",
        "enable_outgoing_utp",
    ):
        if effective_settings.get(false_key) is not False:
            raise RuntimeError(f"effective libtorrent setting {false_key} was not False: {effective_settings.get(false_key)!r}")
    if effective_settings.get("unchoke_slots_limit") != 0:
        raise RuntimeError(f"effective unchoke_slots_limit was not 0: {effective_settings.get('unchoke_slots_limit')!r}")

    tmp_base = os.environ.get("RUNNER_TEMP") or None
    tmp_dir = Path(tempfile.mkdtemp(prefix="th-p5-lt-", dir=tmp_base))
    started = time.monotonic()
    finished = False
    max_non_webseed_peers = 0
    max_total_peers = 0
    total_payload_upload = 0
    url_seed_alerts: List[str] = []
    other_error_alerts: List[str] = []
    downloaded_sha256: Optional[str] = None
    downloaded_size: Optional[int] = None

    try:
        ti = lt.torrent_info(str(torrent_path))
        params = lt.add_torrent_params()
        params.ti = ti
        params.save_path = str(tmp_dir)
        handle = session.add_torrent(params)

        deadline = started + float(args.timeout)
        while time.monotonic() < deadline:
            st = handle.status()
            peers = handle.get_peer_info()
            non_webseed = 0
            for peer in peers:
                conn_type = getattr(peer, "connection_type", 0)
                if conn_type == 0:
                    non_webseed += 1
            if non_webseed > max_non_webseed_peers:
                max_non_webseed_peers = non_webseed
            if len(peers) > max_total_peers:
                max_total_peers = len(peers)
            if st.total_payload_upload > total_payload_upload:
                total_payload_upload = int(st.total_payload_upload)

            for alert in session.pop_alerts():
                alert_name = type(alert).__name__
                msg = sanitize_urls_in_text(alert.message())
                if "url_seed" in alert_name:
                    if len(url_seed_alerts) < 20:
                        url_seed_alerts.append(f"{alert_name}: {msg}")
                elif "error" in alert_name or "tracker" in alert_name:
                    if len(other_error_alerts) < 20:
                        other_error_alerts.append(f"{alert_name}: {msg}")

            if st.is_seeding or st.is_finished:
                finished = True
                handle.pause()
                session.remove_torrent(handle)
                break
            time.sleep(0.2)

        if not finished:
            try:
                handle.pause()
                session.remove_torrent(handle)
            except Exception:
                pass

        elapsed_seconds = round(time.monotonic() - started, 2)
        target_file = tmp_dir / expected_name
        if finished and target_file.is_file():
            downloaded_sha256, downloaded_size = sha256_file(target_file)
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)

    sha256_match = downloaded_sha256 == args.expected_sha256
    size_match = downloaded_size == int(args.expected_size)
    status, reason = classify_libtorrent_outcome(
        lt_version=str(lt.__version__),
        finished=finished,
        sha256_match=sha256_match,
        size_match=size_match,
        non_webseed_peer_count=max_non_webseed_peers,
        total_payload_upload=total_payload_upload,
        url_seed_alerts=url_seed_alerts,
    )

    report: Dict[str, Any] = {
        "client": "python-libtorrent",
        "version": str(lt.__version__),
        "label": args.label,
        "variant": args.variant,
        "artifact": expected_name,
        "expected_size": int(args.expected_size),
        "expected_sha256": args.expected_sha256,
        "downloaded_size": downloaded_size,
        "downloaded_sha256": downloaded_sha256,
        "size_match": size_match,
        "sha256_match": sha256_match,
        "finished": finished,
        "seconds": elapsed_seconds,
        "max_non_webseed_peers": max_non_webseed_peers,
        "max_total_peers": max_total_peers,
        "total_payload_upload": total_payload_upload,
        "effective_settings": effective_settings,
        "url_seed_alerts": url_seed_alerts,
        "other_error_alerts": other_error_alerts,
        "status": status,
        "reason": reason,
    }
    Path(args.out_json).write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, indent=2))
    return 0 if status == "pass" else (3 if status == "known_pre_2_1_2_webseed_defect" else 1)


# ---------------------------------------------------------------------------
# Hosted-runner execution: Round 2 CLI clients


def _terminate_process(proc: subprocess.Popen[str]) -> None:
    if proc.poll() is not None:
        return
    try:
        proc.send_signal(signal.SIGTERM)
        proc.wait(timeout=5)
    except Exception:
        try:
            proc.kill()
            proc.wait(timeout=5)
        except Exception:
            pass


def run_cli_client_command(args: argparse.Namespace) -> int:
    check_hosted_runner_guard(args.i_am_on_github_hosted_runner, os.environ, sys.platform)

    client_name = args.client
    binary_map = {
        "aria2": "aria2c",
        "transmission": "transmission-cli",
        "qbittorrent-nox": "qbittorrent-nox",
    }
    binary_name = binary_map[client_name]
    binary_path = shutil.which(binary_name)

    torrent_path = Path(args.torrent).resolve()
    decoded = bdecode(torrent_path.read_bytes())
    expected_name = decoded[b"info"][b"name"].decode("utf-8")

    if not binary_path:
        report = {
            "client": client_name,
            "version": "not-installed",
            "label": args.label,
            "variant": args.variant,
            "artifact": expected_name,
            "expected_size": int(args.expected_size),
            "expected_sha256": args.expected_sha256,
            "downloaded_size": None,
            "downloaded_sha256": None,
            "size_match": False,
            "sha256_match": False,
            "finished": False,
            "seconds": 0.0,
            "status": "not_installed",
            "reason": f"{binary_name} is not installed on this runner",
        }
        Path(args.out_json).write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(report, indent=2))
        return 0 if args.allow_missing else 1

    bin_info = inspect_binary(binary_path)
    ver_proc = subprocess.run([binary_path, "--version"], capture_output=True, text=True, check=False)
    version_line = (ver_proc.stdout or ver_proc.stderr).strip().splitlines()[0] if (ver_proc.stdout or ver_proc.stderr).strip() else "unknown"
    parsed_ver = parse_semver_tuple(version_line)

    if client_name == "qbittorrent-nox":
        if parsed_ver is None or parsed_ver < QBITTORRENT_MIN_VERSION:
            report = {
                "client": client_name,
                "version": version_line,
                "binary_info": bin_info,
                "label": args.label,
                "variant": args.variant,
                "artifact": expected_name,
                "expected_size": int(args.expected_size),
                "expected_sha256": args.expected_sha256,
                "downloaded_size": None,
                "downloaded_sha256": None,
                "size_match": False,
                "sha256_match": False,
                "finished": False,
                "seconds": 0.0,
                "status": "skipped_below_minimum_version",
                "reason": (
                    f"refused to execute qbittorrent-nox {version_line}; "
                    f"minimum recorded safe version is {'.'.join(str(x) for x in QBITTORRENT_MIN_VERSION)}"
                ),
            }
            Path(args.out_json).write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
            print(json.dumps(report, indent=2))
            return 0 if args.allow_missing else 1

    tmp_base = os.environ.get("RUNNER_TEMP") or None
    tmp_dir = Path(tempfile.mkdtemp(prefix=f"th-p5-{client_name}-", dir=tmp_base))
    dl_dir = tmp_dir / "dl"
    cfg_dir = tmp_dir / "cfg"
    dl_dir.mkdir(parents=True, exist_ok=True)
    cfg_dir.mkdir(parents=True, exist_ok=True)
    sentinel = tmp_dir / "done.flag"

    started = time.monotonic()
    finished = False
    downloaded_sha256: Optional[str] = None
    downloaded_size: Optional[int] = None
    stdout_tail = ""
    stderr_tail = ""
    exit_code: Optional[int] = None

    try:
        if client_name == "aria2":
            cmd = [
                binary_path,
                "--no-conf",
                f"--dir={dl_dir}",
                "--enable-dht=false",
                "--enable-dht6=false",
                "--enable-peer-exchange=false",
                "--bt-enable-lpd=false",
                "--seed-time=0",
                "--bt-stop-timeout=45",
                "--max-tries=3",
                "--timeout=30",
                "--connect-timeout=15",
                "--allow-overwrite=true",
                "--summary-interval=0",
                str(torrent_path),
            ]
            proc = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=int(args.timeout),
                check=False,
            )
            exit_code = proc.returncode
            stdout_tail = sanitize_urls_in_text(proc.stdout[-2000:])
            stderr_tail = sanitize_urls_in_text(proc.stderr[-2000:])
            finished = exit_code == 0 and (dl_dir / expected_name).is_file()

        elif client_name == "transmission":
            hook = tmp_dir / "finish.sh"
            hook.write_text(f"#!/bin/sh\ntouch {sentinel}\n", encoding="utf-8")
            hook.chmod(0o755)
            settings = {
                "dht-enabled": False,
                "pex-enabled": False,
                "lpd-enabled": False,
                "port-forwarding-enabled": False,
                "utp-enabled": False,
                "speed-limit-up": 0,
                "speed-limit-up-enabled": True,
                "ratio-limit": 0,
                "ratio-limit-enabled": True,
                "download-dir": str(dl_dir),
            }
            (cfg_dir / "settings.json").write_text(json.dumps(settings, indent=2) + "\n", encoding="utf-8")
            cmd = [
                binary_path,
                "-g",
                str(cfg_dir),
                "-w",
                str(dl_dir),
                "-f",
                str(hook),
                str(torrent_path),
            ]
            proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            deadline = started + float(args.timeout)
            while time.monotonic() < deadline:
                if sentinel.exists():
                    finished = True
                    break
                if proc.poll() is not None:
                    break
                time.sleep(0.25)
            _terminate_process(proc)
            out, err = proc.communicate(timeout=5)
            exit_code = proc.returncode
            stdout_tail = sanitize_urls_in_text(out[-2000:])
            stderr_tail = sanitize_urls_in_text(err[-2000:])
            if not finished and (dl_dir / expected_name).is_file():
                _, sz = sha256_file(dl_dir / expected_name)
                finished = sz == int(args.expected_size)

        elif client_name == "qbittorrent-nox":
            qb_cfg_dir = cfg_dir / "qBittorrent" / "config"
            qb_cfg_dir.mkdir(parents=True, exist_ok=True)
            conf_text = "\n".join(
                [
                    "[LegalNotice]",
                    "Accepted=true",
                    "",
                    "[BitTorrent]",
                    "Session\\DHTEnabled=false",
                    "Session\\PeXEnabled=false",
                    "Session\\LSDEnabled=false",
                    "Session\\BTProtocol=TCP",
                    "Session\\UseUPnP=false",
                    "Session\\GlobalMaxRatio=0",
                    "Session\\ShareLimitAction=Stop",
                    "Session\\MaxUploads=0",
                    f"Session\\DefaultSavePath={dl_dir}",
                    "Session\\TempPathEnabled=false",
                    "Session\\DisableAutoTMMByDefault=true",
                    "",
                    "[AutoRun]",
                    "enabled=true",
                    f"program=/bin/sh -c 'touch {sentinel}'",
                    "",
                    "[Preferences]",
                    "WebUI\\Enabled=false",
                    "Connection\\UPnP=false",
                    "Bittorrent\\DHT=false",
                    "Bittorrent\\PeX=false",
                    "Bittorrent\\LSD=false",
                    "RSS\\AutoDownloader\\EnableProcessing=false",
                    "RSS\\Session\\EnableProcessing=false",
                    "",
                ]
            )
            (qb_cfg_dir / "qBittorrent.conf").write_text(conf_text, encoding="utf-8")
            cmd = [
                binary_path,
                "--confirm-legal-notice",
                f"--profile={cfg_dir}",
                str(torrent_path),
            ]
            proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            deadline = started + float(args.timeout)
            while time.monotonic() < deadline:
                if sentinel.exists():
                    finished = True
                    break
                if proc.poll() is not None:
                    break
                time.sleep(0.25)
            _terminate_process(proc)
            out, err = proc.communicate(timeout=5)
            exit_code = proc.returncode
            stdout_tail = sanitize_urls_in_text(out[-2000:])
            stderr_tail = sanitize_urls_in_text(err[-2000:])

        elapsed_seconds = round(time.monotonic() - started, 2)
        target_file = dl_dir / expected_name
        if finished and target_file.is_file():
            downloaded_sha256, downloaded_size = sha256_file(target_file)
    except subprocess.TimeoutExpired:
        elapsed_seconds = round(time.monotonic() - started, 2)
        stderr_tail = "client process timed out"
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)

    sha256_match = downloaded_sha256 == args.expected_sha256
    size_match = downloaded_size == int(args.expected_size)
    ok = finished and sha256_match and size_match
    status = "pass" if ok else "fail"
    reason = (
        "completed from web seed with matching size and SHA-256"
        if ok
        else "client did not finish or downloaded SHA-256/size did not match"
    )

    report = {
        "client": client_name,
        "version": version_line,
        "binary_info": bin_info,
        "label": args.label,
        "variant": args.variant,
        "artifact": expected_name,
        "expected_size": int(args.expected_size),
        "expected_sha256": args.expected_sha256,
        "downloaded_size": downloaded_size,
        "downloaded_sha256": downloaded_sha256,
        "size_match": size_match,
        "sha256_match": sha256_match,
        "finished": finished,
        "seconds": elapsed_seconds,
        "exit_code": exit_code,
        "stdout_tail": stdout_tail,
        "stderr_tail": stderr_tail,
        "status": status,
        "reason": reason,
    }
    Path(args.out_json).write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, indent=2))
    return 0 if ok else 1


# ---------------------------------------------------------------------------
# Pure-offline summary rendering and self-tests


def render_summary_command(args: argparse.Namespace) -> int:
    results_dir = Path(args.results_dir)
    rows: List[Dict[str, Any]] = []
    for path in sorted(results_dir.glob("*.json")):
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict) and "client" in data and "artifact" in data:
            rows.append(data)

    blocked_packets = int(args.blocked_packets)
    lines = [
        f"## Transport Rehearsal Summary ({args.mode})",
        "",
        f"- Release tag: `{args.release_tag}`",
        f"- Egress blocked non-allowlisted packets: `{blocked_packets}`",
        "",
        "| client | version | variant | artifact | status | finished | seconds | sha256 match |",
        "|---|---|---|---|---|---|---:|---|",
    ]
    for row in rows:
        lines.append(
            f"| {row.get('client')} | {row.get('version')} | {row.get('variant', 'standard')} | "
            f"`{row.get('artifact')}` | `{row.get('status')}` | {row.get('finished')} | "
            f"{row.get('seconds')} | {row.get('sha256_match')} |"
        )
    lines.append("")
    md_text = "\n".join(lines)
    Path(args.out_md).write_text(md_text, encoding="utf-8")
    summary_payload = {
        "mode": args.mode,
        "release_tag": args.release_tag,
        "blocked_packets": blocked_packets,
        "rows": rows,
    }
    Path(args.out_json).write_text(json.dumps(summary_payload, indent=2) + "\n", encoding="utf-8")
    return 0


def build_bep27_private_command(args: argparse.Namespace) -> int:
    in_path = Path(args.in_path)
    out_path = Path(args.out_path)
    new_bytes, summary = make_bep27_private_torrent(in_path.read_bytes())
    out_path.write_bytes(new_bytes)
    if args.summary_out:
        Path(args.summary_out).write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(summary, indent=2))
    return 0


def run_offline_self_test() -> int:
    # 1. Canonical bencode round-trip and malformed input rejection
    sample = {
        b"info": {
            b"file tree": {b"sample.bin": {b"": {b"length": 16, b"pieces root": b"\x11" * 32}}},
            b"length": 16,
            b"meta version": 2,
            b"name": b"sample.bin",
            b"piece length": 16384,
            b"pieces": b"\x22" * 20,
        },
        b"url-list": [b"https://github.com/cambridgetcg/agenttool/releases/download/transport-rehearsal-1/sample.bin"],
    }
    encoded = bencode(sample)
    assert bdecode(encoded) == sample

    for bad in (b"i01e", b"i-0e", b"d1:bi1e1:ai2ee", b"4:abc", b"i1eextra"):
        try:
            bdecode(bad)
        except BencodeError:
            pass
        else:
            raise AssertionError(f"expected BencodeError for {bad!r}")

    # 2. BEP 27 private: 1 transformation
    priv_bytes, summary = make_bep27_private_torrent(encoded)
    priv_decoded = bdecode(priv_bytes)
    assert priv_decoded[b"info"][b"private"] == 1
    assert priv_decoded[b"url-list"] == sample[b"url-list"]
    assert summary["original_btih"] != summary["private_btih"]
    assert summary["original_btmh"] != summary["private_btmh"]

    # 3. D3 hosted-runner guard rejects local and macOS unconditionally
    for flag, env, plat in (
        (False, {"GITHUB_ACTIONS": "true"}, "linux"),
        (True, {}, "linux"),
        (True, {"GITHUB_ACTIONS": "true"}, "darwin"),
    ):
        try:
            check_hosted_runner_guard(flag, env, plat)
        except RuntimeError:
            pass
        else:
            raise AssertionError(f"guard failed to refuse {(flag, env, plat)!r}")
    check_hosted_runner_guard(True, {"GITHUB_ACTIONS": "true"}, "linux")

    # 4. Zero-discovery settings pack invariants
    pack = build_libtorrent_settings_pack()
    for off_key in (
        "enable_dht",
        "enable_lsd",
        "enable_upnp",
        "enable_natpmp",
        "enable_incoming_tcp",
        "enable_incoming_utp",
        "enable_outgoing_utp",
        "announce_to_all_trackers",
        "announce_to_all_tiers",
    ):
        assert pack[off_key] is False, off_key
    assert pack["unchoke_slots_limit"] == 0
    assert pack["enable_outgoing_tcp"] is True

    # 5. Outcome classification and URL sanitization
    assert classify_libtorrent_outcome(
        lt_version="2.1.1",
        finished=True,
        sha256_match=True,
        size_match=True,
        non_webseed_peer_count=0,
        total_payload_upload=0,
        url_seed_alerts=[],
    )[0] == "pass"
    assert classify_libtorrent_outcome(
        lt_version="2.1.1",
        finished=False,
        sha256_match=False,
        size_match=False,
        non_webseed_peer_count=0,
        total_payload_upload=0,
        url_seed_alerts=["url_seed_alert: 302"],
    )[0] == "known_pre_2_1_2_webseed_defect"
    assert classify_libtorrent_outcome(
        lt_version="2.1.1",
        finished=True,
        sha256_match=True,
        size_match=True,
        non_webseed_peer_count=1,
        total_payload_upload=0,
        url_seed_alerts=[],
    )[0] == "fail"

    sanitized = sanitize_urls_in_text("redirect to https://user:pw@objects.githubusercontent.com/a/b?X-Amz-Signature=secret#frag failed")
    assert "secret" not in sanitized and "pw" not in sanitized and "https://objects.githubusercontent.com/a/b" in sanitized
    assert parse_semver_tuple("qBittorrent v4.6.3") == (4, 6, 3)
    assert parse_semver_tuple("qBittorrent v5.3.0") == (5, 3, 0)

    print("transport-rehearsal-client offline self-test: PASS")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="P5 transport-hints rehearsal client harness (D3/D4)")
    parser.add_argument("--offline-self-test", action="store_true", help="Run pure-offline self-tests (zero network, zero BT clients)")
    sub = parser.add_subparsers(dest="command")

    bep27 = sub.add_parser("build-bep27-private", help="Pure-offline BEP 27 private=1 variant builder")
    bep27.add_argument("--in", dest="in_path", required=True)
    bep27.add_argument("--out", dest="out_path", required=True)
    bep27.add_argument("--summary-out", dest="summary_out")

    lt_cmd = sub.add_parser("run-libtorrent", help="Run pinned Python libtorrent client on GitHub-hosted runner only")
    lt_cmd.add_argument("--i-am-on-github-hosted-runner", action="store_true", default=False)
    lt_cmd.add_argument("--torrent", required=True)
    lt_cmd.add_argument("--expected-sha256", required=True)
    lt_cmd.add_argument("--expected-size", required=True)
    lt_cmd.add_argument("--label", default="libtorrent")
    lt_cmd.add_argument("--variant", default="standard")
    lt_cmd.add_argument("--timeout", type=int, default=120)
    lt_cmd.add_argument("--out-json", required=True)

    cli_cmd = sub.add_parser("run-cli-client", help="Run pinned CLI client (Round 2) on GitHub-hosted runner only")
    cli_cmd.add_argument("--i-am-on-github-hosted-runner", action="store_true", default=False)
    cli_cmd.add_argument("--client", choices=("aria2", "transmission", "qbittorrent-nox"), required=True)
    cli_cmd.add_argument("--torrent", required=True)
    cli_cmd.add_argument("--expected-sha256", required=True)
    cli_cmd.add_argument("--expected-size", required=True)
    cli_cmd.add_argument("--label", default="cli")
    cli_cmd.add_argument("--variant", default="standard")
    cli_cmd.add_argument("--timeout", type=int, default=120)
    cli_cmd.add_argument("--allow-missing", action="store_true", default=False)
    cli_cmd.add_argument("--out-json", required=True)

    summary_cmd = sub.add_parser("render-summary", help="Render Markdown and JSON summary table from per-run result JSONs")
    summary_cmd.add_argument("--results-dir", required=True)
    summary_cmd.add_argument("--mode", required=True)
    summary_cmd.add_argument("--release-tag", required=True)
    summary_cmd.add_argument("--blocked-packets", type=int, default=0)
    summary_cmd.add_argument("--out-md", required=True)
    summary_cmd.add_argument("--out-json", required=True)

    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.offline_self_test:
        return run_offline_self_test()
    if args.command == "build-bep27-private":
        return build_bep27_private_command(args)
    if args.command == "run-libtorrent":
        return run_libtorrent_command(args)
    if args.command == "run-cli-client":
        return run_cli_client_command(args)
    if args.command == "render-summary":
        return render_summary_command(args)
    parser.print_help(sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
