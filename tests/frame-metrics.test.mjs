import assert from "node:assert/strict";
import test from "node:test";
import { scoreFrames } from "../src/analysis/frame-metrics.mjs";

const unit = (id, my, x, hits) => ({ id, my, x, y: 1, hits, body: [["ranged_attack", hits]] });
const frame = (tick, creeps, my, moves = []) => ({ tick, creeps, flags: [{ my, scorePerTick: 5 }], moves, goals: [] });

test("review reports denominators, uses only adjacent frames, and clips windows at missing ticks", () => {
    const initial = [unit("a", true, 1, 50), unit("b", false, 2, 50), unit("c", false, 3, 50)];
    const frames = [
        frame(1, initial, true, [{ id: "a", x: 2, y: 1, code: 0 }]),
        frame(2, [unit("a", true, 1, 40), unit("b", false, 2, 30)], false),
        frame(5, [unit("a", true, 1, 10)], true)
    ];
    const metrics = scoreFrames(frames, "season4-pain-and-gain-basic", { tick: 1 });
    assert.equal(metrics.strategy.flagRateLeadScore, 66.7);
    assert.equal(metrics.tactics.contactUnitTicks, 2);
    assert.equal(metrics.tactics.localNumbersScore, 50);
    assert.equal(metrics.tactics.movementArrivalScore, 0);
    assert.equal(metrics.tactics.ownObservedHitsLost, 10);
    assert.equal(metrics.tactics.enemyObservedHitsLost, 20);
    assert.equal(metrics.tactics.enemyDisappeared, 1);
    assert.equal(metrics.recommendedTickRanges.length, 1);
    assert.equal(metrics.recommendedTickRanges[0].through, 2);
    assert.equal(scoreFrames(frames, "season4-spawn-and-swamp-basic").strategy.flagRateLeadScore, null);
});
