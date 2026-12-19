# Copyright (c) Microsoft Corporation. All rights reserved.
# Licensed under the MIT License.
import json
import os
import pathlib
import sys
from typing import Any, Dict, List, Optional, cast

import pytest

import vscode_pytest
from tests.tree_comparison_helper import is_same_tree

from . import expected_discovery_test_output, helpers


def test_compact_discovery_payload_keeps_absolute_tree_until_return(tmp_path, monkeypatch):
    monkeypatch.setattr(vscode_pytest, "ERRORS", [])
    base_path = tmp_path / "workspace"
    test_file = base_path / "tests" / "test_sample.py"
    absolute_test_id = f"{os.fspath(test_file)}::test_case[param]"
    session_node = cast(
        "vscode_pytest.TestNode",
        {
            "name": "workspace",
            "path": base_path,
            "type_": "folder",
            "id_": os.fspath(base_path),
            "children": [
                {
                    "name": "test_sample.py",
                    "path": test_file,
                    "type_": "file",
                    "id_": os.fspath(test_file),
                    "children": [
                        {
                            "name": "test_case[param]",
                            "path": test_file,
                            "type_": "test",
                            "id_": absolute_test_id,
                            "runID": absolute_test_id,
                            "lineno": "7",
                        }
                    ],
                }
            ],
        },
    )

    payload = vscode_pytest.create_compact_discovery_payload(os.fspath(base_path), session_node)

    assert session_node["path"] == base_path
    file_node = cast("vscode_pytest.TestNode", cast("List[Any]", session_node["children"])[0])
    assert file_node is not None
    assert file_node["path"] == test_file
    test_node = cast("vscode_pytest.TestItem", cast("List[Any]", file_node["children"])[0])
    assert test_node is not None
    assert test_node["id_"] == absolute_test_id

    assert payload["pathBase"] == os.fspath(base_path)
    assert payload["idBase"] == os.fspath(base_path)
    assert payload["tests"] is not None
    compact_tests = cast("Dict[str, Any]", payload["tests"])
    assert compact_tests["path"] == "."
    assert compact_tests["id_"] == "."
    compact_file_node = cast("Dict[str, Any]", compact_tests["children"][0])
    assert compact_file_node["path"] == os.fspath(pathlib.Path("tests", "test_sample.py"))
    assert compact_file_node["id_"] == os.fspath(pathlib.Path("tests", "test_sample.py"))
    compact_test_node = cast("Dict[str, Any]", compact_file_node["children"][0])
    assert compact_test_node["path"] == os.fspath(pathlib.Path("tests", "test_sample.py"))
    assert (
        compact_test_node["id_"]
        == os.fspath(pathlib.Path("tests", "test_sample.py")) + "::test_case[param]"
    )
    assert (
        compact_test_node["runID"]
        == os.fspath(pathlib.Path("tests", "test_sample.py")) + "::test_case[param]"
    )


def test_compact_discovery_payload_keeps_paths_outside_base_absolute(tmp_path):
    base_path = tmp_path / "workspace"
    external_file = tmp_path / "external" / "test_external.py"

    assert vscode_pytest.compact_path(external_file, base_path) == os.fspath(external_file)
    assert (
        vscode_pytest.compact_test_id(f"{os.fspath(external_file)}::test_external", base_path)
        == f"{os.fspath(external_file)}::test_external"
    )


def test_compact_discovery_payload_expands_after_rpc_parsing(tmp_path):
    base_path = os.fspath(tmp_path / "workspace")
    payload = {
        "cwd": base_path,
        "status": "success",
        "payloadVersion": 2,
        "pathBase": base_path,
        "idBase": base_path,
        "tests": {
            "name": "workspace",
            "path": ".",
            "type_": "folder",
            "id_": ".",
            "children": [
                {
                    "name": "test_sample.py",
                    "path": "tests/test_sample.py",
                    "type_": "file",
                    "id_": "tests/test_sample.py",
                    "children": [
                        {
                            "name": "test_case[param]",
                            "path": "tests/test_sample.py",
                            "type_": "test",
                            "id_": "tests/test_sample.py::test_case[param]",
                            "runID": "tests/test_sample.py::test_case[param]",
                            "lineno": "7",
                        }
                    ],
                }
            ],
        },
        "error": [],
    }
    body = json.dumps({"jsonrpc": "2.0", "params": payload})
    framed_message = f"content-length: {len(body)}\r\ncontent-type: application/json\r\n\r\n{body}"
    chunked_message = "".join([framed_message[:13], framed_message[13:97], framed_message[97:]])

    parsed_payload = helpers.process_data_received(chunked_message)[0]

    assert parsed_payload["tests"]["path"] == base_path
    parsed_file_node = parsed_payload["tests"]["children"][0]
    assert parsed_file_node["path"] == os.fspath(pathlib.Path(base_path, "tests/test_sample.py"))
    parsed_test_node = parsed_file_node["children"][0]
    assert (
        parsed_test_node["id_"]
        == os.fspath(pathlib.Path(base_path, "tests/test_sample.py")) + "::test_case[param]"
    )
    assert (
        parsed_test_node["runID"]
        == os.fspath(pathlib.Path(base_path, "tests/test_sample.py")) + "::test_case[param]"
    )


