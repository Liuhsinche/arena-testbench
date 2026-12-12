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
    const dictionaries = new Map();
    const payload = ({ tick, mode, buildId, version, event, frameVersion, ...fields }) => fields;
    for (const event of [...events.values()].sort((a, b) => a.tick - b.tick)) {
        const { tick, anchor, mode, buildId, version, data } = event;
        if (typeof data !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) continue;
        try {
            const delta = anchor !== undefined;
            const sameStream = frame => frame?.buildId === buildId && frame.mode === mode && frame.version === version;
            let dictionary;
            const previous = frames.get(tick - 1);
            if (delta) {
                if (!Number.isSafeInteger(anchor) || anchor < 1 || anchor >= tick || tick - anchor >= 20 ||
                    !sameStream(previous) || !sameStream(frames.get(anchor))) continue;
                if (!dictionaries.has(anchor)) dictionaries.set(anchor,
                    Buffer.from(JSON.stringify(payload(frames.get(anchor)))).subarray(-32768));
                dictionary = dictionaries.get(anchor);
            }
            const raw = inflateRawSync(Buffer.from(data, "base64"), { dictionary, maxOutputLength: 4 * 1024 * 1024 });
            const decoded = JSON.parse(raw.toString("utf8"));
            const fields = delta ? applyTracePatch(payload(previous), decoded) : decoded;
            if (!["creeps", "flags", "goals", "actions", "moves"].every(key => Array.isArray(fields?.[key]))) continue;
            if (!delta) dictionaries.set(tick, raw.subarray(-32768));
            const frame = { ...fields, tick, mode, buildId, version, event: "frame", frameVersion: 1 };
            frames.set(tick, frame);
            recovered.set(tick, frame);
        } catch {
            // Resume at the next valid keyframe, or from an already verified local frame.
        }
    }
    return recovered;
}
import { inflateRawSync } from "node:zlib";
