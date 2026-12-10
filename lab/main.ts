// Lab command dispatch (see docs/milestone-8-show-lab/design.md, Lab).
//   generate --run NAME [--library eval-library] [--room lab/rooms/demo-room.json]
//            [--algorithms v1-baseline,v2-ranked] [--palette blue] [--songs q1,q2]
//   reshow --library library --algorithm ID [--songs q1,q2]
//          (writes the library: regenerate, render and stage every published show)
//   report --run NAME
//   render --run NAME [--songs q1,q2] [--seconds N|full] [--size 960x540]
//          [--width 1280] [--max-mib 28|none] [--only ID]
//          [--tiles run:alg:label,...] [--suffix S]

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

import { ALGORITHMS } from "$lib/showgen/registry";

import { generate } from "./generate";
import { lightsFromRoom } from "./lights";
import { report } from "./report";

function flags(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++)
    if (argv[i].startsWith("--"))
      out[argv[i].slice(2)] =
        argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true";
  return out;
}

export async function main(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  const f = flags(rest);
  const runDir = resolve("eval-runs", f.run ?? "latest");
  if (cmd === "generate") {
    const roomPath = f.room ?? "lab/rooms/demo-room.json";
    if (!existsSync(roomPath))
      throw new Error(`room file not found: ${roomPath}`);
    generate({
      library: resolve(f.library ?? "eval-library"),
      out: runDir,
      algorithms: f.algorithms
        ? f.algorithms.split(",")
        : ALGORITHMS.map((a) => a.id),
      lights: lightsFromRoom(roomPath),
      roomPath,
      palette: f.palette?.startsWith("#")
        ? { id: "single", color: f.palette }
        : { id: f.palette ?? "blue" },
      songs: f.songs ? f.songs.split(",") : undefined,
    });
    console.log(`report: ${report(runDir)}`);
  } else if (cmd === "reshow") {
    const { reshow } = await import("./reshow");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    reshow({
      library: resolve(f.library ?? "eval-library"),
      algorithm: f.algorithm,
      backupDir: resolve("eval-runs", "backups", stamp),
      staged: resolve("eval-runs", `reshow-${stamp}.json`),
      songs: f.songs ? f.songs.split(",") : undefined,
    });
  } else if (cmd === "trace") {
    const { trace } = await import("./trace");
    trace(runDir, f.song, f.alg, resolve(f.out ?? "trace.json"));
  } else if (cmd === "stats") {
    const { stats } = await import("./stats");
    stats(
      (f.runs ?? f.run ?? "latest")
        .split(",")
        .map((r) => resolve("eval-runs", r)),
    );
  } else if (cmd === "report") {
    console.log(report(runDir));
  } else if (cmd === "render") {
    const { render } = await import("./render");
    // --tiles runA:alg[:label],runB:alg[:label],... tiles shows from any runs.
    const tiles = f.tiles?.split(",").map((spec) => {
      const [run, alg, label] = spec.split(":");
      return {
        runDir: resolve("eval-runs", run),
        alg,
        label: label ?? `${run} ${alg}`,
      };
    });
    await render({
      runDir,
      songs: f.songs ? f.songs.split(",") : undefined,
      seconds: !f.seconds || f.seconds === "full" ? null : Number(f.seconds),
      size: f.size ?? "960x540",
      outWidth: Number(f.width ?? 1280),
      maxMiB: f["max-mib"] === "none" ? null : Number(f["max-mib"] ?? 28),
      only: f.only,
      tiles,
      suffix: f.suffix,
    });
    console.log(`report: ${report(join(runDir))}`);
  } else {
    throw new Error("usage: pnpm lab generate|report|render --run NAME");
  }
}
