// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.
import { expect } from 'chai';
import * as TypeMoq from 'typemoq';
import * as sinon from 'sinon';
import { Disposable, Terminal, TextDocument, TextEditor, Uri } from 'vscode';

import { ICommandManager, IDocumentManager, IWorkspaceService } from '../../../client/common/application/types';
import { Commands } from '../../../client/common/constants';
import { IServiceContainer } from '../../../client/ioc/types';
import { CodeExecutionManager } from '../../../client/terminals/codeExecution/codeExecutionManager';
import { ICodeExecutionHelper, ICodeExecutionManager, ICodeExecutionService } from '../../../client/terminals/types';
import { IConfigurationService, IPythonSettings } from '../../../client/common/types';
import { IInterpreterService } from '../../../client/interpreter/contracts';
import { PythonEnvironment } from '../../../client/pythonEnvironments/info';
import * as triggerApis from '../../../client/pythonEnvironments/creation/createEnvironmentTrigger';
import * as extapi from '../../../client/envExt/api.internal';

suite('Terminal - Code Execution Manager', () => {
    let executionManager: ICodeExecutionManager;
    let workspace: TypeMoq.IMock<IWorkspaceService>;
    let commandManager: TypeMoq.IMock<ICommandManager>;
    let disposables: Disposable[] = [];
    let serviceContainer: TypeMoq.IMock<IServiceContainer>;
    let documentManager: TypeMoq.IMock<IDocumentManager>;
    let configService: TypeMoq.IMock<IConfigurationService>;
    let interpreterService: TypeMoq.IMock<IInterpreterService>;
    let triggerCreateEnvironmentCheckNonBlockingStub: sinon.SinonStub;
    let useEnvExtensionStub: sinon.SinonStub;
    setup(() => {
        useEnvExtensionStub = sinon.stub(extapi, 'useEnvExtension');
        useEnvExtensionStub.returns(false);

        workspace = TypeMoq.Mock.ofType<IWorkspaceService>();
        workspace
            .setup((c) => c.onDidChangeWorkspaceFolders(TypeMoq.It.isAny(), TypeMoq.It.isAny(), TypeMoq.It.isAny()))
            .returns(() => {
                return {
                    dispose: () => void 0,
                };
            });
        documentManager = TypeMoq.Mock.ofType<IDocumentManager>();
        commandManager = TypeMoq.Mock.ofType<ICommandManager>(undefined, TypeMoq.MockBehavior.Strict);
        serviceContainer = TypeMoq.Mock.ofType<IServiceContainer>();
        configService = TypeMoq.Mock.ofType<IConfigurationService>();
        interpreterService = TypeMoq.Mock.ofType<IInterpreterService>();
        interpreterService
            .setup((i) => i.getActiveInterpreter(TypeMoq.It.isAny()))
            .returns(() => Promise.resolve(({ path: 'ps' } as unknown) as PythonEnvironment));
        serviceContainer.setup((c) => c.get(IInterpreterService)).returns(() => interpreterService.object);
        executionManager = new CodeExecutionManager(
            commandManager.object,
            documentManager.object,
            disposables,
            configService.object,
            serviceContainer.object,
        );
        triggerCreateEnvironmentCheckNonBlockingStub = sinon.stub(
            triggerApis,
            'triggerCreateEnvironmentCheckNonBlocking',
        );
        triggerCreateEnvironmentCheckNonBlockingStub.returns(undefined);
    });
    teardown(() => {
        sinon.restore();
        disposables.forEach((disposable) => {
            if (disposable) {
                disposable.dispose();
            }
        });

        disposables = [];
    });

    test('Ensure commands are registered', async () => {
        const registered: string[] = [];
        commandManager
            .setup((c) => c.registerCommand)
            .returns(() => {
                return (command: string, _callback: (...args: any[]) => any, _thisArg?: any) => {
                    registered.push(command);
                    return { dispose: () => void 0 };
                };
            });

        executionManager.registerCommands();

        const sorted = registered.sort();
        expect(sorted).to.deep.equal(
            [
                Commands.Exec_In_Separate_Terminal,
                Commands.Exec_In_Terminal,
                Commands.Exec_In_Terminal_Icon,
                Commands.Exec_Selection_In_Django_Shell,
                Commands.Exec_Selection_In_Terminal,
            ].sort(),
        );
    });

    test('Run Python File passes an unquoted script path to Python Environments', async () => {
        useEnvExtensionStub.returns(true);
        const commandHandlers = new Map<string, (file: Uri) => Promise<void>>();
        commandManager
            .setup((c) => c.registerCommand as any)
            .returns(() => (command: string, callback: (file: Uri) => Promise<void>) => {
                commandHandlers.set(command, callback);
                return { dispose: () => void 0 };
            });
        executionManager.registerCommands();

        const helper = TypeMoq.Mock.ofType<ICodeExecutionHelper>();
        serviceContainer.setup((s) => s.get(TypeMoq.It.isValue(ICodeExecutionHelper))).returns(() => helper.object);
        configService
            .setup((c) => c.getSettings(TypeMoq.It.isAny()))
            .returns(
                () =>
                    ({
                        terminal: { executeInFileDir: false, launchArgs: ['-I'], focusAfterLaunch: false },
                    } as IPythonSettings),
            );

        const terminal = ({ show: sinon.stub() } as unknown) as Terminal;
        const runInTerminalStub = sinon.stub(extapi, 'runInTerminal').resolves(terminal);
        const runInDedicatedTerminalStub = sinon.stub(extapi, 'runInDedicatedTerminal').resolves(terminal);
        for (const command of [
            Commands.Exec_In_Terminal,
            Commands.Exec_In_Terminal_Icon,
            Commands.Exec_In_Separate_Terminal,
        ]) {
            for (const script of [
                'with spaces/main.py',
                'space and $AUDIT_UNSET.py',
                "space and apostrophe's.py",
                'space and "quotes".py',
                '$(touch marker).py',
            ]) {
                const file = Uri.file(`/workspace/${script}`);
                await commandHandlers.get(command)!(file);

                const expectedRunner =
                    command === Commands.Exec_In_Separate_Terminal ? runInDedicatedTerminalStub : runInTerminalStub;
                sinon.assert.calledOnceWithExactly(expectedRunner, file, ['-I', file.fsPath], undefined, false);
                const otherRunner =
                    command === Commands.Exec_In_Separate_Terminal ? runInTerminalStub : runInDedicatedTerminalStub;
                sinon.assert.notCalled(otherRunner);
                runInTerminalStub.resetHistory();
                runInDedicatedTerminalStub.resetHistory();
            }
        }
    });

    test('Ensure executeFileInterTerminal will do nothing if no file is avialble', async () => {
        let commandHandler: undefined | (() => Promise<void>);
        commandManager
            .setup((c) => c.registerCommand as any)
            .returns(() => {
                return (command: string, callback: (...args: any[]) => any, _thisArg?: any) => {
                    if (command === Commands.Exec_In_Terminal) {
                        commandHandler = callback;
                    }
                    return { dispose: () => void 0 };
                };
            });
        executionManager.registerCommands();

        expect(commandHandler).not.to.be.an('undefined', 'Command handler not initialized');

        const helper = TypeMoq.Mock.ofType<ICodeExecutionHelper>();
        serviceContainer.setup((s) => s.get(TypeMoq.It.isValue(ICodeExecutionHelper))).returns(() => helper.object);

        await commandHandler!();
        helper.verify(async (h) => h.getFileToExecute(), TypeMoq.Times.once());
    });

    test('Ensure executeFileInterTerminal will use provided file', async () => {
        let commandHandler: undefined | ((file: Uri) => Promise<void>);
        commandManager
            .setup((c) => c.registerCommand as any)
            .returns(() => {
                return (command: string, callback: (...args: any[]) => any, _thisArg?: any) => {
                    if (command === Commands.Exec_In_Terminal) {
                        commandHandler = callback;
                    }
                    return { dispose: () => void 0 };
                };
            });
        executionManager.registerCommands();

        expect(commandHandler).not.to.be.an('undefined', 'Command handler not initialized');

        const helper = TypeMoq.Mock.ofType<ICodeExecutionHelper>();
        serviceContainer.setup((s) => s.get(TypeMoq.It.isValue(ICodeExecutionHelper))).returns(() => helper.object);

        const executionService = TypeMoq.Mock.ofType<ICodeExecutionService>();
        serviceContainer
            .setup((s) => s.get(TypeMoq.It.isValue(ICodeExecutionService), TypeMoq.It.isValue('standard')))
            .returns(() => executionService.object);

        const fileToExecute = Uri.file('x');
        await commandHandler!(fileToExecute);
        helper.verify(async (h) => h.getFileToExecute(), TypeMoq.Times.never());
        executionService.verify(
            async (e) => e.executeFile(TypeMoq.It.isValue(fileToExecute), TypeMoq.It.isAny()),
            TypeMoq.Times.once(),
        );
    });

    test('Ensure executeFileInterTerminal will use active file', async () => {
        let commandHandler: undefined | ((file: Uri) => Promise<void>);
        commandManager
            .setup((c) => c.registerCommand as any)
            .returns(() => {
                return (command: string, callback: (...args: any[]) => any, _thisArg?: any) => {
                    if (command === Commands.Exec_In_Terminal) {
                        commandHandler = callback;
                    }
                    return { dispose: () => void 0 };
                };
            });
        executionManager.registerCommands();

        expect(commandHandler).not.to.be.an('undefined', 'Command handler not initialized');

        const fileToExecute = Uri.file('x');
        const helper = TypeMoq.Mock.ofType<ICodeExecutionHelper>();
        serviceContainer.setup((s) => s.get(TypeMoq.It.isValue(ICodeExecutionHelper))).returns(() => helper.object);
        helper.setup(async (h) => h.getFileToExecute()).returns(() => Promise.resolve(fileToExecute));
        const executionService = TypeMoq.Mock.ofType<ICodeExecutionService>();
        serviceContainer
            .setup((s) => s.get(TypeMoq.It.isValue(ICodeExecutionService), TypeMoq.It.isValue('standard')))
            .returns(() => executionService.object);

        await commandHandler!(fileToExecute);
        executionService.verify(
            async (e) => e.executeFile(TypeMoq.It.isValue(fileToExecute), TypeMoq.It.isAny()),
            TypeMoq.Times.once(),
        );
    });

    test('Ensure executeUsingExtension does not pass extra quotes in path with spaces', async () => {
        useEnvExtensionStub.returns(true);
        const runInTerminalStub = sinon.stub(extapi, 'runInTerminal');
        const showStub = sinon.stub();
        runInTerminalStub.resolves({ show: showStub } as any);

        let commandHandler: undefined | ((file: Uri) => Promise<void>);
        commandManager
            .setup((c) => c.registerCommand as any)
            .returns(() => {
                return (command: string, callback: (...args: any[]) => any, _thisArg?: any) => {
                    if (command === Commands.Exec_In_Terminal) {
                        commandHandler = callback;
                    }
                    return { dispose: () => void 0 };
                };
            });

        const pythonSettings = TypeMoq.Mock.ofType<IPythonSettings>();
        pythonSettings
            .setup((p) => p.terminal)
            .returns(() => ({ launchArgs: ['--custom'], executeInFileDir: false } as any));
        configService.setup((c) => c.getSettings(TypeMoq.It.isAny())).returns(() => pythonSettings.object);

        const helper = TypeMoq.Mock.ofType<ICodeExecutionHelper>();
        helper.setup((h) => h.saveFileIfDirty(TypeMoq.It.isAny())).returns((f) => Promise.resolve(f));
        serviceContainer.setup((s) => s.get(TypeMoq.It.isValue(ICodeExecutionHelper))).returns(() => helper.object);

        executionManager.registerCommands();

        const fileWithSpaces = Uri.file('/path with spaces/script.py');
        await commandHandler!(fileWithSpaces);

        expect(runInTerminalStub.calledOnce).to.be.true;
        const passedArgs = runInTerminalStub.firstCall.args[1];
        expect(passedArgs).to.deep.equal(['--custom', fileWithSpaces.fsPath]);
    });

    test('Ensure executeUsingExtension does not pass extra quotes in path with spaces for dedicated terminal', async () => {
        useEnvExtensionStub.returns(true);
        const runInDedicatedTerminalStub = sinon.stub(extapi, 'runInDedicatedTerminal');
        const showStub = sinon.stub();
        runInDedicatedTerminalStub.resolves({ show: showStub } as any);

        let commandHandler: undefined | ((file: Uri) => Promise<void>);
        commandManager
            .setup((c) => c.registerCommand as any)
            .returns(() => {
                return (command: string, callback: (...args: any[]) => any, _thisArg?: any) => {
                    if (command === Commands.Exec_In_Separate_Terminal) {
                        commandHandler = callback;
                    }
                    return { dispose: () => void 0 };
                };
            });

        const pythonSettings = TypeMoq.Mock.ofType<IPythonSettings>();
        pythonSettings.setup((p) => p.terminal).returns(() => ({ launchArgs: [], executeInFileDir: false } as any));
        configService.setup((c) => c.getSettings(TypeMoq.It.isAny())).returns(() => pythonSettings.object);

        const helper = TypeMoq.Mock.ofType<ICodeExecutionHelper>();
        helper.setup((h) => h.saveFileIfDirty(TypeMoq.It.isAny())).returns((f) => Promise.resolve(f));
        serviceContainer.setup((s) => s.get(TypeMoq.It.isValue(ICodeExecutionHelper))).returns(() => helper.object);

        executionManager.registerCommands();

        const fileWithSpaces = Uri.file('C:\\My Folder with Spaces\\main.py');
        await commandHandler!(fileWithSpaces);

        expect(runInDedicatedTerminalStub.calledOnce).to.be.true;
        const passedArgs = runInDedicatedTerminalStub.firstCall.args[1];
        expect(passedArgs).to.deep.equal([fileWithSpaces.fsPath]);
    });

    async function testExecutionOfSelectionWithoutAnyActiveDocument(commandId: string, executionSericeId: string) {
        let commandHandler: undefined | (() => Promise<void>);
        commandManager
            .setup((c) => c.registerCommand as any)
            .returns(() => {
                return (command: string, callback: (...args: any[]) => any, _thisArg?: any) => {
                    if (command === commandId) {
                        commandHandler = callback;
                    }
                    return { dispose: () => void 0 };
                };
            });
        executionManager.registerCommands();

        expect(commandHandler).not.to.be.an('undefined', 'Command handler not initialized');

        const helper = TypeMoq.Mock.ofType<ICodeExecutionHelper>();
        serviceContainer.setup((s) => s.get(TypeMoq.It.isValue(ICodeExecutionHelper))).returns(() => helper.object);
        const executionService = TypeMoq.Mock.ofType<ICodeExecutionService>();
        serviceContainer
            .setup((s) => s.get(TypeMoq.It.isValue(ICodeExecutionService), TypeMoq.It.isValue(executionSericeId)))
            .returns(() => executionService.object);
        documentManager.setup((d) => d.activeTextEditor).returns(() => undefined);

        await commandHandler!();
        executionService.verify(async (e) => e.execute(TypeMoq.It.isAny()), TypeMoq.Times.never());
    }

    test('Ensure executeSelectionInTerminal will do nothing if theres no active document', async () => {
        await testExecutionOfSelectionWithoutAnyActiveDocument(Commands.Exec_Selection_In_Terminal, 'standard');
    });

    test('Ensure executeSelectionInDjangoShell will do nothing if theres no active document', async () => {
        await testExecutionOfSelectionWithoutAnyActiveDocument(Commands.Exec_Selection_In_Django_Shell, 'djangoShell');
    });

    async function testExecutionOfSlectionWithoutAnythingSelected(commandId: string, executionServiceId: string) {
        let commandHandler: undefined | (() => Promise<void>);
        commandManager
            .setup((c) => c.registerCommand as any)
            .returns(() => {
                return (command: string, callback: (...args: any[]) => any, _thisArg?: any) => {
                    if (command === commandId) {
                        commandHandler = callback;
                    }
                    return { dispose: () => void 0 };
                };
            });
        executionManager.registerCommands();

        expect(commandHandler).not.to.be.an('undefined', 'Command handler not initialized');

        const helper = TypeMoq.Mock.ofType<ICodeExecutionHelper>();
        serviceContainer.setup((s) => s.get(TypeMoq.It.isValue(ICodeExecutionHelper))).returns(() => helper.object);
        helper.setup((h) => h.getSelectedTextToExecute).returns(() => () => Promise.resolve(''));
        const executionService = TypeMoq.Mock.ofType<ICodeExecutionService>();
        serviceContainer
            .setup((s) => s.get(TypeMoq.It.isValue(ICodeExecutionService), TypeMoq.It.isValue(executionServiceId)))
            .returns(() => executionService.object);
        documentManager
            .setup((d) => d.activeTextEditor)
            .returns(() => {
                return {} as any;
            });

        await commandHandler!();
        executionService.verify(async (e) => e.execute(TypeMoq.It.isAny()), TypeMoq.Times.never());
    }

    test('Ensure executeSelectionInTerminal will do nothing if no text is selected', async () => {
        await testExecutionOfSlectionWithoutAnythingSelected(Commands.Exec_Selection_In_Terminal, 'standard');
    });

    test('Ensure executeSelectionInDjangoShell will do nothing if no text is selected', async () => {
        await testExecutionOfSlectionWithoutAnythingSelected(Commands.Exec_Selection_In_Django_Shell, 'djangoShell');
    });

    async function testExecutionOfSelectionIsSentToTerminal(commandId: string, executionServiceId: string) {
        let commandHandler: undefined | (() => Promise<void>);
        commandManager
            .setup((c) => c.registerCommand as any)
            .returns(() => {
                return (command: string, callback: (...args: any[]) => any, _thisArg?: any) => {
                    if (command === commandId) {
                        commandHandler = callback;
                    }
                    return { dispose: () => void 0 };
                };
            });
        executionManager.registerCommands();

        expect(commandHandler).not.to.be.an('undefined', 'Command handler not initialized');

        const textSelected = 'abcd';
        const activeDocumentUri = Uri.file('abc');
        const helper = TypeMoq.Mock.ofType<ICodeExecutionHelper>();
        serviceContainer.setup((s) => s.get(TypeMoq.It.isValue(ICodeExecutionHelper))).returns(() => helper.object);
        helper.setup((h) => h.getSelectedTextToExecute).returns(() => () => Promise.resolve(textSelected));
        helper
            .setup((h) => h.normalizeLines)
            .returns(() => () => Promise.resolve(textSelected))
            .verifiable(TypeMoq.Times.once());
        const executionService = TypeMoq.Mock.ofType<ICodeExecutionService>();
        serviceContainer
            .setup((s) => s.get(TypeMoq.It.isValue(ICodeExecutionService), TypeMoq.It.isValue(executionServiceId)))
            .returns(() => executionService.object);
        const document = TypeMoq.Mock.ofType<TextDocument>();
        document.setup((d) => d.uri).returns(() => activeDocumentUri);
        const activeEditor = TypeMoq.Mock.ofType<TextEditor>();
        activeEditor.setup((e) => e.document).returns(() => document.object);
        documentManager.setup((d) => d.activeTextEditor).returns(() => activeEditor.object);

        await commandHandler!();
        executionService.verify(
            async (e) => e.execute(TypeMoq.It.isValue(textSelected), TypeMoq.It.isValue(activeDocumentUri)),
            TypeMoq.Times.once(),
        );
        helper.verifyAll();
    }
    test('Ensure executeSelectionInTerminal will normalize selected text and send it to the terminal', async () => {
        await testExecutionOfSelectionIsSentToTerminal(Commands.Exec_Selection_In_Terminal, 'standard');
    });

    test('Ensure executeSelectionInDjangoShell will normalize selected text and send it to the terminal', async () => {
        await testExecutionOfSelectionIsSentToTerminal(Commands.Exec_Selection_In_Django_Shell, 'djangoShell');
    });

    test('Ensure executeUsingExtension delegates to standard execution service when terminal.commandPrefix is set', async () => {
        useEnvExtensionStub.returns(true);
        const runInTerminalStub = sinon.stub(extapi, 'runInTerminal');
        const fileToExecute = Uri.file('test_uv.py');

        let commandHandler: undefined | ((file?: Uri) => Promise<void>);
        commandManager
            .setup((c) => c.registerCommand as any)
            .returns(() => {
                return (command: string, callback: (...args: any[]) => any) => {
                    if (command === Commands.Exec_In_Terminal_Icon) {
                        commandHandler = callback;
                    }
                    return { dispose: () => void 0 };
                };
            });
        executionManager.registerCommands();
        expect(commandHandler).not.to.be.an('undefined');

        const helper = TypeMoq.Mock.ofType<ICodeExecutionHelper>();
        helper.setup((h) => h.saveFileIfDirty(fileToExecute)).returns(() => Promise.resolve(fileToExecute));
        serviceContainer.setup((s) => s.get(TypeMoq.It.isValue(ICodeExecutionHelper))).returns(() => helper.object);

        const settings = TypeMoq.Mock.ofType<IPythonSettings>();
        settings
            .setup((s) => s.terminal)
            .returns(
                () =>
                    ({
                        commandPrefix: ['uv', 'run'],
                        executeInFileDir: false,
                        focusAfterLaunch: false,
                        launchArgs: [],
                        activateEnvironment: true,
                        activateEnvInCurrentTerminal: false,
                        shellIntegration: { enabled: false },
                    } as any),
            );
        configService.setup((c) => c.getSettings(TypeMoq.It.isAny())).returns(() => settings.object);

        const executionService = TypeMoq.Mock.ofType<ICodeExecutionService>();
        executionService
            .setup((e) => e.executeFile(fileToExecute, TypeMoq.It.isValue({ newTerminalPerFile: false })))
            .returns(() => Promise.resolve())
            .verifiable(TypeMoq.Times.once());
        serviceContainer
            .setup((s) => s.get(TypeMoq.It.isValue(ICodeExecutionService), TypeMoq.It.isValue('standard')))
            .returns(() => executionService.object);

        await commandHandler!(fileToExecute);

        expect(runInTerminalStub.called).to.equal(false);
        executionService.verifyAll();
    });
});
