// lab stats: per algorithm, how the shows of a run score on the traits a
// good show needs: no inactive lights, and jitter that fits the song (hard
// jumps on driving songs are fine, on calm songs they are a mistake).

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { mixMotion } from "$lib/showgen/algorithms/v6-musical";
import { songContext } from "$lib/showgen/select";

import { listSongs, loadProfile } from "./library";
import type { ShowMetrics } from "./metrics";

// Mix motion (v6-musical mixMotion) under this is a smooth song.
const CALM = 80;

export function stats(runDirs: string[]): void {
  interface Row {
    song: string;
    drive: number;
    alg: string;
    m: ShowMetrics;
  }
  const rows: Row[] = [];
  const algs = new Set<string>();
  for (const runDir of runDirs) {
    const run = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
    for (const song of listSongs(run.library).filter((s) =>
      run.songs.some((r: { id: string }) => r.id === s.id),
    )) {
      const c = { drive: mixMotion(songContext(loadProfile(song))) };
      for (const a of run.algorithms as { id: string }[]) {
        const p = join(runDir, song.id, `${a.id}.json`);
        if (!existsSync(p)) continue;
        algs.add(a.id);
        rows.push({
          song: song.title,
          drive: c.drive,
          alg: a.id,
          m: JSON.parse(readFileSync(p, "utf8")).metrics,
        });
      }
    }
  }
  const avg = (xs: number[]) =>
    xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN;
  console.log(
    "\nalgorithm        change  inactive/song  still/song  jumps/min calm  jumps/min driving  distinct",
  );
  for (const alg of algs) {
    const r = rows.filter((x) => x.alg === alg);
    const calm = r.filter((x) => x.drive < CALM);
    const driving = r.filter((x) => x.drive >= CALM);
    console.log(
      `${alg.padEnd(16)} ${avg(r.map((x) => x.m.visible_change)).toFixed(2)}    ${avg(r.map((x) => x.m.inactive_lights ?? NaN)).toFixed(2)}           ${avg(r.map((x) => x.m.inactive_slow ?? NaN)).toFixed(2)}         ${avg(
        calm.map((x) => x.m.jumps_per_min ?? NaN),
      )
        .toFixed(1)
        .padStart(6)}          ${avg(
        driving.map((x) => x.m.jumps_per_min ?? NaN),
      )
        .toFixed(1)
        .padStart(
          6,
        )}             ${avg(r.map((x) => x.m.distinctness)).toFixed(2)}`,
    );
  }
  console.log(
    `\ncalm = mix motion < ${CALM}/min: ${new Set(rows.filter((x) => x.drive < CALM).map((x) => x.song)).size} songs`,
  );
}
