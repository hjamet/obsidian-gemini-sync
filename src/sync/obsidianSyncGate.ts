import { App } from 'obsidian';

export interface ObsidianSyncInstance {
    initialized?: boolean;
    vaultId?: string | null;
    pause?: boolean;
    syncing?: boolean;
    error?: boolean;
    ready?: boolean;
    syncStatus?: string;
    newServerFiles?: unknown[];
    scanSpecialFileQueue?: unknown[];
    fileRetry?: Record<string, unknown>;
    getStatus?: () => string;
    on?: (name: string, callback: (...args: unknown[]) => void) => unknown;
    off?: (name: string, callback: (...args: unknown[]) => void) => void;
    offref?: (ref: unknown) => void;
}

export type ObsidianSyncGateState =
    | 'not-enabled'
    | 'uninitialized'
    | 'connecting'
    | 'syncing'
    | 'paused'
    | 'error'
    | 'settled';

export interface ObsidianSyncSnapshot {
    state: ObsidianSyncGateState;
    rawStatus: string;
    syncStatus: string;
    initialized: boolean;
    ready: boolean;
    syncing: boolean;
    paused: boolean;
    hasError: boolean;
    pendingServerFiles: number;
    pendingSpecialFiles: number;
}

export interface ObsidianSyncWaitOptions {
    isCancelled?: () => boolean;
    onStateChange?: (snapshot: ObsidianSyncSnapshot) => void;
}

export interface ObsidianSyncWaitResult {
    ready: boolean;
    waitedMs: number;
    initialState: ObsidianSyncGateState;
    finalState: ObsidianSyncGateState;
}

interface ActiveWaiter {
    startedAt: number;
    initialState: ObsidianSyncGateState;
    lastReportedKey: string;
    isCancelled?: () => boolean;
    onStateChange?: (snapshot: ObsidianSyncSnapshot) => void;
    resolve: (result: ObsidianSyncWaitResult) => void;
}

/**
 * Event-driven gate that blocks outbound Google Drive pushes until Obsidian's core Sync
 * plugin has finished connecting, downloading remote updates, and reaching "Fully synced".
 *
 * Uses Obsidian Sync's real internal API (getStatus(), syncStatus, initialized, ready,
 * syncing, newServerFiles, scanSpecialFileQueue, on('status-change')) instead of the
 * non-existent `.status` property, closing both the startup `ready === false` gap and
 * mid-session remote-sync windows.
 */
export class ObsidianSyncGate {
    // Matches Obsidian Sync's own requestSaveData persistence debounce (2000 ms).
    public static readonly SETTLE_QUIET_MS = 2000;

    private app: App;
    private enabled: boolean;
    private disposed: boolean = false;
    private subscribedInstance: ObsidianSyncInstance | null = null;
    private statusEventRef: unknown = null;
    private readonly boundStatusHandler: () => void;
    private settledSince: number | null = null;
    private settleTimer: ReturnType<typeof setTimeout> | null = null;
    private safetyInterval: ReturnType<typeof setInterval> | null = null;
    private waiters: Set<ActiveWaiter> = new Set();

    constructor(app: App, enabled: boolean = true) {
        this.app = app;
        this.enabled = enabled;
        this.boundStatusHandler = () => {
            this.handleStatusChange();
        };
    }

    public setEnabled(enabled: boolean): void {
        this.enabled = enabled;
        this.evaluateWaiters();
    }

    public isEnabled(): boolean {
        return this.enabled;
    }

    /**
     * Attaches the native 'status-change' listener to Obsidian's core Sync instance
     * if enabled so `settledSince` is tracked from boot with zero polling.
     */
    public attach(): void {
        if (this.disposed) return;
        this.inspect();
    }

    private getSyncInstance(): ObsidianSyncInstance | null {
        const internalPlugins = (this.app as unknown as {
            internalPlugins?: {
                plugins?: Record<string, { enabled?: boolean; instance?: ObsidianSyncInstance }>;
            };
        }).internalPlugins;
        if (!internalPlugins || !internalPlugins.plugins) return null;

        const syncPlugin = internalPlugins.plugins['sync'];
        if (!syncPlugin || !syncPlugin.enabled || !syncPlugin.instance) return null;
        return syncPlugin.instance;
    }

    private ensureSubscribed(instance: ObsidianSyncInstance): void {
        if (this.disposed) return;
        if (this.subscribedInstance === instance) return;

        this.unsubscribe();
        if (typeof instance.on === 'function') {
            this.statusEventRef = instance.on('status-change', this.boundStatusHandler);
            this.subscribedInstance = instance;
        }
    }

