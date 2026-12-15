import { warningLabel, type WarningCount } from './reachability';
import type { SceneFrame } from './Stage';
import { partition, type District, type Tile } from './fileMap';

const colors = [ // shadow, surface, highlight
  ['#452912', '#dc8c47', '#ffe5a9'],
  ['#0c393e', '#27acaa', '#a5fff3'],
  ['#1c365c', '#639fe4', '#c5eaff'],
  ['#382c56', '#ae86d8', '#efceff'],
  ['#1e3443', '#55748b', '#c1d7e2'],
];

function family(name: string) {
  const ext = name.split('.').pop();
  switch (ext) {
    case 'rs': return 0;
    case 'js': case 'jsx': case 'cjs': case 'mjs': return 1;
    case 'ts': case 'tsx': case 'cts': case 'mts': return 2;
    case 'css': case 'scss': case 'less': return 3;
    default: return 4;
  }
}

// A metal pad for each measured file. Deep dependency chains catch more light.
// Keep the die in a backing bitmap so a hover never walks the whole index.
function etch(ctx: CanvasRenderingContext2D, {item, x, y, w, h}: Tile, level: number) {
  const unit = Math.min(w, h);
  if (!item.file) {
    const gap = Math.min(unit * .058, level === 0 ? 5 : level === 1 ? 2.6 : 1);
    if (gap > .65) {
      ctx.fillStyle = level ? '#264453' : '#718692';
      ctx.fillRect(x + gap * .4, y + gap * .4, w - gap * .8, h - gap * .8);
      ctx.fillStyle = '#04101b';
      ctx.fillRect(x + gap * .4 + .75, y + gap * .4 + .8, w - gap * .8 - 1, h - gap * .8 - 1);
    }
    for (const tile of partition(item, x+gap, y+gap, w-2*gap, h-2*gap)) etch(ctx, tile, level + 1);
    return;
  }
  const ramp = colors[family(item.name)]!;
  const gap = Math.min(unit * .13, level === 0 ? 5 : 1.7);
  x += gap; y += gap; w -= 2 * gap; h -= 2 * gap;
  const depth = item.file.depth;
  ctx.fillStyle = ramp[0]!;
  ctx.fillRect(x, y, w, h);
  ctx.fillStyle = ramp[1]!;
  ctx.globalAlpha = Math.min(.88, .34 + Math.log2(depth+1)*.18);
  ctx.fillRect(x, y, w, h * .82);
  ctx.globalAlpha = 1;
  ctx.fillStyle = depth > 0 ? '#ffebb4' : ramp[2]!;
  ctx.fillRect(x, y, w * .84, Math.min(1.1 + depth * .32, h * .34));
  if (unit > 7) {
    ctx.fillStyle = ramp[0]!;
    ctx.fillRect(x + w*.14, y + h*.16, w*.72, h*.52);
    ctx.fillStyle = ramp[1]!;
    const count = Math.min(22, Math.floor(w / 4));
    for (let i=0; i<count; i++) ctx.fillRect(x+w*(.16+i*.68/count), y+h*.2, w*.33/count, h*.44);
    if (unit > 32) {
      ctx.fillStyle = ramp[2]!;
      ctx.fillRect(x+w*.14, y+h*.76, w*.72, 1);
    }
  }
}

