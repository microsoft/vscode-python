# Copyright (c) Microsoft Corporation. All rights reserved.
# Licensed under the MIT License.

import pytest


@pytest.mark.xfail
def test_expected_failure():
    assert False


def test_explicit_xfail():
    pytest.xfail("known issue")


@pytest.mark.xfail(run=False)
def test_not_run():
    assert False


@pytest.mark.xfail
def test_ordinary_skip():
    pytest.skip("not applicable")


@pytest.mark.xfail(strict=True)
def test_strict_xpass():
    pass


@pytest.mark.xfail(strict=False)
def test_non_strict_xpass():
    pass


@pytest.mark.xfail(raises=ValueError)
def test_wrong_exception():
    raise TypeError
