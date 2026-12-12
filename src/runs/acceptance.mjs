import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { prefix, readStartup, telemetryVersion } from "../analysis/telemetry.mjs";
import { discoverCachedMatches, readCachedFrames, windowsCacheDirectory } from "../drivers/windows-cache.mjs";

const mode = "season4-pain-and-gain-basic";
const officialArenaId = "6a86d8c454a3948a1e35f90c";
const sha256 = data => createHash("sha256").update(data).digest("hex");
const now = () => new Date().toISOString();
const readJson = async path => JSON.parse(await readFile(path, "utf8"));
const json = value => JSON.stringify(value, null, 2) + "\n";

async function save(path, data) {
    const temporary = path + "." + randomUUID() + ".tmp";
    await writeFile(temporary, data, { flag: "wx" });
    await rename(temporary, path);
}

async function readBuild(directory) {
    const [manifest, code] = await Promise.all([
        readJson(join(directory, "manifest.json")),
        readFile(join(directory, "script", "main.mjs"))
    ]);
    if (!manifest || ![manifest.mode, manifest.buildId, manifest.rulesVersion].every(
        value => typeof value === "string" && value.trim()) ||
        !Number.isInteger(manifest.telemetryVersion) || manifest.telemetryVersion < 1 ||
        code.length === 0 || sha256(code) !== manifest.artifactSha256) {
        throw new Error("Invalid build manifest or main.mjs digest");
    }
    return { manifest, code };
}

async function archiveBuild(directory, { manifest, code }) {
    await mkdir(join(directory, "script"), { recursive: true });
    await writeFile(join(directory, "script", "main.mjs"), code, { flag: "wx" });
    await writeFile(join(directory, "manifest.json"), json(manifest), { flag: "wx" });
}

async function prepareRun(artifacts, id, build, baseline, opponent, opponentVersion, plannedMatches = 1) {
    if (!Number.isSafeInteger(plannedMatches) || plannedMatches < 1) throw new Error("Invalid planned match count");
    const directory = resolve(artifacts, id);
    const { mode, buildId } = build.manifest;
    if (baseline && baseline.manifest.mode !== mode) {
        throw new Error("Candidate and baseline must target the same arena mode");
    }
    const run = { id, state: "prepared", createdAt: now(), mode, opponent, plannedMatches, buildId };
    if (baseline) run.baselineBuildId = baseline.manifest.buildId;
    if (opponentVersion) run.opponentVersion = opponentVersion;
    await archiveBuild(join(directory, "build"), build);
    if (baseline) await archiveBuild(join(directory, "baseline"), baseline);
    await save(join(directory, "run.json"), json(run));
    return { ...run, directory, scriptDirectory: join(directory, "build", "script") };
}

export async function prepareBuild(artifacts, candidate, baseline, opponent = "Idle opponent", opponentVersion, plannedMatches) {
    if (!opponent.trim()) throw new Error("Specify a test opponent");
    const [build, comparison] = await Promise.all([readBuild(candidate), baseline && readBuild(baseline)]);
    return prepareRun(artifacts, randomUUID(), build, comparison, opponent.trim(), opponentVersion?.trim(), plannedMatches);
}

export async function prepareProbe(artifacts) {
    const id = randomUUID();
    const buildId = "probe-" + id;
    const startup = { event: "startup", version: telemetryVersion, mode, buildId };
    const body = [
        'import { getTicks } from "game/utils";',
        "let logged = false;",
        "export function loop() {",
        "    if (logged) return;",
        "    logged = true;",
        "    const event = " + JSON.stringify(startup) + ";",
        "    event.tick = getTicks();",
        "    console.log(" + JSON.stringify(prefix) + " + JSON.stringify(event));",
        "}",
        ""
    ].join("\n");
    const manifest = {
        mode, buildId, artifactSha256: sha256(body),
        rulesVersion: "testbench-probe-1", telemetryVersion
    };
    return prepareRun(artifacts, id, { manifest, code: body }, undefined, "Idle opponent");
}

async function loadRun(directory) {
    const run = await readJson(join(directory, "run.json"));
    const { manifest } = await readBuild(join(directory, "build"));
    if (run.buildId !== manifest.buildId || run.mode !== manifest.mode) {
        throw new Error("Run and build no longer match the archived artifact");
    }
    let baselineManifest;
    if (run.baselineBuildId) {
        ({ manifest: baselineManifest } = await readBuild(join(directory, "baseline")));
        if (baselineManifest.buildId !== run.baselineBuildId || baselineManifest.mode !== run.mode) {
            throw new Error("Run and baseline no longer match the archived artifact");
        }
    }
    return { run, manifest, baselineManifest };
}

export async function markSubmitting(directory) {
    const { run } = await loadRun(directory);
    if (run.state !== "prepared") {
        throw new Error("Submission already recorded. Check the client before any further action.");
    }
    run.state = "submission-pending";
    run.submissionRequestedAt = now();
    await save(join(directory, "run.json"), json(run));
    return run;
}

