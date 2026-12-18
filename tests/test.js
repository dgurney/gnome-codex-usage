// Run with `make test`, which pins TZ and locale so clock times are deterministic.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {formatClockTime, formatDuration, formatReset, percentLeft, usageLevel} from '../format.js';
import {parseServiceStatus} from '../status.js';
import {SignInError, UsageError, parseUsage, runSession} from '../usage.js';

let failures = 0;

function check(name, actual, expected) {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a === e) {
        return;
    }
    failures++;
    printerr(`FAIL ${name}\n  expected: ${e}\n  actual:   ${a}`);
}

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// Tuesday 2026-09-29 14:00 UTC
const NOW = Date.parse('2026-09-29T14:00:00Z');

check('duration under an hour', formatDuration(42 * MINUTE), '42m');
check('duration rounds partial minutes up', formatDuration(30 * 1000), '1m');
check('duration in hours', formatDuration(2 * HOUR + 14 * MINUTE), '2h 14m');
check('duration in days', formatDuration(3 * DAY + 5 * HOUR + 59 * MINUTE), '3d 5h');

check('clock time today, 24h', formatClockTime(NOW + 4 * HOUR + 30 * MINUTE, NOW, true), '18:30');
check('clock time today, 12h', formatClockTime(NOW + 4 * HOUR + 30 * MINUTE, NOW, false), '6:30 PM');
check('clock time on a later day', formatClockTime(NOW + 3 * DAY, NOW, true), 'Fri 14:00');
check(
    'clock time just past midnight is another day',
    formatClockTime(NOW + 10 * HOUR + MINUTE, NOW, true),
    'Wed 00:01'
);

check('reset in the future', formatReset(NOW + 2 * HOUR, NOW, true), 'Resets in 2h 0m (16:00)');
check('reset already passed', formatReset(NOW - MINUTE, NOW, true), 'Resetting now');
check('reset not scheduled', formatReset(null, NOW, true), 'No reset scheduled');

check('percent left', percentLeft(37.4), 63);
check('percent left past the limit', percentLeft(112), 0);
check('usage level with plenty left', usageLevel(26), 'normal');
check('usage level when running low', usageLevel(25), 'warning');
check('usage level when nearly out', usageLevel(10), 'critical');

const SESSION = {usedPercent: 37, windowDurationMins: 300, resetsAt: (NOW + HOUR) / 1000};
const WEEK = {usedPercent: 0, windowDurationMins: 10080, resetsAt: null};
const CODEX = {limitId: 'codex', planType: 'plus', primary: SESSION, secondary: WEEK};
const SESSION_LIMIT = {title: '5-hour limit', panelLabel: '5h', utilization: 37, resetsAt: NOW + HOUR};
const WEEK_LIMIT = {title: 'Weekly limit', panelLabel: '7d', utilization: 0, resetsAt: null};

check('single snapshot', parseUsage({rateLimits: CODEX, rateLimitsByLimitId: null}), {
    planName: 'ChatGPT Plus',
    limits: [SESSION_LIMIT, WEEK_LIMIT],
    resets: null,
});
check(
    'the only window can be weekly',
    parseUsage({rateLimits: {primary: WEEK, secondary: null, planType: 'prolite'}}),
    {planName: 'ChatGPT Pro 100', limits: [WEEK_LIMIT], resets: null}
);
for (const [planType, expected] of [
    ['pro', 'ChatGPT Pro 200'],
    ['promax', 'ChatGPT Pro 500'],
    ['team', 'ChatGPT Business'],
]) {
    check(`plan name for ${planType}`, parseUsage({rateLimits: {...CODEX, planType}}).planName, expected);
}
check(
    'account plan when the snapshot has none',
    parseUsage({rateLimits: {primary: null, secondary: null, planType: null}}, 'business'),
    {planName: 'ChatGPT Business', limits: [], resets: null}
);
check(
    'additional limits appear only in the menu, without duplicating Codex',
    parseUsage({
        rateLimits: CODEX,
        rateLimitsByLimitId: {
            spark: {limitName: 'Spark', primary: {...SESSION, windowDurationMins: 15}, secondary: WEEK},
            codex: CODEX,
            other: {primary: null, secondary: {...SESSION, windowDurationMins: null}},
        },
    }),
    {
        planName: 'ChatGPT Plus',
        limits: [
            SESSION_LIMIT,
            WEEK_LIMIT,
            {...SESSION_LIMIT, title: 'Spark (15m)', panelLabel: null},
            {...WEEK_LIMIT, title: 'Spark (7d)', panelLabel: null},
            {...SESSION_LIMIT, title: 'other (Secondary)', panelLabel: null},
        ],
        resets: null,
    }
);
check(
    'unknown plan and an individual spend limit',
    parseUsage({
        rateLimits: {
            planType: 'unknown',
            primary: null,
            secondary: null,
            individualLimit: {limit: '500', remainingPercent: 75, resetsAt: NOW / 1000},
        },
    }),
    {
        planName: null,
        limits: [{title: 'Individual limit', panelLabel: null, utilization: 25, resetsAt: NOW}],
        resets: null,
    }
);
check(
    'unlimited spend caps do not represent a usage window',
    parseUsage({rateLimits: {...CODEX, individualLimit: {limit: 'unlimited', remainingPercent: 100}}}).limits,
    [SESSION_LIMIT, WEEK_LIMIT]
);

