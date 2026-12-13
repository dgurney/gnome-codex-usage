import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Soup from 'gi://Soup?version=3.0';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import {BarLevel} from 'resource:///org/gnome/shell/ui/barLevel.js';
import * as Dialog from 'resource:///org/gnome/shell/ui/dialog.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {formatClockTime, formatReset, percentLeft, usageLevel} from './format.js';
import {STATUS_PAGE_URL, fetchServiceStatus} from './status.js';
import {SignInError, UsageError, fetchUsage, matchesBalance, useReset} from './usage.js';

const REFRESH_INTERVAL_SECONDS = 5 * 60;
const REFRESH_ON_OPEN_AFTER_MS = 60 * 1000;
const HTTP_TIMEOUT_SECONDS = 15;
const DIM_OPACITY = 180;

const RESET_MESSAGES = {
    reset: 'Codex applied the reset.',
    alreadyRedeemed: 'Codex already applied this reset.',
    nothingToReset: 'No usage limit is eligible for a reset.',
    noCredit: 'No banked resets are available.',
    balanceChanged: 'Your account or reset balance changed. Check the menu and try again.',
};

function wrappedLabel(text, props = {}) {
    const label = new St.Label({text, ...props});
    label.clutter_text.line_wrap = true;
    return label;
}

const LimitItem = GObject.registerClass(
    class CodexLimitItem extends PopupMenu.PopupBaseMenuItem {
        constructor(limit, now, use24h) {
            super({reactive: false, can_focus: false});

            const box = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                style_class: 'codex-usage-limit',
                x_expand: true,
            });
            this.add_child(box);

            const left = percentLeft(limit.utilization);
            const header = new St.BoxLayout();
            header.add_child(wrappedLabel(limit.title, {style_class: 'codex-usage-title', x_expand: true}));
            header.add_child(new St.Label({text: `${left}% left`}));
            box.add_child(header);

            box.add_child(
                new BarLevel({
                    style_class: `codex-usage-bar ${usageLevel(left)}`,
                    value: left / 100,
                    x_expand: true,
                })
            );
            box.add_child(
                new St.Label({
                    text: formatReset(limit.resetsAt, now, use24h),
                    style_class: 'codex-usage-reset',
                    opacity: DIM_OPACITY,
                })
            );
        }
    }
);

