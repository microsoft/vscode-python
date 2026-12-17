# Copyright (c) Microsoft Corporation. All rights reserved.
# Licensed under the MIT License.

import unittest

# Used by test_execution.py to check that tests whose setUpClass fails or skips are
# still reported individually, and that tests in other classes are not affected.


class SetUpClassError(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        raise RuntimeError("setUpClass failed")

    def test_one(self) -> None:
        self.assertTrue(True)

    def test_two(self) -> None:
        self.assertTrue(True)


class SetUpClassSkip(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        raise unittest.SkipTest("skipped in setUpClass")

    def test_three(self) -> None:
        self.assertTrue(True)


class NoSetUpClassError(unittest.TestCase):
    def test_four(self) -> None:
        self.assertTrue(True)
