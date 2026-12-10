// v6-musical: lights move only as hard as the music does.
//
// The song's own loudness motion (how often the mix envelope, through the
// swell transform, moves by more than 0.25 in 100 ms) sets two things:
// - A style: on smooth songs flashes get a soft attack and a long decay and
//   swells a long smoothing window; on punchy songs both stay crisp. Below a
//   motion threshold there are no flash roles at all.
// - A jitter budget: no light may make more hard jumps per minute (a rise
//   of more than JUMP within 100 ms, counted once per flash) than the mix
//   motion number.
// After building, every light is evaluated over the whole song. A light over
// its budget is softened (flash to swell, then longer smoothing) before its
// pick is rejected; a light that rarely changes or sits near dark is
// rejected as in v5. Lights beyond the distinct picks play a slower "bed"
// version of a swell pick in another color. Frozen once compared.

import type { Derivation, Macro, Program } from "$lib/mapping/schema";
import { MappingDocSchema } from "$lib/mapping/schema";
import { uniqueId } from "$lib/mapping/automap";
import { enumerateCandidates } from "$lib/showgen/candidates";
import { evaluateForLights, sampleLights } from "$lib/showgen/lightstate";
import { percentile, windowPresence } from "$lib/showgen/measures";
import { hueSaturation, resolvePalette } from "$lib/showgen/palettes";
import {
  measureCandidates,
  score,
  selectMMR,
  songContext,
  type Measured,
  type SongContext,
} from "$lib/showgen/select";
import { onsetDerivation, sectionColor } from "$lib/showgen/styles";
import type {
  FixtureKind,
  LightSpec,
  ShowAlgorithm,
  ShowInput,
  ShowResult,
} from "$lib/showgen/types";

import { programId, reportCandidates } from "./v2-ranked";
import {
  applyVisibility,
  placeRoles,
  roleOf,
  sectionLevels,
  type Role,
} from "./v3-roles";
import { MIN_ACTIVE, MIN_LEVEL } from "./v4-verified";
import { FLASH_LEVEL_FLOOR, v5Rejection } from "./v5-calibrated";

// Mix features left out: spectral flux flickers on every transient and
// novelty barely moves, so neither drives a light well.
const EXCLUDED = new Set(["mix.spectral_flux", "mix.novelty"]);
const ACCENT_KINDS: FixtureKind[] = ["strobe", "moving_head", "par"];

const CHECK_HZ = 20;
// A hard jump: the light's level moving by more than JUMP within 100 ms.
export const JUMP = 0.4;
const MAX_ROUNDS = 6;
const MAX_SOFTNESS = 2;

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

// Mix motion: moves of more than 0.25 within 100 ms per minute, of the mix
// loudness through the swell transform (p5..p98, gamma 1.6, 150 ms). About
// 15 on a still ballad, 300 on a driving dance track.
export function mixMotion(ctx: SongContext): number {
  const x = ctx.mixRms;
  if (!x || x.length === 0) return 0;
  const lo = percentile(x, 5);
  const hi = percentile(x, 98);
  if (hi <= lo) return 0;
  const win = Math.max(1, Math.round(0.15 * ctx.hz));
  const step = Math.max(1, Math.round(ctx.hz / CHECK_HZ));
  const y: number[] = [];
  let acc = 0;
  const v = new Float64Array(x.length);
  for (let i = 0; i < x.length; i++) {
    v[i] = Math.pow(clamp01((x[i] - lo) / (hi - lo)), 1.6);
    acc += v[i];
    if (i >= win) acc -= v[i - win];
    if (i % step === 0) y.push(acc / Math.min(i + 1, win));
  }
  let n = 0;
  for (let i = 2; i < y.length; i++) if (Math.abs(y[i] - y[i - 2]) > 0.25) n++;
  const minutes = y.length / CHECK_HZ / 60;
  return minutes > 0 ? n / minutes : 0;
}

