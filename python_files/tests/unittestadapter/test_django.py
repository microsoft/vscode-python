# Copyright (c) Microsoft Corporation. All rights reserved.
# Licensed under the MIT License.

import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from tests.pytestadapter.helpers import process_data_received

PROJECT = Path(__file__).parent / ".data" / "simple_django"
PYTHON_FILES = Path(__file__).parents[2]
TEST_ID = "polls.tests.QuestionModelTests.test_question_creation_and_retrieval"


def run_adapter(
    tmp_path: Path, args: list[str], test_ids: list[str] | None = None, project: Path = PROJECT
):
    # Capture the RPC stream in a file so a CLI error cannot leave a pipe reader waiting.
    output = tmp_path / "results"
    env = {
        **os.environ,
        "PYTHONPATH": str(PYTHON_FILES),
        "MANAGE_PY_PATH": str(project / "manage.py"),
        "TEST_RUN_PIPE": str(output),
    }
    script = "discovery.py"
    if test_ids is not None:
        script = "execution.py"
        ids = tmp_path / "ids.txt"
        ids.write_text("\n".join(test_ids), encoding="utf-8")
        env["RUN_TEST_IDS_PIPE"] = str(ids)

    result = subprocess.run(
        [sys.executable, PYTHON_FILES / "unittestadapter" / script, "--udiscovery", *args],
        cwd=project,
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
        check=True,
    )
    assert output.exists(), result.stderr
    return process_data_received(output.read_text(encoding="utf-8"))


@pytest.mark.parametrize(
    ("args", "expected_folders"),
    [
        (["-v", "-s", ".", "-p", "*test*.py"], ["polls"]),
        (["-v", "-s", "./polls", "-p", "test*.py"], ["polls"]),
        (["-v", "-s", ".", "-p", "*test.py"], []),
        (["-v", "0", "--start-directory=mysite", "--keepdb", "--shuffle"], []),
        (["--verbose", "mysite"], []),
    ],
)
def test_django_discovery(tmp_path: Path, args: list[str], expected_folders: list[str]) -> None:
    [payload] = run_adapter(tmp_path, args)
    assert payload["status"] == "success"
    assert [node["name"] for node in payload["tests"]["children"]] == expected_folders


@pytest.mark.parametrize(
    "args",
    [
        ["-v", "-s", ".", "-p", "*test*.py"],
        ["-v", "-s", "./polls", "-p", "test*.py"],
        ["--shuffle", "-v", "2"],
    ],
)
def test_django_selected_test(tmp_path: Path, args: list[str]) -> None:
    """Run only the selected test, preserving the order of Django options."""
    [payload] = run_adapter(tmp_path, args, [TEST_ID])
    assert payload["result"][TEST_ID]["outcome"] == "success"


def test_django_run_without_ids_respects_start_directory(tmp_path: Path) -> None:
    """An empty ID list should not cause Django to run tests outside the start directory."""
    project = shutil.copytree(PROJECT, tmp_path / "project")
    tests = project / "tests"
    tests.mkdir()
    (tests / "__init__.py").touch()
    (tests / "test_other.py").write_text(
        "from unittest import TestCase\nclass Other(TestCase):\n    def test_one(self): pass\n",
        encoding="utf-8",
    )
    args = ["-v", "-s", "./tests", "-p", "*test*.py"]
    [payload] = run_adapter(tmp_path, args, [], project)
    assert payload["result"]["tests.test_other.Other.test_one"]["outcome"] == "success"
