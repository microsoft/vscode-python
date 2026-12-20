# Copyright (c) Microsoft Corporation. All rights reserved.
# Licensed under the MIT License.

import os
import pathlib
import sys
import tempfile
from contextlib import contextmanager
from functools import lru_cache, partial

script_dir = pathlib.Path(__file__).parent.parent
sys.path.append(os.fspath(script_dir))

from typing import TYPE_CHECKING  # noqa: E402

from execution import UnittestTestResult  # noqa: E402
from pvsc_utils import (  # noqa: E402
    DiscoveryPayloadDict,
    VSCodeUnittestError,
    build_test_tree,
    send_post_request,
)

try:
    from django.test.runner import DiscoverRunner, ParallelTestSuite
except ImportError:
    raise ImportError(  # noqa: B904
        "Django module not found. Please only use the environment variable MANAGE_PY_PATH if you want to use Django."
    )


if TYPE_CHECKING:
    import unittest

    import coverage


class CustomDiscoveryTestRunner(DiscoverRunner):
    """Custom test runner for Django to handle test DISCOVERY and building the test tree."""

    def run_tests(self, test_labels, **kwargs):
        test_run_pipe: str | None = os.getenv("TEST_RUN_PIPE")
        if not test_run_pipe:
            error_msg = (
                "UNITTEST ERROR: TEST_RUN_PIPE is not set at the time of unittest trying to send data. "
                "Please confirm this environment variable is not being changed or removed "
                "as it is required for successful test discovery and execution."
                f"TEST_RUN_PIPE = {test_run_pipe}\n"
            )
            print(error_msg, file=sys.stderr)
            raise VSCodeUnittestError(error_msg)
        try:
            top_level_dir: pathlib.Path = pathlib.Path.cwd()

            # Discover tests and build into a tree.
            suite: unittest.TestSuite = self.build_suite(test_labels, **kwargs)
            tests, error = build_test_tree(suite, os.fspath(top_level_dir))

            payload: DiscoveryPayloadDict = {
                "cwd": os.fspath(top_level_dir),
                "status": "success",
                "tests": None,
            }
            payload["tests"] = tests if tests is not None else None
            if len(error):
                payload["status"] = "error"
                payload["error"] = error

            # Send discovery payload.
            send_post_request(payload, test_run_pipe)
            return 0  # Skip actual test execution, return 0 as no tests were run.
        except Exception as e:
            error_msg = (
                "DJANGO ERROR: An error occurred while discovering and building the test suite. "
                f"Error: {e}\n"
            )
            print(error_msg, file=sys.stderr)
            raise VSCodeUnittestError(error_msg)  # noqa: B904


@lru_cache(maxsize=1)
def _start_worker_coverage(data_file, source, branch):
    """Collect once per worker, even when it runs several test classes."""
    from multiprocessing.util import Finalize

    import coverage

    cov = coverage.Coverage(data_file=data_file, data_suffix=True, source=source, branch=branch)
    cov.start()

    def finish():
        cov.stop()
        cov.save()

    # Forked workers can exit without running regular atexit handlers.
    Finalize(None, finish, exitpriority=0)


def _coverage_runner(runner, data_file, source, branch, **kwargs):
    _start_worker_coverage(data_file, source, branch)
    return runner(**kwargs)


@contextmanager
def _parallel_coverage(suite, cov: "coverage.Coverage"):
    """Pass the parent's settings to Django workers and merge only this pool's files."""
    runner = suite.runner_class
    with tempfile.TemporaryDirectory() as directory:
        filename = pathlib.Path(str(cov.get_option("run:data_file"))).name
        source = cov.get_option("run:source")
        suite.runner_class = partial(
            _coverage_runner,
            runner,
            os.fspath(pathlib.Path(directory) / filename),
            tuple(source) if isinstance(source, list) else (),
            cov.get_option("run:branch"),
        )
        try:
            yield
        finally:
            suite.runner_class = runner
        cov.combine(data_paths=[directory])


class CustomExecutionTestRunner(DiscoverRunner):
    """Custom test runner for Django to handle test EXECUTION and uses UnittestTestResult to send dynamic run results."""

    def run_suite(self, suite, **kwargs):
        if isinstance(suite, ParallelTestSuite) and os.environ.get("COVERAGE_ENABLED"):
            import coverage

            cov = coverage.Coverage.current()
            if cov is not None:
                with _parallel_coverage(suite, cov):
                    return super().run_suite(suite, **kwargs)
        return super().run_suite(suite, **kwargs)

    def get_test_runner_kwargs(self):
        """Override to provide custom test runner; resultclass."""
        test_run_pipe: str | None = os.getenv("TEST_RUN_PIPE")
        if not test_run_pipe:
            error_msg = (
                "UNITTEST ERROR: TEST_RUN_PIPE is not set at the time of Django trying to send data. "
                "Please confirm this environment variable is not being changed or removed "
                "as it is required for successful test discovery and execution."
                f"TEST_RUN_PIPE = {test_run_pipe}\n"
            )
            print(error_msg, file=sys.stderr)
            raise VSCodeUnittestError(error_msg)
        # Get existing kwargs
        kwargs = super().get_test_runner_kwargs()
        # Add custom resultclass, same resultclass as used in unittest.
        kwargs["resultclass"] = UnittestTestResult
        return kwargs
