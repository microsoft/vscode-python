# Copyright (c) Microsoft Corporation. All rights reserved.
# Licensed under the MIT License.

import unittest


class CustomSuite(unittest.TestSuite):
    def __init__(self, tests, resource):
        super().__init__(tests)
        self.resource = resource

    def run(self, result, debug=False):
        self.resource.active = True
        try:
            return super().run(result, debug)
        finally:
            self.resource.active = False


class Example(unittest.TestCase):
    active = False

    def test_first(self):
        self.assertTrue(self.active)

    def test_second(self):
        self.assertTrue(self.active)


def load_tests(loader, standard_tests, pattern):
    return CustomSuite(standard_tests, Example)