function officialUrl(value, matchId) {
    const url = new URL(value);
    if (url.origin !== "https://arena.screeps.com" || url.pathname !== "/game/" + matchId) {
        throw new Error("Use the official arena.screeps.com game URL for this match ID");
    }
    return url.origin + url.pathname;
}

export async function recordResult(directory, evidence) {
    if (typeof evidence.matchId !== "string" || !/^[a-z0-9_-]+$/i.test(evidence.matchId) ||
        !["win", "draw", "loss"].includes(evidence.outcome)) {
        throw new Error("Expected an official match ID and a win, draw or loss");
    }
    const resultSource = evidence.resultSource?.trim();
    if (!resultSource) throw new Error("Specify where the official result was observed");
    const replayUrl = evidence.replayUrl ? officialUrl(evidence.replayUrl, evidence.matchId) : undefined;
    const { run } = await loadRun(directory);
    if (run.plannedMatches > 1) throw new Error("Use collect-series for a multi-match run");
    if (run.state === "prepared") throw new Error("Record the submission before importing the result");
    if (run.match && (run.match.id !== evidence.matchId || run.match.outcome !== evidence.outcome)) {
        throw new Error("This run already contains a different official result");
    }
    if (replayUrl && run.match?.replayUrl && run.match.replayUrl !== replayUrl) {
        throw new Error("This run already has a different replay link");
    }
    run.state = run.log ? "evidence-complete" : "result-recorded";
    run.match = {
        id: evidence.matchId, outcome: evidence.outcome,
        resultSource: run.match?.resultSource ?? resultSource, replayUrl: run.match?.replayUrl ?? replayUrl,
        opponent: evidence.opponent ?? run.match?.opponent,
        opponentVersion: evidence.opponentVersion ?? run.match?.opponentVersion,
        ticks: run.match?.ticks ?? (Number.isSafeInteger(evidence.ticks) && evidence.ticks > 0 ? evidence.ticks : undefined),
        recordedAt: run.match?.recordedAt ?? now()
    };
    await save(join(directory, "run.json"), json(run));
    return run;
}

export async function importLog(directory, matchId, logPath, source) {
    return archiveLog(directory, matchId, await readFile(logPath), source);
}

async function archiveLog(directory, matchId, log, source) {
    const { run, manifest } = await loadRun(directory);
    if (run.match?.id !== matchId || !source?.trim()) {
        throw new Error("Specify the recorded official match ID and the log's source");
    }
    readStartup(log.toString("utf8"), manifest);
    const logSha256 = await saveLog(directory, log);
    if (run.log?.sha256 === logSha256) return run;
    run.log = { sha256: logSha256, matchId, source: source.trim(), importedAt: now() };
    run.state = "evidence-complete";
    await save(join(directory, "run.json"), json(run));
    return run;
}

async function saveLog(directory, log) {
    const logSha256 = sha256(log);
    const archivePath = join(directory, logSha256 + ".log");
    try {
        await writeFile(archivePath, log, { flag: "wx" });
    } catch (error) {
        if (error.code !== "EEXIST" || sha256(await readFile(archivePath)) !== logSha256) throw error;
    }
    return logSha256;
}

export async function discover(directory, cache = windowsCacheDirectory()) {
    const { run, manifest } = await loadRun(directory);
    if (manifest.mode !== mode) throw new Error("Windows cache discovery is verified for Pain and Gain Basic");
    if (run.plannedMatches > 1 && !run.submissionRequestedAt) {
        throw new Error("Record the series submission before discovering matches");
    }
    return discoverCachedMatches(cache, manifest, officialArenaId, run.match?.id,
        run.plannedMatches > 1 ? run.submissionRequestedAt : undefined);
}

export async function collect(directory, { cache, outcome, source }) {
    const { run } = await loadRun(directory);
    if (run.plannedMatches > 1) throw new Error("Use collect-series for a multi-match run");
    if (run.state === "prepared") throw new Error("Record the submission before collecting its evidence");
    const matches = await discover(directory, cache);
    if (matches.length !== 1) {
        throw new Error(matches.length ?
            "Multiple matches contain this build. Record the correct official ID before collecting." :
            "No verified cached match. Open the replay and its console, then retry or import manually.");
    }
    const match = matches[0];
    if (!match.finished) throw new Error("The cached match does not have a finished official status");
    const recordedOutcome = outcome ?? run.match?.outcome;
    if (recordedOutcome && match.outcome && recordedOutcome !== match.outcome) {
        throw new Error("The supplied result differs from the result in the official cache");
    }
    if (!recordedOutcome && !match.outcome) {
        throw new Error("The official cache does not contain a recognized result; supply --outcome and --source");
    }
    await recordResult(directory, {
        matchId: match.matchId, outcome: recordedOutcome ?? match.outcome, ticks: match.ticks,
        opponent: match.opponent, opponentVersion: match.opponentVersion,
        resultSource: outcome ? source : "Official Windows client cache " + match.metadataSource
    });
    await archiveLog(directory, match.matchId, Buffer.from(match.line + "\n"),
        "Official Windows client cache " + match.logSource);
    return report(directory);
}

