import { bigTextWidth } from './bigfont.js'
import { scaledSplashFont, type SplashFont } from './splashFonts.js'

/**
 * 开屏头部的窄终端降级阶梯——越窄越先放弃「并排」这件事：
 *
 *   ① 像素鲸鱼 + `ENPOI`/`HARNESS` 大字 —— 两者都放得下
 *   ② 只留大字 logo                        —— 先撤鲸鱼：大字被截断会毁掉品牌字形，
 *                                            鲸鱼被撤只是少一个装饰
 *   ③ 只留像素鲸鱼                          —— 大字放不下，鲸鱼顶上撑住开屏
 *   ④ 一行纯文字                            —— 两者都放不下
 *
 * 列数一律按**内容区**算：`PageMargin` 已经把 `TerminalSizeContext` 收窄成
 * 内容宽（`PageMargin.tsx`），所以这里不再减页边距。
 *
 * 2026-12 修订（Adam 的窄屏缺陷）：旧阶梯只有「5 行大字」一档，标题宽度
 * （42–77 列，随当天字体）放不下就直接掉到一行纯文字——窄屏上很突兀。
 * 现在大字自己也有阶梯：两行全尺寸 → 两行紧凑（3 行、字身 65%）→ 单行
 * `ENPOI` 全尺寸 → 单行紧凑 → 单行迷你（2 行、字身 50%），只有真正
 * 极小的终端（<40 列或 <14 行）才退回纯文字。
 */

/**
 * 鲸鱼 art 的固定盒宽：甩尾帧比标准姿势向右多出 4 列，钉死宽度才不让文字列
 * 跟着左右跳。
 */
export const WHALE_BOX_WIDTH = 40

/** 鲸鱼与文字列之间的间隔列数（头部那行 `Box` 的 `gap`）。 */
export const COLUMN_GAP = 2

/** 真正极小的终端：这里才允许放弃块体 logo、退回一行纯文字。 */
export const PLAIN_MIN_COLUMNS = 40
export const PLAIN_MIN_ROWS = 14

/** 块体标题的缩小档。`plain` = 一行纯文字。 */
export type SplashTitleTier =
  | 'full'
  | 'compact'
  | 'single'
  | 'single-compact'
  | 'single-mini'
  | 'plain'

/** 选中的标题档：字体、是否只画上排、占几行、画出来多宽。 */
export interface SplashTitleChoice {
  readonly tier: SplashTitleTier
  /** 该档实际使用的字体（`plain` 时是基准字体，不画块体）。 */
  readonly font: SplashFont
  /** `true` = 只画上排词（ENPOI / CLAUDE …），单行变体。 */
  readonly singleLine: boolean
  /** 这一档占的行数（两行 = 2×字高+1，单行 = 字高，纯文字 = 1）。 */
  readonly rows: number
  /** 判定「放得下」用的画出来的列数（含末尾字距）。 */
  readonly width: number
}

/** 一行开屏头部在该宽度下要渲染哪些部件。 */
export interface SplashLayout {
  /** 渲染像素鲸鱼。 */
  readonly showWhale: boolean
  /** 渲染块体大字（任意缩小档）。 */
  readonly showBigTitle: boolean
  /** 两者都放不下：退化成一行纯文字标题。 */
  readonly showPlainTitle: boolean
  /** 选中的块体标题档（含字体与行数，渲染与预算共用）。 */
  readonly title: SplashTitleChoice
}

/** 标题两行里较宽那行的画出来的列数（含末尾字距留白）。 */
function titlePaintedWidth(font: SplashFont): number {
  return Math.max(
    bigTextWidth(font, font.tagline.top, font.tagline.topKerning) + font.tagline.topKerning,
    bigTextWidth(font, font.tagline.bottom, font.tagline.bottomKerning) + font.tagline.bottomKerning,
  )
}

/** 单行变体只画上排词，宽度也只量上排。 */
function singlePaintedWidth(font: SplashFont): number {
  return bigTextWidth(font, font.tagline.top, font.tagline.topKerning) + font.tagline.topKerning
}

