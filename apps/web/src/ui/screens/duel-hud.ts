// 对决对局内的小部件（W3）：对手面板（血量、击倒、波次，≤5 Hz 刷新；人机对决附小地图）、
// 增援预告的醒目提示与场内标记（读扩展状态的预告点与出生 tick）、清波/增援提示。
// 每帧把公开快照交给对决控制器（清波 → 派增援、联网进度 ≤5 Hz、倒下与结算）；本文件只负责显示。
import { element, registerWidget, type WidgetFrame } from './registry';
import { duel } from '../../duel/controller';
import * as bridge from '../../duel/bridge';
import { formatTicks } from '../../duel/rules';
import { placeField } from '../../render/fieldLayout';
import '../../duel/duel.css';

const PANEL_GAP_MS = 200;

function drawMinimap(canvas: HTMLCanvasElement): void {
  const context = canvas.getContext('2d');
  const snapshot = duel.aiSnapshot;
  if (!context) return;
  const { width, height } = canvas;
  context.fillStyle = '#0a1423';
  context.fillRect(0, 0, width, height);
  if (!snapshot) return;
  const sx = width / snapshot.fieldW, sy = height / snapshot.fieldH;
  context.fillStyle = '#ff8a8a';
  for (const bullet of snapshot.bullets) if (bullet.faction === 2) context.fillRect(bullet.x * sx - .5, bullet.y * sy - .5, 1.2, 1.2);
  context.fillStyle = '#9fd0ff';
  for (const bullet of snapshot.bullets) if (bullet.faction === 1) context.fillRect(bullet.x * sx - .5, bullet.y * sy - .5, 1, 1);
  snapshot.actors.forEach((actor, index) => {
    if (!actor.alive) return;
    context.beginPath();
    context.fillStyle = index === 0 ? '#ffc580' : '#6fb7ff';
    context.arc(actor.x * sx, actor.y * sy, index === 0 ? 3.5 : 2.5, 0, Math.PI * 2);
    context.fill();
  });
}

