import { open } from "node:fs/promises";
import { resolve } from "node:path";
import { report } from "../runs/acceptance.mjs";

export function openingIdentity(frame) {
    if (frame?.tick !== 1 || !Array.isArray(frame.creeps) || !Array.isArray(frame.flags)) return;
    const normalized = values => values.map(value => JSON.stringify(value)).sort();
    return JSON.stringify([
        normalized(frame.creeps.map(({ my, x, y, hits, fatigue, body }) => [my, x, y, hits, fatigue, body])),
        normalized(frame.flags.map(({ my, x, y, scorePerTick }) => [my, x, y, scorePerTick]))
    ]);
}

async function initialFrame(directory, id, buildId) {
    if (!/^[a-f0-9]{24}$/.test(id)) return;
    try {
        const handle = await open(resolve(directory, "trace-" + id + ".jsonl"), "r");
        try {
            const buffer = Buffer.alloc(65536);
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
            const newline = buffer.subarray(0, bytesRead).indexOf(10);
            if (newline <= 0) return;
            const frame = JSON.parse(buffer.toString("utf8", 0, newline));
            if (frame.buildId === buildId) return openingIdentity(frame);
        } finally {
            await handle.close();
        }
    } catch (error) {
        if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
}

function summary(matches) {
    const counts = { win: 0, draw: 0, loss: 0 };
    let totalTicks = 0;
    let gamesWithTicks = 0;
    for (const { match } of matches) {
        counts[match.outcome]++;
        if (Number.isSafeInteger(match.ticks)) {
            totalTicks += match.ticks;
            gamesWithTicks++;
        }
    }
    return {
        games: matches.length, ...counts, gamesWithTicks,
        averageTicks: gamesWithTicks ? totalTicks / gamesWithTicks : null,
        matchIds: matches.map(({ match }) => match.id)
    };
}

export async function compareRuns(baselineDirectories, candidateDirectories) {
    if (!baselineDirectories?.length || !candidateDirectories?.length) {
        throw new Error("Supply at least one --baseline-run and one --candidate-run");
    }
    const load = async directories => (await Promise.all(directories.map(async directory => {
        const { accepted, run, matches } = await report(directory);
        if (!accepted) throw new Error("The run lacks verified evidence: " + directory);
        return Promise.all((matches ?? [run.match]).map(async match => ({
            ...run, match, opponent: match.opponent ?? run.opponent,
            opponentVersion: match.opponentVersion ?? run.opponentVersion,
            opening: await initialFrame(directory, match.id, run.buildId)
        })));
    }))).flat();
    const [baseline, candidate] = await Promise.all([load(baselineDirectories), load(candidateDirectories)]);
    const all = [...baseline, ...candidate];
    const mode = baseline[0].mode;
    const baselineBuildId = baseline[0].buildId;
    const candidateBuildId = candidate[0].buildId;
    if (all.some(run => run.mode !== mode) ||
        baseline.some(run => run.buildId !== baselineBuildId) ||
        candidate.some(run => run.buildId !== candidateBuildId) || baselineBuildId === candidateBuildId) {
        throw new Error("Comparison requires two distinct builds in the same mode, one build per side");
    }
    if (candidate.some(run => run.baselineBuildId && run.baselineBuildId !== baselineBuildId)) {
        throw new Error("A candidate run is pinned to a different baseline build");
    }
    if (new Set(all.map(run => run.match.id)).size !== all.length) {
        throw new Error("The same official match appears more than once");
    }
    const opponents = new Map();
    for (const [side, runs] of [["baseline", baseline], ["candidate", candidate]]) {
        for (const run of runs) {
            const key = JSON.stringify([run.opponent, run.opponentVersion ?? null]);
            if (!opponents.has(key)) opponents.set(key, { baseline: [], candidate: [] });
            opponents.get(key)[side].push(run);
        }
    }
    return {
        mode, baselineBuildId, candidateBuildId,
        opponents: [...opponents].map(([key, group]) => {
            const [opponent, version] = JSON.parse(key);
            const openingComparisons = group.baseline.flatMap(before => group.candidate.map(after => ({
                baselineMatch: before.match.id, candidateMatch: after.match.id,
                status: !before.opening || !after.opening ? "unknown" :
                    before.opening === after.opening ? "same-observed-start" : "different-observed-start"
            })));
            return {
                opponent, version, versionRecorded: Boolean(version),
                baseline: summary(group.baseline), candidate: summary(group.candidate), openingComparisons
            };
        })
    };
}