/** 为某个字体构造一档候选。 */
function candidate(
  font: SplashFont,
  tier: SplashTitleTier,
  singleLine: boolean,
): SplashTitleChoice {
  const glyphRows = font.fallback.length
  return {
    tier,
    font,
    singleLine,
    rows: singleLine ? glyphRows : glyphRows * 2 + 1,
    width: singleLine ? singlePaintedWidth(font) : titlePaintedWidth(font),
  }
}

/** 派生字体缓存：同一进程里每天只有一款基准字，缓存避免每次渲染重复缩放。 */
const SCALED = new WeakMap<SplashFont, { compact: SplashFont; mini: SplashFont }>()
function scaledPair(font: SplashFont): { compact: SplashFont; mini: SplashFont } {
  const cached = SCALED.get(font)
  if (cached !== undefined) return cached
  const pair = {
    compact: scaledSplashFont(font, { rows: 3, widthFactor: 0.65 }),
    mini: scaledSplashFont(font, { rows: 2, widthFactor: 0.5 }),
  }
  SCALED.set(font, pair)
  return pair
}

/**
 * 解析块体标题的缩小档。从最完整往下试，第一个放得下就用它；只有 <40 列
 * 或 <14 行才直接判 `plain`。纯函数，布局预算与渲染同一入口。
 * @param columns - 内容区列数。
 * @param options - `rows` 可传内容区行数（缺省只按宽度判定，开屏头部不了解
 *   整屏高度时仍能工作）；`font` 是当天那款全尺寸字体。
 * @returns 选中的标题档。
 */
export function resolveSplashTitle(
  columns: number,
  options: { font: SplashFont; rows?: number },
): SplashTitleChoice {
  const { font, rows } = options
  if (columns < PLAIN_MIN_COLUMNS || (rows !== undefined && rows < PLAIN_MIN_ROWS)) {
    return { tier: 'plain', font, singleLine: false, rows: 1, width: 0 }
  }
  const { compact, mini } = scaledPair(font)
  const candidates: readonly SplashTitleChoice[] = [
    candidate(font, 'full', false),
    candidate(compact, 'compact', false),
    candidate(font, 'single', true),
    candidate(compact, 'single-compact', true),
    candidate(mini, 'single-mini', true),
  ]
  for (const choice of candidates) {
    if (choice.width <= columns) return choice
  }
  // 内置字体的迷你档最宽也只有 ~30 列，走到这里说明字身异常宽；仍然按
  // 纯文字降级，但鲸鱼/纯文字的选择交给下面的布局。
  return { tier: 'plain', font, singleLine: false, rows: 1, width: 0 }
}

/**
 * 解析开屏头部的阶梯档位。
 * @param columns - 内容区列数（不是终端总宽）。
 * @param options - `whale` 对应 `dsh-tui.whale` 设置；`font` 是当天那款字体
 *   （字身宽度不同，阈值也就不同）；`rows` 可选，极矮终端直接判纯文字。
 * @returns 该宽度下要渲染的部件。
 */
export function resolveSplashLayout(
  columns: number,
  options: { whale: boolean; font: SplashFont; rows?: number },
): SplashLayout {
  const title = resolveSplashTitle(columns, { font: options.font, rows: options.rows })
  const showBigTitle = title.tier !== 'plain'
  // 大字块按**选中档**的宽度判「放得下」；纯文字档没有块体宽度，鲸鱼按
  // 自身盒宽决定是否单独撑着开屏（<40 列的极小终端一律纯文字）。
  const fitsTitle = showBigTitle
  const showWhale = !showBigTitle
    ? false
    : options.whale
      && columns >= WHALE_BOX_WIDTH
      && columns >= title.width + COLUMN_GAP + WHALE_BOX_WIDTH
  const showPlainTitle = !showBigTitle
  return { showWhale, showBigTitle, showPlainTitle, title }
}
