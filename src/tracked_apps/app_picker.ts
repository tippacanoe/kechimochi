/**
 * Tracked App Time — installed-app picker (soft-fork feature).
 *
 * On Android, adding or linking a tracked app picks from the apps installed on
 * the device instead of typing a package ID. The apps are a searchable,
 * scrollable list; pinned below it are "manual only" (no automatic collection)
 * and "Other" (type a package ID, for apps without a launcher icon).
 */
import { createCancelableOverlay } from '../modal_base';
import { escapeHTML } from '../html';
import type { InstalledApp } from '../types';

/** What the user chose in the list. */
export type AppPickerChoice =
    | { kind: 'package'; packageName: string }
    | { kind: 'none' }
    | { kind: 'other' };

export interface AppPickerResult {
    choice: AppPickerChoice;
    /** Only set when the dialog asked for a name. */
    displayName?: string;
}

export interface AppPickerOptions {
    title: string;
    confirmText: string;
    /** Apps to offer; the caller removes ones that are already tracked. */
    apps: InstalledApp[];
    /** Package to preselect (e.g. an app's current link). */
    selectedPackage?: string | null;
    /** Show a name field, prefilled from the chosen app's label. */
    askName?: boolean;
}

const NONE_VALUE = '';
const OTHER_VALUE = '__other__';

/** One selectable row: a radio button with a title and optional detail line. */
function makeRow(value: string, title: string, detail?: string): HTMLLabelElement {
    const row = document.createElement('label');
    row.className = 'app-picker-row';
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'app-picker-choice';
    radio.value = value;
    const text = document.createElement('span');
    text.className = 'app-picker-row-text';
    const titleEl = document.createElement('span');
    titleEl.className = 'app-picker-row-title';
    titleEl.textContent = title;
    text.append(titleEl);
    if (detail) {
        const detailEl = document.createElement('span');
        detailEl.className = 'app-picker-row-detail';
        detailEl.textContent = detail;
        text.append(detailEl);
    }
    row.append(radio, text);
    return row;
}