const Indicator = GObject.registerClass(
    class CodexIndicator extends PanelMenu.Button {
        constructor(extension) {
            super(0.5, 'Codex Usage');

            this._panelBox = new St.BoxLayout({style_class: 'codex-usage-panel'});
            this.add_child(this._panelBox);

            this._limitsSection = new PopupMenu.PopupMenuSection();
            this.menu.addMenuItem(this._limitsSection);
            this._resetCount = new PopupMenu.PopupMenuItem('', {reactive: false, can_focus: false});
            this.menu.addMenuItem(this._resetCount);
            this._resetAction = this.menu.addAction('Use reset…', () => this._confirmReset());
            this._resetDialog = null;
            this._resetting = false;
            this._pendingReset = null;
            this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            this._statusItem = new PopupMenu.PopupMenuItem('', {reactive: false, can_focus: false});
            this._statusItem.label.add_style_class_name('codex-usage-status');
            this._statusItem.label.clutter_text.line_wrap = true;
            this.menu.addMenuItem(this._statusItem);
            this._serviceSeparator = new PopupMenu.PopupSeparatorMenuItem();
            this.menu.addMenuItem(this._serviceSeparator);
            this._serviceItem = new PopupMenu.PopupBaseMenuItem();
            this._serviceBox = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                style_class: 'codex-usage-service',
                x_expand: true,
            });
            this._serviceItem.add_child(this._serviceBox);
            this._serviceItem.connect('activate', () => {
                Gio.AppInfo.launch_default_for_uri(STATUS_PAGE_URL, global.create_app_launch_context(0, -1));
            });
            this.menu.addMenuItem(this._serviceItem);

            this._interfaceSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
            this._settings = extension.getSettings();
            this._settings.bind('show-service-status', this._serviceSeparator, 'visible', Gio.SettingsBindFlags.GET);
            this._settings.bind('show-service-status', this._serviceItem, 'visible', Gio.SettingsBindFlags.GET);
            this._settingsChangedId = this._settings.connect('changed::show-service-status', () => {
                this._refreshStaleServiceStatus();
            });
            this._session = new Soup.Session({user_agent: extension.uuid, timeout: HTTP_TIMEOUT_SECONDS});
            this._cancellable = new Gio.Cancellable();
            this._usage = null;
            this._updatedAt = null;
            this._error = null;
            this._refreshing = false;
            this._refreshQueued = false;
            this._serviceStatus = null;
            this._serviceCheckedAt = null;
            this._serviceError = null;
            this._checkingService = false;

            // Watch file-based sign-ins for changes. Only Codex reads the credentials.
            const home = GLib.getenv('CODEX_HOME') || GLib.build_filenamev([GLib.get_home_dir(), '.codex']);
            const authFile = Gio.File.new_for_path(GLib.build_filenamev([home, 'auth.json']));
            this._credentialsMonitor = authFile.monitor_file(Gio.FileMonitorFlags.NONE, null);
            this._credentialsMonitor.connect('changed', (_monitor, _file, _otherFile, event) => {
                if (event === Gio.FileMonitorEvent.CHANGES_DONE_HINT || event === Gio.FileMonitorEvent.DELETED) {
                    this._refresh();
                }
            });

            this.menu.connect('open-state-changed', (_menu, open) => {
                if (!open) {
                    return;
                }
                this._render();
                this._renderServiceStatus();
                if (this._updatedAt === null || Date.now() - this._updatedAt > REFRESH_ON_OPEN_AFTER_MS) {
                    this._refresh();
                }
                this._refreshStaleServiceStatus();
            });

            this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, REFRESH_INTERVAL_SECONDS, () => {
                this._refresh();
                this._refreshServiceStatus();
                return GLib.SOURCE_CONTINUE;
            });

            this._render();
            this._refresh();
            this._renderServiceStatus();
            this._refreshServiceStatus();
        }

        _refreshStaleServiceStatus() {
            if (this._serviceCheckedAt === null || Date.now() - this._serviceCheckedAt > REFRESH_ON_OPEN_AFTER_MS) {
                this._refreshServiceStatus();
            }
        }

        async _refreshServiceStatus() {
            if (this._checkingService || !this._settings.get_boolean('show-service-status')) {
                return;
            }
            this._checkingService = true;
            try {
                this._serviceStatus = await fetchServiceStatus(this._session, this._cancellable);
                this._serviceCheckedAt = Date.now();
                this._serviceError = null;
            } catch (e) {
                if (this._cancellable.is_cancelled()) {
                    return;
                }
                console.error(e);
                this._serviceError = e;
            } finally {
                this._checkingService = false;
            }
            this._renderServiceStatus();
        }

        _renderServiceStatus() {
            const rows = [];
            let description = null;
            if (this._serviceStatus !== null) {
                const summary = new St.BoxLayout({style_class: 'codex-usage-service-summary'});
                summary.add_child(
                    new St.Widget({
                        style_class: `codex-usage-service-dot ${this._serviceStatus.level ?? ''}`,
                        y_align: Clutter.ActorAlign.CENTER,
                    })
                );
                description = wrappedLabel(this._serviceStatus.description, {x_expand: true});
                summary.add_child(description);
                rows.push(summary);
                for (const incident of this._serviceStatus.incidents) {
                    rows.push(wrappedLabel(incident, {style_class: 'codex-usage-incident', opacity: DIM_OPACITY}));
                }
            }
            if (this._serviceError !== null) {
                let text = `Couldn't check OpenAI service status: ${this._serviceError.message}.`;
                if (this._serviceStatus !== null) {
                    const now = Date.now();
                    const use24h = this._interfaceSettings.get_string('clock-format') === '24h';
                    text += ` Showing the status from ${formatClockTime(this._serviceCheckedAt, now, use24h)}.`;
                }
                rows.push(wrappedLabel(text));
            }
            if (rows.length === 0) {
                rows.push(wrappedLabel('Checking OpenAI service status…'));
            }

            this._serviceBox.destroy_all_children();
            for (const row of rows) {
                this._serviceBox.add_child(row);
            }
            this._serviceItem.label_actor = description ?? rows[0];
        }

        _renderResets() {
            const resets = this._usage?.resets;
            this._resetCount.visible = Boolean(resets);
            this._resetAction.visible = resets?.count > 0;
            if (resets) {
                this._resetCount.label.text = resets.count === 1 ? '1 banked reset' : `${resets.count} banked resets`;
            }
            this._resetAction.label.text = this._resetting ? 'Using reset…' : 'Use reset…';
            this._resetAction.setSensitive(!this._refreshing && !this._resetting && !this._error);
        }

        _confirmReset() {
            if (this._resetDialog || !this._resetAction.visible || !this._resetAction.sensitive) {
                return;
            }
            const resets = this._usage.resets;
            const dialog = new ModalDialog.ModalDialog();
            this._resetDialog = dialog;
            dialog.connect('destroy', () => {
                this._resetDialog = null;
            });
            dialog.contentLayout.add_child(
                new Dialog.MessageDialogContent({
                    title: 'Use a banked Codex reset?',
                    description: 'This will spend one banked reset on an eligible usage limit. You can’t undo this.',
                })
            );
            dialog.setButtons([
                {label: 'Cancel', key: Clutter.KEY_Escape, action: () => dialog.close()},
                {
                    label: 'Use reset',
                    action: () => {
                        dialog.close();
                        this._useReset(resets);
                    },
                },
            ]);
            dialog.open();
        }

        async _useReset(resets) {
            if (this._resetting || this._cancellable.is_cancelled()) {
                return;
            }
            this._resetting = true;
            this._renderResets();
            // Reuse the key if the previous reply was lost.
            if (!this._pendingReset || !matchesBalance(this._pendingReset, resets)) {
                this._pendingReset = {...resets, idempotencyKey: GLib.uuid_string_random()};
            }
            let message;
            try {
                const outcome = await useReset(this._cancellable, this._pendingReset);
                this._pendingReset = null;
                message = RESET_MESSAGES[outcome];
            } catch {
                message = 'Could not confirm the reset. Check your usage before trying again.';
            } finally {
                this._resetting = false;
            }
            if (!this._cancellable.is_cancelled()) {
                Main.notify('Codex Usage', message);
                this._refresh();
            }
        }

        async _refresh() {
            if (this._resetting) {
                return;
            }
            if (this._refreshing) {
                this._refreshQueued = true;
                return;
            }
            this._refreshing = true;
            this._renderResets();
            try {
                this._usage = await fetchUsage(this._cancellable);
                if (this._pendingReset && !matchesBalance(this._pendingReset, this._usage.resets)) {
                    this._pendingReset = null;
                }
                this._updatedAt = Date.now();
                this._error = null;
            } catch (e) {
                if (this._cancellable.is_cancelled()) {
                    return;
                }
                if (e instanceof SignInError) {
                    this._pendingReset = null;
                    this._usage = null;
                    this._updatedAt = null;
                }
                if (!(e instanceof UsageError)) {
                    console.error(e);
                }
                this._error = e;
            } finally {
                this._refreshing = false;
            }
            this._render();

            if (this._refreshQueued) {
                this._refreshQueued = false;
                this._refresh();
            }
        }

        _render() {
            const now = Date.now();
            const use24h = this._interfaceSettings.get_string('clock-format') === '24h';

            this._limitsSection.removeAll();
            if (this._usage !== null && this._usage.planName !== null) {
                const planItem = new PopupMenu.PopupMenuItem(this._usage.planName, {reactive: false, can_focus: false});
                planItem.label.add_style_class_name('codex-usage-plan');
                planItem.label.opacity = DIM_OPACITY;
                this._limitsSection.addMenuItem(planItem);
            }
            for (const limit of this._usage?.limits ?? []) {
                this._limitsSection.addMenuItem(new LimitItem(limit, now, use24h));
            }

            this._renderResets();
            this._renderPanel();

            if (this._error !== null) {
                this._statusItem.label.text = this._errorText(now, use24h);
            } else if (this._usage === null) {
                this._statusItem.label.text = 'Loading…';
            } else if (this._usage.limits.length === 0) {
                this._statusItem.label.text = 'No usage limits reported';
            } else {
                this._statusItem.label.text = `Updated ${formatClockTime(this._updatedAt, now, use24h)}`;
            }
        }

        _renderPanel() {
            this._panelBox.destroy_all_children();
            const shown = (this._usage?.limits ?? []).filter(limit => limit.panelLabel !== null);
            this._panelBox.opacity = this._error !== null && shown.length > 0 ? DIM_OPACITY : 255;
            if (shown.length === 0) {
                let text = 'Codex';
                if (this._error !== null) {
                    text += ' !';
                } else if (this._usage === null) {
                    text += ' …';
                }
                this._panelBox.add_child(new St.Label({text, y_align: Clutter.ActorAlign.CENTER}));
                return;
            }

            for (const limit of shown) {
                const left = percentLeft(limit.utilization);
                const box = new St.BoxLayout({style_class: 'codex-usage-panel-limit'});
                box.add_child(
                    new St.Label({
                        text: limit.panelLabel,
                        style_class: 'codex-usage-panel-label',
                        y_align: Clutter.ActorAlign.CENTER,
                        opacity: DIM_OPACITY,
                    })
                );
                box.add_child(
                    new St.Label({
                        text: `${left}%`,
                        style_class: `codex-usage-panel-percent ${usageLevel(left)}`,
                        y_align: Clutter.ActorAlign.CENTER,
                    })
                );
                this._panelBox.add_child(box);
            }
        }

        _errorText(now, use24h) {
            const error = this._error;
            let text = error instanceof UsageError ? error.message : `Couldn't fetch usage: ${error.message}.`;
            if (this._updatedAt !== null) {
                text += ` Showing usage from ${formatClockTime(this._updatedAt, now, use24h)}.`;
            }
            return text;
        }

        _onDestroy() {
            GLib.source_remove(this._timerId);
            this._settings.disconnect(this._settingsChangedId);
            this._cancellable.cancel();
            this._resetDialog?.close();
            this._credentialsMonitor.cancel();
            super._onDestroy();
        }
    }
);

export default class CodexUsageExtension extends Extension {
    enable() {
        this._indicator = new Indicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
    }

    disable() {
        this._indicator.destroy();
        this._indicator = null;
    }
}
