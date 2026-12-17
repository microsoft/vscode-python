// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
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
        findMissingPackageFiles(['package.json', 'out/client/extension.js', 'resources/dark/repl.svg'], value),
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

    assert.deepStrictEqual(findMissingPackageFiles(['package.json', 'out/client/extension.js'], value), []);
});

test('normalizes dot prefixes and Windows path separators without duplicating extensions', () => {
    const value = {
        main: '.\\out\\client\\extension.js',
    };

    assert.deepStrictEqual(findMissingPackageFiles(['package.json', 'out/client/extension.js'], value), []);
});

test('CLI allows PR packages built without generated localization bundles', (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'verify-vsix-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ l10n: './assets/l10n' }));

    const result = spawnSync(process.execPath, [require.resolve('./verifyVsixContents')], {
        cwd: directory,
        encoding: 'utf8',
        input: 'package.json\n',
    });

    assert.strictEqual(result.status, 0, result.stderr);
});

test('CLI requires every generated localization bundle, but not unrelated files', (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'verify-vsix-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ l10n: '.\\assets\\l10n\\' }));
    const l10n = join(directory, 'assets', 'l10n');
    mkdirSync(l10n, { recursive: true });
    for (const file of ['bundle.l10n.de.json', 'bundle.l10n.pt-BR.json', 'README.md']) {
        writeFileSync(join(l10n, file), '{}');
    }

    const verify = (input) =>
        spawnSync(process.execPath, [require.resolve('./verifyVsixContents')], {
            cwd: directory,
            encoding: 'utf8',
            input,
        });
    const incomplete = verify('package.json\nassets/l10n/bundle.l10n.de.json\n');

    assert.strictEqual(incomplete.status, 1);
    assert.match(incomplete.stderr, /assets\/l10n\/bundle\.l10n\.pt-BR\.json/);
    assert.doesNotMatch(incomplete.stderr, /README\.md|bundle\.l10n\.de\.json/);

    const complete = verify('package.json\nassets/l10n/bundle.l10n.de.json\nassets/l10n/bundle.l10n.pt-BR.json\n');
    assert.strictEqual(complete.status, 0, complete.stderr);
});
