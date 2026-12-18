// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

import { inject, injectable } from 'inversify';
import { CancellationToken, Disposable, Event, EventEmitter, Terminal, TerminalShellExecution } from 'vscode';
import '../../common/extensions';
import { IInterpreterService } from '../../interpreter/contracts';
import { IServiceContainer } from '../../ioc/types';
import { captureTelemetry } from '../../telemetry';
import { EventName } from '../../telemetry/constants';
import { ITerminalAutoActivation } from '../../terminals/types';
import { IApplicationShell, ITerminalManager } from '../application/types';
import { _SCRIPTS_DIR } from '../process/internal/scripts/constants';
import { IConfigurationService, IDisposableRegistry } from '../types';
import {
    ITerminalActivator,
    ITerminalHelper,
    ITerminalService,
    TerminalCreationOptions,
    TerminalShellType,
} from './types';
import { traceVerbose } from '../../logging';
import { sleep } from '../utils/async';
import { dispose } from '../utils/resourceLifecycle';
import { useEnvExtension } from '../../envExt/api.internal';
import { ensureTerminalLegacy } from '../../envExt/api.legacy';

interface StartedTerminal {
    terminal: Terminal;
}

class TerminalServiceOwner implements Disposable {
    public readonly services = new Set<TerminalService>();
    private disposed = false;

    public static getOrCreate(registry: IDisposableRegistry): TerminalServiceOwner {
        const existing = registry.find(
            (entry): entry is TerminalServiceOwner => entry instanceof TerminalServiceOwner && !entry.disposed,
        );
        if (existing) {
            return existing;
        }
        const owner = new TerminalServiceOwner();
        registry.push(owner);
        return owner;
    }

    public dispose(): void {
        this.disposed = true;
        const active = Array.from(this.services);
        this.services.clear();
        dispose(active);
    }
}

@injectable()
export class TerminalService implements ITerminalService, Disposable {
    private terminal?: Terminal;
    private pendingTerminal?: Promise<StartedTerminal>;
    private readonly ownedServices: Set<TerminalService>;
    private readonly terminalCloseListener: Disposable;
    private disposed = false;
    private terminalShellType!: TerminalShellType;
    private terminalClosed = new EventEmitter<void>();
    private terminalManager: ITerminalManager;
    private terminalHelper: ITerminalHelper;
    private terminalActivator: ITerminalActivator;
    private terminalAutoActivator: ITerminalAutoActivation;
    private applicationShell: IApplicationShell;
    private readonly executeCommandListeners: Set<Disposable> = new Set();
    private _terminalFirstLaunched: boolean = true;
    private pythonReplCommandQueue: string[] = [];
    private isReplReady: boolean = false;
    private replPromptListener?: Disposable;
    private replShellTypeListener?: Disposable;
    public get onDidCloseTerminal(): Event<void> {
        return this.terminalClosed.event.bind(this.terminalClosed);
    }

    constructor(
        @inject(IServiceContainer) private serviceContainer: IServiceContainer,
        private readonly options?: TerminalCreationOptions & { disposeOnClose?: boolean },
    ) {
        const disposableRegistry = this.serviceContainer.get<IDisposableRegistry>(IDisposableRegistry);
        this.terminalHelper = this.serviceContainer.get<ITerminalHelper>(ITerminalHelper);
        this.terminalManager = this.serviceContainer.get<ITerminalManager>(ITerminalManager);
        this.terminalAutoActivator = this.serviceContainer.get<ITerminalAutoActivation>(ITerminalAutoActivation);
        this.applicationShell = this.serviceContainer.get<IApplicationShell>(IApplicationShell);
        this.terminalActivator = this.serviceContainer.get<ITerminalActivator>(ITerminalActivator);
        this.terminalCloseListener = this.terminalManager.onDidCloseTerminal(this.terminalCloseHandler, this);
        this.ownedServices = TerminalServiceOwner.getOrCreate(disposableRegistry).services;
        this.ownedServices.add(this);
    }
    public dispose() {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.ownedServices.delete(this);
        this.terminalCloseListener?.dispose();
        const terminal = this.terminal;
        this.terminal = undefined;
        this.pendingTerminal = undefined;
        try {
            terminal?.dispose();
        } finally {
            this.disposeReplListener();
            this.pythonReplCommandQueue = [];
            this.executeCommandListeners.forEach((disposable) => disposable?.dispose());
            this.executeCommandListeners.clear();
            this.terminalClosed.dispose();
        }
    }
    public async sendCommand(command: string, args: string[], _?: CancellationToken): Promise<void> {
        const { terminal } = await this.ensureTerminal();
        this.assertTerminalIsCurrent(terminal);
        const text = this.terminalHelper.buildCommandForTerminal(this.terminalShellType, command, args);
        if (!this.options?.hideFromUser) {
            terminal.show(true);
        }

        await this.executeCommand(text, false);
    }
    /** @deprecated */
    public async sendText(text: string): Promise<void> {
        const { terminal } = await this.ensureTerminal();
        this.assertTerminalIsCurrent(terminal);
        if (!this.options?.hideFromUser) {
            terminal.show(true);
        }
        terminal.sendText(text);
    }
    public async executeCommand(
        commandLine: string,
        isPythonShell: boolean,
    ): Promise<TerminalShellExecution | undefined> {
        if (this.disposed) {
            return undefined;
        }
        if (isPythonShell) {
            if (this.isReplReady) {
                this.sendPythonShellCommand(commandLine);
                traceVerbose(`Python REPL sendText: ${commandLine}`);
            } else {
                // Queue command to run once REPL is ready.
                this.pythonReplCommandQueue.push(commandLine);
                traceVerbose(`Python REPL queued command: ${commandLine}`);
                this.startReplListener();
            }
            return undefined;
        }

        // Non-REPL code execution
        return this.executeCommandInternal(commandLine);
    }

