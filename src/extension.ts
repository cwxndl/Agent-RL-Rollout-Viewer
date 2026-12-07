import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { promisify } from 'util';
import { startRolloutServer, RolloutServerHandle } from './rolloutServer';

const readdir = promisify(fs.readdir);
const stat = promisify(fs.stat);

// 按 rollout 根目录缓存扫描结果
interface StepCache {
    folderPath: string;
    steps: { name: string; path: string; fileCount: number }[];
    timestamp: number;
}
const stepCaches = new Map<string, StepCache>();
const CACHE_TTL = 30000; // 30秒缓存

const serverStates = new Map<string, RolloutServerHandle>();

type RolloutFolderLabels = Record<string, string>;

function rolloutFolderIdentity(folderPath: string): string {
    const resolved = path.resolve(folderPath);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function normalizeRolloutFolders(values: unknown): string[] {
    if (!Array.isArray(values)) {
        return [];
    }
    const result: string[] = [];
    const seen = new Set<string>();
    for (const value of values) {
        if (typeof value !== 'string' || !value.trim()) {
            continue;
        }
        const resolved = path.resolve(value.trim());
        const key = rolloutFolderIdentity(resolved);
        if (!seen.has(key)) {
            seen.add(key);
            result.push(resolved);
        }
    }
    return result;
}

function hasExplicitRolloutFolders(config: vscode.WorkspaceConfiguration): boolean {
    const inspected = config.inspect<string[]>('rolloutFolders');
    return !!inspected && (
        inspected.globalValue !== undefined ||
        inspected.workspaceValue !== undefined ||
        inspected.workspaceFolderValue !== undefined
    );
}

function getConfiguredRolloutFolders(): string[] {
    const config = vscode.workspace.getConfiguration('agentRL');
    if (hasExplicitRolloutFolders(config)) {
        return normalizeRolloutFolders(config.get<string[]>('rolloutFolders', []));
    }
    const legacyFolder = config.get<string>('rolloutFolder', '').trim();
    return normalizeRolloutFolders(legacyFolder ? [legacyFolder] : []);
}

function getRolloutFolderLabels(): RolloutFolderLabels {
    const raw = vscode.workspace.getConfiguration('agentRL').get<unknown>('rolloutFolderLabels', {});
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return {};
    }
    const labels: RolloutFolderLabels = {};
    for (const [folderPath, value] of Object.entries(raw)) {
        if (typeof value === 'string' && value.trim()) {
            labels[rolloutFolderIdentity(folderPath)] = value.trim();
        }
    }
    return labels;
}

function getRolloutFolderLabel(folderPath: string, labels = getRolloutFolderLabels()): string {
    return labels[rolloutFolderIdentity(folderPath)] || path.basename(folderPath) || folderPath;
}

function configurationTargetFor(
    config: vscode.WorkspaceConfiguration,
    key: 'rolloutFolders' | 'rolloutFolder' | 'rolloutFolderLabels'
): vscode.ConfigurationTarget {
    const inspected = config.inspect<unknown>(key);
    if (inspected && inspected.workspaceFolderValue !== undefined) {
        return vscode.ConfigurationTarget.WorkspaceFolder;
    }
    if (inspected && inspected.workspaceValue !== undefined) {
        return vscode.ConfigurationTarget.Workspace;
    }
    return vscode.ConfigurationTarget.Global;
}

async function updateConfiguredRolloutFolders(folders: string[]): Promise<void> {
    const config = vscode.workspace.getConfiguration('agentRL');
    await config.update(
        'rolloutFolders',
        normalizeRolloutFolders(folders),
        configurationTargetFor(config, 'rolloutFolders')
    );
}

async function updateRolloutFolderLabels(labels: RolloutFolderLabels): Promise<void> {
    const config = vscode.workspace.getConfiguration('agentRL');
    await config.update(
        'rolloutFolderLabels',
        labels,
        configurationTargetFor(config, 'rolloutFolderLabels')
    );
}

async function migrateLegacyRolloutFolder(): Promise<void> {
    const config = vscode.workspace.getConfiguration('agentRL');
    if (hasExplicitRolloutFolders(config)) {
        return;
    }
    const legacyFolder = config.get<string>('rolloutFolder', '').trim();
    if (!legacyFolder) {
        return;
    }
    await config.update(
        'rolloutFolders',
        normalizeRolloutFolders([legacyFolder]),
        configurationTargetFor(config, 'rolloutFolder')
    );
}

