function applyTracePatch(before, patch) {
    if (!Array.isArray(patch)) throw new Error("Invalid trace patch");
    const [kind, value, entries] = patch;
    if (kind === 0) return value;
    if (kind === 3 && Number.isSafeInteger(before) && Number.isSafeInteger(value) &&
        Number.isSafeInteger(before + value)) return before + value;
    if (kind === 1 && before && typeof before === "object" && !Array.isArray(before) && Array.isArray(value)) {
        const result = { ...before };
        for (const [key, edit] of value) {
            if (typeof key !== "string" || !Array.isArray(edit)) throw new Error("Invalid trace property");
            if (edit[0] === 4) delete result[key];
            else Object.defineProperty(result, key, { value: applyTracePatch(result[key], edit),
                writable: true, enumerable: true, configurable: true });
        }
        return result;
    }
    if (kind === 2 && Array.isArray(before) && Number.isSafeInteger(value) && value >= 0 && value <= 100000 &&
        Array.isArray(entries)) {
        const result = before.slice(0, value);
        for (const [index, edit] of entries) {
            if (!Number.isSafeInteger(index) || index < 0 || index >= value) throw new Error("Invalid trace index");
            result[index] = applyTracePatch(result[index], edit);
        }
        if (result.length !== value || Object.keys(result).length !== value) throw new Error("Incomplete trace array");
        return result;
    }
    throw new Error("Invalid trace operation");
}

export function decodeTraceEvents(events, archived = new Map()) {
    const frames = new Map(archived);
    const recovered = new Map();
    for (const event of [...events.values()].sort((a, b) => a.tick - b.tick)) {
        const { codec, event: kind, tick, base, mode, buildId, version, data } = event;
        if (codec !== 1) continue;
        try {
            let fields;
            if (kind === "trace-key") fields = data;
            if (kind === "trace-delta" && base === tick - 1 && frames.has(base)) {
                const { tick: oldTick, mode: oldMode, buildId: oldBuild, version: oldVersion,
                    event: oldEvent, frameVersion, ...previous } = frames.get(base);
                if (oldBuild === buildId && oldMode === mode && oldVersion === version) fields = applyTracePatch(previous, data);
            }
            if (!["creeps", "flags", "goals", "actions", "moves"].every(key => Array.isArray(fields?.[key]))) continue;
            const frame = { ...fields, tick, mode, buildId, version, event: "frame", frameVersion: 1 };
            frames.set(tick, frame);
            recovered.set(tick, frame);
        } catch {
            // Resume at the next valid keyframe, or from an already verified local frame.
        }
    }
    return recovered;
}
