import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {sleep} from 'resource:///org/gnome/shell/ui/scripting.js';

const UUID = 'codex-usage@gurney.dev';

async function waitFor(condition) {
    const deadline = Date.now() + 65000;
    while (!condition()) {
        if (Date.now() > deadline) {
            throw new Error(`Timed out waiting for ${condition}`);
        }
        await sleep(100);
    }
}

export async function run() {
    await waitFor(() => Main.panel.statusArea[UUID]);
    const indicator = Main.panel.statusArea[UUID];
    await waitFor(() => !indicator._refreshing && !indicator._checkingService);
    if (indicator._error || indicator._serviceError) {
        throw indicator._error ?? indicator._serviceError;
    }
    indicator.menu.open();
    await sleep(300);
    const {limits, planName, resets} = indicator._usage;
    if (indicator._resetCount.visible !== Boolean(resets) || indicator._resetAction.visible !== resets?.count > 0) {
        throw new Error('Reset controls do not match the reported balance');
    }
    if (resets && !indicator._resetCount.label.text.startsWith(`${resets.count} `)) {
        throw new Error('Unexpected reset count');
    }
    const shown = limits.filter(limit => limit.panelLabel !== null);
    if (indicator._panelBox.get_n_children() !== Math.max(1, shown.length)) {
        throw new Error('Unexpected number of panel labels');
    }
    if (indicator._limitsSection.numMenuItems !== limits.length + Number(planName !== null)) {
        throw new Error('Unexpected number of menu items');
    }
    for (const visible of [false, true]) {
        indicator._settings.set_boolean('show-service-status', visible);
        if (indicator._serviceItem.visible !== visible || indicator._serviceSeparator.visible !== visible) {
            throw new Error('Service status visibility did not follow the preference');
        }
    }
    indicator.menu.close();
    Main.extensionManager.disableExtension(UUID);
    await waitFor(() => !Main.panel.statusArea[UUID]);
    print('Codex Usage shell test passed');
}
