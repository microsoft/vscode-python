# Copyright (c) Microsoft Corporation. All rights reserved.
# Licensed under the MIT License.

import json
import os
import pathlib
import subprocess
import sys

import pytest


@pytest.mark.parametrize(
    ("start", "package", "run_id"),
    [
        ("subdir/", False, "test_sample.Sample.test_ok"),
        ("subdir", False, "test_sample.Sample.test_ok"),
        ("subdir", True, "subdir.test_sample.Sample.test_ok"),
    ],
)
def test_project_start_directory(
    tmp_path: pathlib.Path, start: str, run_id: str, *, package: bool
) -> None:
    """The run ID returned by project discovery must select the same test at execution."""
    folder = tmp_path / "subdir"
    folder.mkdir()
    if package:
        (folder / "__init__.py").touch()
    source = folder / "test_sample.py"
    source.write_text(
        "import unittest\nclass Sample(unittest.TestCase):\n    def test_ok(self): pass\n",
        encoding="utf-8",
    )
    scripts = pathlib.Path(__file__).parents[2]
    output = tmp_path / "results"
    ids = tmp_path / "ids"
    env = os.environ.copy()
    env.pop("MANAGE_PY_PATH", None)
    env.pop("COVERAGE_ENABLED", None)
    env.update(
        PROJECT_ROOT_PATH=str(tmp_path),
        PYTHONPATH=str(scripts),
        TEST_RUN_PIPE=str(output),
        RUN_TEST_IDS_PIPE=str(ids),
    )

    def run(script: str) -> dict:
        subprocess.run(
            [
                sys.executable,
                str(scripts / "unittestadapter" / script),
                "--udiscovery",
                "--start-directory",
                start,
            ],
            cwd=tmp_path,
            env=env,
            check=True,
            timeout=30,
        )
        payload = json.loads(output.read_bytes().split(b"\r\n\r\n", 1)[1])["params"]
        assert payload["cwd"] == str(tmp_path)
        assert payload["status"] == "success", payload.get("error")
        return payload

    node = run("discovery.py")["tests"]
    while node["type_"] != "test":
        (node,) = node["children"]
    assert node["path"] == str(source)
    assert node["runID"] == run_id
    ids.write_text(node["runID"], encoding="utf-8")
    result = run("execution.py")["result"]
    assert result[run_id]["outcome"] == "success"
