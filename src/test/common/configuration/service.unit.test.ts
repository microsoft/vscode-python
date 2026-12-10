// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT License.

'use strict';

import { expect } from 'chai';
import * as sinon from 'sinon';
import * as TypeMoq from 'typemoq';
import {
    ConfigurationChangeEvent,
    ConfigurationTarget,
    Disposable,
    Event,
    Uri,
    WorkspaceConfiguration,
    WorkspaceFoldersChangeEvent,
} from 'vscode';
import { IWorkspaceService } from '../../../client/common/application/types';
import { PythonSettings } from '../../../client/common/configSettings';
import { ConfigurationService } from '../../../client/common/configuration/service';
import { IExtensions, IInterpreterPathService, IPythonSettings } from '../../../client/common/types';
import { IInterpreterAutoSelectionService } from '../../../client/interpreter/autoSelection/types';
import { IServiceContainer } from '../../../client/ioc/types';
import * as EnvFileTelemetry from '../../../client/telemetry/envFileTelemetry';
import { MockAutoSelectionService } from '../../mocks/autoSelector';
import { MockExtensions } from '../../mocks/extensions';

function trackedEvent<T>(): { event: Event<T>; listeners: Set<unknown> } {
    const listeners = new Set<unknown>();
    const event: Event<T> = (listener) => {
        listeners.add(listener);
        return new Disposable(() => listeners.delete(listener));
    };
    return { event, listeners };
}