    private unsubscribe(): void {
        if (!this.subscribedInstance) return;
        const inst = this.subscribedInstance;
        try {
            if (this.statusEventRef && typeof inst.offref === 'function') {
                inst.offref(this.statusEventRef);
            } else if (typeof inst.off === 'function') {
                inst.off('status-change', this.boundStatusHandler);
            }
        } catch (err) {
            console.warn('Gemini Sync: Failed unsubscribing from Obsidian Sync status-change:', err);
        }
        this.subscribedInstance = null;
        this.statusEventRef = null;
    }

    public inspect(): ObsidianSyncSnapshot {
        const instance = this.getSyncInstance();
        if (!instance) {
            this.unsubscribe();
            if (this.settledSince === null) {
                this.settledSince = Date.now();
            }
            return {
                state: 'not-enabled',
                rawStatus: 'disabled',
                syncStatus: '',
                initialized: false,
                ready: false,
                syncing: false,
                paused: false,
                hasError: false,
                pendingServerFiles: 0,
                pendingSpecialFiles: 0
            };
        }

        this.ensureSubscribed(instance);

        const rawStatus = typeof instance.getStatus === 'function' ? String(instance.getStatus() || '') : '';
        const syncStatus = typeof instance.syncStatus === 'string' ? instance.syncStatus : '';
        const initialized = typeof instance.initialized === 'boolean' ? instance.initialized : rawStatus !== 'uninitialized';
        const hasVault = Boolean(instance.vaultId) || (rawStatus !== '' && rawStatus !== 'disconnected' && rawStatus !== 'uninitialized');
        const ready = typeof instance.ready === 'boolean' ? instance.ready : true;
        const syncing = Boolean(instance.syncing) || rawStatus === 'syncing';
        const paused = Boolean(instance.pause) || rawStatus === 'paused';
        const retryCount = instance.fileRetry && typeof instance.fileRetry === 'object'
            ? Object.keys(instance.fileRetry).length
            : 0;
        const hasError = Boolean(instance.error) || retryCount > 0 || rawStatus === 'error';
        const pendingServerFiles = Array.isArray(instance.newServerFiles) ? instance.newServerFiles.length : 0;
        const pendingSpecialFiles = Array.isArray(instance.scanSpecialFileQueue) ? instance.scanSpecialFileQueue.length : 0;

        let state: ObsidianSyncGateState;
        if (!initialized || rawStatus === 'uninitialized') {
            state = 'uninitialized';
        } else if (!hasVault || rawStatus === 'disconnected') {
            state = 'not-enabled';
        } else if (paused) {
            state = 'paused';
        } else if (hasError) {
            state = 'error';
        } else if (!ready) {
            state = 'connecting';
        } else if (
            syncing ||
            pendingServerFiles > 0 ||
            pendingSpecialFiles > 0 ||
            (syncStatus !== '' && syncStatus !== 'Fully synced')
        ) {
            state = 'syncing';
        } else {
            state = 'settled';
        }

        if (state === 'settled' || state === 'not-enabled') {
            if (this.settledSince === null) {
                this.settledSince = Date.now();
            }
        } else {
            this.settledSince = null;
        }

        return {
            state,
            rawStatus,
            syncStatus,
            initialized,
            ready,
            syncing,
            paused,
            hasError,
            pendingServerFiles,
            pendingSpecialFiles
        };
    }

    public isSettled(): boolean {
        if (!this.enabled) return true;
        const snap = this.inspect();
        if (snap.state === 'not-enabled') return true;
        if (snap.state !== 'settled') return false;
        if (this.settledSince === null) return false;
        return Date.now() - this.settledSince >= ObsidianSyncGate.SETTLE_QUIET_MS;
    }

    public formatStatusLabel(snapshot: ObsidianSyncSnapshot): string {
        switch (snapshot.state) {
            case 'uninitialized':
                return 'Initializing';
            case 'connecting':
                return snapshot.syncStatus ? this.truncate(snapshot.syncStatus, 48) : 'Connecting to server';
            case 'syncing':
                if (snapshot.syncStatus && snapshot.syncStatus !== 'Fully synced') {
                    return this.truncate(snapshot.syncStatus, 48);
                }
                if (snapshot.pendingServerFiles > 0) {
                    return `${snapshot.pendingServerFiles} remote file(s) pending`;
                }
                return 'Syncing';
            case 'paused':
                return 'Paused';
            case 'error':
                return 'Error / offline (retrying)';
            case 'settled':
                return 'Finalizing';
            case 'not-enabled':
                return 'Not enabled';
        }
    }

    private truncate(text: string, maxLen: number): string {
        return text.length > maxLen ? text.slice(0, maxLen - 1) + '…' : text;
    }

