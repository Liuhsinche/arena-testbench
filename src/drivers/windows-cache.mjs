import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { prefix, readStartup } from "../analysis/telemetry.mjs";
import { decodeTraceEvents } from "../analysis/trace-codec.mjs";

// Chromium blockfile cache, as used by the observed Windows client.
const headerSize = 8192;
const entrySize = 256;
const keyOffset = 96;
const blockSizes = [0, 36, 256, 1024, 4096];
const maxResponse = 4 * 1024 * 1024;
const gameKey = /^(?:\d+\/\d+\/)?https:\/\/arena\.screeps\.com\/api\/game\/([a-f0-9]{24})(?:\/log\/(\d+))?$/;

export function windowsCacheDirectory() {
    if (!process.env.APPDATA) throw new Error("Windows client profile is unavailable; supply --cache");
    return join(process.env.APPDATA, "screeps_arena", "Cache", "Cache_Data");
}

function listGameEntries(data) {
    if (data.length < headerSize || data.readUInt32LE(0) !== 0xc104cac3 ||
        data.readUInt32LE(4) !== 0x20000 || data.readUInt32LE(12) !== entrySize) {
        throw new Error("Unsupported Windows client cache format; use manual result and log import");
    }
    const entries = [];
    for (let position = headerSize; position + entrySize <= data.length; position += entrySize) {
        const size = data.readInt32LE(position + 44);
        const address = data.readUInt32LE(position + 60);
        const keyLength = data.readInt32LE(position + 32);
        if (size <= 0 || size > maxResponse || !(address >>> 31) ||
            keyLength <= 0 || keyLength >= entrySize - keyOffset ||
            data.readInt32LE(position + 20) !== 0) continue;
        const start = position + keyOffset;
        const match = data.toString("utf8", start, start + keyLength).match(gameKey);
        if (match) entries.push({ matchId: match[1], chunk: match[2], address, size });
    }
    return entries;
}

async function readResponse(directory, { address, size }) {
    const type = (address >>> 28) & 7;
    const blockSize = blockSizes[type];
    const blockCount = ((address >>> 24) & 3) + 1;
    if (blockSize === undefined || (type !== 0 && size > blockCount * blockSize)) return;
    const file = type === 0 ? "f_" + (address & 0xfffffff).toString(16).padStart(6, "0")
        : "data_" + ((address >>> 16) & 255);
    const position = type === 0 ? 0 : headerSize + blockSize * (address & 65535);
    const body = Buffer.alloc(size);
    try {
        const handle = await open(join(directory, file), "r");
        try {
            const { bytesRead } = await handle.read(body, 0, size, position);
            if (bytesRead !== size) return;
        } finally {
            await handle.close();
        }
    } catch (error) {
        if (["ENOENT", "EBUSY", "EPERM"].includes(error.code)) return;
        throw error;
    }
    const decoders = [null, zlib.gunzipSync, zlib.brotliDecompressSync, zlib.inflateSync, zlib.zstdDecompressSync];
    for (const decode of decoders) {
        try {
            const plain = decode ? decode(body, { maxOutputLength: maxResponse }) : body;
            return JSON.parse(plain.toString("utf8"));
        } catch (error) {
            if (!decode && !(error instanceof SyntaxError)) throw error;
        }
    }
}

function startupCandidate(payload, manifest) {
    // Arena log chunks are maps from tick to console text.
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
    for (const value of Object.values(payload)) {
        if (typeof value !== "string" || !value.includes(manifest.buildId)) continue;
        for (const line of value.split(/\r?\n/)) {
            if (!line.startsWith(prefix)) continue;
            try {
                const { startup } = readStartup(line, manifest);
                return { startup, line };
            } catch {
                // The same chunk can contain ordinary console lines or truncated events.
            }
        }
    }
}

function codeSlot(match) {
    const codes = match.game.usersCode;
    if (!Array.isArray(codes) || codes.length !== 2 || !Array.isArray(match.codes)) return -1;
    const owners = codes.map(id => match.codes.find(code => code?._id === id)?.user);
    if (owners.some(owner => typeof owner !== "string") || owners[0] === owners[1]) return -1;
    return owners.indexOf(match.user);
}

function officialOutcome(match, player) {
    const { status, result } = match.game;
    if (status !== "finished" || result?.status !== "ok") return;
    if (result.winner === 0.5) return "draw";
    if ((player === 0 || player === 1) && (result.winner === 0 || result.winner === 1)) {
        // Arena reports the match score for code slot 0, independently of spawn side.
        return result.winner === 1 - player ? "win" : "loss";
    }
}

function opponentDetails(match, player) {
    if (player !== 0 && player !== 1) return {};
    const opponent = 1 - player;
    const version = match.game.usersCode?.[opponent];
    const user = match.codes.find(code => code?._id === version)?.user;
    const name = match.users?.find(entry => entry?._id === user)?.username;
    return {
        opponent: typeof name === "string" ? name : undefined,
        opponentVersion: typeof version === "string" && version.length > 0 ? version : undefined
    };
}

