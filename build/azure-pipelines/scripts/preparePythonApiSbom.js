// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

'use strict';

// Validates the packed npm package and prepares the 1ES SBOM inputs for it:
// - the artifact (SBOM drop) directory is created here and receives only an exact
//   copy of the package archive, so build-only files next to the packed archive
//   are excluded from the drop and are not listed as shipped files;
// - the SBOM root uses the packed package's name and version;
// - component detection scans a dedicated, empty directory instead of the source
//   tree or the package itself, because the package ships no third-party code.
//   This is enforced here by failing on declared or bundled dependencies.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const numericIdentifier = '(?:0|[1-9]\\d*)';
const prereleaseIdentifier = `(?:${numericIdentifier}|\\d*[A-Za-z-][0-9A-Za-z-]*)`;
const buildIdentifier = '[0-9A-Za-z-]+';
const strictSemVer = new RegExp(
    [
        `^${numericIdentifier}\\.${numericIdentifier}\\.${numericIdentifier}`,
        `(?:-${prereleaseIdentifier}(?:\\.${prereleaseIdentifier})*)?`,
        `(?:\\+${buildIdentifier}(?:\\.${buildIdentifier})*)?$`,
    ].join(''),
);

const [packDirectory, dropDirectory, tempDirectory, expectedName] = process.argv.slice(2);
if (!packDirectory || !dropDirectory || !tempDirectory || !expectedName) {
    throw new Error('Expected the pack directory, drop directory, temporary directory, and package name');
}
if (fs.existsSync(dropDirectory)) {
    throw new Error(`The drop directory must not exist before the npm package is staged: ${dropDirectory}`);
}

const entries = fs.readdirSync(packDirectory, { withFileTypes: true });
const archives = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.tgz'));
if (archives.length !== 1) {
    throw new Error(`Expected exactly one npm package archive, found ${archives.length}`);
}
const excluded = entries.filter((entry) => entry !== archives[0]).map((entry) => entry.name);
if (excluded.length) {
    console.log(`Excluding build-only files from the npm package drop: ${excluded.join(', ')}`);
}

const archive = path.join(packDirectory, archives[0].name);
const archiveEntries = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' })
    .split(/\r?\n/)
    .filter((entry) => entry.length);
const outsidePackage = archiveEntries.filter(
    (entry) => !entry.startsWith('package/') || entry.split('/').includes('..'),
);
if (outsidePackage.length) {
    throw new Error(`The npm package contains entries outside package/: ${outsidePackage.join(', ')}`);
}
if (archiveEntries.some((entry) => entry.split('/').includes('node_modules'))) {
    throw new Error('The npm package contains node_modules; its bundled dependencies must be included in the SBOM');
}
const nestedManifests = archiveEntries.filter(
    (entry) => entry !== 'package/package.json' && path.posix.basename(entry) === 'package.json',
);
if (nestedManifests.length) {
    throw new Error(
        `The npm package contains nested packages; they must be included in the SBOM: ${nestedManifests.join(', ')}`,
    );
}

const unpackedDirectory = fs.mkdtempSync(path.join(tempDirectory, 'python-extension-api-package-'));
let manifest;
try {
    execFileSync('tar', ['-xzf', archive, '-C', unpackedDirectory, 'package/package.json'], { stdio: 'inherit' });
    manifest = JSON.parse(fs.readFileSync(path.join(unpackedDirectory, 'package', 'package.json'), 'utf8'));
} finally {
    fs.rmSync(unpackedDirectory, { recursive: true, force: true });
}

if (manifest.name !== expectedName) {
    throw new Error(`Expected npm package ${expectedName}, found ${manifest.name}`);
}
if (typeof manifest.version !== 'string' || !strictSemVer.test(manifest.version)) {
    throw new Error('The npm package has an invalid version');
}
for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    const dependencies = manifest[field];
    if (
        dependencies !== undefined &&
        (dependencies === null ||
            typeof dependencies !== 'object' ||
            Array.isArray(dependencies) ||
            Object.keys(dependencies).length)
    ) {
        throw new Error(`The npm package has ${field}; its resolved dependency closure must be included in the SBOM`);
    }
}
for (const field of ['bundleDependencies', 'bundledDependencies']) {
    const dependencies = manifest[field];
    if (dependencies !== undefined && dependencies !== false && (!Array.isArray(dependencies) || dependencies.length)) {
        throw new Error(`The npm package has ${field}; its bundled dependencies must be included in the SBOM`);
    }
}

fs.mkdirSync(dropDirectory, { recursive: true });
const stagedArchive = path.join(dropDirectory, archives[0].name);
fs.copyFileSync(archive, stagedArchive, fs.constants.COPYFILE_EXCL);
if (!fs.readFileSync(stagedArchive).equals(fs.readFileSync(archive))) {
    throw new Error('The staged npm package archive differs from the packed archive');
}

const componentDirectory = fs.mkdtempSync(path.join(tempDirectory, 'python-extension-api-sbom-components-'));

console.log(`##vso[task.setvariable variable=PythonApiSbomVersion;isReadOnly=true]${manifest.version}`);
console.log(`##vso[task.setvariable variable=PythonApiSbomComponentPath;isReadOnly=true]${componentDirectory}`);