// The song's style: 0 = smooth, 1 = punchy, from mix motion.
export interface Style {
  punch: number;
  flashAllowed: boolean;
  // Hard jumps (flashes) per minute a light may make.
  budget: number;
}

export function songStyle(motion: number): Style {
  const punch = clamp01((motion - 30) / 220);
  return {
    punch,
    flashAllowed: motion >= 60,
    budget: Math.max(10, motion),
  };
}

// Swell brightness: p5..p98, gamma and smoothing from punch and softness.
function swell(
  path: string,
  data: ArrayLike<number>,
  punch: number,
  softness: number,
) {
  const lo = percentile(data, 5);
  let hi = percentile(data, 98);
  if (hi <= lo) hi = lo + 1e-3;
  const window = lerp(0.35, 0.12, punch) * (1 + 0.6 * softness);
  return {
    source: path,
    transform: [
      {
        normalize: {
          min: lo,
          max: hi,
          curve: "gamma" as const,
          gamma: lerp(1.25, 1.6, punch),
        },
      },
      { smooth: { window_s: window } },
    ],
  };
}

interface Slot {
  pick: Measured;
  role: Role;
}

interface Built {
  result: ShowResult;
  // Light id -> the pick path it plays.
  pathOf: Map<string, string>;
}

function build(
  input: ShowInput,
  ctx: SongContext,
  style: Style,
  slots: Slot[],
  softness: Map<string, number>,
): Built {
  const { lights, palette } = input;
  const placed = placeRoles(slots, lights, ACCENT_KINDS);
  const pal = resolvePalette(palette);
  const base = pal.colors.filter((_, i) => i !== pal.outlier);
  const accentHex =
    pal.outlier !== undefined ? pal.colors[pal.outlier] : base[0];
  const taken = new Set<string>();
  const programs: Program[] = [];
  const derivations: Derivation[] = [];
  const patch: Record<string, string> = {};
  const pathOf = new Map<string, string>();
  const roleOfProgram = new Map<string, Role>();

  const color = (program: Program, offset: number, role: Role) => {
    if (role === "accent") {
      program.channels.hue = hueSaturation(accentHex).hue;
      program.channels.saturation = 0.3;
    } else if (ctx.sections.length > 0) {
      const c = sectionColor(ctx.sections, base, offset);
      program.channels.hue = c.hue;
      program.channels.saturation = c.saturation;
    } else {
      const c = hueSaturation(base[offset % base.length]);
      program.channels.hue = c.hue;
      program.channels.saturation = c.saturation;
    }
  };

  const make = (
    slot: Slot,
    offset: number,
    extraSoft: number,
    suffix: string,
  ): Program => {
    const c = slot.pick.candidate;
    const soft = (softness.get(c.path) ?? 0) + extraSoft;
    // A softened flash becomes a swell.
    const role: Role = slot.role !== "swell" && soft >= 1 ? "swell" : slot.role;
    const id = programId(slot.pick, taken) + suffix;
    taken.add(id);
    let program: Program;
    if (role === "swell") {
      program = {
        id,
        name: c.label,
        enabled: true,
        channels: { brightness: swell(c.path, c.data, style.punch, soft) },
      };
    } else {
      const dId = uniqueId(`${id}_hits`, new Set(derivations.map((d) => d.id)));
      derivations.push(onsetDerivation(dId, c.path, c.data));
      const beat = Math.max(0.25, ctx.beatPeriodS);
      const decay =
        role === "pulse"
          ? lerp(1.2, 0.55, style.punch) * beat
          : lerp(0.6, 0.25, style.punch);
      program = {
        id,
        name: c.label,
        enabled: true,
        channels: {
          brightness: {
            source: `derived.${dId}`,
            transform: [
              {
                envelope: {
                  attack_s: lerp(0.12, 0.02, style.punch),
                  hold_s: 0.03,
                  decay_s: decay,
                },
              },
            ],
          },
        },
      };
    }
    color(program, offset, role);
    programs.push(program);
    roleOfProgram.set(id, role);
    return program;
  };

  const programOfPick = new Map<string, Program>();
  let offset = 0;
  for (const light of lights) {
    const slot = placed.get(light.id);
    if (!slot) continue;
    let program = programOfPick.get(slot.pick.candidate.path);
    if (!program) {
      program = make(slot, offset++, 0, "");
      programOfPick.set(slot.pick.candidate.path, program);
    }
    patch[light.id] = program.id;
    pathOf.set(light.id, slot.pick.candidate.path);
  }
  // Lights beyond the distinct picks: a slower swell bed of each pick in
  // turn, best first, in the next color.
  const bedSource = slots;
  let k = 0;
  for (const light of lights) {
    if (patch[light.id] || bedSource.length === 0) continue;
    const slot = { ...bedSource[k % bedSource.length], role: "swell" as Role };
    patch[light.id] = make(slot, offset++, 1, "_bed").id;
    pathOf.set(light.id, slot.pick.candidate.path);
    k++;
  }

  const levels = sectionLevels(ctx);
  const macro: Macro = Object.keys(levels).length
    ? {
        scenes_from: "mix.sections",
        scenes: Object.fromEntries(
          Object.entries(levels).map(([label, level]) => [
            label,
            { programs: programs.map((p) => p.id), master_scale: level },
          ]),
        ),
        master: null,
      }
    : { scenes_from: null, scenes: {}, master: null };

  return {
    pathOf,
    result: {
      programs,
      derivations,
      patch,
      macro,
      report: {
        algorithm: "v6-musical",
        candidates: [],
        picks: programs.map((p) => ({
          path:
            [...pathOf.entries()].find(([id]) => patch[id] === p.id)?.[1] ??
            p.id,
          programId: p.id,
          lights: lights.filter((l) => patch[l.id] === p.id).map((l) => l.id),
          role: roleOfProgram.get(p.id),
        })),
        notes: [],
      },
    },
  };
}

