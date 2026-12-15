"""Rebuild the two WebPs from locked CC0 image inputs with no scene render."""
import json, subprocess
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile

import numpy as np
from PIL import Image
from scipy.ndimage import gaussian_filter as blur

root = Path(__file__).resolve().parent
raw, out = root / 'raw', root / 'tiles'
raw.mkdir(exist_ok=True)
out.mkdir(exist_ok=True)
report = {'inputs': {}, 'outputs': {}}
for name, src in json.loads((root/'sources.json').read_text()).items():
    f = raw / name
    if not f.exists():
        subprocess.run(['curl','-fsSL','--retry','2','--max-filesize','19000000',src['url'],'-o',f],check=True)
    assert sha256(f.read_bytes()).hexdigest() == src['sha256'], name
    if name.endswith('.zip'):
        with ZipFile(f) as z:
            assert z.testzip() is None

def read(name, channel):
    with ZipFile(raw / (name + '_2K-JPG.zip')) as z:
        member = name + '_2K-JPG_' + channel + '.jpg'
        data = z.read(member)
        im = Image.open(BytesIO(data)).convert('L')
        report['inputs'][member] = dict(size=im.size, sha256=sha256(data).hexdigest())
        return im

def pixels(im, size):
    return np.asarray(im.resize(size,Image.Resampling.LANCZOS),dtype=float)

def centered(a):
    return (a - a.mean()) / a.std()

def periodic(a, w, h):
    # Overlap the tail with the head on each axis. Constant-power weights
    # preserve fine contrast through the join. Move joins into the interior.
    for n in (h,w):
        k = len(a) - n
        t = (np.arange(k) + .5) / k
        angle = (.5 - .5 * np.cos(np.pi*t[:,None])) * np.pi/2
        join = a[n:] * np.cos(angle) + a[:k] * np.sin(angle)
        a = np.roll(np.concatenate((join,a[k:n])),n//2-k//2,axis=0).T
    return a

def save(name, a, alpha=False):
    a = np.clip(a.round(),0,255).astype('uint8')
    if alpha:
        im = Image.new('RGBA', a.shape[::-1],(207,232,242,255))
        im.putalpha(Image.fromarray(a))
    else:
        im = Image.fromarray(a)
    f = out / (name+'.webp')
    im.save(f,lossless=True,method=6,exact=True)
    check = Image.open(f)
    assert np.array_equal(np.asarray(check),np.asarray(im))
    plane = np.asarray(check.getchannel('A') if alpha else check.convert('L'),dtype=float)
    edges = {}
    for label,v in [('vertical',plane),('horizontal',plane.T)]:
        diffs = np.sqrt(np.mean((np.roll(v,1,axis=1)-v)**2,axis=0))
        edges[label] = round(float(diffs[0] / np.median(diffs)),3)
    report['outputs'][f.name] = dict(size=check.size,bytes=f.stat().st_size,
        sha256=sha256(f.read_bytes()).hexdigest(),seam_rms_over_median=edges,
        levels=np.percentile(plane,[0,1,50,99,100]).round(2).tolist())

# Suppress broad oxidation and keep granular pits in the enamel.
color, height, rough = [pixels(read('Metal063',c),(640,640)) for c in ('Color','Displacement','Roughness')]
metal = .5*centered(color) + .3*centered(height) - .2*centered(rough)
grain = periodic(centered(metal-blur(metal,7)),512,512)
grain = 2.15*np.tanh(grain/2.15)
save('gunmetal', [18,26,34] + (2.2*grain.round(2))[:,:,None])

# Extract narrow light-catching abrasions away from the plate's welded seams.
plate = Image.open(raw/'blue_metal_plate_diff_4k.jpg').convert('L')
assert plate.size==(4096,4096)
scuffs = pixels(plate.crop((1376,1264,2912,2800)),(768,768))
ridges = periodic(scuffs-blur(scuffs,1.6),512,512)
# Reduce localized paint chips while keeping the fine linear tracks.
ridges /= np.maximum(1,blur(np.abs(ridges),4,mode="wrap")/.64)
wear = np.maximum(np.abs(ridges)-.94,0)
save('glass-wear', 17*(1-np.exp(-wear/4)),alpha=True)

(root/'checks.json').write_text(json.dumps(report,indent=2)+'\n')
print(json.dumps(report['outputs'],indent=2))
