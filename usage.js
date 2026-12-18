import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

Gio._promisify(Gio.DataInputStream.prototype, 'read_line_async');
Gio._promisify(Gio.OutputStream.prototype, 'write_all_async');
Gio._promisify(Gio.Subprocess.prototype, 'wait_async');

const TIMEOUT_SECONDS = 60;
const CLIENT_INFO = {name: 'gnome_codex_usage', title: 'Codex Usage', version: '1.0.0'};

export class UsageError extends Error {}
export class SignInError extends UsageError {}

// Each refresh gets a fresh view of the CLI's current account, including keyring sign-ins.
async function runAppServer(cancellable, resetAttempt) {
    const launcher = new Gio.SubprocessLauncher({
        flags: Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE,
    });
    launcher.set_cwd(GLib.get_home_dir());
    let proc;
    try {
        proc = launcher.spawnv(['codex', 'app-server']);
    } catch (e) {
        if (e.matches(GLib.SpawnError, GLib.SpawnError.NOENT)) {
            throw new UsageError('Install the Codex CLI and make sure GNOME can find `codex` on PATH.');
        }
        throw e;
    }

    const input = new Gio.DataInputStream({base_stream: proc.get_stdout_pipe()});
    const output = proc.get_stdin_pipe();
    let timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, TIMEOUT_SECONDS, () => {
        timeoutId = 0;
        proc.force_exit();
        return GLib.SOURCE_REMOVE;
    });

    try {
        return await runSession(input, output, cancellable, resetAttempt);
    } catch (e) {
        if (timeoutId === 0) {
            throw new UsageError('Codex took too long to respond.');
        }
        throw e;
    } finally {
        // EOF asks the server to shut down. Keep the timeout until it actually exits.
        output.close(null);
        proc.wait_async(null).then(() => {
            if (timeoutId !== 0) {
                GLib.source_remove(timeoutId);
            }
        });
    }
}

// Codex app-server uses newline-delimited JSON-RPC on stdio.
export async function runSession(input, output, cancellable, resetAttempt) {
    async function send(message) {
        const bytes = new TextEncoder().encode(`${JSON.stringify(message)}\n`);
        await output.write_all_async(bytes, GLib.PRIORITY_DEFAULT, cancellable);
    }

    // Only one request is outstanding. Notifications can arrive between replies.
    async function request(id, method, params) {
        await send({id, method, params});
        while (true) {
            const [line] = await input.read_line_async(GLib.PRIORITY_DEFAULT, cancellable);
            if (line === null) {
                throw new UsageError('Codex stopped before replying. Check that `codex app-server` works.');
            }
            const reply = JSON.parse(new TextDecoder().decode(line));
            if (reply.id !== id || reply.method !== undefined) {
                continue;
            }
            if (reply.error) {
                // Raw server errors can include account or network details.
                if (reply.error.code === -32601) {
                    throw new UsageError('Update the Codex CLI to use this feature.');
                }
                throw new UsageError(
                    'Codex could not complete the request. Check your connection and `codex login status`.'
                );
            }
            return reply.result;
        }
    }

    await request(1, 'initialize', {clientInfo: CLIENT_INFO});
    await send({method: 'initialized'});
    const {account} = await request(2, 'account/read', {refreshToken: false});
    if (account?.type !== 'chatgpt') {
        throw new SignInError('Run `codex login` and sign in with ChatGPT to see your Codex limits.');
    }
    const data = await request(3, 'account/rateLimits/read', {excludeResetCreditDetails: true});
    const usage = parseUsage(data, account.planType);
    if (!resetAttempt) {
        return usage;
    }

    // Recheck the account and balance in the same session that spends the credit.
    const {resets} = usage;
    if (!matchesBalance(resetAttempt, resets)) {
        return 'balanceChanged';
    }
    const {outcome} = await request(4, 'account/rateLimitResetCredit/consume', {
        idempotencyKey: resetAttempt.idempotencyKey,
    });
    return outcome;
}

export function matchesBalance(attempt, resets) {
    return resets?.count > 0 && resets.accountId === attempt.accountId && resets.count === attempt.count;
}

export function fetchUsage(cancellable) {
    return runAppServer(cancellable, null);
}

export function useReset(cancellable, attempt) {
    return runAppServer(cancellable, attempt);
}

const PLAN_NAMES = {
    free: 'Free',
    go: 'Go',
    plus: 'Plus',
    prolite: 'Pro 100',
    pro: 'Pro 200',
    promax: 'Pro 500',
    team: 'Business',
    self_serve_business_prolite: 'Business',
    self_serve_business_usage_based: 'Business',
    business: 'Business',
    ent26: 'Enterprise',
    hc_consumption: 'Enterprise',
    law: 'Enterprise',
    finserv: 'Enterprise',
    enterprise_cbp_automation: 'Enterprise (Automation)',
    enterprise_cbp_usage_based: 'Enterprise (Usage Based)',
    enterprise: 'Enterprise',
    edu: 'Edu',
    edu_plus: 'Edu Plus',
    edu_pro: 'Edu Pro',
    sci: 'Academic Researchers',
    sci_plus: 'Academic Researchers Plus',
};

const HOUR = 60;
const DAY = 24 * HOUR;

function windowLabels(minutes, fallback) {
    if (!minutes) {
        return [fallback, `${fallback} limit`];
    }
    if (minutes === 7 * DAY) {
        return ['7d', 'Weekly limit'];
    }
    if (minutes % DAY === 0) {
        return [`${minutes / DAY}d`, `${minutes / DAY}-day limit`];
    }
    if (minutes % HOUR === 0) {
        return [`${minutes / HOUR}h`, `${minutes / HOUR}-hour limit`];
    }
    return [`${minutes}m`, `${minutes}-minute limit`];
}

function addLimits(limits, snapshot, name) {
    for (const [window, fallback] of [
        [snapshot.primary, 'Primary'],
        [snapshot.secondary, 'Secondary'],
    ]) {
        if (!window) {
            continue;
        }
        const [label, title] = windowLabels(window.windowDurationMins, fallback);
        limits.push({
            title: name === null ? title : `${name} (${label})`,
            panelLabel: name === null ? label : null,
            utilization: window.usedPercent,
            resetsAt: window.resetsAt === null ? null : window.resetsAt * 1000,
        });
    }
    const cap = snapshot.individualLimit;
    if (cap && cap.limit !== 'unlimited') {
        limits.push({
            title: name === null ? 'Individual limit' : `${name} (individual limit)`,
            panelLabel: null,
            utilization: 100 - cap.remainingPercent,
            resetsAt: cap.resetsAt * 1000,
        });
    }
}

export function parseUsage({rateLimits, rateLimitsByLimitId, rateLimitResetCredits, accountId}, accountPlan) {
    // The single-limit response mirrors the default entry in the multi-limit view.
    const main = rateLimitsByLimitId?.codex ?? rateLimits;
    const plan = PLAN_NAMES[main.planType ?? accountPlan];
    const limits = [];
    addLimits(limits, main, null);
    for (const [id, snapshot] of Object.entries(rateLimitsByLimitId ?? {})) {
        if (id !== (main.limitId ?? 'codex')) {
            addLimits(limits, snapshot, snapshot.limitName ?? id);
        }
    }
    const resets = rateLimitResetCredits ? {count: rateLimitResetCredits.availableCount, accountId} : null;
    return {planName: plan ? `ChatGPT ${plan}` : null, limits, resets};
}
