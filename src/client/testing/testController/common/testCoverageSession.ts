// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { createHash } from 'crypto';
import * as path from 'path';
import * as tmp from 'tmp';
import { Uri } from 'vscode';
import { traceWarn } from '../../../logging';
import { ITestingSettings } from '../../configuration/types';
import { TestProvider } from '../../types';
import { ProjectAdapter } from './projectAdapter';

// Keep coverage.py's data across test rediscovery, which can recreate the project adapters.
export class TestCoverageSession {
    private readonly directories = new Map<string, ReturnType<typeof tmp.dirSync>>();

    public getDataFile(
        uri: Uri,
        provider: TestProvider,
        settings: Pick<ITestingSettings, 'cwd' | 'pytestArgs' | 'unittestArgs'>,
        executable: string | undefined,
        project?: ProjectAdapter,
    ): string {
        const workspace = (project?.workspaceUri ?? uri).toString();
        let directory = this.directories.get(workspace);
        if (!directory) {
            directory = tmp.dirSync({ prefix: 'vscode-python-coverage', unsafeCleanup: true });
            this.directories.set(workspace, directory);
        }

        // The working directory may be shared by multiple projects. A change in coverage
        // options (e.g. --cov-branch) can also make two data files incompatible.
        const key = JSON.stringify([
            (project?.projectUri ?? uri).toString(),
            project?.pythonEnvironment?.envId,
            project?.pythonEnvironment?.execInfo.run.executable ?? executable,
            provider,
            settings.cwd,
            provider === 'pytest' ? settings.pytestArgs : settings.unittestArgs,
        ]);
        return path.join(directory.name, createHash('sha256').update(key).digest('hex'));
    }

    public reset(workspace: Uri): void {
        const directory = this.directories.get(workspace.toString());
        if (directory) {
            this.directories.delete(workspace.toString());
            this.remove(directory);
        }
    }

    public dispose(): void {
        this.directories.forEach((directory) => this.remove(directory));
        this.directories.clear();
    }

    private remove(directory: ReturnType<typeof tmp.dirSync>): void {
        try {
            directory.removeCallback();
        } catch (ex) {
            traceWarn('Could not remove temporary test coverage data', ex);
        }
    }
}
