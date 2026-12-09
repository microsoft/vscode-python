// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { test } = require('node:test');

const script = path.join(__dirname, 'preparePythonApiSbom.js');
const packageName = '@vscode/python-extension';
const defaultManifest = {
    name: packageName,
    version: '2.3.4-rc.1',
    dependencies: {},
    devDependencies: { typescript: '~5.2' },
};

function fixture(t, manifest = defaultManifest, bundled = false, nested = false) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'python-api-sbom-test-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const pack = path.join(root, 'pack');
    const drop = path.join(root, 'staging', 'npm-package');
    const temp = path.join(root, 'temp');
    const source = path.join(root, 'source');
    fs.mkdirSync(pack);
    fs.mkdirSync(temp);
    fs.mkdirSync(path.join(source, 'package', 'out'), { recursive: true });
    fs.writeFileSync(path.join(source, 'package', 'package.json'), JSON.stringify(manifest));
    fs.writeFileSync(path.join(source, 'package', 'out', 'main.js'), 'module.exports = {};\n');
    if (bundled) {
        fs.mkdirSync(path.join(source, 'package', 'node_modules', 'example'), { recursive: true });
        fs.writeFileSync(path.join(source, 'package', 'node_modules', 'example', 'package.json'), '{}');
    }
    if (nested) {
        fs.mkdirSync(path.join(source, 'package', 'out', 'vendor'), { recursive: true });
        fs.writeFileSync(path.join(source, 'package', 'out', 'vendor', 'package.json'), '{}');
    }
    execFileSync('tar', ['-czf', path.join(pack, 'package.tgz'), '-C', source, 'package']);
    return { pack, drop, temp };
}

function run({ pack, drop, temp }, name = packageName) {
    return spawnSync(process.execPath, [script, pack, drop, temp, name], { encoding: 'utf8' });
}

function assertRejected(result, directories, pattern) {
    assert.notStrictEqual(result.status, 0);
    assert.match(result.stderr, pattern);
    assert.doesNotMatch(result.stdout, /##vso/);
    assert.ok(!fs.existsSync(directories.drop));
}

function stagedComponentDirectory(result) {
    const prefix = '##vso[task.setvariable variable=PythonApiSbomComponentPath;isReadOnly=true]';
    const line = result.stdout.split(/\r?\n/).find((item) => item.startsWith(prefix));
    assert.ok(line);
    return line.slice(prefix.length);
}

test('stages an exact copy of the archive and uses the packed version and an isolated component directory', (t) => {
    const directories = fixture(t);
    const archive = path.join(directories.pack, 'package.tgz');
    const archiveBefore = fs.readFileSync(archive);
    const result = run(directories);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, /variable=PythonApiSbomVersion;isReadOnly=true\]2\.3\.4-rc\.1/);
    const componentDirectory = stagedComponentDirectory(result);
    assert.strictEqual(path.dirname(componentDirectory), directories.temp);
    assert.deepStrictEqual(fs.readdirSync(componentDirectory), []);
    assert.deepStrictEqual(fs.readdirSync(directories.temp), [path.basename(componentDirectory)]);
    assert.deepStrictEqual(fs.readdirSync(directories.drop), ['package.tgz']);
    assert.ok(fs.readFileSync(path.join(directories.drop, 'package.tgz')).equals(archiveBefore));
    assert.ok(fs.readFileSync(archive).equals(archiveBefore));
});

test('excludes build-only files next to the packed archive from the drop', (t) => {
    const directories = fixture(t);
    fs.writeFileSync(path.join(directories.pack, 'telemetry.arguments'), '{}');
    fs.mkdirSync(path.join(directories.pack, 'logs'));
    fs.writeFileSync(path.join(directories.pack, 'logs', 'pack.log'), 'log');
    const result = run(directories);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, /Excluding build-only files from the npm package drop: .*telemetry\.arguments/);
    assert.deepStrictEqual(fs.readdirSync(directories.drop), ['package.tgz']);
    assert.deepStrictEqual(fs.readdirSync(stagedComponentDirectory(result)), []);
});

test('rejects a drop directory that already exists', (t) => {
    const directories = fixture(t);
    fs.mkdirSync(directories.drop, { recursive: true });
    fs.writeFileSync(path.join(directories.drop, 'stale.txt'), 'stale');
    const result = run(directories);
    assert.notStrictEqual(result.status, 0);
    assert.match(result.stderr, /drop directory must not exist/);
    assert.doesNotMatch(result.stdout, /##vso/);
    assert.deepStrictEqual(fs.readdirSync(directories.drop), ['stale.txt']);
});

test('rejects missing or ambiguous package archives', (t) => {
    const directories = fixture(t);
    const archive = path.join(directories.pack, 'package.tgz');
    fs.renameSync(archive, `${archive}.saved`);
    assertRejected(run(directories), directories, /Expected exactly one npm package archive, found 0/);

    fs.renameSync(`${archive}.saved`, archive);
    fs.copyFileSync(archive, path.join(directories.pack, 'other.tgz'));
    assertRejected(run(directories), directories, /Expected exactly one npm package archive, found 2/);
});

test('rejects a package with the wrong identity or an invalid version', (t) => {
    const wrongName = fixture(t, { name: 'other-package', version: '1.0.0' });
    assertRejected(run(wrongName), wrongName, /Expected npm package @vscode\/python-extension/);

    for (const version of ['1.0.0\nunexpected', '01.0.0', '1.0.0-beta.01', '1.0.0-beta..1', '1.0.0+build..1']) {
        const invalidVersion = fixture(t, { name: packageName, version });
        assertRejected(run(invalidVersion), invalidVersion, /invalid version/);
    }
});

test('rejects unresolved runtime or bundled dependencies', (t) => {
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
        const directories = fixture(t, { name: packageName, version: '1.0.0', [field]: { example: '^1.0.0' } });
        assertRejected(run(directories), directories, /resolved dependency closure must be included/);
    }
    for (const field of ['bundleDependencies', 'bundledDependencies']) {
        const directories = fixture(t, { name: packageName, version: '1.0.0', [field]: ['example'] });
        assertRejected(run(directories), directories, /bundled dependencies must be included/);
    }
    const bundled = fixture(t, defaultManifest, true);
    assertRejected(run(bundled), bundled, /contains node_modules/);
    const nested = fixture(t, defaultManifest, false, true);
    assertRejected(run(nested), nested, /contains nested packages.*package\/out\/vendor\/package\.json/);
});