function rolloutFolderExists(folderPath: string): boolean {
    try {
        return fs.statSync(folderPath).isDirectory();
    } catch {
        return false;
    }
}

async function folderHasStepDirectories(folderPath: string): Promise<boolean> {
    try {
        const entries = await fs.promises.readdir(folderPath, { withFileTypes: true });
        return entries.some(entry => entry.name.startsWith('step_') && (entry.isDirectory() || entry.isSymbolicLink()));
    }
    catch {
        return false;
    }
}
async function resolveExplorerRolloutTarget(folderPath: string): Promise<{ rolloutFolder: string; stepName?: string } | null> {
    const selectedPath = path.resolve(folderPath);
    try {
        if (!(await fs.promises.stat(selectedPath)).isDirectory()) {
            return null;
        }
    }
    catch {
        return null;
    }
    const selectedName = path.basename(selectedPath);
    if (selectedName.startsWith('step_')) {
        return {
            rolloutFolder: path.dirname(selectedPath),
            stepName: selectedName
        };
    }
    if (await folderHasStepDirectories(selectedPath)) {
        return { rolloutFolder: selectedPath };
    }
    const generationLogsPath = path.join(selectedPath, 'generation_logs');
    if (await folderHasStepDirectories(generationLogsPath)) {
        return { rolloutFolder: generationLogsPath };
    }
    return null;
}
function disposeRolloutServers(): void {
    for (const handle of serverStates.values()) {
        handle.dispose();
    }
    serverStates.clear();
}

async function ensureRolloutServer(rolloutFolder: string, extensionPath: string): Promise<RolloutServerHandle> {
    const normalizedFolder = path.resolve(rolloutFolder);
    const existing = serverStates.get(normalizedFolder);
    if (existing) {
        return existing;
    }
    const mediaDir = path.join(extensionPath, 'media');
    const handle = await startRolloutServer(normalizedFolder, mediaDir);
    serverStates.set(normalizedFolder, handle);
    return handle;
}

async function openRolloutInBrowser(
    rolloutFolder: string,
    extensionPath: string,
    stepName?: string
): Promise<void> {
    const handle = await ensureRolloutServer(rolloutFolder, extensionPath);
    const u = new URL(`${handle.baseUrl}/`);
    u.searchParams.set('token', handle.token);
    if (stepName) {
        u.searchParams.set('step', stepName);
    }
    const ok = await vscode.env.openExternal(vscode.Uri.parse(u.toString()));
    if (!ok) {
        vscode.window.showWarningMessage(
            `无法在浏览器中打开。请手动访问：${u.toString()}`
        );
    } else {
        vscode.window.showInformationMessage(
            '已在系统浏览器中打开 Rollout Viewer（本地 127.0.0.1）'
        );
    }
}

interface RolloutFolderPickItem extends vscode.QuickPickItem {
    folderPath: string;
}

async function pickRolloutFolder(placeHolder: string): Promise<string | undefined> {
    const folders = getConfiguredRolloutFolders();
    const existingFolders = folders.filter(rolloutFolderExists);
    if (existingFolders.length === 0) {
        vscode.window.showErrorMessage('请先添加有效的 Rollout 文件夹');
        return undefined;
    }
    if (existingFolders.length === 1) {
        return existingFolders[0];
    }
    const labels = getRolloutFolderLabels();
    const items: RolloutFolderPickItem[] = existingFolders.map(folderPath => ({
        label: getRolloutFolderLabel(folderPath, labels),
        description: folderPath,
        folderPath
    }));
    const selected = await vscode.window.showQuickPick(items, { placeHolder });
    return selected && selected.folderPath;
}

async function updateRolloutFolderContext(): Promise<void> {
    await vscode.commands.executeCommand(
        'setContext',
        'agentRL.hasRolloutFolders',
        getConfiguredRolloutFolders().length > 0
    );
}

