// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import * as assert from 'assert';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { TestController, Uri } from 'vscode';

import { createDeferred } from '../../../client/common/utils/async';
import { PYTEST_PROVIDER, UNITTEST_PROVIDER } from '../../../client/testing/common/constants';
import * as envExtApiInternal from '../../../client/envExt/api.internal';
import * as projectUtils from '../../../client/testing/testController/common/projectUtils';
import { PythonTestController } from '../../../client/testing/testController/controller';
import { TestProjectRegistry } from '../../../client/testing/testController/common/testProjectRegistry';
import { DiscoveredTestPayload } from '../../../client/testing/testController/common/types';
import { createMockTestItem } from './testMocks';

function createStubTestController(): TestController {
    const disposable = { dispose: () => undefined };

    const controller = ({
        items: {
            forEach: sinon.stub(),
            get: sinon.stub(),
            add: sinon.stub(),
            replace: sinon.stub(),
            delete: sinon.stub(),
            size: 0,
            [Symbol.iterator]: sinon.stub(),
        },
        createRunProfile: sinon.stub().returns(disposable),
        createTestItem: sinon.stub(),
        dispose: sinon.stub(),
        resolveHandler: undefined,
        refreshHandler: undefined,
    } as unknown) as TestController;

    return controller;
}

suite('PythonTestController', () => {
    let sandbox: sinon.SinonSandbox;

    setup(() => {
        sandbox = sinon.createSandbox();
    });

    teardown(() => {
        sandbox.restore();
    });

    function createController(options?: { unittestEnabled?: boolean; interpreter?: any; workspaceService?: any }): any {
        const unittestEnabled = options?.unittestEnabled ?? false;
        const interpreter =
            options?.interpreter ??
            ({
                displayName: 'Python 3.11',
                path: '/usr/bin/python3',
                version: { raw: '3.11.8' },
                sysPrefix: '/usr',
            } as any);

        const workspaceService = options?.workspaceService ?? (({ workspaceFolders: [] } as unknown) as any);
        const configSettings = ({
            getSettings: sandbox.stub().returns({
                testing: {
                    unittestEnabled,
                    autoTestDiscoverOnSaveEnabled: false,
                },
            }),
        } as unknown) as any;

        const pytest = ({} as unknown) as any;
        const unittest = ({} as unknown) as any;
        const disposables: any[] = [];
        const interpreterService = ({
            getActiveInterpreter: sandbox.stub().resolves(interpreter),
        } as unknown) as any;

        const commandManager = ({
            registerCommand: sandbox.stub().returns({ dispose: () => undefined }),
        } as unknown) as any;
        const pythonExecFactory = ({} as unknown) as any;
        const debugLauncher = ({} as unknown) as any;
        const envVarsService = ({} as unknown) as any;

        return new PythonTestController(
            workspaceService,
            configSettings,
            pytest,
            unittest,
            disposables,
            interpreterService,
            commandManager,
            pythonExecFactory,
            debugLauncher,
            envVarsService,
        );
    }

    suite('getTestProvider', () => {
        test('returns unittest when enabled', () => {
            const controller = createController({ unittestEnabled: true });
            const workspaceUri: Uri = vscode.Uri.file('/workspace');

            const provider = (controller as any).getTestProvider(workspaceUri);

            assert.strictEqual(provider, UNITTEST_PROVIDER);
        });

        test('returns pytest when unittest not enabled', () => {
            const controller = createController({ unittestEnabled: false });
            const workspaceUri: Uri = vscode.Uri.file('/workspace');

            const provider = (controller as any).getTestProvider(workspaceUri);

            assert.strictEqual(provider, PYTEST_PROVIDER);
        });
    });

    suite('createDefaultProject (via TestProjectRegistry)', () => {
        test('creates a single default project using active interpreter', async () => {
            const workspaceUri: Uri = vscode.Uri.file('/workspace/myws');
            const interpreter = {
                displayName: 'My Python',
                path: '/opt/py/bin/python',
                version: { raw: '3.12.1' },
                sysPrefix: '/opt/py',
            };

            const fakeDiscoveryAdapter = { kind: 'discovery' };
            const fakeExecutionAdapter = { kind: 'execution' };
            sandbox.stub(projectUtils, 'createTestAdapters').returns({
                discoveryAdapter: fakeDiscoveryAdapter,
                executionAdapter: fakeExecutionAdapter,
            } as any);

            // Stub useEnvExtension to return false so createDefaultProject is called
            sandbox.stub(envExtApiInternal, 'useEnvExtension').returns(false);

            const interpreterService = {
                getActiveInterpreter: sandbox.stub().resolves(interpreter),
            } as any;

            const configSettings = {
                getSettings: sandbox.stub().returns({
                    testing: { unittestEnabled: false },
                }),
            } as any;

            const testController = createStubTestController();
            const envVarsService = {} as any;

            const registry = new TestProjectRegistry(
                testController,
                configSettings,
                interpreterService,
                envVarsService,
            );

            const projects = await registry.discoverAndRegisterProjects(workspaceUri);
            const project = projects[0];

            assert.strictEqual(projects.length, 1);
            assert.strictEqual(project.workspaceUri.toString(), workspaceUri.toString());
            assert.strictEqual(project.projectUri.toString(), workspaceUri.toString());
            assert.strictEqual(project.projectName, 'myws');

            assert.strictEqual(project.testProvider, PYTEST_PROVIDER);
            assert.strictEqual(project.discoveryAdapter, fakeDiscoveryAdapter);
            assert.strictEqual(project.executionAdapter, fakeExecutionAdapter);

            assert.strictEqual(project.pythonProject.uri.toString(), workspaceUri.toString());
            assert.strictEqual(project.pythonProject.name, 'myws');

            assert.strictEqual(project.pythonEnvironment.displayName, 'My Python');
            assert.strictEqual(project.pythonEnvironment.version, '3.12.1');
            assert.strictEqual(project.pythonEnvironment.execInfo.run.executable, '/opt/py/bin/python');
        });
    });

    suite('discoverWorkspaceProjects (via TestProjectRegistry)', () => {
        test('respects useEnvExtension() == false and falls back to single default project', async () => {
            const workspaceUri: Uri = vscode.Uri.file('/workspace/a');

            const useEnvExtensionStub = sandbox.stub(envExtApiInternal, 'useEnvExtension').returns(false);
            const getEnvExtApiStub = sandbox.stub(envExtApiInternal, 'getEnvExtApi');

            const fakeDiscoveryAdapter = { kind: 'discovery' };
            const fakeExecutionAdapter = { kind: 'execution' };
            sandbox.stub(projectUtils, 'createTestAdapters').returns({
                discoveryAdapter: fakeDiscoveryAdapter,
                executionAdapter: fakeExecutionAdapter,
            } as any);

            const interpreterService = {
                getActiveInterpreter: sandbox.stub().resolves({
                    displayName: 'Python 3.11',
                    path: '/usr/bin/python3',
                    version: { raw: '3.11.8' },
                    sysPrefix: '/usr',
                }),
            } as any;

            const configSettings = {
                getSettings: sandbox.stub().returns({
                    testing: { unittestEnabled: false },
                }),
            } as any;

            const testController = createStubTestController();
            const envVarsService = {} as any;

            const registry = new TestProjectRegistry(
                testController,
                configSettings,
                interpreterService,
                envVarsService,
            );

            const projects = await registry.discoverAndRegisterProjects(workspaceUri);

            assert.strictEqual(useEnvExtensionStub.called, true);
            assert.strictEqual(getEnvExtApiStub.notCalled, true);
            assert.strictEqual(projects.length, 1);
            assert.strictEqual(projects[0].projectUri.toString(), workspaceUri.toString());
        });

        test('Tests can be discovered in workspace folder added after the extension has been activated', async () => {
            const addedFolder = vscode.Uri.file('/addedFolder');
            const addedWf: vscode.WorkspaceFolder = { uri: addedFolder } as any;
            const onDidChangeWorkspaceFolders = new vscode.EventEmitter<vscode.WorkspaceFoldersChangeEvent>();
            sandbox.stub(envExtApiInternal, 'useEnvExtension').returns(false);
            const fakeDiscoveryAdapter = sandbox.stub().resolves(undefined);
            sandbox.stub(projectUtils, 'createTestAdapters').returns({
                discoveryAdapter: { discoverTests: fakeDiscoveryAdapter },
            } as any);

            const controller: PythonTestController = createController({
                unittestEnabled: true,
                workspaceService: {
                    workspaceFolders: [],
                    onDidChangeWorkspaceFolders: onDidChangeWorkspaceFolders.event,
                    getWorkspaceFolder: (uri: vscode.Uri) => (uri === addedFolder ? addedWf : undefined),
                },
            });
            await controller.activate();

            onDidChangeWorkspaceFolders.fire({
                added: [addedWf],
                removed: [],
            });

            await controller.refreshTestData(addedFolder, { forceRefresh: true });
            assert.strictEqual(fakeDiscoveryAdapter.calledWith(addedFolder), true);
        });

        test('filters Python projects to workspace and creates adapters for each', async () => {
            const workspaceUri: Uri = vscode.Uri.file('/workspace/root');

            const pythonProjects = [
                { name: 'p1', uri: vscode.Uri.file('/workspace/root/p1') },
                { name: 'p2', uri: vscode.Uri.file('/workspace/root/nested/p2') },
                { name: 'other', uri: vscode.Uri.file('/other/root/p3') },
            ];

            sandbox.stub(envExtApiInternal, 'useEnvExtension').returns(true);
            sandbox.stub(envExtApiInternal, 'getEnvExtApi').resolves({
                getPythonProjects: () => pythonProjects,
                getEnvironment: sandbox.stub().resolves({
                    name: 'env',
                    displayName: 'Python 3.11',
                    shortDisplayName: 'Python 3.11',
                    displayPath: '/usr/bin/python3',
                    version: '3.11.8',
                    environmentPath: vscode.Uri.file('/usr/bin/python3'),
                    sysPrefix: '/usr',
                    execInfo: { run: { executable: '/usr/bin/python3' } },
                    envId: { id: 'test', managerId: 'test' },
                }),
            } as any);

            const fakeDiscoveryAdapter = { kind: 'discovery' };
            const fakeExecutionAdapter = { kind: 'execution' };
            sandbox.stub(projectUtils, 'createTestAdapters').returns({
                discoveryAdapter: fakeDiscoveryAdapter,
                executionAdapter: fakeExecutionAdapter,
            } as any);

            const interpreterService = {
                getActiveInterpreter: sandbox.stub().resolves(null),
            } as any;

            const configSettings = {
                getSettings: sandbox.stub().returns({
                    testing: { unittestEnabled: false },
                }),
            } as any;

            const testController = createStubTestController();
            const envVarsService = {} as any;

            const registry = new TestProjectRegistry(
                testController,
                configSettings,
                interpreterService,
                envVarsService,
            );

            const projects = await registry.discoverAndRegisterProjects(workspaceUri);

            // Should only create adapters for the 2 projects in the workspace (not 'other')
            assert.strictEqual(projects.length, 2);
            const projectUris = projects.map((p: { projectUri: { fsPath: string } }) => p.projectUri.fsPath);
            const expectedInWorkspace = [
                vscode.Uri.file('/workspace/root/p1').fsPath,
                vscode.Uri.file('/workspace/root/nested/p2').fsPath,
            ];
            const expectedOutOfWorkspace = vscode.Uri.file('/other/root/p3').fsPath;

            expectedInWorkspace.forEach((expectedPath) => {
                assert.ok(projectUris.includes(expectedPath));
            });
            assert.ok(!projectUris.includes(expectedOutOfWorkspace));
        });

        test('falls back to default project when no projects are in the workspace', async () => {
            const workspaceUri: Uri = vscode.Uri.file('/workspace/root');

            sandbox.stub(envExtApiInternal, 'useEnvExtension').returns(true);
            sandbox.stub(envExtApiInternal, 'getEnvExtApi').resolves({
                getPythonProjects: () => [{ name: 'other', uri: vscode.Uri.file('/other/root/p3') }],
            } as any);

            const fakeDiscoveryAdapter = { kind: 'discovery' };
            const fakeExecutionAdapter = { kind: 'execution' };
            sandbox.stub(projectUtils, 'createTestAdapters').returns({
                discoveryAdapter: fakeDiscoveryAdapter,
                executionAdapter: fakeExecutionAdapter,
            } as any);

            const interpreter = {
                displayName: 'Python 3.11',
                path: '/usr/bin/python3',
                version: { raw: '3.11.8' },
                sysPrefix: '/usr',
            };

            const interpreterService = {
                getActiveInterpreter: sandbox.stub().resolves(interpreter),
            } as any;

            const configSettings = {
                getSettings: sandbox.stub().returns({
                    testing: { unittestEnabled: false },
                }),
            } as any;

            const testController = createStubTestController();
            const envVarsService = {} as any;

            const registry = new TestProjectRegistry(
                testController,
                configSettings,
                interpreterService,
                envVarsService,
            );

            const projects = await registry.discoverAndRegisterProjects(workspaceUri);

            // Should fall back to default project since no projects are in the workspace
            assert.strictEqual(projects.length, 1);
            assert.strictEqual(projects[0].projectUri.toString(), workspaceUri.toString());
        });
    });

    async function setupSubtestProject() {
        const outer = { uri: Uri.file('/workspace'), name: 'workspace', index: 0 };
        const workspace = { uri: Uri.file('/workspace/Project1'), name: 'Project1', index: 1 };
        sandbox.stub(envExtApiInternal, 'useEnvExtension').returns(true);
        sandbox.stub(envExtApiInternal, 'getEnvExtApi').resolves({
            getPythonProjects: () => [workspace],
            getPythonProject: () => workspace,
            getEnvironment: sandbox.stub().resolves({ version: '3.12.0' }),
        } as any);
        const controller = createController({
            unittestEnabled: true,
            workspaceService: {
                workspaceFolders: [outer, workspace],
                getWorkspaceFolder: (uri: Uri) => (uri === outer.uri ? outer : workspace),
            },
        });

        // Use mutable collections so a refresh actually detaches the old method from the tree.
        function collection(parent?: vscode.TestItem) {
            const items = new Map<string, vscode.TestItem>();
            return Object.assign(items, {
                delete: items.delete.bind(items),
                add(item: vscode.TestItem) {
                    Object.assign(item, { parent });
                    items.set(item.id, item);
                },
            });
        }
        const roots = collection();
        controller.testController.items = roots;
        controller.testController.createTestItem = (id: string, label: string, uri: Uri) => {
            const item = createMockTestItem(id, uri.fsPath);
            return Object.assign(item, { label, children: collection(item) });
        };

        const runId = 'test.Tests.test';
        const payload: DiscoveredTestPayload = {
            cwd: workspace.uri.fsPath,
            status: 'success',
            tests: {
                type_: 'folder',
                name: workspace.name,
                path: workspace.uri.fsPath,
                id_: '.',
                children: [
                    {
                        type_: 'test',
                        name: 'test',
                        path: '/workspace/Project1/test.py',
                        id_: 'test.py::Tests::test',
                        runID: runId,
                        lineno: 1,
                    },
                ],
            },
        };
        const runTests = sandbox.stub();
        const discoverTests = sandbox.spy();
        sandbox.stub(projectUtils, 'createTestAdapters').callsFake((_provider, resolver) => ({
            discoveryAdapter: {
                discoverTests: async () => {
                    discoverTests();
                    resolver.resolveDiscovery(payload);
                },
            },
            executionAdapter: { runTests },
        }));
        const registry: TestProjectRegistry = controller.projectRegistry;
        await registry.discoverAndRegisterProjects(outer.uri);
        const [initial] = await registry.discoverAndRegisterProjects(workspace.uri);
        initial.resultResolver.resolveDiscovery(payload);
        const method = initial.resultResolver.runIdToTestItem.get(runId);
        assert.ok(method?.parent);
        const rootId = method.parent.id;

        const refreshes: Promise<void>[] = [];
        const passed: string[] = [];
        controller.testController.createTestRun = () => ({
            started: sandbox.spy(),
            passed: (item: vscode.TestItem) => passed.push(item.id),
            appendOutput: sandbox.spy(),
            end: sandbox.spy(),
        });

        async function withRun(body: (report: (id: string) => void) => void | Promise<void>) {
            const [project] = registry.getProjectsArray(workspace.uri);
            assert.ok(project, 'Rediscovery must keep the active project registered');
            const started = createDeferred<vscode.TestRun>();
            const finish = createDeferred();
            runTests.callsFake((_uri, _ids, _kind, run) => {
                started.resolve(run);
                return finish.promise;
            });
            const root = roots.get(rootId);
            assert.ok(root);
            const source = new vscode.CancellationTokenSource();
            const execution: Promise<void> = controller.runTests({ include: [root] }, source.token);
            try {
                const run = await Promise.race([started.promise, execution]);
                assert.ok(run, 'The project must start executing the selected tests');
                assert.deepStrictEqual(runTests.lastCall.args[1], [runId]);
                await body((id) => {
                    const subtest = `${runId} ${id}`;
                    const result = { [subtest]: { test: runId, subtest, outcome: 'subtest-success' } };
                    project.resultResolver.resolveExecution(
                        { cwd: workspace.uri.fsPath, status: 'success', error: '', result },
                        run,
                    );
                });
            } finally {
                finish.resolve();
                await execution;
                source.dispose();
            }
        }

        return {
            withRun,
            discoverTests,
            method,
            passed,
            refresh(scope: 'workspace' | 'all' = 'workspace'): Promise<void> {
                const uri = scope === 'all' ? undefined : workspace.uri;
                const refresh: Promise<void> = controller.refreshTestData(uri, { forceRefresh: true });
                refreshes.push(refresh);
                return refresh;
            },
            waitForRefresh: () => Promise.all(refreshes),
            cancelRefresh: () => controller.stopRefreshing(),
            get currentMethod() {
                const current = roots.get(rootId)?.children.get(method.id);
                assert.ok(current, 'Expected the test method in the current project tree');
                return current;
            },
            get subtests() {
                return Array.from(this.currentMethod.children, ([id]) => id);
            },
        };
    }

    test('reports all unittest subtests when project rediscovery starts during a run (#26312)', async () => {
        const project = await setupSubtestProject();
        const ids = ['[0]', '[1]', '[2]'];
        await project.withRun((report) => {
            project.refresh();
            project.refresh('all');
            ids.forEach(report);
            assert.strictEqual(project.currentMethod, project.method);
        });
        await project.waitForRefresh();
        assert.deepStrictEqual(project.passed, ids);
        // Each workspace refreshes once, even though the nested workspace was requested twice.
        sinon.assert.calledTwice(project.discoverTests);
        assert.notStrictEqual(project.currentMethod, project.method);
        assert.deepStrictEqual(project.subtests, ids);
    });

    test('reruns a unittest method with subtests from the previous run', async () => {
        const project = await setupSubtestProject();
        await project.withRun((report) => {
            report('[0]');
            project.refresh();
        });
        await project.waitForRefresh();
        assert.deepStrictEqual(project.subtests, ['[0]']);
        await project.withRun((report) => report('[1]'));
        assert.deepStrictEqual(project.subtests, ['[1]']);
    });

    test('waits for both overlapping unittest runs before refreshing the project', async () => {
        const project = await setupSubtestProject();
        await project.withRun(async (report) => {
            await project.withRun((otherReport) => {
                otherReport('[0]');
                project.refresh();
            });
            sinon.assert.notCalled(project.discoverTests);
            report('[1]');
        });
        await project.waitForRefresh();
        sinon.assert.calledOnce(project.discoverTests);
        assert.deepStrictEqual(project.subtests, ['[0]', '[1]']);
    });

    test('cancelling a pending refresh leaves the running unittest method attached', async () => {
        const project = await setupSubtestProject();
        await project.withRun(async (report) => {
            report('[0]');
            const refresh = project.refresh();
            project.cancelRefresh();
            await refresh;
            report('[1]');
        });
        sinon.assert.notCalled(project.discoverTests);
        assert.strictEqual(project.currentMethod, project.method);
        assert.strictEqual(project.method.children.size, 2);
    });

    suite('environment change self-heal', () => {
        const workspaceUri: Uri = vscode.Uri.file('/workspace/root');
        const workspaceFolder = ({ uri: workspaceUri, name: 'root', index: 0 } as unknown) as vscode.WorkspaceFolder;

        function setupController(hasProjects: boolean) {
            const controller = createController();
            (controller as any).workspaceService.getWorkspaceFolder = sandbox.stub().returns(workspaceFolder);
            (controller as any).workspaceService.workspaceFolders = [workspaceFolder];
            sandbox.stub((controller as any).projectRegistry, 'hasProjects').returns(hasProjects);
            const triggerStub = sandbox.stub((controller as any).envChangeRediscoverTrigger, 'trigger');
            const rediscoverStub = sandbox
                .stub(controller as any, 'discoverAllProjectsInWorkspace')
                .resolves(undefined);
            return { controller, triggerStub, rediscoverStub };
        }

        const newEnv = { envId: { id: 'env-1', managerId: 'm' } } as any;

        test('queues the affected workspace and triggers re-discovery when an environment is assigned', () => {
            const { controller, triggerStub } = setupController(true);

            (controller as any).handleEnvironmentChange({ uri: workspaceUri, old: undefined, new: newEnv });

            const pending = (controller as any).pendingEnvChangeWorkspaces as Map<string, vscode.WorkspaceFolder>;
            assert.strictEqual(pending.has(workspaceUri.toString()), true);
            assert.strictEqual(triggerStub.calledOnce, true);
        });

        test('ignores changes that clear the environment (no new env)', () => {
            const { controller, triggerStub } = setupController(true);

            (controller as any).handleEnvironmentChange({ uri: workspaceUri, old: newEnv, new: undefined });

            const pending = (controller as any).pendingEnvChangeWorkspaces as Map<string, vscode.WorkspaceFolder>;
            assert.strictEqual(pending.size, 0);
            assert.strictEqual(triggerStub.notCalled, true);
        });

        test('ignores workspaces that are not in project-based mode', () => {
            const { controller, triggerStub } = setupController(false);

            (controller as any).handleEnvironmentChange({ uri: workspaceUri, old: undefined, new: newEnv });

            const pending = (controller as any).pendingEnvChangeWorkspaces as Map<string, vscode.WorkspaceFolder>;
            assert.strictEqual(pending.size, 0);
            assert.strictEqual(triggerStub.notCalled, true);
        });

        test('re-discovers each pending workspace and clears the queue', async () => {
            const { controller, rediscoverStub } = setupController(true);

            const pending = (controller as any).pendingEnvChangeWorkspaces as Map<string, vscode.WorkspaceFolder>;
            pending.set(workspaceUri.toString(), workspaceFolder);

            await (controller as any).rediscoverPendingEnvChangeWorkspaces();

            assert.strictEqual(rediscoverStub.calledOnceWithExactly(workspaceUri), true);
            assert.strictEqual(pending.size, 0);
        });
    });
});