export function silicon(item: District, warnings?: ReadonlyMap<District, WarningCount>) {
  let atlas: HTMLCanvasElement | null = null;
  let regions: Tile[] = [];
  let lastWidth = 0;
  let lastHeight = 0;
  return (frame: SceneFrame) => {
    const {ctx, width, height, hover} = frame;
    const padding = width > 680 ? 22 : 8;
    const ratio = ctx.canvas.width / width;
    if (!atlas || lastWidth !== width || lastHeight !== height || atlas.width !== ctx.canvas.width) {
      atlas = document.createElement('canvas');
      atlas.width = ctx.canvas.width;
      atlas.height = ctx.canvas.height;
      const bg = atlas.getContext('2d');
      if (!bg) return;
      lastWidth = width;
      lastHeight = height;
      bg.scale(ratio, ratio);
      bg.fillStyle = '#030a10';
      bg.fillRect(0, 0, width, height);
      for (let i=0; i<width; i+=6) {
        bg.fillStyle = i%48 ? '#4a5551' : '#d1ac68';
        bg.fillRect(i, 0, 2, padding*.56);
        bg.fillRect(i, height-padding*.56, 2, padding*.56);
      }
      const floor = item.count * .32 / item.children.length;
      regions = partition(item, padding, padding, width-2*padding, height-2*padding, floor);
      for (const tile of regions) etch(bg, tile, 0);
      const sheen = bg.createLinearGradient(0,0,width,height);
      sheen.addColorStop(0,'#00111b66');
      sheen.addColorStop(.31,'#b7ecff11');
      sheen.addColorStop(.68,'#00152559');
      sheen.addColorStop(1,'#08081022');
      bg.fillStyle = sheen;
      bg.fillRect(0,0,width,height);
    }
    const zoom = frame.ease('level', item.path.length, 310);
    const scale = 1 - .085 * Math.tanh(item.path.length - zoom);
    ctx.save();
    ctx.translate(width/2,height/2);
    ctx.scale(scale,scale);
    ctx.drawImage(atlas,-width/2,-height/2,width,height);
    ctx.restore();
    let caption = '';
    for (const [i,{x,y,w,h,item: row}] of regions.entries()) {
      const id = String(i);
      const warning = warnings?.get(row);
      const info = warning ? warningLabel(warning) : row.file ? 'depth ' + row.file.depth : row.count.toLocaleString()+' files';
      const signal = warning?.files ? '#ff826c' : '#ffcc63';
      if (warnings && !warning) {
        ctx.fillStyle = '#020912af';
        ctx.fillRect(x, y, w, h);
      }
      if (warning) {
        ctx.save();
        ctx.strokeStyle = signal; ctx.lineWidth = 2;
        ctx.shadowColor = signal; ctx.shadowBlur = 9;
        ctx.strokeRect(x+2,y+2,Math.max(0,w-4),Math.max(0,h-4));
        const r = Math.min(w/4,h/4,11);
        ctx.translate(x+w-r-5, y+r+5);
        ctx.beginPath();
        if (warning.files) {
          ctx.moveTo(0,-r); ctx.lineTo(r,r); ctx.lineTo(-r,r); ctx.closePath();
        } else ctx.arc(0,0,r,0,Math.PI*2);
        ctx.fillStyle = signal; ctx.fill(); ctx.shadowBlur = 0;
        ctx.fillStyle = '#180f06'; ctx.font = 'bold 13px system-ui'; ctx.textAlign = 'center';
        if (r > 7) ctx.fillText('!',0,warning.files ? 7 : 5);
        ctx.restore();
      }
      frame.hit(id, row.name+' · '+info,x,y,w,h);
      if (hover === id) {
        caption = row.name+'  ·  '+info;
        ctx.strokeStyle = '#b0fff2';
        ctx.lineWidth = 2;
        ctx.strokeRect(x+1,y+1,w-2,h-2);
        ctx.fillStyle = '#5cffe71c';
        ctx.fillRect(x,y,w,h);
      }
      if (w < 63 || h < 32) continue;
      const large = w > 174 && h > 95;
      ctx.font = (large ? '600 17px ' : '550 12px ') + 'system-ui';
      let name = row.name;
      if (ctx.measureText(name).width > w-25) {
        name = name.slice(0,Math.max(2,Math.floor((w-37)/(large?10:8)))) + '…';
      }
      const tw = Math.min(w-8,Math.max(ctx.measureText(name).width, large ? warning ? 192 : 85 : 0)+18);
      const th = large?54:23;
      const tx = x+(w-tw)/2, ty = y+(h-th)/2;
      ctx.fillStyle='#03121df5';
      ctx.strokeStyle=hover === id ? '#a6ffec' : warning ? signal : '#83b4c497';
      ctx.lineWidth=1;
      ctx.beginPath();ctx.roundRect(tx,ty,tw,th,4);ctx.fill();ctx.stroke();
      ctx.textAlign='center';
      ctx.fillStyle='#f0fffd';
      ctx.fillText(name,x+w/2,ty+(large?22:16),tw-8);
      if(large){
        ctx.font='500 13px system-ui';
        ctx.fillStyle=warning ? signal : '#a2dacf';
        ctx.fillText(info,x+w/2,ty+41,tw-6);
      }
    }
    if(caption){
      ctx.font='550 14px system-ui';
      const w=Math.min(width-8,ctx.measureText(caption).width+26);
      ctx.fillStyle='#061723fa';ctx.fillRect((width-w)/2,height-31,w,31);
      ctx.textAlign='center';ctx.fillStyle='#b8fff6';
      ctx.fillText(caption,width/2,height-11,w-10);
    }
  };
}