export async function activate(context: vscode.ExtensionContext) {
    console.log('Agent RL Rollout Viewer is now active');

    await migrateLegacyRolloutFolder();
    await updateRolloutFolderContext();

    const treeDataProvider = new RolloutTreeProvider();
    const treeView = vscode.window.createTreeView('agentRLExplorer', {
        treeDataProvider: treeDataProvider
    });

    // 兼容旧命令：选择一个目录并替换当前全部 rollout 地址
    context.subscriptions.push(
        vscode.commands.registerCommand('agentRL.setRolloutFolder', async () => {
            const folder = await vscode.window.showOpenDialog({
                canSelectFiles: false,
                canSelectFolders: true,
                canSelectMany: false,
                openLabel: 'Select Rollout Folder'
            });

            if (folder && folder[0]) {
                const folderPath = folder[0].fsPath;
                await updateConfiguredRolloutFolders([folderPath]);
                stepCaches.clear();
                await updateRolloutFolderContext();
                vscode.window.showInformationMessage('已将 Rollout 地址替换为：' + folderPath);
                treeDataProvider.refresh();
            }
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('agentRL.addRolloutFolder', async () => {
            const selected = await vscode.window.showOpenDialog({
                canSelectFiles: false,
                canSelectFolders: true,
                canSelectMany: true,
                openLabel: 'Add Rollout Folder'
            });
            if (!selected || selected.length === 0) {
                return;
            }
            const current = getConfiguredRolloutFolders();
            const updated = normalizeRolloutFolders(current.concat(selected.map(uri => uri.fsPath)));
            await updateConfiguredRolloutFolders(updated);
            stepCaches.clear();
            await updateRolloutFolderContext();
            treeDataProvider.refresh();
            vscode.window.showInformationMessage('已添加 ' + (updated.length - current.length) + ' 个 Rollout 地址');
        })
    );

    context.subscriptions.push(vscode.commands.registerCommand('agentRL.addOrOpenFolder', async (uri?: vscode.Uri) => {
        let selectedUri = uri;
        if (!selectedUri || selectedUri.scheme !== 'file') {
            const selected = await vscode.window.showOpenDialog({
                canSelectFiles: false,
                canSelectFolders: true,
                canSelectMany: false,
                openLabel: '加入 AgentRL Viewer'
            });
            selectedUri = selected && selected[0];
        }
        if (!selectedUri || selectedUri.scheme !== 'file') {
            return;
        }
        const target = await resolveExplorerRolloutTarget(selectedUri.fsPath);
        if (!target) {
            vscode.window.showErrorMessage('请选择 generation_logs、包含 generation_logs 的实验目录，或具体的 step_* 目录。');
            return;
        }
        const configured = getConfiguredRolloutFolders();
        const targetIdentity = rolloutFolderIdentity(target.rolloutFolder);
        const existingFolder = configured.find(folderPath => rolloutFolderIdentity(folderPath) === targetIdentity);
        const rolloutFolder = existingFolder || target.rolloutFolder;
        try {
            if (!existingFolder) {
                await updateConfiguredRolloutFolders(configured.concat(rolloutFolder));
                stepCaches.clear();
                await updateRolloutFolderContext();
                treeDataProvider.refresh();
            }
            await openRolloutInBrowser(rolloutFolder, context.extensionPath, target.stepName);
        }
        catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            vscode.window.showErrorMessage('加入或打开 AgentRL Viewer 失败: ' + msg);
        }
    }));

    context.subscriptions.push(
        vscode.commands.registerCommand('agentRL.renameRolloutFolder', async (item?: RolloutRootItem) => {
            let folderPath = item && item.folderPath;
            if (!folderPath) {
                const labels = getRolloutFolderLabels();
                const choices: RolloutFolderPickItem[] = getConfiguredRolloutFolders().map(value => ({
                    label: getRolloutFolderLabel(value, labels),
                    description: value,
                    folderPath: value
                }));
                const selected = await vscode.window.showQuickPick(choices, {
                    placeHolder: '选择要修改名称的 Rollout 地址'
                });
                folderPath = selected && selected.folderPath;
            }
            if (!folderPath) {
                return;
            }

            const labels = getRolloutFolderLabels();
            const identity = rolloutFolderIdentity(folderPath);
            const defaultLabel = path.basename(folderPath) || folderPath;
            const currentLabel = labels[identity] || defaultLabel;
            const nextLabel = await vscode.window.showInputBox({
                title: '修改 Rollout 名称',
                prompt: '输入自定义显示名称；清空后恢复默认文件夹名',
                value: currentLabel,
                valueSelection: [0, currentLabel.length],
                ignoreFocusOut: true
            });
            if (nextLabel === undefined) {
                return;
            }

            const trimmed = nextLabel.trim();
            if (!trimmed || trimmed === defaultLabel) {
                delete labels[identity];
            } else {
                labels[identity] = trimmed;
            }
            await updateRolloutFolderLabels(labels);
            treeDataProvider.refresh();
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('agentRL.removeRolloutFolder', async (item?: RolloutRootItem) => {
            let folderPath = item && item.folderPath;
            if (!folderPath) {
                const labels = getRolloutFolderLabels();
                const choices: RolloutFolderPickItem[] = getConfiguredRolloutFolders().map(value => ({
                    label: getRolloutFolderLabel(value, labels),
                    description: value,
                    folderPath: value
                }));
                const selected = await vscode.window.showQuickPick(choices, {
                    placeHolder: '选择要从 Explorer 移除的 Rollout 地址'
                });
                folderPath = selected && selected.folderPath;
            }
            if (!folderPath) {
                return;
            }
            const confirmation = await vscode.window.showWarningMessage(
                '从 Explorer 移除 Rollout 地址？\n' + folderPath,
                { modal: true },
                '移除'
            );
            if (confirmation !== '移除') {
                return;
            }
            const normalizedTarget = path.resolve(folderPath);
            const remaining = getConfiguredRolloutFolders().filter(
                value => path.resolve(value) !== normalizedTarget
            );
            await updateConfiguredRolloutFolders(remaining);
            const labels = getRolloutFolderLabels();
            delete labels[rolloutFolderIdentity(normalizedTarget)];
            await updateRolloutFolderLabels(labels);
            stepCaches.delete(normalizedTarget);
            const handle = serverStates.get(normalizedTarget);
            if (handle) {
                handle.dispose();
                serverStates.delete(normalizedTarget);
            }
            await updateRolloutFolderContext();
            treeDataProvider.refresh();
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('agentRL.openViewer', async (item?: RolloutRootItem) => {
            const rolloutFolder = item && item.folderPath
                ? item.folderPath
                : await pickRolloutFolder('选择要打开的 Rollout 地址');
            if (!rolloutFolder) {
                return;
            }
            if (!rolloutFolderExists(rolloutFolder)) {
                vscode.window.showErrorMessage('Rollout 文件夹不存在：' + rolloutFolder);
                return;
            }
            try {
                await openRolloutInBrowser(rolloutFolder, context.extensionPath);
            } catch (e) {
                const msg = e instanceof Error ? e.message : String(e);
                vscode.window.showErrorMessage('启动本地查看服务失败: ' + msg);
            }
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('agentRL.openStep', async (item: StepItem) => {
            const rolloutFolder = item.rolloutFolder;
            if (!rolloutFolderExists(rolloutFolder)) {
                vscode.window.showErrorMessage('Rollout 文件夹不存在：' + rolloutFolder);
                return;
            }

            try {
                await openRolloutInBrowser(rolloutFolder, context.extensionPath, item.stepName);
            } catch (e) {
                const msg = e instanceof Error ? e.message : String(e);
                vscode.window.showErrorMessage('启动本地查看服务失败: ' + msg);
            }
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('agentRL.refresh', () => {
            stepCaches.clear();
            treeDataProvider.refresh();
        })
    );

    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration(async event => {
            if (!event.affectsConfiguration('agentRL.rolloutFolders') &&
                !event.affectsConfiguration('agentRL.rolloutFolder') &&
                !event.affectsConfiguration('agentRL.rolloutFolderLabels')) {
                return;
            }
            stepCaches.clear();
            await updateRolloutFolderContext();
            treeDataProvider.refresh();
        })
    );

    context.subscriptions.push(treeView);

    context.subscriptions.push({
        dispose: () => disposeRolloutServers()
    });
}

export function deactivate() {
    disposeRolloutServers();
}

// 异步扫描 step 文件夹（按 rollout 根目录缓存）
async function scanStepFoldersAsync(rolloutFolder: string): Promise<{ name: string; path: string; fileCount: number }[]> {
    const normalizedFolder = path.resolve(rolloutFolder);
    const cached = stepCaches.get(normalizedFolder);
    if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
        return cached.steps;
    }

    const steps: { name: string; path: string; fileCount: number }[] = [];

    try {
        const rootBase = path.basename(normalizedFolder);
        const files = await readdir(normalizedFolder);
        if (rootBase.startsWith('step_')) {
            const jsonCount = files.filter(f => f.endsWith('.json') && !f.startsWith('.')).length;
            steps.push({ name: rootBase, path: normalizedFolder, fileCount: jsonCount });
            stepCaches.set(normalizedFolder, {
                folderPath: normalizedFolder,
                steps,
                timestamp: Date.now()
            });
            return steps;
        }

        const checkPromises = files
            .filter(f => f.startsWith('step_'))
            .map(async file => {
                const fullPath = path.join(normalizedFolder, file);
                try {
                    const fileStat = await stat(fullPath);
                    if (fileStat.isDirectory()) {
                        const subFiles = await readdir(fullPath);
                        const jsonCount = subFiles.filter(
                            f => f.endsWith('.json') && !f.startsWith('.')
                        ).length;
                        return { name: file, path: fullPath, fileCount: jsonCount };
                    }
                } catch {
                    // 单个 step 读取失败时忽略，不影响其他根目录。
                }
                return null;
            });

        const results = await Promise.all(checkPromises);
        for (const result of results) {
            if (result) {
                steps.push(result);
            }
        }

        steps.sort((a, b) => {
            const numA = parseInt(a.name.replace('step_', ''));
            const numB = parseInt(b.name.replace('step_', ''));
            return numA - numB;
        });

        stepCaches.set(normalizedFolder, {
            folderPath: normalizedFolder,
            steps,
            timestamp: Date.now()
        });
    } catch (error) {
        console.error('Error scanning rollout folder ' + normalizedFolder + ':', error);
    }

    return steps;
}

// TreeView 数据提供器：Rollout 根目录 -> Step
class RolloutTreeProvider implements vscode.TreeDataProvider<TreeItem> {
    private _onDidChangeTreeData: vscode.EventEmitter<TreeItem | undefined | null | void> =
        new vscode.EventEmitter<TreeItem | undefined | null | void>();
    readonly onDidChangeTreeData: vscode.Event<TreeItem | undefined | null | void> =
        this._onDidChangeTreeData.event;

    refresh(): void {
        this._onDidChangeTreeData.fire();
    }

    getTreeItem(element: TreeItem): vscode.TreeItem {
        return element;
    }

    async getChildren(element?: TreeItem): Promise<TreeItem[]> {
        if (!element) {
            const labels = getRolloutFolderLabels();
            return getConfiguredRolloutFolders().map(
                folderPath => new RolloutRootItem(folderPath, labels)
            );
        }

        if (element instanceof RolloutRootItem) {
            if (!element.exists) {
                return [];
            }
            const steps = await scanStepFoldersAsync(element.folderPath);
            return steps.map(
                step => new StepItem(
                    step.name,
                    step.path,
                    step.fileCount,
                    element.folderPath
                )
            );
        }

        return [];
    }
}

class RolloutRootItem extends vscode.TreeItem {
    public readonly exists: boolean;

    constructor(
        public readonly folderPath: string,
        labels: RolloutFolderLabels = getRolloutFolderLabels()
    ) {
        const exists = rolloutFolderExists(folderPath);
        super(
            getRolloutFolderLabel(folderPath, labels),
            exists
                ? vscode.TreeItemCollapsibleState.Collapsed
                : vscode.TreeItemCollapsibleState.None
        );
        this.exists = exists;
        this.id = 'rollout-root:' + folderPath;
        this.description = exists ? folderPath : '路径不存在 · ' + folderPath;
        this.tooltip = exists ? folderPath : '路径不存在：' + folderPath;
        this.contextValue = 'rolloutRoot';
        this.iconPath = new vscode.ThemeIcon(exists ? 'folder-library' : 'warning');
    }
}

class StepItem extends vscode.TreeItem {
    constructor(
        public readonly stepName: string,
        public readonly folderPath: string,
        public readonly fileCount: number,
        public readonly rolloutFolder: string
    ) {
        super(stepName, vscode.TreeItemCollapsibleState.None);
        this.id = 'step:' + rolloutFolder + ':' + stepName;
        this.tooltip = fileCount + ' rollout files';
        this.description = fileCount + ' files';
        this.contextValue = 'stepFolder';
        this.command = {
            command: 'agentRL.openStep',
            title: 'Open Step',
            arguments: [this]
        };
        this.iconPath = new vscode.ThemeIcon('folder-opened');
    }
}

type TreeItem = RolloutRootItem | StepItem;
