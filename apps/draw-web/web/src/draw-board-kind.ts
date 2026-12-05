/**
 * 本模块对外发布的全局唯一选中类型：一张画布。
 *
 * 单独成文件是因为侧栏与工作区都要用它：工作区据它清理失效选中，
 * 放在其中一边会让另一边反向 import 组件文件。
 */
export const DRAW_BOARD_KIND = 'draw.board'
