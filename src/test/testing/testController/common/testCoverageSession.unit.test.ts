// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { Uri } from 'vscode';
import { TestCoverageSession } from '../../../../client/testing/testController/common/testCoverageSession';
import { createMockProjectAdapter } from '../testMocks';

suite('TestCoverageSession', () => {
    let session: TestCoverageSession;
    const workspace = Uri.file('/workspace');
    const settings = { pytestArgs: [], unittestArgs: [], cwd: '/shared' };

    setup(() => {
        session = new TestCoverageSession();
    });
    teardown(() => session.dispose());

    test('reuses data after rediscovery but separates projects, interpreters, providers and coverage options', () => {
        const fileForProject = (projectPath: string, pythonPath: string) => {
            const project = createMockProjectAdapter({ projectName: 'project', projectPath, pythonPath });
            project.workspaceUri = workspace;
            return session.getDataFile(project.projectUri, 'pytest', settings, undefined, project);
        };

        const file = fileForProject('/workspace/a', '/env/bin/python');
        assert.strictEqual(fileForProject('/workspace/a', '/env/bin/python'), file);
        assert.notStrictEqual(fileForProject('/workspace/b', '/env/bin/python'), file);
        assert.notStrictEqual(fileForProject('/workspace/a', '/other/bin/python'), file);
        const pytest = session.getDataFile(workspace, 'pytest', settings, 'python');
        assert.notStrictEqual(session.getDataFile(workspace, 'unittest', settings, 'python'), pytest);
        assert.notStrictEqual(
            session.getDataFile(workspace, 'pytest', { ...settings, pytestArgs: ['--cov=app'] }, 'python'),
            pytest,
        );
    });

    test('reset removes only the selected workspace data and disposal cleans up the rest', () => {
        const other = Uri.file('/other');
        const first = session.getDataFile(workspace, 'pytest', settings, 'python');
        const second = session.getDataFile(other, 'pytest', settings, 'python');
        fs.writeFileSync(first, 'first');
        fs.writeFileSync(second, 'second');

        session.reset(workspace);
        assert.ok(!fs.existsSync(path.dirname(first)));
        assert.notStrictEqual(session.getDataFile(workspace, 'pytest', settings, 'python'), first);
        assert.strictEqual(session.getDataFile(other, 'pytest', settings, 'python'), second);
        assert.strictEqual(fs.readFileSync(second, 'utf8'), 'second');

        session.dispose();
        assert.ok(!fs.existsSync(path.dirname(second)));
    });
});
