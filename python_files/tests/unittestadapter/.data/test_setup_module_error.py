# Copyright (c) Microsoft Corporation. All rights reserved.
# Licensed under the MIT License.

import unittest

# Used by test_execution.py to check that tests whose setUpModule fails are still
# reported individually.


def setUpModule() -> None:  # noqa: N802
    raise RuntimeError("setUpModule failed")


class ModuleOne(unittest.TestCase):
    def test_one(self) -> None:
        self.assertTrue(True)


class ModuleTwo(unittest.TestCase):
    def test_two(self) -> None:
        self.assertTrue(True)