suite('Configuration Service', () => {
    const resource = Uri.parse('a');
    let workspaceService: TypeMoq.IMock<IWorkspaceService>;
    let interpreterPathService: TypeMoq.IMock<IInterpreterPathService>;
    let serviceContainer: TypeMoq.IMock<IServiceContainer>;
    let configService: ConfigurationService;
    setup(() => {
        workspaceService = TypeMoq.Mock.ofType<IWorkspaceService>();
        workspaceService
            .setup((w) => w.getWorkspaceFolder(resource))
            .returns(() => ({
                uri: resource,
                index: 0,
                name: '0',
            }));
        interpreterPathService = TypeMoq.Mock.ofType<IInterpreterPathService>();
        serviceContainer = TypeMoq.Mock.ofType<IServiceContainer>();
        serviceContainer.setup((s) => s.get(IWorkspaceService)).returns(() => workspaceService.object);
        serviceContainer.setup((s) => s.get(IInterpreterPathService)).returns(() => interpreterPathService.object);
        configService = new ConfigurationService(serviceContainer.object);
    });

    teardown(() => {
        PythonSettings.dispose();
    });

    function setupConfigProvider(): TypeMoq.IMock<WorkspaceConfiguration> {
        const workspaceConfig = TypeMoq.Mock.ofType<WorkspaceConfiguration>();
        workspaceService
            .setup((w) => w.getConfiguration(TypeMoq.It.isValue('python'), TypeMoq.It.isValue(resource)))
            .returns(() => workspaceConfig.object);
        return workspaceConfig;
    }

    test('Fetching settings goes as expected', () => {
        const interpreterAutoSelectionProxyService = TypeMoq.Mock.ofType<IInterpreterAutoSelectionService>();
        serviceContainer
            .setup((s) => s.get(IInterpreterAutoSelectionService))
            .returns(() => interpreterAutoSelectionProxyService.object)
            .verifiable(TypeMoq.Times.once());
        const settings = configService.getSettings();
        expect(settings).to.be.instanceOf(PythonSettings);
    });

    test('Only the active service container shares settings and their listeners', () => {
        const folders = trackedEvent<WorkspaceFoldersChangeEvent>();
        const configuration = trackedEvent<ConfigurationChangeEvent>();
        const interpreter = trackedEvent<never>();
        const autoSelection = trackedEvent<void>();
        const assertListenerCount = (count: number) => {
            expect(folders.listeners.size).to.equal(count);
            expect(configuration.listeners.size).to.equal(count);
            expect(interpreter.listeners.size).to.equal(count);
            expect(autoSelection.listeners.size).to.equal(count);
        };
        const autoSelectionService = new MockAutoSelectionService();
        sinon.stub(autoSelectionService, 'onDidChangeAutoSelectedInterpreter').get(() => autoSelection.event);
        sinon.stub(EnvFileTelemetry, 'sendSettingTelemetry');
        serviceContainer.setup((s) => s.get(IInterpreterAutoSelectionService)).returns(() => autoSelectionService);
        serviceContainer.setup((s) => s.get(IExtensions)).returns(() => new MockExtensions());
        workspaceService.setup((w) => w.onDidChangeWorkspaceFolders).returns(() => folders.event);
        workspaceService.setup((w) => w.onDidChangeConfiguration).returns(() => configuration.event);
        interpreterPathService.setup((i) => i.onDidChange).returns(() => interpreter.event);
        interpreterPathService.setup((i) => i.get(TypeMoq.It.isAny())).returns(() => '/env/bin/python');
        // Match by string: Uri caches its formatted value, so a deep-equality matcher stops matching after a read.
        const folderUri = Uri.file('/work/folder');
        const isFolderUri = TypeMoq.It.is<Uri>((uri) => uri?.toString() === folderUri.toString());
        workspaceService
            .setup((w) => w.getWorkspaceFolder(isFolderUri))
            .returns(() => ({ uri: folderUri, index: 0, name: 'folder' }));
        const folderConfig = TypeMoq.Mock.ofType<WorkspaceConfiguration>();
        folderConfig.setup((w) => w.get('venvPath')).returns(() => '/venvs');
        workspaceService
            .setup((w) => w.getConfiguration(TypeMoq.It.isValue('python'), isFolderUri))
            .returns(() => folderConfig.object);
        const assertReadsValues = (settings: IPythonSettings) => {
            expect(settings).to.be.instanceOf(PythonSettings);
            expect(settings.pythonPath).to.equal('/env/bin/python');
            expect(settings.venvPath).to.equal('/venvs');
        };
        const otherContainer = TypeMoq.Mock.ofType<IServiceContainer>().object;

        PythonSettings.activateFor(serviceContainer.object);
        try {
            const owned = configService.getSettings(folderUri);
            expect(configService.getSettings(folderUri)).to.equal(owned);
            assertReadsValues(owned);
            assertListenerCount(1);

            PythonSettings.deactivateFor(serviceContainer.object);
            assertListenerCount(0);
            const retired = configService.getSettings(folderUri);
            expect(retired).to.not.equal(owned);
            expect(configService.getSettings(folderUri)).to.not.equal(retired);
            assertReadsValues(retired);
            assertListenerCount(0);

            PythonSettings.activateFor(otherContainer);
            const inactive = configService.getSettings(folderUri);
            expect(configService.getSettings(folderUri)).to.not.equal(inactive);
            assertReadsValues(inactive);
            assertListenerCount(0);
        } finally {
            PythonSettings.deactivateFor(serviceContainer.object);
            PythonSettings.deactivateFor(otherContainer);
            sinon.restore();
        }
        assertListenerCount(0);
    });

    test('Do not update global settings if global value is already equal to the new value', async () => {
        const workspaceConfig = setupConfigProvider();

        workspaceConfig
            .setup((w) => w.inspect('setting'))
            .returns(() => ({ globalValue: 'globalValue', key: 'setting' }));
        workspaceConfig
            .setup((w) => w.update('setting', 'globalValue', ConfigurationTarget.Global))
            .returns(() => Promise.resolve())
            .verifiable(TypeMoq.Times.never());

        await configService.updateSetting('setting', 'globalValue', resource, ConfigurationTarget.Global);

        workspaceConfig.verifyAll();
    });

    test('Update global settings if global value is not equal to the new value', async () => {
        const workspaceConfig = setupConfigProvider();

        workspaceConfig
            .setup((w) => w.inspect('setting'))
            .returns(() => ({ globalValue: 'globalValue', key: 'setting' }));
        workspaceConfig
            .setup((w) => w.update('setting', 'newGlobalValue', ConfigurationTarget.Global))
            .returns(() => Promise.resolve())
            .verifiable(TypeMoq.Times.once());

        await configService.updateSetting('setting', 'newGlobalValue', resource, ConfigurationTarget.Global);

        workspaceConfig.verifyAll();
    });

    test('Do not update workspace settings if workspace value is already equal to the new value', async () => {
        const workspaceConfig = setupConfigProvider();

        workspaceConfig
            .setup((w) => w.inspect('setting'))
            .returns(() => ({ workspaceValue: 'workspaceValue', key: 'setting' }));
        workspaceConfig
            .setup((w) => w.update('setting', 'workspaceValue', ConfigurationTarget.Workspace))
            .returns(() => Promise.resolve())
            .verifiable(TypeMoq.Times.never());

        await configService.updateSetting('setting', 'workspaceValue', resource, ConfigurationTarget.Workspace);

        workspaceConfig.verifyAll();
    });

    test('Update workspace settings if workspace value is not equal to the new value', async () => {
        const workspaceConfig = setupConfigProvider();

        workspaceConfig
            .setup((w) => w.inspect('setting'))
            .returns(() => ({ workspaceValue: 'workspaceValue', key: 'setting' }));
        workspaceConfig
            .setup((w) => w.update('setting', 'newWorkspaceValue', ConfigurationTarget.Workspace))
            .returns(() => Promise.resolve())
            .verifiable(TypeMoq.Times.once());

        await configService.updateSetting('setting', 'newWorkspaceValue', resource, ConfigurationTarget.Workspace);

        workspaceConfig.verifyAll();
    });

    test('Do not update workspace folder settings if workspace folder value is already equal to the new value', async () => {
        const workspaceConfig = setupConfigProvider();
        workspaceConfig
            .setup((w) => w.inspect('setting'))

            .returns(() => ({ workspaceFolderValue: 'workspaceFolderValue', key: 'setting' }));
        workspaceConfig
            .setup((w) => w.update('setting', 'workspaceFolderValue', ConfigurationTarget.WorkspaceFolder))
            .returns(() => Promise.resolve())
            .verifiable(TypeMoq.Times.never());

        await configService.updateSetting(
            'setting',
            'workspaceFolderValue',
            resource,
            ConfigurationTarget.WorkspaceFolder,
        );

        workspaceConfig.verifyAll();
    });

    test('Update workspace folder settings if workspace folder value is not equal to the new value', async () => {
        const workspaceConfig = setupConfigProvider();
        workspaceConfig
            .setup((w) => w.inspect('setting'))

            .returns(() => ({ workspaceFolderValue: 'workspaceFolderValue', key: 'setting' }));
        workspaceConfig
            .setup((w) => w.update('setting', 'newWorkspaceFolderValue', ConfigurationTarget.WorkspaceFolder))
            .returns(() => Promise.resolve())
            .verifiable(TypeMoq.Times.once());

        await configService.updateSetting(
            'setting',
            'newWorkspaceFolderValue',
            resource,
            ConfigurationTarget.WorkspaceFolder,
        );

        workspaceConfig.verifyAll();
    });
});
