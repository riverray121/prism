// lab trace: every light's level at 20 Hz for one song and algorithm of a
// run, as JSON, for plotting what the lights do over time.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { ShowResult } from "$lib/showgen/types";

import { listSongs, loadProfile } from "./library";
import { lightsFromRoom } from "./lights";
import { levelSeries, METRIC_HZ } from "./metrics";

export function trace(
  runDir: string,
  songQuery: string,
  alg: string,
  out: string,
): void {
  const run = JSON.parse(readFileSync(join(runDir, "run.json"), "utf8"));
  const song = listSongs(run.library).find(
    (s) =>
      s.id.startsWith(songQuery) ||
      s.title.toLowerCase().includes(songQuery.toLowerCase()),
  );
  if (!song) throw new Error(`no song matches ${songQuery}`);
  const file = JSON.parse(
    readFileSync(join(runDir, song.id, `${alg}.json`), "utf8"),
  ) as { result: ShowResult };
  const lights = lightsFromRoom(run.room);
  const series = levelSeries(loadProfile(song), file.result, lights);
  writeFileSync(
    out,
    JSON.stringify({
      song: `${song.artist} - ${song.title}`,
      alg,
      hz: METRIC_HZ,
      lights: lights.map((l, i) => ({
        name: l.name,
        program: file.result.patch[l.id],
        level: Array.from(series[i]),
      })),
    }),
  );
}
