import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

Gio._promisify(Soup.Session.prototype, 'send_and_read_async');

export const STATUS_PAGE_URL = 'https://status.openai.com';

async function fetchFeed(session, cancellable, feed) {
    const message = Soup.Message.new('GET', `${STATUS_PAGE_URL}/api/v2/${feed}.json`);
    const bytes = await session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, cancellable);
    if (message.status_code !== Soup.Status.OK) {
        throw new Error(`Status request failed with HTTP ${message.status_code}`);
    }
    return JSON.parse(new TextDecoder().decode(bytes.get_data()));
}

export async function fetchServiceStatus(session, cancellable) {
    const [{status}, {incidents}] = await Promise.all([
        fetchFeed(session, cancellable, 'summary'),
        fetchFeed(session, cancellable, 'incidents'),
    ]);
    return parseServiceStatus(status, incidents);
}

const LEVELS = {none: 'ok', minor: 'warning', major: 'critical', critical: 'critical'};

export function parseServiceStatus(status, incidents) {
    return {
        description: status.description,
        level: LEVELS[status.indicator] ?? null,
        incidents: incidents.filter(incident => incident.status !== 'resolved').map(incident => incident.name),
    };
}