export interface LightMotion {
  active: number;
  level: number;
  jumps: number;
}

// Per light over the whole song at CHECK_HZ: share of `activeWindowS`
// windows moving by more than 0.15, mean level, and hard jumps (sharp rises,
// one per flash) per minute.
// Smooth songs use longer windows, so a slow, clearly visible fade counts as
// active.
export function lightMotion(
  input: ShowInput,
  result: ShowResult,
  activeWindowS = 1,
): Map<string, LightMotion> {
  const { profile, lights } = input;
  const doc = MappingDocSchema.parse({
    derivations: result.derivations,
    programs: result.programs,
    macro: result.macro,
    patch: result.patch,
  });
  const outputs = evaluateForLights(profile, doc, lights);
  const duration =
    profile.timeline.frame_count / profile.timeline.frame_rate_hz;
  const n = Math.floor(duration * CHECK_HZ);
  const series = new Map(
    lights.map((l: LightSpec) => [l.id, new Float32Array(n)]),
  );
  for (let i = 0; i < n; i++) {
    const states = sampleLights(profile, doc, outputs, lights, i / CHECK_HZ);
    for (const l of lights) series.get(l.id)![i] = states.get(l.id)?.level ?? 0;
  }
  const out = new Map<string, LightMotion>();
  for (const [id, s] of series) {
    let windows = 0;
    let moving = 0;
    const win = Math.max(1, Math.round(activeWindowS * CHECK_HZ));
    for (let a = 0; a + win <= s.length; a += win) {
      let lo = Infinity;
      let hi = -Infinity;
      for (let i = a; i < a + win; i++) {
        lo = Math.min(lo, s[i]);
        hi = Math.max(hi, s[i]);
      }
      windows++;
      if (hi - lo > 0.15) moving++;
    }
    let sum = 0;
    let jumps = 0;
    let rising = false;
    for (let i = 0; i < s.length; i++) {
      sum += s[i];
      // One flash counts once: a run of frames rising by more than JUMP
      // within 100 ms is a single jump.
      const rise = i >= 2 && s[i] - s[i - 2] > JUMP;
      if (rise && !rising) jumps++;
      rising = rise;
    }
    const minutes = s.length / CHECK_HZ / 60;
    out.set(id, {
      active: windows ? moving / windows : 0,
      level: s.length ? sum / s.length : 0,
      jumps: minutes > 0 ? jumps / minutes : 0,
    });
  }
  return out;
}