    private startReplListener(): void {
        if (this.replPromptListener || this.replShellTypeListener) {
            return;
        }

        this.replShellTypeListener = this.terminalManager.onDidChangeTerminalState((terminal) => {
            if (this.terminal && terminal === this.terminal) {
                if (terminal.state.shell == 'python') {
                    traceVerbose('Python REPL ready from terminal shell api');
                    this.onReplReady();
                }
            }
        });

        let terminalData = '';
        this.replPromptListener = this.applicationShell.onDidWriteTerminalData((e) => {
            if (this.terminal && e.terminal === this.terminal) {
                terminalData += e.data;
                if (/>>>\s*$/.test(terminalData)) {
                    traceVerbose('Python REPL ready, from >>> prompt detection');
                    this.onReplReady();
                }
            }
        });
    }

    private onReplReady(): void {
        if (this.isReplReady) {
            return;
        }
        this.isReplReady = true;
        this.flushReplQueue();
        this.disposeReplListener();
    }

    private disposeReplListener(): void {
        if (this.replPromptListener) {
            this.replPromptListener.dispose();
            this.replPromptListener = undefined;
        }
        if (this.replShellTypeListener) {
            this.replShellTypeListener.dispose();
            this.replShellTypeListener = undefined;
        }
    }

    private flushReplQueue(): void {
        while (this.pythonReplCommandQueue.length > 0) {
            const commandLine = this.pythonReplCommandQueue.shift();
            if (commandLine) {
                traceVerbose(`Executing queued REPL command: ${commandLine}`);
                this.sendPythonShellCommand(commandLine);
            }
        }
    }

    // Send PyREPL's carriage-return binding for Enter separately from the bracketed-paste sequence.
    private sendPythonShellCommand(commandLine: string): void {
        if (commandLine.startsWith('\u001b[200~') && commandLine.endsWith('\u001b[201~')) {
            this.terminal?.sendText(commandLine, false);
            this.terminal?.sendText('\r', false);
        } else {
            this.terminal?.sendText(commandLine);
        }
    }

    private async executeCommandInternal(commandLine: string): Promise<TerminalShellExecution | undefined> {
        const terminal = this.terminal;
        if (!terminal) {
            traceVerbose('Terminal not available, cannot execute command');
            return undefined;
        }

        if (!this.options?.hideFromUser) {
            terminal.show(true);
        }

        // If terminal was just launched, wait some time for shell integration to onDidChangeShellIntegration.
        if (!terminal.shellIntegration && this._terminalFirstLaunched) {
            this._terminalFirstLaunched = false;
            const promise = new Promise<boolean>((resolve) => {
                const disposable = this.terminalManager.onDidChangeTerminalShellIntegration(() => {
                    // eslint-disable-next-line @typescript-eslint/no-use-before-define
                    clearTimeout(timer);
                    disposable.dispose();
                    resolve(true);
                });
                const TIMEOUT_DURATION = 500;
                const timer = setTimeout(() => {
                    disposable.dispose();
                    resolve(true);
                }, TIMEOUT_DURATION);
            });
            await promise;
        }

        if (terminal.shellIntegration) {
            const execution = terminal.shellIntegration.executeCommand(commandLine);
            traceVerbose(`Shell Integration is enabled, executeCommand: ${commandLine}`);
            return execution;
        } else {
            terminal.sendText(commandLine);
            traceVerbose(`Shell Integration is disabled, sendText: ${commandLine}`);
        }

        return undefined;
    }

