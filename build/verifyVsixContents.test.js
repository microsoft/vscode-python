// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { findMissingPackageFiles } = require('./verifyVsixContents');

const manifest = {
    main: './out/client/extension',
    browser: './dist/extension.browser.js',
    icon: 'icon.png',
    l10n: './l10n',
    contributes: {
        walkthroughs: [
            {
                steps: [
                    { media: { svg: 'resources/walkthrough/open-folder.svg' } },
                    { media: { markdown: 'resources/walkthrough/install-python.md' } },
                ],
            },
        ],
    },
};

test('accepts a VSIX listing containing every manifest runtime reference', () => {
    const files = [
        'package.json',
        'out/client/extension.js',
        'dist/extension.browser.js',
        'icon.png',
        'l10n/bundle.l10n.json',
        'resources/walkthrough/open-folder.svg',
        'resources/walkthrough/install-python.md',
    ];

    assert.deepStrictEqual(findMissingPackageFiles(files, manifest), []);
});

test('reports missing runtime entrypoints and walkthrough assets', () => {
    const files = [
        'package.json',
        'dist/extension.browser.js',
        'icon.png',
        'l10n/bundle.l10n.json',
        'resources/walkthrough/install-python.md',
    ];

    assert.deepStrictEqual(findMissingPackageFiles(files, manifest), [
        'out/client/extension.js',
        'resources/walkthrough/open-folder.svg',
    ]);
});

test('checks both local theme icon assets referenced by contributions', () => {
    const value = {
        main: './out/client/extension',
        contributes: {
            commands: [
                {
                    icon: {
                        dark: 'resources/dark/repl.svg',
                        light: 'resources/light/repl.svg',
                    },
                },
            ],
        },
    };

    assert.deepStrictEqual(
        findMissingPackageFiles([
            'package.json',
            'out/client/extension.js',
            'resources/dark/repl.svg',
        ], value),
        ['resources/light/repl.svg'],
    );
});

test('ignores external media URLs and codicon identifiers', () => {
    const value = {
        main: './out/client/extension',
        contributes: {
            commands: [{ icon: '$(gear)' }],
            walkthroughs: [{ steps: [{ media: { svg: 'https://example.test/remote.svg' } }] }],
        },
    };

    assert.deepStrictEqual(
        findMissingPackageFiles(['package.json', 'out/client/extension.js'], value),
        [],
    );
});

test('normalizes dot prefixes and Windows path separators without duplicating extensions', () => {
    const value = {
        main: '.\\out\\client\\extension.js',
    };

    assert.deepStrictEqual(
        findMissingPackageFiles(['package.json', 'out/client/extension.js'], value),
        [],
    );
});
