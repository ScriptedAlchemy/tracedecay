import { Stage, type SceneFrame } from '../../viz/scene/Stage';
import { WORKSPACES } from '../workspaceCatalog';

const turn = Math.PI * 2;
const pitch = turn / WORKSPACES.length;

// North is the seam, leaving a symmetrical pair of nameplates at both poles.
export function stationAngle(index: number) {
  return (index + 0.5) * pitch;
}

/** Draw in millimetres on a 200-unit rose. The nameplates are native links
 * above the glass, so neither camera motion nor missing optics moves a target. */
function paintCompass({ ctx, width, height, light, sprite, ease }: SceneFrame, bearing: number) {
  const size = Math.min(width, height);
  const scale = size / 365;
  const direction = stationAngle(ease('bearing', bearing, 290));
  const metal = ctx.createLinearGradient(-90, -90, 90, 90);
  ['#698a9c', '#e7efed', '#435666', '#142331', '#87a1aa', '#273947'].forEach(
    (color, i) => metal.addColorStop(i / 5, color),
  );
  ctx.translate(width / 2, height / 2);
  ctx.scale(scale, scale);

  function ring(radius: number, stroke: string | CanvasGradient, weight: number, start = 0, end = turn) {
    ctx.beginPath();
    ctx.arc(0, 0, radius, start, end);
    ctx.strokeStyle = stroke;
    ctx.lineWidth = weight;
    ctx.stroke();
  }

  const ink = light ? '#006d70' : '#79ffee';
  // A separate socket for each detent, with no implied traffic between stations.
  for (let index = 0; index < WORKSPACES.length; index++) {
    const angle = stationAngle(index);
    const intensity = ease('detent-' + index, (bearing - index) % WORKSPACES.length === 0 ? 1 : 0);
    const dx = Math.sin(angle);
    const dy = -Math.cos(angle);
    const halfKey = Math.min(63, Math.max(48, width * 0.1));
    const x = Math.sign(dx) * Math.max(halfKey, Math.abs(dx) * (width / 2 - halfKey)) / scale;
    const y = dy * height * 0.42 / scale;
    ctx.beginPath();
    ctx.moveTo(dx * 95, dy * 95);
    ctx.quadraticCurveTo(dx * 122, dy * 122, x, y);
    ctx.lineWidth = 5;
    ctx.strokeStyle = light ? '#5d747e' : '#020912';
    ctx.stroke();
    ctx.lineWidth = 2;
    ctx.strokeStyle = metal;
    ctx.stroke();
    ctx.globalAlpha = intensity;
    ctx.strokeStyle = ink;
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  ctx.shadowColor = '#000b';
  ctx.shadowBlur = 24;
  ctx.shadowOffsetY = 10;
  ctx.beginPath();
  ctx.arc(0, 0, 104, 0, turn);
  ctx.fillStyle = '#081421';
  ctx.fill();
  ctx.shadowBlur = ctx.shadowOffsetY = 0;
  ring(102, metal, 4);
  ring(97, '#4f707e', 0.8);
  ring(78, '#bd915f', 1.7);
  ring(74, '#03080e', 5);
  ring(71, metal, 2);
  for (let i = 0; i < WORKSPACES.length * 10; i++) {
    ctx.save();
    ctx.rotate(i * pitch / 10);
    const major = i % 10 === 5;
    ctx.fillStyle = major ? '#f7cd90' : '#7d9caa';
    ctx.fillRect(-0.5, -94, major ? 2 : 0.75, major ? 12 : i % 5 === 0 ? 8 : 4);
    ctx.restore();
  }
  sprite('gear', 0, 0, 155, -direction / 3);
  ctx.save();
  ctx.rotate(direction);
  ctx.shadowColor = '#00eece';
  ctx.shadowBlur = 9;
  ring(99, '#7affe6', 3, -Math.PI / 2 - 0.18, -Math.PI / 2 + 0.18);
  ctx.shadowBlur = 0;
  ctx.beginPath();
  ctx.moveTo(0, -112);
  ctx.lineTo(-11, -47);
  ctx.lineTo(0, 74);
  ctx.lineTo(11, -47);
  ctx.closePath();
  ctx.fillStyle = '#a36b37';
  ctx.fill();
  ctx.strokeStyle = '#ffe0aa';
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(0, -110);
  ctx.lineTo(0, -40);
  ctx.lineTo(-11, -47);
  ctx.fillStyle = '#96fff1';
  ctx.fill();
  ctx.restore();
  ring(44, '#020912', 11);
  ring(47, metal, 2);
  sprite('lens', 0, 0, 108);
}

export function CompassFace({ bearing }: { bearing: number }) {
  return (
    <div inert className="td-shell-rose">
      {typeof ResizeObserver !== 'undefined' && (
        <Stage label="Workspace compass" draw={(frame) => paintCompass(frame, bearing)} />
      )}
    </div>
  );
}
