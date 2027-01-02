"""Contrat du générateur de notes partagé par les sept produits. Historique et inventaires synthétiques."""
from argparse import Namespace
from hashlib import sha256
import importlib.util
import json
from pathlib import Path

import pytest


SCRIPT = Path.cwd() / ".github/scripts/render_release_notes.py"
SPEC = importlib.util.spec_from_file_location("notes_m338e", SCRIPT)
notes = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(notes)
TAG = "v28.02.29.2"
PREVIOUS = "v28.02.29.1"
COMMIT, OLD = "a" * 40, "b" * 40
IMAGE = dict(service="desk", registry="ghcr", repository="ghcr.io/example/studio", platforms=["linux/amd64", "linux/arm64"])
PIN = "sha256:" + "d" * 64


@pytest.fixture
def render(tmp_path, monkeypatch):
    docs = tmp_path / "assets"
    docs.mkdir()
    def call(*, manifest=None, binaries=None, images=None, local=False, shallow=False, history=0,
             merged=False, steps=(), previous="", **override):
        def write(name, data):
            path = tmp_path / name
            path.write_text(json.dumps(data, ensure_ascii=False))
            return str(path)
        root = {"schema": "ovpt.release.v1", "slug": "example", "product_name": "Studio",
                "github_repository": "example/studio", **(manifest or {})}
        params = dict(repo_dir=str(tmp_path), manifest=write("manifest.json", root), tag=TAG, previous_tag=previous,
                      commit_sha=COMMIT, released_at="2028-03-01T01:15:00.1234001+02:00", prerelease="auto",
                      ci_run_url="", images_digests=write("images.json", images) if images is not None else "",
                      binaries=write("files.json", binaries) if binaries is not None else "",
                      assets_dir=str(docs) if local else "", out_md="", out_json="", fail_on_gate=False,
                      scout_summary="", deps_audit="")
        def git(args, cwd):
            assert cwd == tmp_path
            if args[0] == "rev-parse":
                if "--is-shallow-repository" in args:
                    return str(shallow).lower()
                if "--git-path" in args:
                    (tmp_path / "boundary").write_text(OLD + "\n")
                    return "boundary"
                return COMMIT
            if args[0] == "tag":
                return "\n".join([PREVIOUS, TAG])
            if args[0] == "rev-list":
                if "--max-parents=0" in args:
                    return OLD
                return str(int(merged or history > 0) if "--max-count=1" in args else history)
            if args[0] in ("diff", "ls-tree"):
                return "".join(("M\0" if args[0] == "diff" else "") + path + "\0" for path in steps)
            if args[0] == "log":
                if "--no-walk" in args:
                    return OLD
                return "".join(f"{n:040d}\0feat: Essai {n}\0\0" for n in range(min(history, 250)))
            raise AssertionError(args[0])
        monkeypatch.setattr(notes, "_run_git", git)
        return notes.render(Namespace(**{**params, **override}))
    return call


def test_history_boundary_and_explicit_profiles(render):
    markdown, receipt = render(manifest={"profiles": ["cloud", "airgap", "standalone"]}, history=251, shallow=True,
                               previous=None, ci_run_url="https://example.invalid/job/12")
    assert receipt["profiles"] == ["cloud", "airgap", "standalone"]
    assert receipt["tag"] == TAG and receipt["previous_tag"] == PREVIOUS and receipt["commit_sha"] == COMMIT
    assert receipt["released_at_utc"] == "2028-02-29T23:15:00.1234001Z"
    assert "250 sur 251" in markdown and "limite de profondeur" in markdown
    assert "Essai 249" in markdown and "Essai 250" not in markdown
    assert "compare/" + PREVIOUS + "..." + TAG in markdown


@pytest.mark.parametrize("merged", [True, False])
def test_no_detail_is_not_always_a_retag(render, merged):
    markdown, receipt = render(merged=merged)
    assert ("Aucun détail hors fusions" in markdown) == merged
    assert ("re-tag reproductible" in markdown) == (not merged)
    assert receipt["images"] == [] and "aucune image déclarée" in markdown


def test_partial_history_lists_all_changed_files_in_machine_receipt(render):
    paths = ["formats/" + str(i) + ".txt" for i in range(32)]
    paths[0] = "formats/0" + chr(96) + "doc.txt"
    markdown, receipt = render(steps=paths, previous=PREVIOUS, manifest={"migrations_globs": "formats/**/*.txt"})
    assert len(receipt["migrations_changed"]) == 32
    assert "+2 autres fichiers" in markdown and chr(96) * 2 in markdown


