import { describe, it, expect, afterEach } from 'vitest';
import { pickInstalledApp } from '../../src/tracked_apps/app_picker';

const apps = [
    { packageName: 'com.ichi2.anki', label: 'AnkiDroid' },
    { packageName: 'jp.takoboto', label: 'Takoboto <JP>' },
];

function el<T extends Element>(selector: string): T {
    const found = document.querySelector<T>(selector);
    if (!found) throw new Error(`missing ${selector}`);
    return found;
}

function radios(): HTMLInputElement[] {
    return [...document.querySelectorAll<HTMLInputElement>('input[name="app-picker-choice"]')];
}

function choose(value: string): void {
    const radio = radios().find(candidate => candidate.value === value);
    if (!radio) throw new Error(`missing option ${value}`);
    radio.click();
}

function searchFor(query: string): void {
    const search = el<HTMLInputElement>('#app-picker-search');
    search.value = query;
    search.dispatchEvent(new Event('input'));
}

function visibleApps(): string[] {
    return [...document.querySelectorAll<HTMLElement>('#app-picker-list .app-picker-row')]
        .filter(row => !row.hidden)
        .map(row => row.querySelector('.app-picker-row-title')!.textContent ?? '');
}

function submit(): void {
    el<HTMLFormElement>('#app-picker-form').dispatchEvent(new Event('submit', { cancelable: true }));
}

describe('pickInstalledApp', () => {
    afterEach(() => {
        document.body.innerHTML = '';
    });

    it('lists every app by name and package, with the extra options pinned below', () => {
        pickInstalledApp({ title: 'Add', confirmText: 'Add', apps, askName: true });
        const text = (row: Element) => [...row.querySelectorAll('.app-picker-row-text > span')].map(s => s.textContent);
        expect([...document.querySelectorAll('#app-picker-list .app-picker-row')].map(text)).toEqual([
            ['AnkiDroid', 'com.ichi2.anki'],
            ['Takoboto <JP>', 'jp.takoboto'],
        ]);
        expect([...document.querySelectorAll('#app-picker-extra .app-picker-row')].map(text)).toEqual([
            ['None (manual entry only)'],
            ['Other (enter package ID)…'],
        ]);
    });

    it('filters by name or package and keeps the selection', async () => {
        const result = pickInstalledApp({ title: 'Add', confirmText: 'Add', apps, askName: true });
        choose('com.ichi2.anki');
        searchFor('TAKO');
        expect(visibleApps()).toEqual(['Takoboto <JP>']);
        searchFor('ichi2');
        expect(visibleApps()).toEqual(['AnkiDroid']);
        searchFor('zzz');
        expect(visibleApps()).toEqual([]);
        expect(el<HTMLElement>('#app-picker-empty').hidden).toBe(false);
        searchFor('');
        expect(visibleApps()).toHaveLength(2);
        submit();
        await expect(result).resolves.toMatchObject({ choice: { kind: 'package', packageName: 'com.ichi2.anki' } });
    });

    it('says so when there are no apps to offer', () => {
        pickInstalledApp({ title: 'Add', confirmText: 'Add', apps: [], askName: true });
        expect(el<HTMLElement>('#app-picker-empty').hidden).toBe(false);
        choose('__other__');
        expect(radios().filter(radio => radio.checked)).toHaveLength(1);
    });

    it('fills the name from the chosen app and returns the package', async () => {
        const result = pickInstalledApp({ title: 'Add', confirmText: 'Add', apps, askName: true });
        choose('com.ichi2.anki');
        expect(el<HTMLInputElement>('#app-picker-name').value).toBe('AnkiDroid');
        submit();
        await expect(result).resolves.toEqual({
            choice: { kind: 'package', packageName: 'com.ichi2.anki' },
            displayName: 'AnkiDroid',
        });
    });

    it('keeps a name the user typed when the selection changes', async () => {
        const result = pickInstalledApp({ title: 'Add', confirmText: 'Add', apps, askName: true });
        const name = el<HTMLInputElement>('#app-picker-name');
        name.value = 'Anki (phone)';
        name.dispatchEvent(new Event('input'));
        choose('com.ichi2.anki');
        expect(name.value).toBe('Anki (phone)');
        submit();
        await expect(result).resolves.toMatchObject({ displayName: 'Anki (phone)' });
    });

    it('requires a choice and a name before adding', () => {
        pickInstalledApp({ title: 'Add', confirmText: 'Add', apps, askName: true });
        expect(radios().some(radio => radio.checked)).toBe(false);
        expect(el<HTMLButtonElement>('#app-picker-confirm').disabled).toBe(true);
        choose('');
        expect(el<HTMLButtonElement>('#app-picker-confirm').disabled).toBe(true);
        choose('jp.takoboto');
        expect(el<HTMLButtonElement>('#app-picker-confirm').disabled).toBe(false);
        const name = el<HTMLInputElement>('#app-picker-name');
        name.value = '';
        name.dispatchEvent(new Event('input'));
        expect(name.value).toBe('');
        expect(el<HTMLButtonElement>('#app-picker-confirm').disabled).toBe(true);
    });

    it('preselects the current package, even one missing from the list', async () => {
        const result = pickInstalledApp({ title: 'Link', confirmText: 'Save', apps, selectedPackage: 'jp.hidden' });
        expect(radios().find(radio => radio.checked)?.value).toBe('jp.hidden');
        expect(document.querySelector('#app-picker-name')).toBeNull();
        choose('');
        submit();
        await expect(result).resolves.toEqual({ choice: { kind: 'none' } });
    });

    it('resolves null when cancelled', async () => {
        const result = pickInstalledApp({ title: 'Add', confirmText: 'Add', apps });
        el<HTMLButtonElement>('#app-picker-cancel').click();
        await expect(result).resolves.toBeNull();
    });
});
