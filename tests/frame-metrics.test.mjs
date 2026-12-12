import assert from "node:assert/strict";
import test from "node:test";
import { scoreFrames } from "../src/analysis/frame-metrics.mjs";
import { openingIdentity } from "../src/analysis/compare.mjs";

const unit = (id, my, x, hits) => ({ id, my, x, y: 1, hits, body: [["ranged_attack", hits]] });
const frame = (tick, creeps, my, moves = []) => ({ tick, creeps, flags: [{ my, scorePerTick: 5 }], moves, goals: [] });

test("opening comparison ignores array order but identifies a change of side", () => {
    const army = [unit("left", true, 1, 50), unit("right", false, 90, 50)];
    const initial = openingIdentity(frame(1, army, false));
    assert.equal(openingIdentity(frame(1, [...army].reverse(), false)), initial);
    assert.notEqual(openingIdentity(frame(1, army.map(unit => ({ ...unit, my: !unit.my })), false)), initial);
    assert.equal(openingIdentity(frame(2, army, false)), undefined);
});

test("reports an observed approach separately from a probe and a subsequent concentration", () => {
    const bait = unit("a", true, 5, 40);
    const target = unit("b", false, 10, 40);
    const before = { ...frame(1, [bait, target], true, [{ id: "a", code: 0, x: 6, y: 1 }]),
        planning: { maneuver: { applied: true, kind: "draw", target: "b", probe: "a", members: 2, origin: bait } } };
    const after = { ...frame(2, [{ ...bait, x: 6 }, { ...target, x: 9 }], true),
        planning: { maneuver: { applied: true, kind: "concentrate", target: "b", members: 2 } } };
    const result = scoreFrames([before, after], "season4-pain-and-gain-basic");
    assert.deepEqual(result.tactics.maneuver.probing,
        { comparable: 1, moveArrived: 1, targetApproached: 1, followedByConcentration: 1 });
});

test("records actual formation density and first attack distance from the chosen site", () => {
    const fighter = unit("a", true, 8, 60);
    const frames = [
        { ...frame(1, [fighter], true), planning: { battlefield: { x: 6, y: 1, applied: true, stationed: 1 } } },
        { ...frame(2, [fighter], true), planning: { battlefield: { x: 6, y: 1, applied: true, stationed: 2 } } },
        { ...frame(3, [fighter], true), planning: { battlefieldEnd: "deadline" } }
    ];
    const result = scoreFrames(frames, "season4-pain-and-gain-basic", { tick: 3, attacks: [{ id: "a" }] });
    assert.deepEqual(result.strategy.openingBattlefield, { x: 6, y: 1, applied: true, stationed: 1,
        observedTicks: 2, lastTick: 2, peakStationed: 2, firstAttackDistance: 2, endReason: "deadline" });
});

test("counts an opening posture comparison once while its choice persists", () => {
    const decision = { tick: 2, kind: "detach", hold: 0, detach: 18, relocate: null };
    const frames = [2, 3].map(tick => ({ ...frame(tick, [], true), planning: { openingPosture: decision } }));
    assert.deepEqual(scoreFrames(frames, "season4-pain-and-gain-basic").strategy.openingPostures, [decision]);
});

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

test("reports reserved support and recommends a contiguous window around a recovery loss", () => {
    const before = { ...frame(1, [unit("a", true, 1, 50)], true, [{ id: "a", code: 0, x: 2, y: 1 }]), tacticalFeedback: [
        { id: "a", engagement: { stance: "recover", medics: ["medic"] } }
    ] };
    const metrics = scoreFrames([before, frame(2, [], true)], "season4-pain-and-gain-basic");
    assert.deepEqual(metrics.tactics.engagement.unitTicksByStance, { recover: 1 });
    assert.equal(metrics.tactics.engagement.multipleMedicAssignments, 0);
    assert.deepEqual(metrics.tactics.engagement.recovery,
        { comparable: 1, fatigued: 0, moveAccepted: 1, moveArrived: 0, disappeared: 1 });
    assert.equal(metrics.tactics.engagement.largestRecoveryLoss.disappeared, true);
    assert.equal(metrics.recommendedTickRanges[0].events[0].reason, "largest-loss-after-recovery-order");
    assert.equal(metrics.recommendedTickRanges[0].through, 2);
});
