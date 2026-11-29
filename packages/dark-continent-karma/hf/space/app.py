from __future__ import annotations

import hashlib
import html
import json
import stat
from pathlib import Path
from typing import Any

import gradio as gr


ROOT = Path(__file__).resolve().parent
MAX_FILE_BYTES = 2_000_000
MAX_MANIFEST_BYTES = 100_000
MAX_ROWS = 1_000
MAX_QUERY_CHARS = 200
ALLOWED_DATA_FILES = {
    "data/proposal-index.jsonl",
    "data/treasure-index.jsonl",
}
ALLOWED_ASSET_FILES = {
    "assets/hero-web.webp",
}


def _strict_json_object_pairs_hook(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    obj: dict[str, Any] = {}
    for key, value in pairs:
        if key in obj:
            raise RuntimeError(f"duplicate JSON key: {key}")
        obj[key] = value
    return obj


def _strict_json_loads(text: str) -> Any:
    def _reject_constant(token: str) -> Any:
        raise RuntimeError(f"disallowed JSON constant: {token}")

    return json.loads(
        text,
        object_pairs_hook=_strict_json_object_pairs_hook,
        parse_constant=_reject_constant,
    )


def _read_regular_bounded(relative_path: str, max_bytes: int) -> bytes:
    parts = relative_path.split("/")
    if not parts or any(part in {"", ".", ".."} or "\\" in part for part in parts):
        raise RuntimeError("relative path is invalid")
    cur = ROOT
    for segment in parts[:-1]:
        cur = cur / segment
        st = cur.lstat()
        if not stat.S_ISDIR(st.st_mode):
            raise RuntimeError("intermediate component is not a directory")
    candidate = cur / parts[-1]
    st = candidate.lstat()
    if not stat.S_ISREG(st.st_mode):
        raise RuntimeError("target is not a regular file")
    if st.st_size > max_bytes:
        raise RuntimeError("file exceeds bounded size")
    resolved = candidate.resolve()
    if ROOT not in resolved.parents:
        raise RuntimeError("path escaped the Space root")
    data = candidate.read_bytes()
    if len(data) > max_bytes:
        raise RuntimeError("file exceeds bounded size")
    return data


def _load_manifest() -> dict[str, Any]:
    data = _read_regular_bounded("source-manifest.json", MAX_MANIFEST_BYTES)
    manifest = _strict_json_loads(data.decode("utf-8"))
    if not isinstance(manifest, dict) or manifest.get("_format") != "kingdom.hf-space-source/0.1":
        raise RuntimeError("unsupported source manifest")
    if not isinstance(manifest.get("files"), list):
        raise RuntimeError("source manifest missing files list")
    return manifest


def _build_file_pins(manifest: dict[str, Any]) -> dict[str, dict[str, Any]]:
    pins: dict[str, dict[str, Any]] = {}
    for item in manifest["files"]:
        if not isinstance(item, dict) or not isinstance(item.get("path"), str):
            raise RuntimeError("invalid source manifest entry")
        p = item["path"]
        if p in pins:
            raise RuntimeError(f"duplicate manifest pin for {p}")
        pins[p] = item
    return pins


MANIFEST = _load_manifest()
FILE_PINS = _build_file_pins(MANIFEST)


def _read_pinned_bytes(relative_path: str, allowlist: set[str]) -> bytes:
    if relative_path not in allowlist:
        raise RuntimeError("path is not allowlisted")
    pin = FILE_PINS.get(relative_path)
    if not pin:
        raise RuntimeError("path is missing from the manifest")
    data = _read_regular_bounded(relative_path, MAX_FILE_BYTES)
    if len(data) > MAX_FILE_BYTES or len(data) != pin["bytes"]:
        raise RuntimeError("file size does not match its bounded pin")
    digest = hashlib.sha256(data).hexdigest()
    if digest != pin["sha256"]:
        raise RuntimeError("file SHA-256 does not match its pin")
    return data


def _verified_jsonl(relative_path: str) -> list[dict[str, Any]]:
    data = _read_pinned_bytes(relative_path, ALLOWED_DATA_FILES)
    text = data.decode("utf-8")
    if "\r" in text:
        raise RuntimeError("data file must use LF line endings")
    rows = []
    for line_number, line in enumerate(text.split("\n"), 1):
        if not line:
            continue
        if len(rows) >= MAX_ROWS:
            raise RuntimeError("data file exceeds the row cap")
        value = _strict_json_loads(line)
        if not isinstance(value, dict):
            raise RuntimeError(f"row {line_number} is not an object")
        rows.append(value)
    return rows


def _verified_hero_path() -> str:
    _read_pinned_bytes("assets/hero-web.webp", ALLOWED_ASSET_FILES)
    return str(ROOT / "assets/hero-web.webp")


HERO_IMAGE_PATH = _verified_hero_path()
TREASURES = _verified_jsonl("data/treasure-index.jsonl")
PROPOSAL_INDEX = _verified_jsonl("data/proposal-index.jsonl")
TREASURE_BY_REPO = {row["subject"]["repo_id"]: row for row in TREASURES}
PHASES = ["all", *sorted({row["phase"]["id"] for row in TREASURES})]
CABINETS = ["all", *sorted({row["admission"]["cabinet"] for row in TREASURES})]
REPOS = sorted(TREASURE_BY_REPO)


def _md_escape(value: Any) -> str:
    text = str(value).replace("\r", " ").replace("\n", " ")
    return html.escape(text, quote=True).replace("`", "\\`").replace("[", "\\[").replace("]", "\\]")


def list_treasures(phase: str, cabinet: str, query: str) -> list[list[Any]]:
    safe_phase = phase if isinstance(phase, str) else "all"
    safe_cabinet = cabinet if isinstance(cabinet, str) else "all"
    safe_query = query[:MAX_QUERY_CHARS] if isinstance(query, str) else ""
    needle = safe_query.strip().casefold()
    rows = []
    for item in TREASURES:
        if safe_phase != "all" and item["phase"]["id"] != safe_phase:
            continue
        if safe_cabinet != "all" and item["admission"]["cabinet"] != safe_cabinet:
            continue
        searchable = " ".join(
            [
                item["subject"]["repo_id"],
                item["treasure"]["overlooked_signal"],
                *item["admission"]["reason_codes"],
            ]
        ).casefold()
        if needle and needle not in searchable:
            continue
        rows.append(
            [
                item["rank"],
                item["subject"]["repo_id"],
                item["phase"]["id"],
                item["admission"]["cabinet"],
                item["subject"]["visibility"],
                item["subject"]["license_observed"],
                item["dark_continent"]["recommendation"],
            ]
        )
    return rows


def show_treasure(repo_id: str) -> str:
    if not isinstance(repo_id, str):
        return json.dumps({"error": "unknown allowlisted repository"}, indent=2)
    item = TREASURE_BY_REPO.get(repo_id)
    if item is None:
        return json.dumps({"error": "unknown allowlisted repository"}, indent=2)
    return json.dumps(item, indent=2, ensure_ascii=False)


def compare_conflicts(left_repo: str, right_repo: str) -> str:
    if not isinstance(left_repo, str) or not isinstance(right_repo, str):
        return "Unknown allowlisted repository."
    left = TREASURE_BY_REPO.get(left_repo)
    right = TREASURE_BY_REPO.get(right_repo)
    if left is None or right is None:
        return "Unknown allowlisted repository."
    shared = sorted(
        set(left["admission"]["reason_codes"])
        & set(right["admission"]["reason_codes"])
    )
    shared_text = ", ".join(_md_escape(code) for code in shared) if shared else "none"
    return (
        f"### {_md_escape(left_repo)}\n"
        f"- Cabinet: `{_md_escape(left['admission']['cabinet'])}`\n"
        f"- Consequence: `{_md_escape(left['karma']['consequence'])}`\n"
        f"- Signal: {_md_escape(left['treasure']['overlooked_signal'])}\n\n"
        f"### {_md_escape(right_repo)}\n"
        f"- Cabinet: `{_md_escape(right['admission']['cabinet'])}`\n"
        f"- Consequence: `{_md_escape(right['karma']['consequence'])}`\n"
        f"- Signal: {_md_escape(right['treasure']['overlooked_signal'])}\n\n"
        f"Shared reason codes: `{shared_text}`\n\n"
        "Comparison is advisory metadata. It does not merge, rank, authorize, or verify a wall."
    )


with gr.Blocks(title="KINGDOM Dark Continent Cartographer", analytics_enabled=False) as demo:
    gr.Markdown(
        "# 🗺️ KINGDOM Dark Continent Cartographer\n"
        "Commit-pinned metadata only. Every proposal is provisional; every wall is unverified."
    )
    gr.Image(
        value=HERO_IMAGE_PATH,
        interactive=False,
        show_label=False,
        height=360,
    )
    with gr.Tab("Phase atlas"):
        with gr.Row():
            phase_input = gr.Dropdown(PHASES, value="all", label="Training phase")
            cabinet_input = gr.Dropdown(CABINETS, value="all", label="Risk cabinet")
            query_input = gr.Textbox(label="Search metadata", max_lines=1, max_length=MAX_QUERY_CHARS)
        search_button = gr.Button("Filter", variant="primary")
        table = gr.Dataframe(
            headers=["Rank", "Repository", "Phase", "Cabinet", "Visibility", "License", "Decision"],
            value=list_treasures("all", "all", ""),
            interactive=False,
        )
        search_button.click(list_treasures, [phase_input, cabinet_input, query_input], table)
    with gr.Tab("Provenance"):
        repo_input = gr.Dropdown(REPOS, value=REPOS[0], label="Pinned dataset")
        show_button = gr.Button("Show exact record")
        record_output = gr.Code(language="json", label="Metadata-only record")
        show_button.click(show_treasure, repo_input, record_output)
    with gr.Tab("Conflict comparison"):
        with gr.Row():
            left_input = gr.Dropdown(REPOS, value=REPOS[0], label="Left")
            right_input = gr.Dropdown(REPOS, value=REPOS[1], label="Right")
        compare_button = gr.Button("Compare risk gates")
        compare_output = gr.Markdown()
        compare_button.click(compare_conflicts, [left_input, right_input], compare_output)
    gr.Markdown(
        f"Loaded {len(TREASURES)} treasure records and {len(PROPOSAL_INDEX)} proposal-index rows. "
        "No app-initiated outbound runtime network or model call; no app file-input/upload "
        "consumer, graph-write, reward, trade, or Crown path."
    )


if __name__ == "__main__":
    demo.launch(mcp_server=False, show_error=False)
