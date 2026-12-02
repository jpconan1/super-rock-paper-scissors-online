import { readFile, mkdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const frames = JSON.parse(await readFile(path.join(root, 'src/renderer/wipeExportFrames.json'), 'utf8'));
const soundCatalog = await readFile(path.join(root, 'src/audio/soundCatalog.ts'), 'utf8');
const outDir = path.join(root, 'exports/wipes');
await mkdir(outDir, { recursive: true });

const boilMs = 60_000 / 92 / 4;
const spike = frames.starburstSteps.map((names) => ({
  names: names.map((name) => `/wipes/starburst-wipe/${name}-sheet.webp`),
  ms: frames.starburstStepMs,
}));
const curtain = [
  ...frames.landscapeCurtainAssets.slice(0, -1).map((name) => ({ names: [name], ms: frames.curtainFrameMs })),
  { names: [frames.landscapeCurtainAssets.at(-1)], ms: frames.curtainClosedHoldMs },
  ...frames.landscapeCurtainAssets.slice(1).reverse().map((name) => ({ names: [name], ms: frames.curtainFrameMs })),
];

for (const [name, steps] of [['spike', spike], ['curtain', curtain]]) {
  for (const fps of [60, 30]) {
    const target = path.join(outDir, `${name}-landscape-720p-${fps}fps.mov`);
    if (name === 'spike' && fps === 30) {
      // One-frame composite steps can vanish when FFmpeg concatenates at 30 fps.
      // Downsample the complete 60 fps timeline to retain every transition.
      const source = path.join(outDir, `${name}-landscape-720p-60fps.mov`);
      runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-i', source, '-vf', 'fps=30,format=yuva444p10le', '-an', '-c:v', 'prores_ks', '-profile:v', '4', '-pix_fmt', 'yuva444p10le', '-alpha_bits', '16', target]);
    } else render(steps, fps, target);
    console.log(target);
    const withAudio = path.join(outDir, `${name}-landscape-720p-${fps}fps-with-audio.mov`);
    addAudio(name, fps, target, withAudio);
    console.log(withAudio);
  }
}

function soundFile(id) {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = soundCatalog.match(new RegExp(`['"]?${escaped}['"]?\\s*:\\s*['"](/audio/[^'"]+)['"]`));
  if (!match) throw new Error(`Sound ${id} missing from sound catalog`);
  return path.join(root, 'assets', match[1].slice(1));
}

function addAudio(name, fps, silentClip, target) {
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', silentClip];
  const firstFrameMs = Math.round(1000 / fps);
  let audioFilter;
  if (name === 'spike') {
    args.push('-i', soundFile('starburst'));
    audioFilter = `[1:a]aresample=48000,adelay=${firstFrameMs}:all=1[a]`;
  } else {
    args.push('-i', soundFile('curtain-close'), '-i', soundFile('curtain-open'));
    const openFrame = 1 + Math.round((4 * frames.curtainFrameMs + frames.curtainClosedHoldMs) * fps / 1000);
    const openMs = Math.round(openFrame * 1000 / fps);
    audioFilter = `[1:a]aresample=48000,adelay=${firstFrameMs}:all=1[close];[2:a]aresample=48000,adelay=${openMs}:all=1[open];[close][open]amix=inputs=2:duration=longest:dropout_transition=0[a]`;
  }
  args.push('-filter_complex', `[0:v]tpad=stop_mode=clone:stop_duration=4[v];${audioFilter}`,
    '-map', '[v]', '-map', '[a]', '-shortest', '-map_metadata', '-1', '-map_chapters', '-1', '-write_tmcd', '0',
    '-c:v', 'prores_ks', '-profile:v', '4', '-pix_fmt', 'yuva444p10le', '-alpha_bits', '16', '-c:a', 'pcm_s16le', '-ar', '48000', target);
  runFfmpeg(args);
}

function render(steps, fps, target) {
  const sources = [...new Set(steps.flatMap((step) => step.names))];
  const uses = new Map(sources.map((source) => [source, []]));
  for (let step = 0; step < steps.length; step++) {
    for (let layer = 0; layer < steps[step].names.length; layer++) {
      uses.get(steps[step].names[layer]).push({ step, layer });
    }
  }
  const args = ['-hide_banner', '-loglevel', 'error', '-y'];
  for (const source of sources) {
    args.push('-loop', '1', '-framerate', String(fps), '-i', path.join(root, 'assets', source.slice(1)));
  }
  const graph = [];
  for (const [index, source] of sources.entries()) {
    const labels = uses.get(source).map(({ step, layer }) => `s${step}l${layer}`);
    graph.push(`[${index}:v]split=${labels.length}${labels.map((label) => `[${label}]`).join('')}`);
  }

  // Cumulative rounding keeps step boundaries aligned to the closest output frame.
  let elapsedMs = 0;
  let previousFrame = 0;
  const segments = steps.map((step) => {
    elapsedMs += step.ms;
    const endFrame = Math.round(elapsedMs * fps / 1000);
    const count = Math.max(1, endFrame - previousFrame);
    previousFrame += count;
    return count;
  });
  const concatLabels = [];
  const transparentFrame = (label) => `color=c=black@0:s=1280x720:r=${fps}:d=${1 / fps},format=rgba[${label}]`;
  graph.push(transparentFrame('start'));
  concatLabels.push('[start]');

  for (let step = 0; step < steps.length; step++) {
    const count = segments[step];
    const covered = (steps === spike && step === 5) || (steps === curtain && step === 4);
    graph.push(`color=c=${covered ? 'white@1' : 'black@0'}:s=1280x720:r=${fps}:d=${count / fps},format=rgba[b${step}]`);
    let previous = `b${step}`;
    for (let layer = 0; layer < steps[step].names.length; layer++) {
      const sourceLabel = `s${step}l${layer}`;
      const spriteLabel = `p${step}l${layer}`;
      // Source changes reset the boiling frame in the game. Use local step time.
      graph.push(`[${sourceLabel}]setpts=N/(${fps}*TB),trim=start_frame=0:end_frame=${count},setpts=PTS-STARTPTS,crop=iw:ih/3:0:floor(mod(t/${boilMs / 1000}\\,3))*oh,scale=1280:720,format=rgba[${spriteLabel}]`);
      const result = `o${step}l${layer}`;
      graph.push(`[${previous}][${spriteLabel}]overlay=0:0:shortest=0:eof_action=pass:format=auto[${result}]`);
      previous = result;
    }
    graph.push(`[${previous}]trim=start_frame=0:end_frame=${count},setpts=PTS-STARTPTS[t${step}]`);
    concatLabels.push(`[t${step}]`);
  }
  graph.push(transparentFrame('end'));
  concatLabels.push('[end]');
  graph.push(`${concatLabels.join('')}concat=n=${concatLabels.length}:v=1:a=0,format=yuva444p10le[v]`);

  args.push('-filter_complex', graph.join(';'), '-map', '[v]', '-an', '-c:v', 'prores_ks', '-profile:v', '4', '-pix_fmt', 'yuva444p10le', '-alpha_bits', '16', target);
  runFfmpeg(args);
}

function runFfmpeg(args) {
  const result = spawnSync('ffmpeg', args, { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`ffmpeg failed (${result.status})`);
}
