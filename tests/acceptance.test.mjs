import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, deflateRawSync } from "node:zlib";
import test from "node:test";
import { prefix } from "../src/analysis/telemetry.mjs";
import { collect, collectSeries, collectTrace, discover, importLog, markSubmitting, prepareBuild, prepareProbe, recordResult, report } from "../src/runs/acceptance.mjs";

async function createRun(t) {
    const root = await mkdtemp(join(tmpdir(), "arena-testbench-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    return prepareProbe(root);
}

test("an official result remains incomplete until matching startup telemetry is archived", async t => {
    const run = await createRun(t);
    const manifest = JSON.parse(await readFile(join(run.directory, "build", "manifest.json"), "utf8"));
    assert.equal((await report(run.directory)).accepted, false);
    await markSubmitting(run.directory);
    await assert.rejects(markSubmitting(run.directory), /already recorded/);

    const result = { matchId: "TESTMATCH1", outcome: "draw", resultSource: "Test fixture" };
    await recordResult(run.directory, result);
    assert.equal((await report(run.directory)).accepted, false);

    const logPath = join(run.directory, "fixture.log");
    const startup = {
        event: "startup", version: manifest.telemetryVersion,
        mode: manifest.mode, buildId: manifest.buildId, tick: 1
    };
    await writeFile(logPath, prefix + JSON.stringify({ ...startup, buildId: "old-build" }));
    await assert.rejects(importLog(run.directory, result.matchId, logPath, "fixture"), /does not match/);
    await writeFile(logPath, prefix + "{\n[1] " + prefix + JSON.stringify(startup));
    await importLog(run.directory, result.matchId, logPath, "fixture");

    await recordResult(run.directory, { ...result, replayUrl: "https://arena.screeps.com/game/TESTMATCH1" });
    const verified = await report(run.directory);
    assert.equal(verified.accepted, true);
    assert.deepEqual(verified.telemetry, { startup, invalidLines: 1 });
    assert.equal(verified.run.match.replayUrl, "https://arena.screeps.com/game/TESTMATCH1");
    assert.deepEqual(await importLog(run.directory, result.matchId, logPath, "fixture"), verified.run);
    await assert.rejects(recordResult(run.directory, { ...result, outcome: "loss" }), /different official result/);
});

test("changed probe source is rejected before submission", async t => {
    const run = await createRun(t);
    await writeFile(join(run.scriptDirectory, "main.mjs"), "export function loop() {}");
    await assert.rejects(markSubmitting(run.directory), /digest/);
});

test("test runs pin independent copies of candidate and baseline builds", async t => {
    const candidate = await createRun(t);
    const baseline = await createRun(t);
    const candidateBuild = join(candidate.directory, "build");
    const baselineBuild = join(baseline.directory, "build");
    const experiment = await prepareBuild(candidate.directory, candidateBuild, baselineBuild, "Saved opponent");
    await writeFile(join(candidate.scriptDirectory, "main.mjs"), "changed external source");
    const data = await report(experiment.directory);
    assert.equal(data.manifest.buildId, candidate.buildId);
    assert.equal(data.baselineManifest.buildId, baseline.buildId);
    assert.equal(data.run.opponent, "Saved opponent");
    await assert.rejects(prepareBuild(candidate.directory, candidateBuild), /digest/);
});

async function writeGameCache(directory, responses) {
    await mkdir(directory);
    const headerSize = 8192;
    const entrySize = 256;
    const index = Buffer.alloc(headerSize + responses.length * entrySize);
    index.writeUInt32LE(0xc104cac3, 0);
    index.writeUInt32LE(0x20000, 4);
    index.writeUInt32LE(entrySize, 12);
    for (const [number, [path, payload]] of responses.entries()) {
        const data = brotliCompressSync(Buffer.from(JSON.stringify(payload)));
        const key = "1/0/https://arena.screeps.com/api/game/" + path;
        const offset = headerSize + number * entrySize;
        const fileNumber = number + 1;
        index.writeInt32LE(Buffer.byteLength(key), offset + 32);
        index.writeInt32LE(data.length, offset + 44);
        index.writeUInt32LE(0x80000000 + fileNumber, offset + 60);
        index.write(key, offset + 96);
        await writeFile(join(directory, "f_" + fileNumber.toString(16).padStart(6, "0")), data);
    }
    await writeFile(join(directory, "data_1"), index);
}

test("Windows cache collection binds metadata and startup evidence to the same match", async t => {
    const run = await createRun(t);
    await markSubmitting(run.directory);
    const cache = join(run.directory, "test-cache");
    const startup = { event: "startup", mode: run.mode, buildId: run.buildId, tick: 1, version: 1 };
    const matchId = "6b1d4a8733692c445ef7a370";
    const otherId = "6b1d4a8733692c445ef7a371";
    const rankedId = "6b1d4a8733692c445ef7a372";
    const unrelatedArenaId = "6b1d4a8733692c445ef7a373";
    const arena = "6a86d8c454a3948a1e35f90c";
    const metadata = (_id, rank, arenaId = arena) => ({
        game: {
            _id, arena: arenaId, user: "me", users: [{ _id: "opponent" }, { _id: "me" }],
            codes: [{ _id: "rival-version", user: "opponent" }, { _id: "my-version", user: "me" }],
            game: { status: "finished", result: { status: "ok", winner: 0.5 }, flags: { rank },
                usersCode: ["my-version", "rival-version"] },
            meta: { ticks: 2001 }
        }
    });
    await writeGameCache(cache, [
        [matchId, metadata(matchId, false)],
        [matchId + "/log/100", { 1: prefix + JSON.stringify(startup) }],
        [otherId, metadata(otherId, false)],
        [otherId + "/log/100", { 1: prefix + JSON.stringify({ ...startup, buildId: "another-build" }) }],
        [rankedId, metadata(rankedId, true)],
        [rankedId + "/log/100", { 1: prefix + JSON.stringify(startup) }],
        [unrelatedArenaId, metadata(unrelatedArenaId, false, "different-arena")],
        [unrelatedArenaId + "/log/100", { 1: prefix + JSON.stringify(startup) }]
    ]);
    const matches = await discover(run.directory, cache);
    assert.deepEqual(matches.map(match => match.matchId), [matchId]);
    assert.equal(matches[0].ticks, 2001);
    assert.equal((await report(run.directory)).accepted, false);
    await assert.rejects(collect(run.directory, { cache, outcome: "win" }), /differs/);
    const verification = await collect(run.directory, { cache });
    assert.equal(verification.accepted, true);
    assert.equal(verification.run.match.id, matchId);
    assert.equal(verification.run.match.outcome, "draw");
    assert.deepEqual(verification.telemetry.startup, startup);
    assert.deepEqual(await collect(run.directory, { cache }), verification);
});

test("series recovers partial evidence and excludes earlier games with the same build", async t => {
    const probe = await createRun(t);
    const run = await prepareBuild(probe.directory, join(probe.directory, "build"), undefined, "Recent opponents", undefined, 2);
    const submission = await markSubmitting(run.directory);
    const start = Date.parse(submission.submissionRequestedAt);
    const startup = { event: "startup", mode: run.mode, buildId: run.buildId, tick: 1, version: 1 };
    const sample = {
        ...startup, event: "sample", tick: 100, ownRate: 6, enemies: 8, cpuNs: 9000,
        actionsSubmitted: 2, actionsRejected: 0, massAttacksSubmitted: 1,
        combatActionsTotal: 11, combatRejectedTotal: 1, massAttacksSubmittedTotal: 3, massAttacksAcceptedTotal: 2,
        movesSubmitted: 3, movesRejected: 0, movementSearches: 4
    };
    const fields = {
        creeps: [{ id: "scout", x: 3, y: 4, hits: 100 }], flags: [], goals: [], actions: [], moves: []
    };
    const frame = { ...fields, ...startup, event: "frame", frameVersion: 1, tick: 2 };
    const splitFrame = { ...frame, tick: 4 };
    const dictionary = Buffer.from(JSON.stringify(fields));
    const key = { ...startup, event: "trace-block", tick: 2, data: deflateRawSync(dictionary).toString("base64") };
    const serialized = JSON.stringify({ ...key, tick: 4 });
    const patch = JSON.stringify([1, [["creeps", [2, 1, [[0, [1, [["hits", [3, -15]]]]]]]]]]);
    const delta = (tick, anchor) => ({ ...startup, event: "trace-block", tick, anchor,
        data: deflateRawSync(patch, { dictionary }).toString("base64") });
    const asPart = (tick, index, part) => prefix + JSON.stringify({
        ...startup, event: "trace-part", tick, index, count: 2, part
    });
    const createResponses = (matchId, time, winner) => [
        [matchId, { game: {
            _id: matchId, arena: "6a86d8c454a3948a1e35f90c", user: "me",
            users: [{ _id: "me" }, { _id: "opponent", username: "Rival" }],
            codes: [{ _id: "rival-version", user: "opponent" }, { _id: "my-version", user: "me" }],
            game: { status: "finished", result: { status: "ok", winner }, flags: { rank: false },
                createdAt: new Date(time).toISOString(), rematch: true, usersCode: ["my-version", "rival-version"] },
            meta: { ticks: 199 }
        } }],
        [matchId + "/log/100", {
            1: prefix + JSON.stringify(startup), 2: prefix + JSON.stringify(key),
            3: prefix + JSON.stringify({ ...key, tick: 3, buildId: "wrong" }),
            4: asPart(4, 1, serialized.slice(10)) + "\n" + asPart(4, 0, serialized.slice(0, 10)),
            5: asPart(5, 0, serialized.slice(0, 10)),
            6: prefix + JSON.stringify(delta(6, 4)),
            100: prefix + JSON.stringify(sample)
        }]
    ];
    const preceding = createResponses("6b1d4a8733692c445ef7a370", start - 1000, 0.5);
    const first = createResponses("6b1d4a8733692c445ef7a371", start + 1000, 1);
    const second = createResponses("6b1d4a8733692c445ef7a372", start + 1001, 0);
    const partial = join(run.directory, "first-cache");
    const rest = join(run.directory, "second-cache");
    await writeGameCache(partial, [...preceding, ...first]);
    await writeGameCache(rest, [...second, ["6b1d4a8733692c445ef7a371/log/200", {
        3: prefix + JSON.stringify(delta(3, 2))
    }]]);
    const before = await collectSeries(run.directory, { cache: partial });
    assert.equal(before.accepted, false);
    assert.deepEqual(before.matches.map(match => match.outcome), ["win"]);
    const trace = await collectTrace(run.directory, before.matches[0].id, { cache: partial, tick: 2 });
    assert.equal(trace.frameCount, 2);
    assert.deepEqual(trace.missing, [[1, 1], [3, 3], [5, 199]]);
    assert.deepEqual(trace.frame, frame);
    assert.equal(trace.transport.keyframes, 2);
    assert.equal(trace.transport.unresolved, 1);
    assert.equal(trace.transport.partialTicks, 1);
    assert.deepEqual((await readFile(trace.file, "utf8")).trim().split("\n").map(JSON.parse), [frame, splitFrame]);
    const recovered = await collectTrace(run.directory, before.matches[0].id, { cache: rest, tick: 3 });
    assert.equal(recovered.frameCount, 3);
    assert.equal(recovered.frame.creeps[0].hits, 85);
    const after = await collectSeries(run.directory, { cache: rest });
    assert.equal(after.accepted, true);
    assert.deepEqual(after.matches.map(match => match.outcome), ["win", "loss"]);
    assert.deepEqual(after.matches[0].samples, [{
        tick: 100, ownRate: 6, enemies: 8, cpuNs: 9000, actionsSubmitted: 2, actionsRejected: 0,
        massAttacksSubmitted: 1, combatActionsTotal: 11, combatRejectedTotal: 1,
        massAttacksSubmittedTotal: 3, massAttacksAcceptedTotal: 2,
        movesSubmitted: 3, movesRejected: 0, movementSearches: 4
    }]);
    assert.equal(after.matches[1].opponentVersion, "rival-version");
    const extra = join(run.directory, "third-cache");
    await writeGameCache(extra, createResponses("6b1d4a8733692c445ef7a373", start + 1002, 0.5));
    await assert.rejects(collectSeries(run.directory, { cache: extra }), /More matches than expected/);
    const expanded = await collectSeries(run.directory, { cache: extra, count: 3 });
    assert.equal(expanded.accepted, true);
    assert.equal(expanded.run.plannedMatches, 2);
    assert.equal(expanded.run.expectedMatches, 3);
    assert.deepEqual(expanded.matches.map(match => match.outcome), ["win", "loss", "draw"]);
});