def test_import_error():
    """Test pytest discovery on a file that has a pytest marker but does not import pytest.

    Copies the contents of a .txt file to a .py file in the temporary directory
    to then run pytest discovery on.

    The json should still be returned but the errors list should be present.

    Keyword arguments:
    tmp_path -- pytest fixture that creates a temporary directory.
    """
    file_path = helpers.TEST_DATA_PATH / "error_pytest_import.txt"
    with helpers.text_to_python_file(file_path) as p:
        actual: Optional[List[Dict[str, Any]]] = helpers.runner(["--collect-only", os.fspath(p)])

    assert actual
    actual_list: List[Dict[str, Any]] = actual
    if actual_list is not None:
        for actual_item in actual_list:
            assert all(item in actual_item for item in ("status", "cwd", "error"))
            assert actual_item.get("status") == "error"
            assert actual_item.get("cwd") == os.fspath(helpers.TEST_DATA_PATH)

            # Ensure that 'error' is a list and then check its length
            error_content = actual_item.get("error")
            if error_content is not None and isinstance(
                error_content, (list, tuple, str)
            ):  # You can add other types if needed
                assert len(error_content) == 2
            else:
                pytest.fail(f"{error_content} is None or not a list, str, or tuple")


def test_syntax_error(tmp_path):  # noqa: ARG001
    """Test pytest discovery on a file that has a syntax error.

    Copies the contents of a .txt file to a .py file in the temporary directory
    to then run pytest discovery on.

    The json should still be returned but the errors list should be present.

    Keyword arguments:
    tmp_path -- pytest fixture that creates a temporary directory.
    """
    # Saving some files as .txt to avoid that file displaying a syntax error for
    # the extension as a whole. Instead, rename it before running this test
    # in order to test the error handling.
    file_path = helpers.TEST_DATA_PATH / "error_syntax_discovery.txt"
    with helpers.text_to_python_file(file_path) as p:
        actual = helpers.runner(["--collect-only", os.fspath(p)])

    assert actual
    actual_list: List[Dict[str, Any]] = actual
    if actual_list is not None:
        for actual_item in actual_list:
            assert all(item in actual_item for item in ("status", "cwd", "error"))
            assert actual_item.get("status") == "error"
            assert actual_item.get("cwd") == os.fspath(helpers.TEST_DATA_PATH)

            # Ensure that 'error' is a list and then check its length
            error_content = actual_item.get("error")
            if error_content is not None and isinstance(
                error_content, (list, tuple, str)
            ):  # You can add other types if needed
                assert len(error_content) == 2
            else:
                pytest.fail(f"{error_content} is None or not a list, str, or tuple")


def test_parameterized_error_collect():
    """Tests pytest discovery on specific file that incorrectly uses parametrize.

    The json should still be returned but the errors list should be present.
    """
    file_path_str = "error_parametrize_discovery.py"
    actual = helpers.runner(["--collect-only", file_path_str])
    assert actual
    actual_list: List[Dict[str, Any]] = actual
    if actual_list is not None:
        for actual_item in actual_list:
            assert all(item in actual_item for item in ("status", "cwd", "error"))
            assert actual_item.get("status") == "error"
            assert actual_item.get("cwd") == os.fspath(helpers.TEST_DATA_PATH)

            # Ensure that 'error' is a list and then check its length
            error_content = actual_item.get("error")
            if error_content is not None and isinstance(
                error_content, (list, tuple, str)
            ):  # You can add other types if needed
                assert len(error_content) == 2
            else:
                pytest.fail(f"{error_content} is None or not a list, str, or tuple")


