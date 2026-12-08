// AI 图鉴 / 幽灵回放的简易 Canvas 2D 画面：只读公开快照（与 PixiJS 主画面相互独立，不占第二个 WebGL 上下文）。
import type { Snapshot } from '../types';

const COLORS = {
  field: '#0b1726', grid: '#13263b', border: '#2f4760',
  boss: '#ffc580', bossRing: '#ffe6c4', student: '#7fc4ff', studentDown: '#38506a',
  bossBullet: '#ffb35c', studentBullet: '#8ff0ff', warning: '#ff7a7a', spawn: '#c3e1ff',
};

export class FieldRenderer {
  private readonly ctx: CanvasRenderingContext2D;

  constructor(readonly canvas: HTMLCanvasElement) {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('浏览器不支持 Canvas 2D');
    this.ctx = ctx;
  }

  /** 按容器宽度与场地比例设定画布像素尺寸。 */
  fit(fieldW: number, fieldH: number): void {
    const cssWidth = Math.max(160, this.canvas.clientWidth || this.canvas.parentElement?.clientWidth || 640);
    const cssHeight = cssWidth * fieldH / Math.max(1, fieldW);
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(cssWidth * ratio), h = Math.round(cssHeight * ratio);
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
    this.canvas.style.height = `${cssHeight}px`;
  }

  draw(snapshot: Snapshot): void {
    this.fit(snapshot.fieldW, snapshot.fieldH);
    const { ctx, canvas } = this;
    const scale = canvas.width / snapshot.fieldW;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = COLORS.field;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.strokeStyle = COLORS.grid;
    ctx.lineWidth = 1 / scale;
    ctx.beginPath();
    for (let x = 80; x < snapshot.fieldW; x += 80) { ctx.moveTo(x, 0); ctx.lineTo(x, snapshot.fieldH); }
    for (let y = 80; y < snapshot.fieldH; y += 80) { ctx.moveTo(0, y); ctx.lineTo(snapshot.fieldW, y); }
    ctx.stroke();
    ctx.strokeStyle = COLORS.border;
    ctx.lineWidth = 2 / scale;
    ctx.strokeRect(0, 0, snapshot.fieldW, snapshot.fieldH);

    // 预警射线：从起点沿速度方向画 0.6 秒的轨迹。
    ctx.strokeStyle = COLORS.warning;
    ctx.globalAlpha = 0.35;
    ctx.lineWidth = 2 / scale;
    ctx.beginPath();
    for (const ray of snapshot.warnings) { ctx.moveTo(ray.x, ray.y); ctx.lineTo(ray.x + ray.vx * 0.6, ray.y + ray.vy * 0.6); }
    ctx.stroke();
    ctx.globalAlpha = 1;

    ctx.setLineDash([6 / scale, 5 / scale]);
    ctx.strokeStyle = COLORS.spawn;
    for (const point of snapshot.spawnPreview) { ctx.beginPath(); ctx.arc(point.x, point.y, 16, 0, Math.PI * 2); ctx.stroke(); }
    ctx.setLineDash([]);

    for (const bullet of snapshot.bullets) {
      ctx.fillStyle = bullet.faction === 2 ? COLORS.studentBullet : COLORS.bossBullet;
      ctx.beginPath(); ctx.arc(bullet.x, bullet.y, Math.max(2, bullet.radius), 0, Math.PI * 2); ctx.fill();
    }

    snapshot.actors.forEach((actor, index) => {
      if (index > 0 && !actor.alive) return;
      const boss = index === 0;
      ctx.globalAlpha = actor.invuln > 0 ? 0.55 : 1;
      ctx.fillStyle = boss ? COLORS.boss : actor.alive ? COLORS.student : COLORS.studentDown;
      ctx.beginPath(); ctx.arc(actor.x, actor.y, actor.radius, 0, Math.PI * 2); ctx.fill();
      ctx.globalAlpha = 1;
      // 血量弧
      if (actor.hpMax > 0) {
        ctx.strokeStyle = boss ? COLORS.bossRing : '#dff3ff';
        ctx.lineWidth = 3 / scale;
        ctx.beginPath();
        ctx.arc(actor.x, actor.y, actor.radius + 5, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.max(0, actor.hp) / actor.hpMax);
        ctx.stroke();
      }
    });
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }
}
