/**
 * 战场在画布中的摆放（只管显示，不改场地尺寸、物理或输入语义）。
 * 等比缩放后左右居中；纵向有空余时默认上下居中，`topAlign` 时贴顶。
 * 触屏竖屏玩固定 960×720 场地（每日一考、对决）时贴顶，避免场地下沿落到摇杆与选招转盘底下。
 * 战场渲染与对决增援标记共用本函数，二者位置始终一致。
 */
export type FieldPlacement = { scale: number; x: number; y: number };

export function placeField(width: number, height: number, fieldW: number, fieldH: number, topAlign = false): FieldPlacement {
  const scale = Math.min(width / fieldW, height / fieldH);
  const x = (width - fieldW * scale) / 2;
  const y = topAlign ? 0 : (height - fieldH * scale) / 2;
  return { scale, x, y };
}