@pytest.mark.parametrize(
    ("file", "expected_const"),
    [
        (
            "test_param_span_class.py",
            expected_discovery_test_output.test_param_span_class_expected_output,
        ),
        (
            "test_multi_class_nest.py",
            expected_discovery_test_output.nested_classes_expected_test_output,
        ),
        (
            "same_function_new_class_param.py",
            expected_discovery_test_output.same_function_new_class_param_expected_output,
        ),
        (
            "unittest_skiptest_file_level.py",
            expected_discovery_test_output.unittest_skip_file_level_expected_output,
        ),
        (
            "param_same_name",
            expected_discovery_test_output.param_same_name_expected_output,
        ),
        (
            "parametrize_tests.py",
            expected_discovery_test_output.parametrize_tests_expected_output,
        ),
        (
            "empty_discovery.py",
            expected_discovery_test_output.empty_discovery_pytest_expected_output,
        ),
        (
            "simple_pytest.py",
            expected_discovery_test_output.simple_discovery_pytest_expected_output,
        ),
        (
            "unittest_pytest_same_file.py",
            expected_discovery_test_output.unit_pytest_same_file_discovery_expected_output,
        ),
        (
            "unittest_folder",
            expected_discovery_test_output.unittest_folder_discovery_expected_output,
        ),
        (
            "dual_level_nested_folder",
            expected_discovery_test_output.dual_level_nested_folder_expected_output,
        ),
        (
            "folder_a",
            expected_discovery_test_output.double_nested_folder_expected_output,
        ),
        (
            "text_docstring.txt",
            expected_discovery_test_output.doctest_pytest_expected_output,
        ),
        (
            "pytest_describe_plugin" + os.path.sep + "describe_only.py",
            expected_discovery_test_output.expected_describe_only_output,
        ),
        (
            "pytest_describe_plugin" + os.path.sep + "nested_describe.py",
            expected_discovery_test_output.expected_nested_describe_output,
        ),
    ],
)
def test_pytest_collect(file, expected_const):
    """Test to test pytest discovery on a variety of test files/ folder structures.

    Uses variables from expected_discovery_test_output.py to store the expected
    dictionary return. Only handles discovery and therefore already contains the arg
    --collect-only. All test discovery will succeed, be in the correct cwd, and match
    expected test output.

    Keyword arguments:
    file -- a string with the file or folder to run pytest discovery on.
    expected_const -- the expected output from running pytest discovery on the file.
    """
    actual = helpers.runner(
        [
            os.fspath(helpers.TEST_DATA_PATH / file),
            "--collect-only",
        ]
    )

    assert actual
    actual_list: List[Dict[str, Any]] = actual
    if actual_list is not None:
        actual_item = actual_list.pop(0)
        assert all(item in actual_item for item in ("status", "cwd", "error"))
        assert actual_item.get("status") == "success", (
            f"Status is not 'success', error is: {actual_item.get('error')}"
        )
        assert actual_item.get("cwd") == os.fspath(helpers.TEST_DATA_PATH)
        assert is_same_tree(
            actual_item.get("tests"),
            expected_const,
            ["id_", "lineno", "name", "runID"],
        ), (
            f"Tests tree does not match expected value. \n Expected: {json.dumps(expected_const, indent=4)}. \n Actual: {json.dumps(actual_item.get('tests'), indent=4)}"
        )


@pytest.mark.skipif(
    sys.platform == "win32",
    reason="See https://stackoverflow.com/questions/32877260/privlege-error-trying-to-create-symlink-using-python-on-windows-10",
)
def test_symlink_root_dir():
    """Test to test pytest discovery with the command line arg --rootdir specified as a symlink path.

    Discovery should succeed and testids should be relative to the symlinked root directory.
    """
    with helpers.create_symlink(helpers.TEST_DATA_PATH, "root", "symlink_folder") as (
        source,
        destination,
    ):
        assert destination.is_symlink()

        # Run pytest with the cwd being the resolved symlink path (as it will be when we run the subprocess from node).
        actual = helpers.runner_with_cwd(
            ["--collect-only", f"--rootdir={os.fspath(destination)}"], source
        )
        expected = expected_discovery_test_output.symlink_expected_discovery_output
        assert actual
        actual_list: List[Dict[str, Any]] = actual
        if actual_list is not None:
            actual_item = actual_list.pop(0)
            try:
                # Check if all requirements
                assert all(item in actual_item for item in ("status", "cwd", "error")), (
                    "Required keys are missing"
                )
                assert actual_item.get("status") == "success", "Status is not 'success'"
                assert actual_item.get("cwd") == os.fspath(destination), (
                    f"CWD does not match: {os.fspath(destination)}"
                )
                assert actual_item.get("tests") == expected, "Tests do not match expected value"
            except AssertionError as e:
                # Print the actual_item in JSON format if an assertion fails
                print(json.dumps(actual_item, indent=4))
                pytest.fail(str(e))


