/**
 * Tracked App Time — foreground usage polling (soft-fork feature).
 *
 * While the app is open on Android, collect tracked-app usage at startup,
 * whenever the app returns to the foreground, and on a fixed interval while it
 * stays visible, so totals stay current without opening the Apps tab. (A
 * WorkManager job covers the time the app is closed.) Where automatic
 * collection doesn't exist (desktop, web) the first run reports
 * `available: false` and the poller shuts itself off.
 */
import { refreshTrackedAppUsage } from '../api';
import { Logger } from '../logger';
import type { UsageRefreshOutcome } from '../types';

export const USAGE_POLL_INTERVAL_MS = 5 * 60 * 1000;

export interface UsagePollerOptions {
    /** Called after a run that changed at least one usage entry. */
    onCollected: () => void;
    intervalMs?: number;
    refresh?: () => Promise<UsageRefreshOutcome>;
}

export class UsagePoller {
    private readonly onCollected: () => void;
    private readonly intervalMs: number;
    private readonly refresh: () => Promise<UsageRefreshOutcome>;
    private timer: ReturnType<typeof setInterval> | null = null;
    private polling = false;
    private stopped = false;
    private readonly handleVisibility = () => {
        if (document.visibilityState === 'visible') this.poll();
    };

    constructor(options: UsagePollerOptions) {
        this.onCollected = options.onCollected;
        this.intervalMs = options.intervalMs ?? USAGE_POLL_INTERVAL_MS;
        this.refresh = options.refresh ?? refreshTrackedAppUsage;
    }

    /** Run once now; keep polling only if automatic collection is available. */
    async start(): Promise<void> {
        if (this.timer !== null || this.stopped) return;
        const available = await this.poll();
        if (!available || this.stopped) return;
        this.timer = setInterval(() => { this.poll(); }, this.intervalMs);
        document.addEventListener('visibilitychange', this.handleVisibility);
    }

    stop(): void {
        this.stopped = true;
        if (this.timer !== null) clearInterval(this.timer);
        this.timer = null;
        document.removeEventListener('visibilitychange', this.handleVisibility);
    }

    /** One collection run. Resolves to whether automatic collection exists. */
    private async poll(): Promise<boolean> {
        if (this.stopped) return false;
        // Hidden: Android may be about to suspend the WebView, and the
        // background job covers this time anyway.
        if (this.polling || document.visibilityState === 'hidden') return true;
        this.polling = true;
        try {
            const outcome = await this.refresh();
            if (!outcome.available) {
                this.stop();
                return false;
            }
            if (outcome.updatedEntries > 0) this.onCollected();
            return true;
        } catch (error) {
            // E.g. no profile yet. Keep polling; a later run may succeed.
            Logger.warn('[tracked-apps] Usage poll failed', error);
            return true;
        } finally {
            this.polling = false;
        }
    }
}
