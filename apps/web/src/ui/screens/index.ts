// 屏幕与小部件注册入口：main.ts（经 app/shell.ts）只导入这一个文件。
//
// 新增屏幕或小部件：新建 ./xxx.ts，在其中 registerScreen / registerMenuEntry / registerWidget，再在下面合适的分组里 import 一行。
// 屏幕、小部件需要的应用能力一律经 ScreenAppApi（屏幕：ScreenContext.app；小部件：WidgetActions.app）与成绩单插槽
// （WidgetActions.reportSlot）取得，不要包装 GameApp.prototype，也不要在模块里偷存引用或用选择器找挂载点。
//
// 导入顺序有含义，调整前先看这三条规则：
//   1. 同 id 的屏幕、同 id 的菜单入口：后注册者覆盖先注册者 —— 占位屏必须最先导入，正式屏在其后覆盖它。
//   2. 主菜单装饰器（tutorial-screen、tier-select）在导入时用 getScreen(MAIN_MENU) 包装“此前注册的”主菜单，
//      所以必须在 mainMenu 之后；两者之间的先后决定包装层次（tier-select 在外层：先同步本地推荐，再渲染内层菜单）。
//      online-screens 在导入时读取 mainMenu 注册的“每日一考”入口，也必须在 mainMenu 之后。
//   3. 小部件：同槽位取 priority 最大者（与顺序无关，同 priority 时后注册者胜）；各槽位的 DOM 先后（叠放次序）
//      按该槽位第一次注册的先后排列。
//
// 1) 基础（W1）：占位屏 → 主菜单与基础菜单入口 → 设置 → 最简强化选择条（priority 0，被 perk-cards 替换）。
import './placeholders';
import './mainMenu';
import './settings';
import './perkBar';
// 2) 联网（W2）：我的学籍、排行榜、每日一考、教学改革日志，成绩单上传结果条（插槽 'net-result'）。需在 mainMenu 之后。
import './online-screens';
// 3) 内卷对决（W3）：对决大厅/结算（覆盖占位屏 'duel'）与对局内对手面板、增援提示。
import './duel-lobby';
import './duel-hud';
// 4) 上手与 AI（W4）：新手引导（含主菜单装饰器）、引导教练、强化三选一卡片（priority 10）、学生档位（含主菜单装饰器，
//    包在新手引导装饰器外层）、教授画像卡（插槽 'persona'）、AI 图鉴（覆盖占位屏 'gallery'）。
import './tutorial-screen';
import './tutorial-coach';
import './perk-cards';
import './tier-select';
import './persona-card';
import './gallery-screen';

export { ScreenHost, WidgetHost, MAIN_MENU } from './host';
export * from './registry';