export const v6Musical: ShowAlgorithm = {
  id: "v6-musical",
  label: "v6 musical",
  description:
    "v5 picks with motion matched to the song: a jitter budget from the mix's own loudness motion, softer styles on smooth songs, slow beds on extra lights.",
  generate(input: ShowInput): ShowResult {
    const { profile, lights } = input;
    const ctx = songContext(profile);
    const motion = mixMotion(ctx);
    const style = songStyle(motion);
    const measured = measureCandidates(
      enumerateCandidates(profile).filter((c) => !EXCLUDED.has(c.path)),
      ctx,
    );
    for (const m of measured) {
      m.measures.window_presence = windowPresence(m.candidate.data, ctx.hz);
      m.rejected = v5Rejection(m.measures);
      m.score = m.rejected ? 0 : score(m.measures);
    }
    applyVisibility(measured, ctx.hz);

    const roleFor = (m: Measured): Role => {
      const r = roleOf(m);
      return r !== "swell" && !style.flashAllowed ? "swell" : r;
    };
    const neutral: ShowInput = {
      ...input,
      palette: { id: "single", color: "#FFFFFF" },
    };
    const softness = new Map<string, number>();
    const notes: string[] = [
      `mix motion ${motion.toFixed(0)}/min: punch ${style.punch.toFixed(2)}, jitter budget ${style.budget.toFixed(0)} jumps/min, flashes ${style.flashAllowed ? "allowed" : "off"}`,
    ];
    let slots: Slot[] = [];
    let passed = new Map<string, string>();
    let picks: Measured[] = [];
    for (let round = 0; round < MAX_ROUNDS; round++) {
      ({ picks, passed } = selectMMR(measured, lights.length));
      if (picks.length === 0) break;
      slots = picks.map((pick) => ({ pick, role: roleFor(pick) }));
      const { result, pathOf } = build(neutral, ctx, style, slots, softness);
      const motionOf = lightMotion(neutral, result, lerp(3, 1, style.punch));
      let changed = false;
      const dull = new Set<string>();
      for (const light of lights) {
        const m = motionOf.get(light.id);
        const path = pathOf.get(light.id);
        if (!m || !path) continue;
        const pick = result.report.picks.find(
          (p) => p.programId === result.patch[light.id],
        );
        const flash = pick?.role === "pulse" || pick?.role === "accent";
        const floor = flash ? FLASH_LEVEL_FLOOR : MIN_LEVEL;
        if (m.active < MIN_ACTIVE || m.level < floor) {
          dull.add(path);
        } else if (m.jumps > style.budget) {
          const s = softness.get(path) ?? 0;
          if (s < MAX_SOFTNESS) {
            softness.set(path, s + 1);
            notes.push(
              `round ${round + 1}: softened ${path} (${m.jumps.toFixed(0)} jumps/min)`,
            );
            changed = true;
          } else dull.add(path);
        }
      }
      for (const m of measured)
        if (dull.has(m.candidate.path)) {
          m.rejected =
            "its light was too still or too jittery for this song as programmed";
          m.score = 0;
          notes.push(`round ${round + 1}: replaced ${m.candidate.label}`);
          changed = true;
        }
      if (!changed) break;
    }
    const { result } = build(input, ctx, style, slots, softness);
    const roles = new Map(
      slots.map((s) => [s.pick.candidate.path, s.role as string]),
    );
    result.report.candidates = reportCandidates(measured, picks, passed, roles);
    result.report.notes = notes;
    return result;
  },
};