export async function collectSeries(directory, { cache, count } = {}) {
    const { run } = await loadRun(directory);
    if (run.plannedMatches <= 1 || !run.submissionRequestedAt) {
        throw new Error("Prepare a multi-match run and record the submission first");
    }
    const expectedMatches = count ?? run.expectedMatches ?? run.plannedMatches;
    if (!Number.isSafeInteger(expectedMatches) || expectedMatches < 1 ||
        expectedMatches > run.plannedMatches) throw new Error("Invalid actual match count");
    const known = new Map((run.matches ?? []).map(match => [match.id, match]));
    const discovered = (await discover(directory, cache)).filter(match => match.finished && match.outcome);
    if (new Set([...known.keys(), ...discovered.map(match => match.matchId)]).size > expectedMatches) {
        throw new Error("More matches than expected contain this build; series membership is ambiguous");
    }
    for (const match of discovered) {
        const previous = known.get(match.matchId);
        const log = await saveLog(directory, Buffer.from(match.line + "\n"));
        const samples = new Map((previous?.samples ?? []).map(sample => [sample.tick, sample]));
        for (const sample of match.samples ?? []) samples.set(sample.tick, sample);
        known.set(match.matchId, {
            id: match.matchId, outcome: match.outcome, ticks: match.ticks, createdAt: match.createdAt,
            opponent: match.opponent, opponentVersion: match.opponentVersion,
            resultSource: match.metadataSource, logSource: match.logSource, logSha256: log,
            samples: [...samples.values()].sort((a, b) => a.tick - b.tick)
        });
    }
    run.matches = [...known.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    run.expectedMatches = expectedMatches;
    run.state = run.matches.length === expectedMatches ? "evidence-complete" : "series-pending";
    await save(join(directory, "run.json"), json(run));
    return report(directory);
}

export async function report(directory) {
    const { run, manifest, baselineManifest } = await loadRun(directory);
    if (run.plannedMatches > 1) {
        const matches = await Promise.all((run.matches ?? []).map(async match => {
            const log = await readFile(join(directory, match.logSha256 + ".log"));
            if (sha256(log) !== match.logSha256) throw new Error("Archived series log cannot be verified");
            return { ...match, telemetry: readStartup(log.toString("utf8"), manifest) };
        }));
        return {
            accepted: run.state === "evidence-complete" && matches.length === run.expectedMatches,
            run, manifest, baselineManifest, matches
        };
    }
    if (!run.log) return { accepted: false, run, manifest, baselineManifest };
    const archivedLog = await readFile(join(directory, run.log.sha256 + ".log"));
    if (sha256(archivedLog) !== run.log.sha256 || run.log.matchId !== run.match?.id) {
        throw new Error("Archived evidence cannot be verified");
    }
    return {
        accepted: run.state === "evidence-complete" && Boolean(run.match?.id),
        run, manifest, baselineManifest, telemetry: readStartup(archivedLog.toString("utf8"), manifest)
    };
}

export async function collectTrace(directory, matchId, { cache = windowsCacheDirectory(), tick } = {}) {
    const { matches, run, manifest } = await report(directory);
    const match = matches?.find(item => item.id === matchId) ??
        (run.state === "evidence-complete" && run.match?.id === matchId ? run.match : undefined);
    if (!match || !/^[a-f0-9]{24}$/.test(matchId)) throw new Error("Collect verified match evidence before exporting trace");
    if (tick !== undefined && (!Number.isSafeInteger(tick) || tick < 1)) throw new Error("Invalid trace tick");
    const path = resolve(directory, "trace-" + matchId + ".jsonl");
    const frames = new Map();
    try {
        for (const line of (await readFile(path, "utf8")).split(/\r?\n/).filter(Boolean)) {
            const frame = JSON.parse(line);
            if (frame.buildId !== manifest.buildId) throw new Error("Archived trace build differs from pinned build");
            frames.set(frame.tick, frame);
        }
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
    }
    const { frames: cached, transport } = await readCachedFrames(cache, manifest, matchId, frames);
    for (const [frameTick, frame] of cached) frames.set(frameTick, frame);
    const ordered = [...frames.values()].sort((a, b) => a.tick - b.tick);
    if (cached.size > 0) await save(path, ordered.map(frame => JSON.stringify(frame)).join("\n") + "\n");
    const through = Math.max(match.ticks ?? 0, ordered.at(-1)?.tick ?? 0);
    const missing = [];
    let next = 1;
    for (const frame of ordered) {
        if (frame.tick > next) missing.push([next, frame.tick - 1]);
        next = frame.tick + 1;
    }
    if (next <= through) missing.push([next, through]);
    return {
        matchId, buildId: manifest.buildId, frameCount: ordered.length, officialTicks: match.ticks,
        missing, transport, file: ordered.length ? path : null, ...(tick === undefined ? {} : { frame: frames.get(tick) ?? null })
    };
}