/** Show the picker. Resolves to the choice, or `null` when cancelled. */
export function pickInstalledApp(options: AppPickerOptions): Promise<AppPickerResult | null> {
    return new Promise(resolve => {
        const { overlay, cleanup, dismiss } = createCancelableOverlay(() => resolve(null));
        overlay.innerHTML = `
            <form id="app-picker-form" class="modal-content app-picker">
                <h3>${escapeHTML(options.title)}</h3>
                <input type="search" id="app-picker-search" autocomplete="off" placeholder="Search apps" aria-label="Search apps" />
                <div id="app-picker-list" class="app-picker-list" role="radiogroup" aria-label="Apps on this device">
                    <p id="app-picker-empty" class="app-picker-empty" hidden></p>
                </div>
                <div id="app-picker-extra" role="radiogroup" aria-label="Other options"></div>
                ${options.askName ? `
                <label class="app-picker-name">
                    <span>Name</span>
                    <input type="text" id="app-picker-name" autocomplete="off" />
                </label>` : ''}
                <p id="app-picker-hint" class="app-picker-hint"></p>
                <div class="app-picker-actions">
                    <button type="button" class="btn btn-ghost" id="app-picker-cancel">Cancel</button>
                    <button type="submit" class="btn btn-primary" id="app-picker-confirm">${escapeHTML(options.confirmText)}</button>
                </div>
            </form>
        `;

        const form = overlay.querySelector<HTMLFormElement>('#app-picker-form')!;
        const search = overlay.querySelector<HTMLInputElement>('#app-picker-search')!;
        const list = overlay.querySelector<HTMLElement>('#app-picker-list')!;
        const empty = overlay.querySelector<HTMLElement>('#app-picker-empty')!;
        const nameInput = overlay.querySelector<HTMLInputElement>('#app-picker-name');
        const hint = overlay.querySelector<HTMLParagraphElement>('#app-picker-hint')!;
        const confirmButton = overlay.querySelector<HTMLButtonElement>('#app-picker-confirm')!;

        const apps = [...options.apps];
        // A current package that isn't in the list (no launcher icon, or
        // uninstalled) still shows as the current choice.
        if (options.selectedPackage && !apps.some(app => app.packageName === options.selectedPackage)) {
            apps.unshift({ packageName: options.selectedPackage, label: options.selectedPackage });
        }
        const rows = apps.map(app => {
            const detail = app.label === app.packageName ? undefined : app.packageName;
            return { app, row: makeRow(app.packageName, app.label, detail) };
        });
        list.append(...rows.map(({ row }) => row));
        overlay.querySelector('#app-picker-extra')!.append(
            makeRow(NONE_VALUE, 'None (manual entry only)'),
            makeRow(OTHER_VALUE, 'Other (enter package ID)…'),
        );

        const radios = [...overlay.querySelectorAll<HTMLInputElement>('input[name="app-picker-choice"]')];
        // `undefined` until something is chosen.
        const selectedValue = () => radios.find(radio => radio.checked)?.value;
        const labelFor = (value: string | undefined) =>
            apps.find(app => app.packageName === value)?.label ?? '';

        // Follow the selection with the name until the user types their own.
        let nameEdited = false;

        const update = () => {
            const value = selectedValue();
            if (nameInput && !nameEdited) nameInput.value = labelFor(value);
            if (value === undefined) hint.textContent = 'Choose an app to track.';
            else if (value === NONE_VALUE) hint.textContent = 'Time is only added by hand; nothing is collected automatically.';
            else if (value === OTHER_VALUE) hint.textContent = 'You will be asked for the package ID next.';
            else hint.textContent = `Usage is collected automatically (${value}).`;
            confirmButton.disabled = value === undefined || nameInput?.value.trim() === '';
        };

        const filter = () => {
            const query = search.value.trim().toLowerCase();
            let visible = 0;
            for (const { app, row } of rows) {
                row.hidden = !`${app.label} ${app.packageName}`.toLowerCase().includes(query);
                if (!row.hidden) visible += 1;
            }
            empty.hidden = visible > 0;
            empty.textContent = rows.length === 0 ? 'No other apps found on this device.' : 'No apps match your search.';
            list.scrollTop = 0;
        };

        for (const radio of radios) radio.addEventListener('change', update);
        search.addEventListener('input', filter);
        // Enter in the search box closes the keyboard rather than submitting.
        search.addEventListener('keydown', event => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            search.blur();
        });
        nameInput?.addEventListener('input', () => {
            nameEdited = nameInput.value.trim() !== '';
            // Not update(): clearing the field must not refill it mid-edit.
            confirmButton.disabled = selectedValue() === undefined || !nameEdited;
        });

        // Linking an existing app starts on its current choice; adding starts
        // with nothing chosen.
        if (!options.askName || options.selectedPackage) {
            const current = radios.find(radio => radio.value === (options.selectedPackage ?? NONE_VALUE));
            if (current) current.checked = true;
        }
        filter();
        update();
        const currentRow = rows.find(({ app }) => app.packageName === options.selectedPackage)?.row;
        if (currentRow) list.scrollTop = currentRow.offsetTop - list.offsetTop;

        overlay.querySelector('#app-picker-cancel')?.addEventListener('click', dismiss);
        form.addEventListener('submit', event => {
            event.preventDefault();
            const value = selectedValue();
            if (confirmButton.disabled || value === undefined) return;
            let choice: AppPickerChoice;
            if (value === NONE_VALUE) choice = { kind: 'none' };
            else if (value === OTHER_VALUE) choice = { kind: 'other' };
            else choice = { kind: 'package', packageName: value };
            cleanup();
            resolve(nameInput ? { choice, displayName: nameInput.value.trim() } : { choice });
        });
    });
}