check(
    'service status shows unresolved incidents only',
    parseServiceStatus({indicator: 'minor', description: 'Partial System Outage'}, [
        {name: 'Elevated errors on Codex', status: 'investigating'},
        {name: 'Login issue', status: 'resolved'},
    ]),
    {description: 'Partial System Outage', level: 'warning', incidents: ['Elevated errors on Codex']}
);
for (const [indicator, level] of [
    ['none', 'ok'],
    ['minor', 'warning'],
    ['major', 'critical'],
    ['critical', 'critical'],
    ['maintenance', null],
]) {
    check(
        `parseServiceStatus level for ${indicator}`,
        parseServiceStatus({indicator, description: 'Status'}, []).level,
        level
    );
}

async function exchange(replies, resetAttempt = null) {
    const lines = replies.map(reply => JSON.stringify(reply)).join('\n') + '\n';
    const input = new Gio.DataInputStream({
        base_stream: Gio.MemoryInputStream.new_from_bytes(new GLib.Bytes(new TextEncoder().encode(lines))),
    });
    const output = Gio.MemoryOutputStream.new_resizable();
    const result = await runSession(input, output, null, resetAttempt);
    output.close(null);
    const messages = new TextDecoder()
        .decode(output.steal_as_bytes().get_data())
        .trim()
        .split('\n')
        .map(line => JSON.parse(line));
    return {result, messages};
}

const INITIALIZED = {id: 1, result: {}};
const ACCOUNT = {id: 2, result: {account: {type: 'chatgpt', planType: 'plus'}}};
const {result, messages} = await exchange([
    INITIALIZED,
    {method: 'account/updated', params: {authMode: 'chatgpt'}},
    ACCOUNT,
    {id: 3, result: {rateLimits: CODEX}},
]);
check(
    'request order',
    messages.map(message => message.method),
    ['initialize', 'initialized', 'account/read', 'account/rateLimits/read']
);
check('no forced token refresh', messages[2].params.refreshToken, false);
check('notifications do not interrupt a read', result.limits, [SESSION_LIMIT, WEEK_LIMIT]);

const ATTEMPT = {count: 2, accountId: 'original', idempotencyKey: GLib.uuid_string_random()};
function balance(availableCount, accountId = 'original') {
    return {
        id: 3,
        result: {
            rateLimits: CODEX,
            accountId,
            rateLimitResetCredits: {availableCount, credits: null},
        },
    };
}

const empty = await exchange([INITIALIZED, ACCOUNT, balance(0)]);
check('zero is a reported balance', empty.result.resets.count, 0);
const banked = await exchange([INITIALIZED, ACCOUNT, balance(2)]);
check('count without credit details', banked.result.resets.count, 2);
check('a positive balance does not trigger a reset', banked.messages.length, 4);

for (const outcome of ['reset', 'alreadyRedeemed', 'nothingToReset', 'noCredit']) {
    const response = await exchange([INITIALIZED, ACCOUNT, balance(2), {id: 4, result: {outcome}}], ATTEMPT);
    check(`reset outcome ${outcome}`, response.result, outcome);
    check(`one confirmed redemption for ${outcome}`, response.messages.slice(4), [
        {id: 4, method: 'account/rateLimitResetCredit/consume', params: {idempotencyKey: ATTEMPT.idempotencyKey}},
    ]);
}

for (const changed of [balance(2, 'other'), balance(1), balance(0), {id: 3, result: {rateLimits: CODEX}}]) {
    const response = await exchange([INITIALIZED, ACCOUNT, changed], ATTEMPT);
    check('stale confirmation', response.result, 'balanceChanged');
    check('no redemption with a changed account or balance', response.messages.length, 4);
}

for (const [name, replies, ErrorType] of [
    ['signed out', [INITIALIZED, {id: 2, result: {account: null}}], SignInError],
    ['API key', [INITIALIZED, {id: 2, result: {account: {type: 'apiKey'}}}], SignInError],
    ['server exits early', [INITIALIZED], UsageError],
    ['usage fails', [INITIALIZED, ACCOUNT, {id: 3, error: {code: -32603, message: 'private details'}}], UsageError],
]) {
    let error = null;
    try {
        await exchange(replies);
    } catch (e) {
        error = e;
    }
    check(name, error instanceof ErrorType && !error.message.includes('private details'), true);
}

if (failures > 0) {
    throw new Error(`${failures} test(s) failed`);
}
print('All tests passed');
