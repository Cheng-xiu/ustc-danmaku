// 屏幕与小部件注册入口：main.ts 只导入这一个文件。
// 后续任务新增屏幕时：新建 ./xxx.ts，在其中 registerScreen / registerMenuEntry / registerWidget，
// 再在本文件末尾追加一行 import。同 id 的屏幕后注册者覆盖先注册者，所以占位屏必须最先导入。
import './placeholders';
import './mainMenu';
import './settings';
import './perkBar';
// —— 后续任务在此追加 ——
import './online-screens';
import './duel-lobby';
import './duel-hud';
// W4：新手引导、强化三选一、学生档位、教授画像、AI 图鉴（主菜单装饰器包装此前注册的主菜单，故放在最后）。
import './tutorial-screen';
import './tutorial-coach';
import './perk-cards';
import './tier-select';
import './persona-card';
import './gallery-screen';

export { ScreenHost, WidgetHost, MAIN_MENU } from './host';
export * from './registry';