def test_pytest_root_dir():
    """Test to test pytest discovery with the command line arg --rootdir specified to be a subfolder of the workspace root.

    Discovery should succeed and testids should be relative to workspace root.
    """
    rd = f"--rootdir={helpers.TEST_DATA_PATH / 'root' / 'tests'}"
    actual = helpers.runner_with_cwd(
        [
            "--collect-only",
            rd,
        ],
        helpers.TEST_DATA_PATH / "root",
    )
    assert actual
    actual_list: List[Dict[str, Any]] = actual
    if actual_list is not None:
        actual_item = actual_list.pop(0)

        assert all(item in actual_item for item in ("status", "cwd", "error"))
        assert actual_item.get("status") == "success"
        assert actual_item.get("cwd") == os.fspath(helpers.TEST_DATA_PATH / "root")
        assert is_same_tree(
            actual_item.get("tests"),
            expected_discovery_test_output.root_with_config_expected_output,
            ["id_", "lineno", "name", "runID"],
        ), (
            f"Tests tree does not match expected value. \n Expected: {json.dumps(expected_discovery_test_output.root_with_config_expected_output, indent=4)}. \n Actual: {json.dumps(actual_item.get('tests'), indent=4)}"
        )


def test_pytest_config_file():
    """Test to test pytest discovery with the command line arg -c with a specified config file which changes the workspace root.

    Discovery should succeed and testids should be relative to workspace root.
    """
    actual = helpers.runner_with_cwd(
        [
            "--collect-only",
            "tests/",
        ],
        helpers.TEST_DATA_PATH / "root",
    )
    assert actual
    actual_list: List[Dict[str, Any]] = actual
    if actual_list is not None:
        actual_item = actual_list.pop(0)

        assert all(item in actual_item for item in ("status", "cwd", "error"))
        assert actual_item.get("status") == "success"
        assert actual_item.get("cwd") == os.fspath(helpers.TEST_DATA_PATH / "root")
        assert is_same_tree(
            actual_item.get("tests"),
            expected_discovery_test_output.root_with_config_expected_output,
            ["id_", "lineno", "name", "runID"],
        ), (
            f"Tests tree does not match expected value. \n Expected: {json.dumps(expected_discovery_test_output.root_with_config_expected_output, indent=4)}. \n Actual: {json.dumps(actual_item.get('tests'), indent=4)}"
        )


def test_config_sub_folder():
    """Here the session node will be a subfolder of the workspace root and the test are in another subfolder.

    This tests checks to see if test node path are under the session node and if so the
    session node is correctly updated to the common path.
    """
    folder_path = helpers.TEST_DATA_PATH / "config_sub_folder"
    actual = helpers.runner_with_cwd(
        [
            "--collect-only",
            "-c=config/pytest.ini",
            "--rootdir=config/",
            "-vv",
        ],
        folder_path,
    )

    assert actual
    actual_list: List[Dict[str, Any]] = actual
    if actual_list is not None:
        actual_item = actual_list.pop(0)
        assert all(item in actual_item for item in ("status", "cwd", "error"))
        assert actual_item.get("status") == "success"
        assert actual_item.get("cwd") == os.fspath(helpers.TEST_DATA_PATH / "config_sub_folder")
        assert actual_item.get("tests") is not None
        if actual_item.get("tests") is not None:
            tests: Any = actual_item.get("tests")
            assert tests.get("name") == "config_sub_folder"


