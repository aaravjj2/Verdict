"""Render the established dossier choreography to desktop and portrait H.264 clips."""
import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

from playwright.sync_api import sync_playwright

FRAME = """(seconds) => {
  window.__setFilmTime(seconds);
  const hero = document.querySelector('#hero-stage');
  const art = document.querySelector('#hero-canvas');
  const contours = document.querySelector('#hero-contours');
  const stage = hero.getBoundingClientRect();
  const bounds = art.getBoundingClientRect();
  const w = Math.round(bounds.width / 2) * 2;
  const h = Math.round(bounds.height / 2) * 2;
  const offsetX = stage.left - bounds.left;
  const offsetY = stage.top - bounds.top;
  const frame = window.filmCaptureCanvas ??= document.createElement('canvas');
  if (frame.width !== w || frame.height !== h) { frame.width = w; frame.height = h; }
  const g = frame.getContext('2d', { alpha: false });
  g.fillStyle = '#090b10';
  g.fillRect(0, 0, w, h);
  g.save();
  g.translate(offsetX + stage.width * .5, offsetY + stage.height * .48);
  g.scale(stage.width * .68, stage.height * .62);
  const gradient = g.createRadialGradient(0, 0, 0, 0, 0, 1);
  gradient.addColorStop(0, '#141c2c');
  gradient.addColorStop(.58, '#0b0e16');
  gradient.addColorStop(1, '#090b10');
  g.fillStyle = gradient;
  g.fillRect(-2,-2,4,4);
  g.restore();
  if (!window.filmCaptureContour) {
    window.filmCaptureContour = document.createElement('canvas');
    window.filmCaptureContour.width = contours.width;
    window.filmCaptureContour.height = contours.height;
    window.filmCaptureContour.getContext('2d').drawImage(contours,0,0);
  }
  g.globalAlpha = .65;
  g.drawImage(window.filmCaptureContour, offsetX, offsetY, stage.width, stage.height);
  g.globalAlpha = 1;
  g.drawImage(art, 0, 0, w, h);
  return frame.toDataURL('image/jpeg', .94).split(',')[1];
}"""
FPS = 30

def build(args, name, width, height):
    with TemporaryDirectory(prefix='verdict-film-') as temporary, sync_playwright() as playwright:
        frames = Path(temporary)
        chrome = playwright.chromium.launch(executable_path=args.chrome, headless=False,
            args=['--enable-unsafe-swiftshader', '--hide-scrollbars'])
        page = chrome.new_page(viewport={'width':width, 'height':height}, device_scale_factor=1)
        page.goto(args.base.rstrip('/') + '/dossier/?live')
        page.locator('html[data-hero-ready="true"]').wait_for(timeout=35000)
        page.evaluate("window.__setFilmTime(0)")
        page.locator('#hero-canvas[data-environment-ready="true"]').wait_for(timeout=35000)
        for i in range(9 * FPS):
            # Include the completely settled frame without extending the film duration.
            seconds = i / FPS if i < 9 * FPS - 1 else 9
            data = base64.b64decode(page.evaluate(FRAME, seconds))
            (frames / f'frame-{i:03}.jpg').write_bytes(data)
            if i % 48 == 0:
                print(f'{name} {i}/{9 * FPS}', flush=True)
        chrome.close()
        for tag,index in [('start',0),('settled',9*FPS-1)]:
            (args.out / f'{name}-{tag}.jpg').write_bytes((frames / f'frame-{index:03}.jpg').read_bytes())
        encoded = frames / 'encoded.mp4'
        ffmpeg = [args.ffmpeg,'-hide_banner','-loglevel','error','-y']
        subprocess.run([*ffmpeg,'-framerate',str(FPS),
                        '-i',str(frames/'frame-%03d.jpg'),'-an','-c:v','libx264','-preset','fast',
                        '-crf','21','-pix_fmt','yuv420p',str(encoded)],check=True)
        # The first pass writes an average bitrate of 0 and WebKit can stall on that; copying fills it in.
        subprocess.run([*ffmpeg,'-i',str(encoded),'-c','copy','-movflags','+faststart',
                        str(args.out/f'{name}.mp4')],check=True)

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base',default='http://127.0.0.1:8002')
    parser.add_argument('--chrome',default=r'C:\Program Files\Google\Chrome\Application\chrome.exe')
    parser.add_argument('--ffmpeg',required=True)
    parser.add_argument('--out',type=Path,required=True)
    args=parser.parse_args()
    args.out.mkdir(parents=True,exist_ok=True)
    with ThreadPoolExecutor(max_workers=2) as workers:
        runs=[workers.submit(build,args,*profile) for profile in [('desktop',1280,810),('mobile',390,844)]]
        for run in runs: run.result()

if __name__=='__main__':
    main()
