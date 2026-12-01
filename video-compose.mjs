import { execFile } from 'node:child_process';
import { open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { HttpError, identify, limits } from './storage.mjs';

const execute = promisify(execFile);
const frameRate = 24;
const sampleRate = 48000;
const sizes = { '16:9': [1280, 720], '9:16': [720, 1280], '1:1': [720, 720], '4:3': [960, 720], '3:4': [720, 960] };
const inputFlags = ['-protocol_whitelist', 'file,pipe', '-max_pixels', '40000000', '-threads', '1'];

async function inspectMp4(path) {
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    if (size > limits.video) throw new HttpError(413, '合成视频超过 100 MiB。');
    async function read(position, length) {
      const data = Buffer.alloc(length);
      if ((await file.read(data, 0, length, position)).bytesRead !== length) throw new Error('Incomplete MP4 box');
      return data;
    }
    async function boxes(start, end) {
      const result = [];
      for (let position = start; position + 8 <= end;) {
        const header = await read(position, 8);
        const shortSize = header.readUInt32BE();
        const extended = shortSize === 1;
        const length = extended ? Number((await read(position + 8, 8)).readBigUInt64BE()) : shortSize || end - position;
        const data = position + (extended ? 16 : 8), limit = position + length;
        if (!Number.isSafeInteger(limit) || limit < data || limit > end) throw new Error('Invalid MP4 box');
        result.push({ name: header.toString('ascii', 4), data, limit });
        position = limit;
      }
      return result;
    }
    const movie = (await boxes(0, size)).find(box => box.name === 'moov');
    if (!movie) throw new Error('Missing MP4 movie header');
    const contents = await boxes(movie.data, movie.limit);
    const header = contents.find(box => box.name === 'mvhd');
    const movieData = await read(header.data, 32);
    const long = movieData[0] === 1;
    const scale = movieData.readUInt32BE(long ? 20 : 12);
    const duration = (long ? Number(movieData.readBigUInt64BE(24)) : movieData.readUInt32BE(16)) / scale;
    const tracks = [];
    for (const track of contents.filter(box => box.name === 'trak')) {
      const trackHeader = (await boxes(track.data, track.limit)).find(box => box.name === 'tkhd');
      const trackData = await read(trackHeader.data, 36);
      tracks.push((trackData[0] === 1 ? Number(trackData.readBigUInt64BE(28)) : trackData.readUInt32BE(20)) / scale);
    }
    return { size, duration, tracks };
  } finally { await file.close(); }
}

export function createVideoComposer(ffmpeg = process.env.LUMA_FFMPEG || resolve(import.meta.dirname, 'tools/media/ffmpeg.exe'), signal) {
  const run = (args, timeout = 90_000) => execute(ffmpeg, ['-hide_banner', '-nostdin', ...args], {
    timeout, signal, windowsHide: true, maxBuffer: 1024 ** 2
  });
  let codecs;
  const available = () => codecs ??= run(['-encoders'], 5000).then(({ stdout }) =>
    /\blibx264\b/.test(stdout) && /\baac\b/.test(stdout), () => false);

  async function inspectClip(path, index) {
    try {
      const file = await open(path, 'r');
      const header = Buffer.alloc(256);
      let format;
      try {
        const { bytesRead } = await file.read(header, 0, header.length, 0);
        format = identify(header.subarray(0, bytesRead));
      } finally { await file.close(); }
      if (format?.type !== 'video') throw new HttpError(422, '第 ' + index + ' 段不是有效的 MP4 或 WebM。');
      const demuxer = format.ext === 'mp4' ? 'mov' : 'matroska';
      const { stdout, stderr } = await run(['-loglevel', 'info', '-nostats', '-progress', 'pipe:1',
        ...inputFlags, '-f', demuxer, '-i', path, '-map', '0:v:0', '-an', '-vf', 'fps=24,trim=end_frame=240',
        '-frames:v', '240', '-f', 'null', '-']);
      const frameCount = Number([...stdout.matchAll(/^frame=(\d+)/gm)].at(-1)?.[1]);
      if (!(frameCount >= frameRate * 9)) throw new HttpError(422, '第 ' + index + ' 段有效画面不足 9 秒。');
      return { frameCount, demuxer, hasAudio: /^\s*Stream #0:\d+.* Audio:/m.test(stderr) };
    } catch (error) {
      if (signal?.aborted || error instanceof HttpError) throw error;
      throw new HttpError(422, '第 ' + index + ' 段视频无法解码。');
    }
  }

  return { available, async compose(paths, output, ratio, duration) {
    try {
      const [width, height] = sizes[ratio];
      const inputs = [], filters = [], labels = [];
      let totalFrames = 0;
      for (const [index, path] of paths.entries()) {
        const { frameCount, demuxer, hasAudio } = await inspectClip(path, index + 1);
        totalFrames += frameCount;
        inputs.push(...inputFlags, '-f', demuxer, '-i', path);
        filters.push('[' + index + ':v:0]fps=24,trim=end_frame=' + frameCount + ',setpts=PTS-STARTPTS,' +
          'scale=' + width + ':' + height + ':force_original_aspect_ratio=decrease:force_divisible_by=2,' +
          'pad=' + width + ':' + height + ':(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p[v' + index + ']');
        const audio = hasAudio ? '[' + index + ':a:0]aresample=48000,aformat=channel_layouts=stereo,apad' :
          'anullsrc=r=48000:cl=stereo';
        filters.push(audio + ',atrim=end_sample=' + (frameCount * sampleRate / frameRate) + ',asetpts=N/SR/TB[a' + index + ']');
        labels.push('[v' + index + '][a' + index + ']');
      }
      if (totalFrames / frameRate < duration - 1) throw new HttpError(422, '合计有效画面不足目标时长。');
      filters.push(labels.join('') + 'concat=n=' + paths.length + ':v=1:a=1[v][a]');
      await run(['-loglevel', 'error', '-xerror', '-y', ...inputs, '-filter_complex_threads', '2',
        '-filter_complex', filters.join(';'), '-map', '[v]', '-map', '[a]', '-t', String(duration),
        '-c:v', 'libx264', '-preset', 'veryfast', '-threads', '2', '-crf', '21', '-maxrate', '8M', '-bufsize', '8M',
        '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', output], 8 * 60_000);
      const media = await inspectMp4(output);
      if (media.tracks.length !== 2 ||
          ![media.duration, ...media.tracks].every(seconds => seconds >= duration - 1 && seconds <= duration)) {
        throw new HttpError(422, '合成后的音视频时长超出所选范围。');
      }
      return media;
    } catch (error) {
      if (signal?.aborted || error instanceof HttpError) throw error;
      throw new HttpError(422, '无法用 FFmpeg 合成 Muse 视频。');
    }
  } };
}