    public async show(preserveFocus: boolean = true): Promise<void> {
        const { terminal } = await this.ensureTerminal(preserveFocus);
        this.assertTerminalIsCurrent(terminal);
        if (!this.options?.hideFromUser) {
            terminal.show(preserveFocus);
        }
    }
    public async ensureTerminal(preserveFocus: boolean = true): Promise<StartedTerminal> {
        if (this.disposed) {
            throw new Error('Terminal service is disposed');
        }
        if (this.pendingTerminal) {
            const joined = this.pendingTerminal;
            try {
                return await joined;
            } catch (error) {
                // The caller that started this startup reports its failure. A caller that joined it reuses the
                // terminal that is still current, as a later caller would.
                if (!this.disposed && !this.pendingTerminal && this.terminal) {
                    return { terminal: this.terminal };
                }
                throw error;
            }
        }
        if (this.terminal) {
            return { terminal: this.terminal };
        }

        const pending = this.createTerminal(preserveFocus);
        this.pendingTerminal = pending;
        try {
            return await pending;
        } catch (error) {
            // Keep a terminal that is still current, for example after a failed environment activation, so
            // later commands reuse it and its close handler releases a one-shot service. Release a one-shot
            // service here only when this startup left no terminal to close.
            if (this.pendingTerminal === pending && !this.terminal && this.options?.disposeOnClose) {
                dispose([this]);
            }
            throw error;
        } finally {
            if (this.pendingTerminal === pending) {
                this.pendingTerminal = undefined;
            }
        }
    }

    private async createTerminal(preserveFocus: boolean): Promise<StartedTerminal> {
        if (useEnvExtension()) {
            const terminal = await ensureTerminalLegacy(this.options?.resource, {
                name: this.options?.title || 'Python',
                hideFromUser: this.options?.hideFromUser,
                iconPath: this.options?.iconPath,
            });
            if (this.disposed) {
                terminal.dispose();
                throw new Error('Terminal service is disposed');
            }
            if (terminal.exitStatus !== undefined) {
                throw new Error('Terminal service was closed');
            }
            this.terminal = terminal;
            return { terminal };
        }

        this.terminalShellType = this.terminalHelper.identifyTerminalShell(this.terminal);
        const terminal = this.terminalManager.createTerminal({
            name: this.options?.title || 'Python',
            hideFromUser: this.options?.hideFromUser,
            iconPath: this.options?.iconPath,
        });
        this.terminal = terminal;
        this.terminalAutoActivator.disableAutoActivation(terminal);

        await sleep(100);
        this.assertTerminalIsCurrent(terminal);
        await this.terminalActivator.activateEnvironmentInTerminal(terminal, {
            resource: this.options?.resource,
            preserveFocus,
            interpreter: this.options?.interpreter,
            hideFromUser: this.options?.hideFromUser,
        });
        this.assertTerminalIsCurrent(terminal);

        if (!this.options?.hideFromUser) {
            terminal.show(preserveFocus);
        }

        this.sendTelemetry().ignoreErrors();
        return { terminal };
    }

    private assertTerminalIsCurrent(terminal: Terminal): void {
        if (terminal !== this.terminal) {
            throw new Error('Terminal service was closed');
        }
    }

    private terminalCloseHandler(terminal: Terminal) {
        if (terminal === this.terminal) {
            this.terminal = undefined;
            this.pendingTerminal = undefined;
            this.isReplReady = false;
            this.disposeReplListener();
            this.pythonReplCommandQueue = [];
            this.terminalClosed.fire();
            if (this.options?.disposeOnClose) {
                this.dispose();
            }
        }
    }

    private async sendTelemetry() {
        const pythonPath = this.serviceContainer
            .get<IConfigurationService>(IConfigurationService)
            .getSettings(this.options?.resource).pythonPath;
        const interpreterInfo =
            this.options?.interpreter ||
            (await this.serviceContainer
                .get<IInterpreterService>(IInterpreterService)
                .getInterpreterDetails(pythonPath));
        const pythonVersion = interpreterInfo && interpreterInfo.version ? interpreterInfo.version.raw : undefined;
        const interpreterType = interpreterInfo ? interpreterInfo.envType : undefined;
        captureTelemetry(EventName.TERMINAL_CREATE, {
            terminal: this.terminalShellType,
            pythonVersion,
            interpreterType,
        });
    }
}