def test_explicit_and_measured_installer_share_one_size_and_name(render, tmp_path):
    data = b"demo" * 512
    binary = tmp_path / "assets/guide.bin"
    binary.write_bytes(data)
    other = tmp_path / "assets/notes.md"
    other.write_text("Old receipt")
    md, result = render(local=True, out_md=str(other), binaries=[{"name": "guide.bin", "platform": "arm64"}])
    assert result["assets"] == [dict(name="guide.bin", size_bytes=2048, sha256=sha256(data).hexdigest())]
    assert result["binaries"][0]["size_bytes"] == 2048 and result["binaries"][0]["sha256"] == sha256(data).hexdigest()
    assert "2.0 KiB" in md
    with pytest.raises(SystemExit):
        render(local=True, out_md=str(binary), binaries=[dict(name="guide.bin")])


@pytest.mark.parametrize("tag,old", [("v27.02.29.1", ""), (TAG, TAG), (TAG, "unsupported"),
                                     (TAG, "v28.03.01.0")])
def test_tag_sequence_is_ordered(render, tag, old):
    with pytest.raises(SystemExit):
        render(tag=tag, previous_tag=old)


@pytest.mark.parametrize("bad", [{"schema": "ovpt.release.v9"}, {"profiles": [""]}, {"images": {}},
                                  {"images": [{"service": ""}]}, {"images": ["wrong"]}])
def test_bad_delivery_shape_cannot_be_rendered(render, bad):
    with pytest.raises(SystemExit):
        render(manifest=bad)


@pytest.mark.parametrize("items", [4, [False], [{}], [{"name": " "}], [{"name": "desk", "size_bytes": -1}],
                                   [{"name": "desk", "size_bytes": "10 MB"}],
                                   [{"name": "desk", "size_bytes": True}],
                                   [{"name": "desk", "size_bytes": 17}, {"name": "desk", "size_bytes": 18}]])
def test_inconsistent_binary_description_is_rejected(render, items):
    with pytest.raises(SystemExit):
        render(binaries=items)


@pytest.mark.parametrize("registry,repository,prefix", [
    ("ghcr", "ghcr.io/example/studio", "ghcr.io/example/studio"),
    ("dockerhub", "example/studio", "example/studio"), ("custom", "mirror.invalid/studio", "mirror.invalid/studio"),
])
def test_airgap_names_are_consistent_with_registry_and_measurement(render, registry, repository, prefix):
    info = dict(IMAGE, registry=registry, repository=repository)
    manifest = {"images": [info]}
    pending, _ = render(manifest=manifest)
    assert "en attente" in pending
    md, receipt = render(manifest=manifest, images={"desk": {"digest": PIN, "platforms": "linux/arm64"}})
    expected = f"{prefix}:{TAG}@{PIN}"
    assert receipt["images"][0]["reference"] == expected
    assert receipt["images"][0]["platforms"] == ["linux/arm64"]
    assert expected in md and "toutes les références" in md


@pytest.mark.parametrize("pin", ["pending", "sha256:abc", 42, "  "])
def test_partial_observation_never_marks_every_image_pinned(render, pin):
    try:
        md, receipt = render(manifest={"images": [IMAGE]}, images={"desk": {"digest": pin}})
    except SystemExit:
        return
    assert "toutes les références sont épinglées" not in md, receipt["images"][0]["reference"]


def test_expected_repository_is_not_optional_for_quick_start(render):
    try:
        md, receipt = render(manifest={"images": [dict(service="blank", registry="dockerhub", digest=PIN)]})
    except SystemExit:
        return
    assert "docker pull :" not in md, receipt["images"][0]["reference"]


def test_duplicate_binary_digest_is_never_ambiguous(render):
    rows = [dict(name="guide.bin", platform="desktop", size_bytes=3, sha256=char * 64) for char in ("a", "b")]
    with pytest.raises(SystemExit):
        render(binaries=rows)


def test_pipe_in_service_label_does_not_change_table_shape(render):
    md, receipt = render(manifest={"images": [dict(IMAGE, service="desk|preview")]})
    assert receipt["images"][0]["service"] == "desk|preview"
    row = next(line for line in md.splitlines() if line.startswith("| ") and "preview" in line)
    n = len(row.replace("\\|", "").split("|")) - 2
    assert n == 5, n