async function* cachedTelemetry(directory, entries, matchId, manifest) {
    for (const entry of entries) {
        if (entry.matchId !== matchId || entry.chunk === undefined) continue;
        const payload = await readResponse(directory, entry);
        for (const value of Object.values(payload ?? {})) {
            if (typeof value !== "string" || !value.includes(manifest.buildId)) continue;
            for (const line of value.split(/\r?\n/)) {
                if (!line.startsWith(prefix)) continue;
                try {
                    const event = JSON.parse(line.slice(prefix.length));
                    if (event?.buildId === manifest.buildId && event.mode === manifest.mode &&
                        event.version === manifest.telemetryVersion && Number.isSafeInteger(event.tick) && event.tick > 0) {
                        yield event;
                    }
                } catch (error) {
                    if (!(error instanceof SyntaxError)) throw error;
                }
            }
        }
    }
}

async function scoreSamples(directory, entries, matchId, manifest) {
    const samples = new Map();
    const fields = [
        "tick", "ownRate", "enemyRate", "allies", "enemies", "cpuNs",
        "actionsSubmitted", "actionsRejected", "massAttacksSubmitted",
        "combatActionsTotal", "combatRejectedTotal", "massAttacksSubmittedTotal", "massAttacksAcceptedTotal",
        "movesSubmitted", "movesRejected", "movementSearches", "movesArrived", "movesMissed", "movesUnobserved",
        "plannedUnits", "planningWaits", "invalidPlans", "planningCpuNs", "submissionCpuNs", "budgetStops",
        "workSubmitted", "workRejected"
    ];
    for await (const sample of cachedTelemetry(directory, entries, matchId, manifest)) {
        if (sample.event !== "sample") continue;
        samples.set(sample.tick, Object.fromEntries(fields.filter(field => Number.isFinite(sample[field]))
            .map(field => [field, sample[field]])));
    }
    return [...samples.values()].sort((a, b) => a.tick - b.tick);
}

export async function readCachedFrames(directory, manifest, matchId, archived) {
    const data = await readFile(join(directory, "data_1"));
    const events = new Map();
    const parts = new Map();
    const bytes = event => Buffer.byteLength(prefix + JSON.stringify(event)) + 1;
    const recorded = new Map();
    for await (const event of cachedTelemetry(directory, listGameEntries(data), matchId, manifest)) {
        if (event.event === "trace-key" || event.event === "trace-delta") {
            events.set(event.tick, event);
            recorded.set(event.tick, { bytes: bytes(event), lines: 1 });
            continue;
        }
        if (event.event !== "trace-part" || typeof event.part !== "string" || event.part.length > 3000 ||
            !Number.isSafeInteger(event.index) || !Number.isSafeInteger(event.count) ||
            event.index < 0 || event.index >= event.count || event.count > 128) continue;
        if (!parts.has(event.tick)) parts.set(event.tick, { count: event.count, chunks: new Map() });
        const group = parts.get(event.tick);
        if (group.count === event.count) group.chunks.set(event.index, { text: event.part, bytes: bytes(event) });
    }
    for (const [tick, { count, chunks }] of parts) {
        if (chunks.size !== count) continue;
        try {
            const frame = JSON.parse(Array.from({ length: count }, (_, index) => chunks.get(index).text).join(""));
            if (frame?.tick === tick && frame.buildId === manifest.buildId && frame.mode === manifest.mode &&
                frame.version === manifest.telemetryVersion && (frame.event === "trace-key" || frame.event === "trace-delta")) {
                events.set(tick, frame);
                recorded.set(tick, { bytes: [...chunks.values()].reduce((sum, chunk) => sum + chunk.bytes, 0), lines: count });
            }
        } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
        }
    }
    const frames = decodeTraceEvents(events, archived);
    const transport = { keyframes: 0, deltas: 0, unresolved: events.size - frames.size,
        partialTicks: [...parts.values()].filter(group => group.chunks.size !== group.count).length, bytes: 0, lines: 0 };
    for (const [tick, event] of events) {
        transport[event.event === "trace-key" ? "keyframes" : "deltas"]++;
        transport.bytes += recorded.get(tick).bytes;
        transport.lines += recorded.get(tick).lines;
    }
    return { frames, transport };
}

export async function discoverCachedMatches(directory, manifest, officialArenaId, matchId, since) {
    const data = await readFile(join(directory, "data_1"));
    const entries = listGameEntries(data).filter(entry => !matchId || entry.matchId === matchId);
    const matches = new Map();
    for (const entry of entries) {
        if (entry.chunk === undefined || matches.has(entry.matchId)) continue;
        const telemetry = startupCandidate(await readResponse(directory, entry), manifest);
        if (!telemetry) continue;
        const metadata = entries.find(candidate => candidate.matchId === entry.matchId && candidate.chunk === undefined);
        const response = metadata && await readResponse(directory, metadata);
        const game = response?.game;
        if (game?._id !== entry.matchId || game.arena !== officialArenaId ||
            game.game?.flags?.rank !== false) continue;
        if (since && (game.game.rematch !== true ||
            !(Date.parse(game.game.createdAt) >= Date.parse(since)))) continue;
        const player = codeSlot(game);
        matches.set(entry.matchId, {
            matchId: entry.matchId, metadataSource: "/api/game/" + entry.matchId,
            logSource: "/api/game/" + entry.matchId + "/log/" + entry.chunk,
            finished: game.game.status === "finished", outcome: officialOutcome(game, player),
            createdAt: game.game.createdAt, ticks: game.meta?.ticks,
            ...opponentDetails(game, player), ...telemetry,
            samples: since ? await scoreSamples(directory, entries, entry.matchId, manifest) : undefined
        });
    }
    return [...matches.values()];
}
