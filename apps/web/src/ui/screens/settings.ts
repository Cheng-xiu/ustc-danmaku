// 设置屏：静音与音量（接 apps/web/src/audio 的公开 API；M 键随时切换静音）。
import { getMuted, getVolume, onAudioChange, setMuted, setVolume } from '../../audio';
import { element, registerScreen } from './registry';

registerScreen({
  id: 'settings',
  title: '设置',
  render(host, { app }) {
    const mute = element('input', { attrs: { type: 'checkbox', 'data-ui': 'mute' } });
    const volume = element('input', { attrs: { type: 'range', min: '0', max: '100', step: '5', 'data-ui': 'volume', 'aria-label': '音量' } });
    const volumeText = element('span', { attrs: { 'data-ui': 'volume-text' } });
    const paint = () => {
      mute.checked = getMuted();
      volume.value = String(Math.round(getVolume() * 100));
      volumeText.textContent = `${Math.round(getVolume() * 100)}%`;
    };
    mute.addEventListener('change', () => setMuted(mute.checked));
    volume.addEventListener('input', () => setVolume(Number(volume.value) / 100));
    const unsubscribe = onAudioChange(paint);
    paint();
    const back = element('button', { className: 'ustc-back', text: '返回主菜单', attrs: { type: 'button', 'data-ui': 'back' } });
    back.addEventListener('click', () => app.closeScreen());
    host.append(
      element('span', { className: 'ustc-eyebrow', text: '设置' }),
      element('h2', { text: '声音' }),
      element('div', { className: 'ustc-panel' },
        element('label', {}, mute, '静音'),
        element('label', {}, '音量', volume, volumeText),
        element('p', { className: 'ustc-note', text: '对局中按 M 键可随时静音 / 取消静音。音效在首次点击或按键后才会启用（浏览器限制）。设置保存在本机浏览器。' })),
      back);
    return unsubscribe;
  },
});