@pytest.mark.parametrize(
    ("file", "expected_const", "extra_arg"),
    [
        (
            "folder_with_script",
            expected_discovery_test_output.ruff_test_expected_output,
            "--ruff",
        ),
        pytest.param(
            "2496-black-formatter",
            expected_discovery_test_output.black_formatter_expected_output,
            "--black",
            marks=pytest.mark.skip(reason="pytest-black does not support pytest 8.1 or newer"),
        ),
    ],
)
def test_plugin_collect(file, expected_const, extra_arg):
    """Test pytest discovery on a folder with a plugin argument (e.g., --ruff, --black).

    Uses variables from expected_discovery_test_output.py to store the expected
    dictionary return. Only handles discovery and therefore already contains the arg
    --collect-only. All test discovery will succeed, be in the correct cwd, and match
    expected test output.

    Keyword arguments:
    file -- a string with the file or folder to run pytest discovery on.
    expected_const -- the expected output from running pytest discovery on the file.
    extra_arg -- the extra plugin argument to pass (e.g., --ruff, --black)
    """
    file_path = helpers.TEST_DATA_PATH / file
    actual = helpers.runner(
        [os.fspath(file_path), "--collect-only", extra_arg],
    )

    assert actual
    actual_list: List[Dict[str, Any]] = actual
    if actual_list is not None:
        actual_item = actual_list.pop(0)
        assert all(item in actual_item for item in ("status", "cwd", "error"))
        assert actual_item.get("status") == "success", (
            f"Status is not 'success', error is: {actual_item.get('error')}"
        )
        assert actual_item.get("cwd") == os.fspath(helpers.TEST_DATA_PATH)
        assert is_same_tree(
            actual_item.get("tests"),
            expected_const,
            ["id_", "lineno", "name", "runID"],
        ), (
            f"Tests tree does not match expected value. \n Expected: {json.dumps(expected_const, indent=4)}. \n Actual: {json.dumps(actual_item.get('tests'), indent=4)}"
        )


def test_project_root_path_env_var():
    """Test pytest discovery with PROJECT_ROOT_PATH environment variable set.

    This simulates project-based testing where the test tree root should be
    the project root (PROJECT_ROOT_PATH) rather than the workspace cwd.

    When PROJECT_ROOT_PATH is set:
    - The test tree root (name, path, id_) should match PROJECT_ROOT_PATH
    - The cwd in the response should match PROJECT_ROOT_PATH
    - Test files should be direct children of the root (not nested under a subfolder)
    """
    # Use unittest_folder as our "project" subdirectory
    project_path = helpers.TEST_DATA_PATH / "unittest_folder"

    actual = helpers.runner_with_cwd_env(
        [os.fspath(project_path), "--collect-only"],
        helpers.TEST_DATA_PATH,  # cwd is parent of project
        {"PROJECT_ROOT_PATH": os.fspath(project_path)},  # Set project root
    )

    assert actual
    actual_list: List[Dict[str, Any]] = actual
    if actual_list is not None:
        actual_item = actual_list.pop(0)

        assert all(item in actual_item for item in ("status", "cwd", "error"))
        assert actual_item.get("status") == "success", (
            f"Status is not 'success', error is: {actual_item.get('error')}"
        )
        # cwd in response should be PROJECT_ROOT_PATH
        assert actual_item.get("cwd") == os.fspath(project_path), (
            f"Expected cwd '{os.fspath(project_path)}', got '{actual_item.get('cwd')}'"
        )
        assert is_same_tree(
            actual_item.get("tests"),
            expected_discovery_test_output.project_root_unittest_folder_expected_output,
            ["id_", "lineno", "name", "runID"],
        ), (
            f"Tests tree does not match expected value. \n Expected: {json.dumps(expected_discovery_test_output.project_root_unittest_folder_expected_output, indent=4)}. \n Actual: {json.dumps(actual_item.get('tests'), indent=4)}"
        )


@pytest.mark.skipif(
    sys.platform == "win32",
    reason="Symlinks require elevated privileges on Windows",
)
def test_symlink_with_project_root_path():
    """Test pytest discovery with both symlink and PROJECT_ROOT_PATH set.

    This tests the combination of:
    1. A symlinked test directory (--rootdir points to symlink)
    2. PROJECT_ROOT_PATH set to the symlink path

    This simulates project-based testing where the project root is a symlink,
    ensuring test IDs and paths are correctly resolved through the symlink.
    """
    with helpers.create_symlink(helpers.TEST_DATA_PATH, "root", "symlink_folder") as (
        source,
        destination,
    ):
        assert destination.is_symlink()

        # Run pytest with:
        # - cwd being the resolved symlink path (simulating subprocess from node)
        # - PROJECT_ROOT_PATH set to the symlink destination
        actual = helpers.runner_with_cwd_env(
            ["--collect-only", f"--rootdir={os.fspath(destination)}"],
            source,  # cwd is the resolved (non-symlink) path
            {"PROJECT_ROOT_PATH": os.fspath(destination)},  # Project root is the symlink
        )

        expected = expected_discovery_test_output.symlink_expected_discovery_output
        assert actual
        actual_list: List[Dict[str, Any]] = actual
        if actual_list is not None:
            actual_item = actual_list.pop(0)
            try:
                assert all(item in actual_item for item in ("status", "cwd", "error")), (
                    "Required keys are missing"
                )
                assert actual_item.get("status") == "success", (
                    f"Status is not 'success', error is: {actual_item.get('error')}"
                )
                # cwd should be the PROJECT_ROOT_PATH (the symlink destination)
                assert actual_item.get("cwd") == os.fspath(destination), (
                    f"CWD does not match symlink path: expected {os.fspath(destination)}, got {actual_item.get('cwd')}"
                )
                assert actual_item.get("tests") == expected, "Tests do not match expected value"
            except AssertionError as e:
                # Print the actual_item in JSON format if an assertion fails
                print(json.dumps(actual_item, indent=4))
                pytest.fail(str(e))


