import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { UsagePoller } from '../../src/tracked_apps/UsagePoller';
import type { UsageRefreshOutcome } from '../../src/types';

vi.mock('../../src/api', () => ({
    refreshTrackedAppUsage: vi.fn(),
}));

function outcome(partial: Partial<UsageRefreshOutcome>): UsageRefreshOutcome {
    return { available: true, permissionGranted: true, updatedEntries: 0, ...partial };
}

function setVisibility(state: DocumentVisibilityState): void {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    document.dispatchEvent(new Event('visibilitychange'));
}

describe('UsagePoller', () => {
    let poller: UsagePoller | null = null;

    beforeEach(() => {
        vi.useFakeTimers();
        setVisibility('visible');
    });

    afterEach(() => {
        poller?.stop();
        poller = null;
        vi.useRealTimers();
    });

    it('stops after one run where automatic collection is unavailable', async () => {
        const refresh = vi.fn().mockResolvedValue(outcome({ available: false }));
        poller = new UsagePoller({ onCollected: vi.fn(), refresh, intervalMs: 1000 });
        await poller.start();

        await vi.advanceTimersByTimeAsync(5000);
        setVisibility('visible');
        await vi.advanceTimersByTimeAsync(0);
        expect(refresh).toHaveBeenCalledTimes(1);
    });

    it('polls on an interval and reports only runs that changed data', async () => {
        const refresh = vi
            .fn()
            .mockResolvedValueOnce(outcome({ updatedEntries: 0 }))
            .mockResolvedValueOnce(outcome({ updatedEntries: 2 }))
            .mockResolvedValue(outcome({ updatedEntries: 0 }));
        const onCollected = vi.fn();
        poller = new UsagePoller({ onCollected, refresh, intervalMs: 1000 });
        await poller.start();
        expect(onCollected).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1000);
        expect(refresh).toHaveBeenCalledTimes(2);
        expect(onCollected).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1000);
        expect(refresh).toHaveBeenCalledTimes(3);
        expect(onCollected).toHaveBeenCalledTimes(1);
    });

    it('skips runs while hidden and collects when the app returns', async () => {
        const refresh = vi.fn().mockResolvedValue(outcome({ updatedEntries: 1 }));
        const onCollected = vi.fn();
        poller = new UsagePoller({ onCollected, refresh, intervalMs: 1000 });
        await poller.start();
        expect(refresh).toHaveBeenCalledTimes(1);

        setVisibility('hidden');
        await vi.advanceTimersByTimeAsync(3000);
        expect(refresh).toHaveBeenCalledTimes(1);

        setVisibility('visible');
        await vi.advanceTimersByTimeAsync(0);
        expect(refresh).toHaveBeenCalledTimes(2);
        expect(onCollected).toHaveBeenCalledTimes(2);
    });

    it('keeps polling after a failed run', async () => {
        const refresh = vi
            .fn()
            .mockRejectedValueOnce(new Error('no profile yet'))
            .mockResolvedValue(outcome({ updatedEntries: 1 }));
        const onCollected = vi.fn();
        poller = new UsagePoller({ onCollected, refresh, intervalMs: 1000 });
        await poller.start();

        await vi.advanceTimersByTimeAsync(1000);
        expect(refresh).toHaveBeenCalledTimes(2);
        expect(onCollected).toHaveBeenCalledTimes(1);
    });

    it('does not overlap runs', async () => {
        let release: ((value: UsageRefreshOutcome) => void) | undefined;
        const refresh = vi
            .fn()
            .mockResolvedValueOnce(outcome({}))
            .mockImplementationOnce(() => new Promise<UsageRefreshOutcome>(resolve => { release = resolve; }))
            .mockResolvedValue(outcome({}));
        poller = new UsagePoller({ onCollected: vi.fn(), refresh, intervalMs: 1000 });
        await poller.start();

        await vi.advanceTimersByTimeAsync(1000); // starts the slow run
        setVisibility('visible'); // would start another
        await vi.advanceTimersByTimeAsync(0);
        expect(refresh).toHaveBeenCalledTimes(2);

        release?.(outcome({}));
        await vi.advanceTimersByTimeAsync(1000);
        expect(refresh).toHaveBeenCalledTimes(3);
    });
});
