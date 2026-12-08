// 占位屏：功能由后续任务（W2 联网、W3 对决、W4 引导/图鉴）以同 id 重新 registerScreen 覆盖。
// 必须在正式屏之前注册（见 ./index.ts 的导入顺序）。
import { element, registerScreen } from './registry';

const placeholders: Array<{ id: string; title: string; text: string }> = [
  { id: 'duel', title: '内卷对决', text: '双方同种子比拼击倒数，清一波就给对手派一名增援；可与真人或本地 AI Boss 对决。' },
  { id: 'tutorial', title: '新手引导', text: '30 秒交互式引导：1 名慢速学生，教你按住预瞄、松手发射和取消。' },
  { id: 'gallery', title: 'AI 图鉴', text: '观看各代 AI 虚拟玩家对打与幽灵回放。图鉴中的对局全部是 AI 虚拟玩家数据，不是真人。' },
  { id: 'leaderboard', title: '排行榜', text: 'GPA 总榜与每日榜（需要服务器）。' },
];

for (const item of placeholders) {
  registerScreen({
    id: item.id,
    title: item.title,
    render(host, { app }) {
      const back = element('button', { className: 'ustc-back', text: '返回主菜单', attrs: { type: 'button', 'data-ui': 'back' } });
      back.addEventListener('click', () => app.closeScreen());
      host.append(
        element('span', { className: 'ustc-eyebrow', text: '即将推出' }),
        element('h2', { text: item.title }),
        element('p', { className: 'demo-overlay-description', text: item.text }),
        element('p', { className: 'ustc-note', text: '该功能尚在开发中，即将推出。' }),
        back);
    },
  });
}
