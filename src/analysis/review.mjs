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
    const forecast = { comparableTicks: 0, ownOutside: 0, enemyOutside: 0, meanOwnGap: 0, meanEnemyGap: 0,
        ownBelow: 0, enemyBelow: 0, ownAbove: 0, enemyAbove: 0, meanOwnWidth: 0, meanEnemyWidth: 0 };
    const plans = frames.map(frame => frame.planning).filter(plan => Array.isArray(plan?.stops) &&
        [plan.invalid, plan.units, plan.waits].every(Number.isFinite));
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
            const interval = previous.planning?.battleSearch?.prediction;
            if ([interval?.ownHp, interval?.enemyHp].every(bounds =>
                Array.isArray(bounds) && bounds.length === 2 && bounds.every(Number.isFinite))) {
                forecast.comparableTicks++;
                for (const [my, name] of [[true, "own"], [false, "enemy"]]) {
                    const actual = frame.creeps.filter(unit => unit.my === my).reduce((sum, unit) => sum + unit.hits, 0);
                    const [low, high] = interval[name + "Hp"];
                    const gap = Math.max(0, low - actual, actual - high);
                    if (gap > 0) forecast[name + "Outside"]++;
                    if (actual < low) forecast[name + "Below"]++;
                    if (actual > high) forecast[name + "Above"]++;
                    forecast[my ? "meanOwnGap" : "meanEnemyGap"] += gap;
                    forecast[my ? "meanOwnWidth" : "meanEnemyWidth"] += high - low;
                }
            }
        }
        previous = frame;
    }
    const summarizeCpu = (field, records = plans) => {
        const values = records.map(record => record[field]).filter(Number.isFinite).sort((a, b) => a - b);
        if (!values.length) return undefined;
        const percentile = p => values[Math.ceil(values.length * p) - 1];
        return { p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99), max: values.at(-1) };
    };
    const turnPlanning = plans.length ? {
        observedTicks: plans.length,
        stoppedTicks: plans.filter(plan => plan.stops.length > 0).length,
        stopPhases: Object.fromEntries([...new Set(plans.flatMap(plan => plan.stops))].map(phase =>
            [phase, plans.filter(plan => plan.stops.includes(phase)).length])),
        internalInvalidPlans: plans.reduce((sum, plan) => sum + plan.invalid, 0),
        coveredUnitTicks: plans.reduce((sum, plan) => sum + plan.units, 0),
        waitingUnitTicks: plans.reduce((sum, plan) => sum + plan.waits, 0),
        planningCpuNs: summarizeCpu("planningCpuNs"), submissionCpuNs: summarizeCpu("submissionCpuNs")
    } : undefined;
    const traceEmissionCpuNs = summarizeCpu("previousTraceCpuNs", frames);
    const refinements = plans.map(plan => plan.refinement).filter(refinement => refinement &&
        [refinement.evaluated, refinement.accepted, refinement.paired].every(Number.isFinite));
    if (refinements.length) turnPlanning.refinement = {
        observedTicks: refinements.length,
        activeTicks: refinements.filter(item => item.evaluated > 0).length,
        evaluated: refinements.reduce((sum, item) => sum + item.evaluated, 0),
        accepted: refinements.reduce((sum, item) => sum + item.accepted, 0),
        paired: refinements.reduce((sum, item) => sum + item.paired, 0)
    };
    for (const field of ["battleSearch", "strategySearch"]) {
        const reports = plans.map(plan => plan[field]).filter(report => Number.isFinite(report?.evaluated));
        if (reports.length) turnPlanning[field] = {
            observedTicks: reports.length,
            evaluated: reports.reduce((sum, report) => sum + report.evaluated, 0),
            completeTicks: reports.filter(report => report.complete).length,
            recommendedTicks: reports.filter(report => report.recommended).length,
            changedTicks: reports.filter(report => report.adopted || report.changed).length,
            rejectedTicks: reports.filter(report => report.rejected).length,
            cpuNs: summarizeCpu("cpuNs", reports.filter(report => report.candidates !== 0))
        };
    }
    let peakObservedFrameCpu;
    if (turnPlanning?.battleSearch && forecast.comparableTicks) {
        forecast.meanOwnGap /= forecast.comparableTicks;
        forecast.meanEnemyGap /= forecast.comparableTicks;
        forecast.meanOwnWidth /= forecast.comparableTicks;
        forecast.meanEnemyWidth /= forecast.comparableTicks;
        turnPlanning.battleSearch.forecast = forecast;
    }
    for (const frame of frames) {
        if (!Number.isFinite(frame.cpuNs) || !(frame.cpuLimitNs > 0)) continue;
        const fraction = frame.cpuNs / frame.cpuLimitNs;
        if (fraction > (peakObservedFrameCpu?.fraction ?? -1)) peakObservedFrameCpu = {
            tick: frame.tick, cpuNs: frame.cpuNs, limitNs: frame.cpuLimitNs, fraction
        };
    }
    return {
        actions: Object.fromEntries(actions), firstObservedAttack: firstCombat,
        largestConsecutiveOwnHitsLoss: largestOwnLoss, turnPlanning, peakObservedFrameCpu, traceEmissionCpuNs,
        ...scoreFrames(frames, mode, firstCombat)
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