SESSION_LEVEL_ITEM_CONFTESTS = {
    # pytest-checkdocs returns an item straight from pytest_collect_file, so for a
    # pyproject.toml in the root folder the item's parent is the root directory.
    "collect_file": (
        "import pytest\n"
        "\n"
        "\n"
        "class ProjectItem(pytest.Item):\n"
        "    def runtest(self):\n"
        "        pass\n"
        "\n"
        "\n"
        "def pytest_collect_file(file_path, parent):\n"
        '    if file_path.name == "pyproject.toml":\n'
        '        return ProjectItem.from_parent(parent, name="project")\n'
    ),
    "session_parent": (
        "import pytest\n"
        "\n"
        "\n"
        "class ProjectItem(pytest.Item):\n"
        "    def runtest(self):\n"
        "        pass\n"
        "\n"
        "\n"
        "def pytest_collection_modifyitems(session, config, items):\n"
        '    items.append(ProjectItem.from_parent(parent=session, name="project"))\n'
    ),
}


@pytest.mark.parametrize("conftest", SESSION_LEVEL_ITEM_CONFTESTS.keys())
def test_item_whose_parent_is_the_root(tmp_path, conftest):
    """Items whose parent is the session or the root folder are discovered.

    Before the fix, such an item got a file node with the session's own path, so
    build_nested_folders walked up to the filesystem root and discovery failed with
    "Infinite loop occurred in build_nested_folders".
    """
    (tmp_path / "conftest.py").write_text(SESSION_LEVEL_ITEM_CONFTESTS[conftest], encoding="utf-8")
    (tmp_path / "pyproject.toml").write_text("", encoding="utf-8")
    (tmp_path / "tests").mkdir()
    (tmp_path / "tests" / "test_simple.py").write_text(
        "def test_one():\n    assert True\n", encoding="utf-8"
    )

    actual = helpers.runner_with_cwd(["--collect-only"], tmp_path)
    assert actual
    actual_item = actual[0]
    assert actual_item.get("status") == "success", actual_item.get("error")
    session_node = actual_item["tests"]
    assert session_node["path"] == os.fspath(tmp_path)
    children = {child["name"]: child for child in session_node["children"]}
    assert children["project"]["type_"] == "test"
    assert children["project"]["id_"] == f"{os.fspath(tmp_path)}::project"
    file_node = children["tests"]["children"][0]
    assert file_node["name"] == "test_simple.py"
    assert [test["name"] for test in file_node["children"]] == ["test_one"]


def test_root_item_above_project_root(tmp_path):
    """A root-folder item is discovered when PROJECT_ROOT_PATH is a subfolder of it."""
    (tmp_path / "conftest.py").write_text(
        SESSION_LEVEL_ITEM_CONFTESTS["collect_file"], encoding="utf-8"
    )
    (tmp_path / "pyproject.toml").write_text("", encoding="utf-8")
    project = tmp_path / "backend"
    (project / "tests").mkdir(parents=True)
    (project / "tests" / "test_simple.py").write_text(
        "def test_one():\n    assert True\n", encoding="utf-8"
    )

    actual = helpers.runner_with_cwd_env(
        ["--collect-only"], tmp_path, {"PROJECT_ROOT_PATH": os.fspath(project)}
    )
    assert actual
    actual_item = actual[0]
    assert actual_item.get("status") == "success", actual_item.get("error")
    session_node = actual_item["tests"]
    assert session_node["path"] == os.fspath(project)
    children = {child["name"]: child for child in session_node["children"]}
    assert children["project"]["type_"] == "test"
    file_node = children["tests"]["children"][0]
    assert [test["name"] for test in file_node["children"]] == ["test_one"]
