// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

'use strict';

const fs = require('fs');

function normalizePackagePath(value) {
    return value
        .replace(/\\/g, '/')
        .replace(/^\.\/+/, '')
        .replace(/\/{2,}/g, '/');
}

function addLocalFile(requiredFiles, value, appendJavaScriptExtension = false) {
    if (typeof value !== 'string' || value.length === 0) {
        return;
    }

    if (/^[a-z][a-z\d+.-]*:/i.test(value) || value.startsWith('$(')) {
        return;
    }

    let normalized = normalizePackagePath(value);
    if (appendJavaScriptExtension && !/\.[^/]+$/.test(normalized)) {
        normalized += '.js';
    }
    requiredFiles.add(normalized);
}

function collectRequiredPackagePaths(manifest) {
    const requiredFiles = new Set(['package.json']);

    addLocalFile(requiredFiles, manifest.main, true);
    addLocalFile(requiredFiles, manifest.browser);
    addLocalFile(requiredFiles, manifest.icon);

    function visitContributions(value) {
        if (Array.isArray(value)) {
            value.forEach(visitContributions);
        } else if (value && typeof value === 'object') {
            for (const [key, child] of Object.entries(value)) {
                if (['svg', 'markdown', 'image'].includes(key)) {
                    addLocalFile(requiredFiles, child);
                } else if (key === 'icon') {
                    if (typeof child === 'string') {
                        addLocalFile(requiredFiles, child);
                    } else if (child && typeof child === 'object' && !Array.isArray(child)) {
                        // ThemeIcon values can reference separate local dark/light assets.
                        Object.values(child).forEach((iconPath) => addLocalFile(requiredFiles, iconPath));
                    }
                } else {
                    visitContributions(child);
                }
            }
        }
    }

    visitContributions(manifest.contributes);
    return requiredFiles;
}

// Regular PR builds do not generate translations. Check every generated runtime
// bundle when present instead of requiring the directory itself.
function readLocalizationBundlePaths(manifest) {
    if (typeof manifest.l10n !== 'string' || manifest.l10n.length === 0) {
        return [];
    }

    const directory = normalizePackagePath(manifest.l10n).replace(/\/+$/, '');
    try {
        return fs
            .readdirSync(directory, { withFileTypes: true })
            .filter((entry) => entry.isFile() && /^bundle\.l10n(?:\..+)?\.json$/.test(entry.name))
            .map((entry) => `${directory}/${entry.name}`);
    } catch (error) {
        if (error.code === 'ENOENT') {
            return [];
        }
        throw error;
    }
}

function findMissingPackageFiles(fileList, manifest, localizationBundles = []) {
    const packagedFiles = new Set(fileList.map((file) => normalizePackagePath(file.trim())).filter(Boolean));
    return [...collectRequiredPackagePaths(manifest), ...localizationBundles]
        .filter((file) => !packagedFiles.has(file))
        .sort();
}

if (require.main === module) {
    const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8'));
    const fileList = fs.readFileSync(0, 'utf8').split(/\r?\n/);
    const missing = findMissingPackageFiles(fileList, manifest, readLocalizationBundlePaths(manifest));

    if (missing.length > 0) {
        console.error('VSIX packaging omitted files referenced by package.json:');
        for (const file of missing) {
            console.error('  - ' + file);
        }
        process.exitCode = 1;
    } else {
        console.log('VSIX packaging includes all required manifest resources.');
    }
}

module.exports = { collectRequiredPackagePaths, findMissingPackageFiles };
