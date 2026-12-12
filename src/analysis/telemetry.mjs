export const telemetryVersion = 1;
export const prefix = "ARENA_TELEMETRY ";

export function readStartup(log, manifest) {
    const events = [];
    let invalidLines = 0;
    for (const line of log.split(/\r?\n/)) {
        const start = line.indexOf(prefix);
        if (start < 0) continue;
        try {
            events.push(JSON.parse(line.slice(start + prefix.length).trim()));
        } catch {
            invalidLines++;
        }
    }
    const startups = events.filter(event => event?.event === "startup");
    const startup = startups[0];
    if (!startup) throw new Error("No complete startup event in the official match log");
    if (startups.some(event => event.mode !== manifest.mode ||
        event.buildId !== manifest.buildId || event.version !== manifest.telemetryVersion ||
        !Number.isInteger(event.tick) || event.tick < 0)) {
        throw new Error("Startup telemetry does not match the prepared build");
    }
    return { startup, invalidLines };
}
