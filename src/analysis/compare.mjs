import { report } from "../runs/acceptance.mjs";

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
        return (matches ?? [run.match]).map(match => ({
            ...run, match, opponent: match.opponent ?? run.opponent,
            opponentVersion: match.opponentVersion ?? run.opponentVersion
        }));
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
            return {
                opponent, version, versionRecorded: Boolean(version),
                baseline: summary(group.baseline), candidate: summary(group.candidate)
            };
        })
    };
}