    public waitUntilSettled(options: ObsidianSyncWaitOptions = {}): Promise<ObsidianSyncWaitResult> {
        const startedAt = Date.now();
        const initial = this.inspect();

        if (!this.enabled || this.isSettled()) {
            return Promise.resolve({
                ready: true,
                waitedMs: 0,
                initialState: initial.state,
                finalState: initial.state
            });
        }

        if (this.disposed || options.isCancelled?.()) {
            return Promise.resolve({
                ready: false,
                waitedMs: 0,
                initialState: initial.state,
                finalState: initial.state
            });
        }

        return new Promise<ObsidianSyncWaitResult>((resolve) => {
            const waiter: ActiveWaiter = {
                startedAt,
                initialState: initial.state,
                lastReportedKey: `${initial.state}|${this.formatStatusLabel(initial)}`,
                isCancelled: options.isCancelled,
                onStateChange: options.onStateChange,
                resolve
            };
            this.waiters.add(waiter);
            options.onStateChange?.(initial);
            this.ensureWaiterTimers(initial);
            this.evaluateWaiters();
        });
    }

    public wakeWaiters(): void {
        this.evaluateWaiters();
    }

    public dispose(): void {
        this.disposed = true;
        this.unsubscribe();
        this.clearWaiterTimers();
        if (this.waiters.size > 0) {
            const now = Date.now();
            const pending = Array.from(this.waiters);
            this.waiters.clear();
            for (const waiter of pending) {
                waiter.resolve({
                    ready: false,
                    waitedMs: now - waiter.startedAt,
                    initialState: waiter.initialState,
                    finalState: 'uninitialized'
                });
            }
        }
    }

    private handleStatusChange(): void {
        // Any Obsidian Sync status-change event while waiting resets quiet confirmation if no longer settled.
        const snap = this.inspect();
        if (snap.state !== 'settled' && snap.state !== 'not-enabled') {
            this.settledSince = null;
        }
        this.evaluateWaiters();
    }

    private ensureWaiterTimers(snapshot: ObsidianSyncSnapshot): void {
        if (this.waiters.size === 0 || this.disposed) {
            this.clearWaiterTimers();
            return;
        }

        // Lightweight safety check only while actively waiting (0 idle timers when settled)
        if (!this.safetyInterval) {
            this.safetyInterval = setInterval(() => {
                this.evaluateWaiters();
            }, ObsidianSyncGate.SETTLE_QUIET_MS);
        }

        // Schedule exact wake-up for the end of the 2s settle window when Obsidian Sync just finished
        if (snapshot.state === 'settled' && this.settledSince !== null) {
            const remaining = Math.max(10, ObsidianSyncGate.SETTLE_QUIET_MS - (Date.now() - this.settledSince));
            if (this.settleTimer) clearTimeout(this.settleTimer);
            this.settleTimer = setTimeout(() => {
                this.settleTimer = null;
                this.evaluateWaiters();
            }, remaining);
        } else if (this.settleTimer) {
            clearTimeout(this.settleTimer);
            this.settleTimer = null;
        }
    }

    private clearWaiterTimers(): void {
        if (this.settleTimer) {
            clearTimeout(this.settleTimer);
            this.settleTimer = null;
        }
        if (this.safetyInterval) {
            clearInterval(this.safetyInterval);
            this.safetyInterval = null;
        }
    }

    private evaluateWaiters(): void {
        if (this.waiters.size === 0) {
            this.clearWaiterTimers();
            return;
        }

        const snap = this.inspect();
        const settledNow = !this.enabled || snap.state === 'not-enabled' || (
            snap.state === 'settled' &&
            this.settledSince !== null &&
            Date.now() - this.settledSince >= ObsidianSyncGate.SETTLE_QUIET_MS
        );
        const now = Date.now();
        const reportKey = `${snap.state}|${this.formatStatusLabel(snap)}`;

        for (const waiter of Array.from(this.waiters)) {
            if (this.disposed || waiter.isCancelled?.()) {
                this.waiters.delete(waiter);
                waiter.resolve({
                    ready: false,
                    waitedMs: now - waiter.startedAt,
                    initialState: waiter.initialState,
                    finalState: snap.state
                });
                continue;
            }

            if (settledNow) {
                this.waiters.delete(waiter);
                waiter.resolve({
                    ready: true,
                    waitedMs: now - waiter.startedAt,
                    initialState: waiter.initialState,
                    finalState: snap.state
                });
                continue;
            }

            if (waiter.lastReportedKey !== reportKey) {
                waiter.lastReportedKey = reportKey;
                waiter.onStateChange?.(snap);
            }
        }

        this.ensureWaiterTimers(snap);
    }
}