registerWidget({
  slot: 'duel-hud',
  priority: 0,
  mount(host, actions) {
    // 小部件在 AppShell 构造时挂载，早于任何对决：在这里把正式应用接口交给对决适配层。
    bridge.bindApp(actions.app);
    host.classList.add('duel-hud-host');
    const panel = element('section', { className: 'duel-peer-panel', attrs: { 'data-ui': 'duel-panel', 'aria-label': '对手进度', 'aria-live': 'off' } });
    const title = element('header', { attrs: { 'data-ui': 'duel-panel-title' } });
    // AI 对手的诚信标注单独一行，避免标题过长时被省略号截掉。
    const aiTag = element('p', { className: 'duel-ai-tag', text: 'AI 虚拟玩家 · 不是真人', attrs: { 'data-ui': 'duel-ai-tag' } });
    const score = element('div', { className: 'duel-score', attrs: { 'data-ui': 'duel-score' } });
    const hpTrack = element('div', { className: 'duel-hp', attrs: { role: 'progressbar', 'aria-label': '对手生命', 'aria-valuemin': '0' } });
    const hpFill = element('div');
    hpTrack.append(hpFill);
    const line = element('p', { attrs: { 'data-ui': 'duel-peer-line' } });
    const status = element('p', { className: 'duel-status', attrs: { 'data-ui': 'duel-peer-status' } });
    const minimap = element('canvas', { className: 'duel-minimap', attrs: { width: '120', height: '90', 'aria-label': 'AI 对手战场小地图', 'data-ui': 'duel-minimap' } });
    panel.append(title, aiTag, score, hpTrack, line, status, minimap);
    const banner = element('div', { className: 'duel-banner', attrs: { 'data-ui': 'duel-banner', role: 'alert' } });
    const toast = element('div', { className: 'duel-toast', attrs: { 'data-ui': 'duel-toast', role: 'status' } });
    const marker = element('div', { className: 'duel-marker', attrs: { 'data-ui': 'duel-marker', 'aria-hidden': 'true' } });
    const markerText = element('span');
    marker.append(markerText);
    host.append(marker, panel, toast, banner);
    panel.hidden = banner.hidden = toast.hidden = marker.hidden = true;
    let lastPanelAt = -Infinity;

    const renderPanel = (frame: WidgetFrame) => {
      const peer = duel.peer, you = duel.you;
      title.textContent = `对手 · ${duel.peerName || (duel.kind === 'ai' ? 'AI Boss' : '同学')}`;
      aiTag.hidden = duel.kind !== 'ai';
      score.replaceChildren(element('span', { text: '击倒 你 ' }), element('b', { text: String(you.kills), className: you.kills > peer.kills ? 'lead' : '' }),
        element('span', { text: ' : ' }), element('b', { text: String(peer.kills), className: peer.kills > you.kills ? 'lead' : '' }), element('span', { text: ' 对手' }));
      const ratio = peer.known && peer.hpMax > 0 ? Math.max(0, Math.min(1, peer.hp / peer.hpMax)) : 0;
      hpFill.style.width = `${(ratio * 100).toFixed(1)}%`;
      hpTrack.setAttribute('aria-valuemax', String(peer.hpMax || 0));
      hpTrack.setAttribute('aria-valuenow', String(peer.hp || 0));
      line.textContent = peer.known ? `生命 ${Math.max(0, Math.round(peer.hp))}${peer.hpMax ? ` / ${peer.hpMax}` : ''} · 第 ${peer.wave || 1} 波 · ${formatTicks(peer.tick)}` : '等待对手数据…';
      const compact = !!frame.perkOffer?.open;
      panel.classList.toggle('compact', compact);
      let text: string;
      if (duel.stage === 'finished') text = duel.result ? '对决已结束（可继续练习）' : duel.connectionLost ? '连接已断开' : '对决已结束';
      else if (duel.peerLeft) text = '对手已离开';
      else if (peer.dead) text = '对手已倒下';
      else text = `你已派出 ${duel.reinforce.sent} 名增援 · 收到 ${duel.reinforce.received} 名`;
      status.textContent = text;
      minimap.hidden = duel.kind !== 'ai' || compact;
      if (!minimap.hidden) drawMinimap(minimap);
    };

    const renderReinforce = (frame: WidgetFrame) => {
      const session = duel.session;
      const snapshot = frame.snapshot;
      const state = session && snapshot ? bridge.sessionExtState(session, snapshot.tick) : null;
      const playing = frame.phase === 'playing' || frame.phase === 'paused';
      const reinforce = state?.reinforce;
      if (playing && snapshot && reinforce?.previewActive) {
        const left = Math.max(0, (reinforce.spawnTick - snapshot.tick) / 60);
        banner.hidden = false;
        banner.classList.add('urgent');
        banner.textContent = `增援来袭！对手派来的学生 ${left.toFixed(1)} 秒后在闪烁标记处出场${reinforce.queue > 1 ? `（还有 ${reinforce.queue - 1} 名排队）` : ''}`;
        // 场内标记：与战场同一摆放函数（等比缩放、左右居中，触屏纵向贴顶；只读 C 核心公开的预告点）。
        const place = placeField(host.clientWidth, host.clientHeight, snapshot.fieldW, snapshot.fieldH, actions.app.controlMode() === 'touch');
        const x = place.x + reinforce.pointX * place.scale;
        const y = place.y + reinforce.pointY * place.scale;
        marker.hidden = false;
        marker.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`;
        markerText.textContent = left.toFixed(1);
      } else {
        marker.hidden = true;
        if (playing && reinforce && reinforce.queue > 0) {
          banner.hidden = false;
          banner.classList.remove('urgent');
          banner.textContent = `增援排队中 ×${reinforce.queue}：本波进行中且有空位时公开出场位置`;
        } else banner.hidden = true;
      }
      const t = performance.now();
      if (duel.toast && duel.toast.until > t && frame.phase === 'playing') {
        toast.hidden = false;
        if (toast.textContent !== duel.toast.text) toast.textContent = duel.toast.text;
      } else toast.hidden = true;
    };

    const update = (frame: WidgetFrame) => {
      duel.onFrame(frame);
      const visible = duel.active && frame.mode === 'duel' && !!duel.session
        && (frame.phase === 'playing' || frame.phase === 'paused' || frame.phase === 'over');
      host.hidden = !visible;
      if (!visible) { lastPanelAt = -Infinity; return; }
      panel.hidden = false;
      const t = performance.now();
      if (t - lastPanelAt >= PANEL_GAP_MS) { lastPanelAt = t; renderPanel(frame); placeBelowField(frame); }
      renderReinforce(frame);
    };

    /**
     * 触屏竖屏：固定场地贴顶后，下方到摇杆/转盘之间有空档时，把提示条、横幅与对手面板挪到场地下沿之下，
     * 不再盖住场地右上角（学生出生处）。空档不够（矮屏）或键鼠模式时用 duel.css 的默认位置。只改显示位置。
     */
    const placeBelowField = (frame: WidgetFrame) => {
      const snapshot = frame.snapshot;
      let fits = false;
      let tinyFits = false;
      if (snapshot && actions.app.controlMode() === 'touch') {
        panel.classList.remove('tiny'); // 先按完整面板的高度判断，避免精简/完整来回切换
        const hostBox = host.getBoundingClientRect();
        const place = placeField(hostBox.width, hostBox.height, snapshot.fieldW, snapshot.fieldH, true);
        const fieldBottom = place.y + snapshot.fieldH * place.scale;
        const top = (selector: string) => {
          const box = document.querySelector(selector)?.getBoundingClientRect();
          return box && box.height > 0 ? box.top - hostBox.top : hostBox.height;
        };
        const rightTop = Math.min(top('[data-touch="skill-wheel"]'), top('[data-touch="cancel-zone"]'));
        const leftTop = top('[data-touch="joystick-base"]');
        // 横幅、提示两行占场地下方约 70px（居中通栏）；对手面板靠左，从 +76px 起。
        fits = fieldBottom + 72 <= rightTop && fieldBottom + 76 + panel.offsetHeight + 6 <= leftTop;
        if (!fits) {
          // 矮屏：试精简面板（只贴场地下沿左侧、摇杆之上）；放不下就退回默认位置。
          panel.classList.add('tiny');
          tinyFits = fieldBottom + 4 + panel.offsetHeight + 4 <= leftTop;
        }
        if (fits || tinyFits) host.style.setProperty('--field-bottom', `${fieldBottom.toFixed(1)}px`);
      }
      if (!tinyFits) panel.classList.remove('tiny');
      host.classList.toggle('below-field', fits);
      host.classList.toggle('panel-below', tinyFits);
    };
    return { update, dispose: () => { host.replaceChildren(); host.classList.remove('duel-hud-host', 'below-field', 'panel-below'); host.style.removeProperty('--field-bottom'); } };
  },
});
