import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { collect, collectSeries, collectTrace, report } from "../runs/acceptance.mjs";
import { compareRuns } from "./compare.mjs";
import { scoreFrames } from "./frame-metrics.mjs";

function summarizeFrames(frames, mode) {
    const actions = new Map();
    let firstCombat;
    let largestOwnLoss;
    let previous;
    for (const frame of frames) {
        const attacks = frame.actions.filter(action => ["attack", "rangedAttack", "rangedMassAttack"].includes(action.kind));
        if (!firstCombat && attacks.length > 0) firstCombat = { tick: frame.tick, attacks };

        for (const { kind, code } of frame.actions) {
            if (!actions.has(kind)) actions.set(kind, { submitted: 0, accepted: 0 });
            const counts = actions.get(kind);
            counts.submitted++;
            if (code === 0) counts.accepted++;
        }

        if (previous?.tick === frame.tick - 1) {
            const current = new Map(frame.creeps.filter(unit => unit.my === true).map(unit => [unit.id, unit]));
            const loss = previous.creeps.filter(unit => unit.my === true).map(unit => ({
                id: unit.id, hitsLost: unit.hits - (current.get(unit.id)?.hits ?? 0)
            })).filter(unit => unit.hitsLost > 0);
            const hitsLost = loss.reduce((sum, unit) => sum + unit.hitsLost, 0);
            if (hitsLost > (largestOwnLoss?.hitsLost ?? 0)) largestOwnLoss = { tick: frame.tick, hitsLost, units: loss };
        }
        previous = frame;
    }
    return {
        actions: Object.fromEntries(actions), firstObservedAttack: firstCombat,
        largestConsecutiveOwnHitsLoss: largestOwnLoss, ...scoreFrames(frames, mode, firstCombat)
    };
}

export async function reviewRun(directory, { cache, count, baselines } = {}) {
    const existing = await report(directory);
    const reviewed = existing.run.plannedMatches > 1
        ? await collectSeries(directory, { cache, count })
        : existing.accepted ? existing : await collect(directory, { cache });
    const matches = reviewed.matches ?? [reviewed.run.match];
    const evidence = [];
    for (const { id, outcome, ticks, opponent, opponentVersion } of matches) {
        const match = { id, outcome, ticks, opponent, opponentVersion };
        if (reviewed.manifest.trace) {
            match.trace = await collectTrace(directory, id, { cache });
            if (match.trace.file) {
                const contents = await readFile(match.trace.file, "utf8");
                match.analysis = summarizeFrames(contents.trim().split("\n").map(line => JSON.parse(line)),
                    reviewed.manifest.mode);
            }
        }
        evidence.push(match);
    }
    const summary = {
        runId: reviewed.run.id, buildId: reviewed.manifest.buildId, accepted: reviewed.accepted,
        expectedMatches: reviewed.run.expectedMatches ?? reviewed.run.plannedMatches, matches: evidence,
        ...(baselines?.length && reviewed.accepted ? { comparison: await compareRuns(baselines, [directory]) } : {})
    };
    const file = resolve(directory, "review.json");
    await writeFile(file, JSON.stringify(summary, null, 2) + "\n");
    return { ...summary, file };
}
