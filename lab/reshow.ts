// lab reshow: regenerate every published song's show with one algorithm and
// stage it for republishing, headlessly. Per song: back up the mapping doc,
// generate the show for the real rig's lights (keeping the song's palette),
// write the doc, render the per-light 40 Hz frames exactly as the app's
// Publish does (renderShowFrames), and record the manifest. The sidecar's
// `lab publish` then uploads the staged shows.
//
// This writes to the library it is pointed at: run it only on an explicit
// request, with the app stopped.

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { buildManifest, renderShowFrames } from "$lib/companion/bundle";
import type { RigHub } from "$lib/hardware/wled";
import { MappingDocSchema } from "$lib/mapping/schema";
import { DEFAULT_PALETTE } from "$lib/showgen/palettes";
import { algorithmById, generateShow } from "$lib/showgen/registry";
import { rigLights } from "$lib/showgen/rig";
import type { PaletteRef } from "$lib/showgen/types";

import { loadProfile } from "./library";

// The app's latency when the rig sets none (state/hardware.svelte.ts).
const DEFAULT_LATENCY_MS = 60;

export interface ReshowOptions {
  library: string;
  algorithm: string;
  backupDir: string;
  staged: string;
  songs?: string[];
}

export function reshow(opts: ReshowOptions): void {
  const algorithm = algorithmById(opts.algorithm).id;
  if (algorithm !== opts.algorithm)
    throw new Error(`unknown algorithm ${opts.algorithm}`);
  const db = new DatabaseSync(join(opts.library, "library.db"), {
    readOnly: true,
  });
  const rows = db
    .prepare(
      `SELECT s.id, s.title, s.artist, s.source_path FROM songs s
       JOIN companion_links l ON l.song_id = s.id
       WHERE s.status = 'analyzed' AND l.published_at IS NOT NULL
       ORDER BY s.imported_at`,
    )
    .all() as {
    id: string;
    title: string;
    artist: string;
    source_path: string;
  }[];
  db.close();
  const rig = JSON.parse(
    readFileSync(join(opts.library, "rig.json"), "utf8"),
  ) as {
    hubs: RigHub[];
    latency_ms?: number;
  };
  const lights = rigLights(rig.hubs);
  if (lights.length === 0) throw new Error("the rig has no lights");
  const version = JSON.parse(
    readFileSync(
      new URL("../src-tauri/tauri.conf.json", import.meta.url),
      "utf8",
    ),
  ).version as string;
  mkdirSync(opts.backupDir, { recursive: true });

  const staged: { song_id: string; title: string; manifest: unknown }[] = [];
  for (const row of rows) {
    if (
      opts.songs &&
      !opts.songs.some(
        (q) =>
          row.id.startsWith(q) ||
          row.title.toLowerCase().includes(q.toLowerCase()),
      )
    )
      continue;
    const dir = join(opts.library, "songs", row.id);
    const mappingPath = join(dir, "mapping", "mapping.json");
    const old = existsSync(mappingPath)
      ? MappingDocSchema.parse(JSON.parse(readFileSync(mappingPath, "utf8")))
      : MappingDocSchema.parse({ song_id: row.id });
    if (existsSync(mappingPath))
      copyFileSync(mappingPath, join(opts.backupDir, `${row.id}.json`));

    const profile = loadProfile({
      id: row.id,
      dir,
      title: row.title,
      artist: row.artist,
      sourceFile: join(opts.library, row.source_path),
    });
    const palette: PaletteRef = old.palette ?? DEFAULT_PALETTE;
    const result = generateShow(algorithm, { profile, lights, palette });
    const doc = MappingDocSchema.parse({
      ...old,
      song_id: row.id,
      programs: result.programs,
      derivations: result.derivations,
      macro: result.macro,
      patch: result.patch,
      palette,
      generator: { algorithm, report: result.report },
    });
    mkdirSync(join(dir, "mapping"), { recursive: true });
    writeFileSync(mappingPath, JSON.stringify(doc, null, 2));

    const { frameCount, lights: rendered } = renderShowFrames(
      profile,
      doc,
      rig.hubs,
      {},
    );
    rmSync(join(dir, "show"), { recursive: true, force: true });
    mkdirSync(join(dir, "show", "frames"), { recursive: true });
    for (const r of rendered)
      writeFileSync(join(dir, "show", "frames", `${r.light.key}.bin`), r.bytes);
    const manifest = buildManifest({
      title: row.title,
      artist: row.artist,
      profile,
      sourceFile: basename(row.source_path),
      lights: rendered.map((r) => r.light),
      frameCount,
      latencyMs: rig.latency_ms ?? DEFAULT_LATENCY_MS,
      prismVersion: version,
    });
    staged.push({
      song_id: row.id,
      title: `${row.artist} - ${row.title}`,
      manifest,
    });
    console.log(
      `${row.artist} - ${row.title} · ${result.programs.length} programs · ${rendered.length} lights · ${result.report.notes[0] ?? ""}`,
    );
  }
  writeFileSync(opts.staged, JSON.stringify(staged, null, 2));
  console.log(
    `staged ${staged.length} shows in ${opts.staged}; backups in ${opts.backupDir}`,
  );
}
