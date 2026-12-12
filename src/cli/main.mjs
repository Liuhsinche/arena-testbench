import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { compareRuns } from "../analysis/compare.mjs";
import { reviewRun } from "../analysis/review.mjs";
import { collect, collectSeries, collectTrace, discover, importLog, markSubmitting, prepareBuild, prepareProbe, recordResult, report } from "../runs/acceptance.mjs";

const usage = [
    "prepare-probe [--artifacts <directory>]",
    "prepare-build --build <directory> [--baseline <directory>] [--opponent <name>] [--opponent-version <version>] [--count <matches>] [--artifacts <directory>]",
    "mark-submit --run <directory>",
    "discover --run <directory> [--cache <directory>]",
    "collect --run <directory> [--cache <directory>] [--outcome <win|draw|loss> --source <text>]",
    "collect-series --run <directory> [--cache <directory>] [--count <actual-matches>]",
    "trace --run <directory> --match <id> [--tick <tick>] [--cache <directory>]",
    "review --run <directory> [--cache <directory>] [--count <actual-matches>] [--baseline-run <directory>]",
    "record-result --run <directory> --match <id> --outcome <win|draw|loss> --source <text> [--replay <url>]",
    "import-log --run <directory> --match <id> --file <path> --source <text>",
    "report --run <directory>",
    "compare --baseline-run <directory> --candidate-run <directory> (repeat each option for multiple matches)"
].join("\n");

try {
    const [command, ...args] = process.argv.slice(2);
    const { values } = parseArgs({
        args,
        options: { ...Object.fromEntries(
            ["run", "match", "outcome", "source", "replay", "file", "artifacts", "cache",
                "build", "baseline", "opponent", "opponent-version", "count", "tick"].map(key => [key, { type: "string" }])
        ), "baseline-run": { type: "string", multiple: true }, "candidate-run": { type: "string", multiple: true } }
    });
    const requireOption = key => {
        if (!values[key]) throw new Error("Missing --" + key);
        return values[key];
    };
    const run = () => requireOption("run");
    const artifacts = values.artifacts ?? fileURLToPath(new URL("../../artifacts", import.meta.url));
    const commands = {
        "prepare-probe": () => prepareProbe(artifacts),
        "prepare-build": () => prepareBuild(artifacts, requireOption("build"), values.baseline, values.opponent,
            values["opponent-version"], values.count === undefined ? undefined : Number(values.count)),
        "mark-submit": () => markSubmitting(run()),
        "discover": () => discover(run(), values.cache),
        "collect": () => collect(run(), { cache: values.cache, outcome: values.outcome, source: values.source }),
        "collect-series": () => collectSeries(run(), { cache: values.cache,
            count: values.count === undefined ? undefined : Number(values.count) }),
        "trace": () => collectTrace(run(), requireOption("match"), {
            cache: values.cache, tick: values.tick === undefined ? undefined : Number(values.tick)
        }),
        "review": () => reviewRun(run(), {
            cache: values.cache, count: values.count === undefined ? undefined : Number(values.count),
            baselines: values["baseline-run"]
        }),
        "record-result": () => recordResult(run(), {
            matchId: requireOption("match"), outcome: requireOption("outcome"),
            resultSource: requireOption("source"), replayUrl: values.replay
        }),
        "import-log": () => importLog(run(), requireOption("match"), requireOption("file"), requireOption("source")),
        "report": () => report(run()),
        "compare": () => compareRuns(values["baseline-run"], values["candidate-run"])
    };
    if (!command || command === "help") {
        console.log(usage);
    } else {
        if (!Object.hasOwn(commands, command)) throw new Error("Unknown command " + command);
        console.log(JSON.stringify(await commands[command](), null, 2));
    }
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
