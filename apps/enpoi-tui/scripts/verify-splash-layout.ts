/**
 * 开屏头部契约，逐款字体钉死：
 * ① 字形——每款 5 行、每个字形与 fallback 行的宽度都等于 glyphWidth、覆盖
 *    `ENPOI`/`HARNESS` 用到的全部字母（缺一个就会在开屏上出现空心方块）；
 * ② 两行标题——画出来的列数必须相等，且下排靠 `bottomIndent` 居中（左右留白差 ≤ 1 列）；
 *    例外：声明了 `uniformKerning` 的字体（shadow）两行同字距、不垫缩进（渲染层半差居中）；
 * ③ `bigTextWidth` 必须等于实际画出的列数（去掉末尾字距留白）——布局判定与画面同源；
 * ④ 窄终端阶梯按「鲸鱼+大字 → 纯大字 → 纯鲸鱼 → 一行纯文字」降级，档位无空档；
 * ⑤ 按天轮换——同一天内恒定、连续 N 天覆盖全部字体、未知 id 退回基准款。
 * Run: node --import tsx/esm scripts/verify-splash-layout.ts
 */
import { bigTextWidth, renderBigText } from '../src/components/bigfont.js'
import { COLUMN_GAP, WHALE_BOX_WIDTH, resolveSplashLayout, resolveSplashTitle } from '../src/components/splashLayout.js'
import { resolveLaunchpadLayout } from '../src/components/launchpadLayout.js'
import { SPLASH_FONTS, pickSplashFont, resolveSplashTitleFont, splashFontById, withTagline } from '../src/components/splashFonts.js'

const ACCENT = { r: 63, g: 108, b: 196 }
const PALE = { r: 211, g: 225, b: 254 }
/** SGR only — the block font paints with truecolor foreground sequences. */
const SGR = /\x1b\[[0-9;]*m/g
/** 开屏实际用到的字母（deepseek 词 + claude 品牌词，见 `branding.ts`）；每款字体都必须有。 */
const LETTERS = [...new Set([...'ENPOI', ...'HARNESS', ...'CLAUDE', ...'CODE', ...'CODEX'])]

let failed = 0
const check = (name: string, ok: boolean, detail = ''): void => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === '' ? '' : `  (${detail})`}`)
  if (!ok) failed += 1
}

const columns = (row: string): number => [...row.replace(SGR, '')].length

// ── ①②③ 逐款字体 × 两副词（默认 ENPOI/HARNESS + claude 品牌 CLAUDE/CODE）──
// claude 词走 `withTagline`（LogoV2 的品牌分支同一条路），契约逐款钉死。
for (const font of SPLASH_FONTS) {
  const wordPairs: readonly [string, typeof font, 'equal' | 'uniform'][] = [
    // The shipped default title: uniform kerning for every face (the narrow
    // ENPOI line is centred over HARNESS by the renderer, not padded).
    [`${font.id} shipped`, resolveSplashTitleFont(font), 'uniform'],
    // The equal-width solver's fallback contract (ENPOI/HARNESS is
    // mathematically unsolvable, so this asserts the equal-painted fallback).
    [font.id, font, font.uniformKerning === undefined ? 'equal' : 'uniform'],
    [`${font.id} codex`, withTagline(font, 'CODEX', 'HARNESS', { uniform: true }), 'uniform'],
  ]
  for (const [label, wordFont, mode] of wordPairs) {
    const { top, bottom, topKerning, bottomKerning, bottomIndent } = wordFont.tagline
    const topRows = renderBigText(wordFont, top, 0, ACCENT, ACCENT, PALE, 60, topKerning)
    const bottomRows = renderBigText(wordFont, bottom, 0, ACCENT, PALE, PALE, 60, bottomKerning, bottomIndent)
    const topWidth = columns(topRows[0] ?? '')
    const bottomWidth = columns(bottomRows[0] ?? '')
    const inkTop = bigTextWidth(wordFont, top, topKerning)
    const inkBottom = bigTextWidth(wordFont, bottom, bottomKerning)

    check(`[${label}] 两行都是 5 行`, topRows.length === 5 && bottomRows.length === 5)
    if (mode === 'equal') {
      check(
        `[${label}] 两行画出来的列数相等`,
        topWidth === bottomWidth && topRows.every((row, i) => columns(row) === columns(bottomRows[i] ?? '')),
        `${topWidth} vs ${bottomWidth}`,
      )
      // Some (glyph width × word length) pairs have no solution that is both
      // equal-width and ink-centered (ENPOI/HARNESS: the 5-vs-7 length gap
      // forces a ±4 ink offset at the tightest equal-width kerning). The
      // solver intentionally falls back to the closest equal-painted pair;
      // assert that fallback instead of an unreachable centering bound.
      const fallback = 'error' in (wordFont.tagline as object)
      if (fallback) {
        check(
          `[${label}] 契约无解时兜底仍等宽且缩进非负`,
          bottomIndent >= 0 && topWidth === bottomWidth,
          `ink ${inkTop}/${inkBottom} indent ${bottomIndent}`,
        )
      } else {
        check(
          `[${label}] 下排居中（左右留白差 ≤ 1 列）`,
          Math.abs(inkTop - inkBottom - 2 * bottomIndent) <= 1,
          `ink ${inkTop}/${inkBottom} indent ${bottomIndent}`,
        )
      }
    } else {
      // uniform 档（品牌两行同字距）：字距一致、不垫缩进、宽度天然不同。
      check(`[${label}] 两行同字距且不垫缩进`, topKerning === bottomKerning && bottomIndent === 0, `tk ${topKerning} bk ${bottomKerning} indent ${bottomIndent}`)
    }
    check(
      `[${label}] bigTextWidth 等于实际画出的列数`,
      bigTextWidth(wordFont, top, topKerning) === topWidth - topKerning &&
        bigTextWidth(wordFont, bottom, bottomKerning) === bottomWidth - bottomIndent - bottomKerning,
    )
    if (mode === 'uniform') {
      // 窄终端阶梯按**两行中较宽者**判定：上排放得下、下排放不下的宽度
      // 必须降级，不能让宽的那行被截字形（GPT 终审 finding）。
      const widest = Math.max(inkTop, inkBottom) + Math.max(topKerning, bottomKerning)
      const narrowTop = inkTop + topKerning
      if (widest > narrowTop) {
        // 宽行放不下时降到更小的块体档（紧凑/单行）而不是硬画宽行；只有
        // 连迷你档都放不下才纯文字。断言选中档的宽度确实在可用宽度内。
        const between = resolveSplashLayout(narrowTop + COLUMN_GAP, { whale: true, font: wordFont })
        check(`[${label}] 上排放下而下排放不下时降级到放得下的档（不截宽行)`,
          between.title.tier === 'plain' || between.title.width <= narrowTop + COLUMN_GAP, JSON.stringify(between))
        const launchpad = resolveLaunchpadLayout(narrowTop + COLUMN_GAP, 60, { whale: true, font: wordFont })
        check(`[${label}] 启动页按选中缩小档预算标题高度`,
          launchpad.showBigTitle === between.showBigTitle && launchpad.titleTier === between.title.tier,
          JSON.stringify(launchpad))
      }
      const fits = resolveSplashLayout(widest, { whale: false, font: wordFont })
      check(`[${label}] 宽行放得下时才画大字`, fits.showBigTitle === true, JSON.stringify(fits))
    }
  }
  check(
    `[${font.id}] 字形与 fallback 都是 glyphWidth 宽`,
    [...Object.values(font.glyphs), font.fallback].every(rows =>
      rows.length === 5 && rows.every(row => [...row.replace(SGR, '')].length === font.glyphWidth),
    ),
    `${font.glyphWidth} 列`,
  )
  check(
    `[${font.id}] 覆盖两副词的全部字母`,
    LETTERS.every(letter => (font.glyphs[letter] ?? []).length === 5),
    LETTERS.join(''),
  )
  // 缺字退化成 fallback 而不是抛错，且不改变字身宽度。
  const unknown = renderBigText(font, 'Ø', 0, ACCENT, ACCENT, PALE, 60, font.tagline.topKerning)
  check(`[${font.id}] 缺字走 fallback 且宽度不变`, columns(unknown[0] ?? '') === font.glyphWidth + font.tagline.topKerning)
}

check('字体 id 唯一', new Set(SPLASH_FONTS.map(font => font.id)).size === SPLASH_FONTS.length)
check('字体数量 >= 2（轮换才有意义）', SPLASH_FONTS.length >= 2, `${SPLASH_FONTS.length} 款`)

// ── 品牌词宽解契约（LogoV2 的 claude 分支用 wide 解，这里钉死它的性质）──
// 穷举全部可行解（独立复算，不信实现内部算术），断言实现落在「中间档」：
// 字距和最接近紧/宽两极的中点——紧解挤、最宽解空旷（用户两轮反馈的结论）。
// 下排字距天然大于上排是等宽契约的数学必然（字数差靠 bk−tk 补）。
for (const font of SPLASH_FONTS) {
  if (font.uniformKerning !== undefined) {
    // 固定字距档不进求解器：CLAUDE/CODE 也同字距（穷举复算不适用）。
    const fixed = withTagline(font, 'CLAUDE', 'CODE', { wide: true })
    check(
      `[${font.id}] CLAUDE/CODE 固定字距（不进求解器）`,
      fixed.tagline.topKerning === font.uniformKerning && fixed.tagline.bottomKerning === font.uniformKerning && fixed.tagline.bottomIndent === 0,
      `tk=${fixed.tagline.topKerning} bk=${fixed.tagline.bottomKerning}`,
    )
    continue
  }
  const wide = withTagline(font, 'CLAUDE', 'CODE', { wide: true })
  const { topKerning, bottomKerning, bottomIndent } = wide.tagline
  const feasible: number[] = []
  for (let tk = 1; tk <= 8; tk++) {
    for (let bk = 1; bk <= 8; bk++) {
      const indent = bigTextWidth(font, 'CLAUDE', tk) + tk - bigTextWidth(font, 'CODE', bk) - bk
      if (indent < 0) continue
      if (Math.abs(bigTextWidth(font, 'CLAUDE', tk) - bigTextWidth(font, 'CODE', bk) - 2 * indent) <= 1) feasible.push(tk + bk)
    }
  }
  const minSum = feasible.length > 0 ? Math.min(...feasible) : -1
  const maxSum = feasible.length > 0 ? Math.max(...feasible) : -1
  const target = (minSum + maxSum) / 2
  const candidates = [...new Set(feasible)]
  const mid = candidates.reduce((best, sum) => (Math.abs(sum - target) < Math.abs(best - target) ? sum : best), candidates[0] ?? -1)
  check(
    `[${font.id}] CLAUDE/CODE 取中间档可行解（穷举独立复算）`,
    feasible.includes(topKerning + bottomKerning) && topKerning + bottomKerning === mid,
    `tk=${topKerning} bk=${bottomKerning} 和=${topKerning + bottomKerning} / 可行档 ${candidates.join(',')} 中位=${mid}`,
  )
  const inkTop = bigTextWidth(wide, 'CLAUDE', topKerning)
  const inkBottom = bigTextWidth(wide, 'CODE', bottomKerning)
  check(
    `[${font.id}] CLAUDE/CODE 宽解仍满足等宽 + 居中契约`,
    Math.abs(inkTop - inkBottom - 2 * bottomIndent) <= 1,
    `ink ${inkTop}/${inkBottom} indent ${bottomIndent}`,
  )
}

// ── ④ 窄终端阶梯（用基准款算阈值） ────────────────────────────────────────
const font = SPLASH_FONTS[0]!
// 阈值口径 = **画出来**的列数（ink + 末尾那格字距）。按 ink 宽判「放得下」会在恰好
// 卡阈值时触发 Ink 的 `truncate-end`，把最后一个字形换成 `…`。
const inkWidth = bigTextWidth(font, font.tagline.top, font.tagline.topKerning)
const titleWidth = inkWidth + font.tagline.topKerning
const bothWidth = titleWidth + COLUMN_GAP + WHALE_BOX_WIDTH
const paintedWidth = (f: typeof font): number =>
  bigTextWidth(f, f.tagline.top, f.tagline.topKerning) + f.tagline.topKerning
const tier = (l: { showWhale: boolean; showBigTitle: boolean; showPlainTitle: boolean; title: { tier: string } }): string =>
  `${l.showWhale ? 'W' : ''}${l.showBigTitle ? 'T' : ''}${l.showPlainTitle ? 'P' : ''}:${l.title.tier}`
// 新阶梯：全尺寸两行 → 两行紧凑 → 单行 → 单行紧凑 → 单行迷你 → 纯文字。
// 本表用基准款（bold）钉死阈值；缩小档的具体宽度随字体字身走。
const fullTitle = resolveSplashTitle(Infinity, { font })
const compactTitle = resolveSplashTitle(WHALE_BOX_WIDTH, { font })
const ladder: readonly (readonly [number, boolean, string])[] = [
  [bothWidth + 30, true, 'WT:full'],
  [bothWidth, true, 'WT:full'],
  [bothWidth - 1, true, 'T:full'],
  [titleWidth, true, 'T:full'],
  [fullTitle.width - 1, true, 'T:' + compactTitle.tier],
  [WHALE_BOX_WIDTH, true, 'T:' + compactTitle.tier],
  [WHALE_BOX_WIDTH - 1, true, 'P:plain'],
  [20, true, 'P:plain'],
  [fullTitle.width - 1, false, 'T:' + compactTitle.tier],
  [bothWidth + 30, false, 'T:full'],
]
for (const [width, whale, expected] of ladder) {
  const actual = tier(resolveSplashLayout(width, { whale, font }))
  check(`${width} 列${whale ? '' : '（关掉鲸鱼）'} → ${expected}`, actual === expected, `得到 ${actual}`)
}
for (const width of [10, WHALE_BOX_WIDTH - 1, WHALE_BOX_WIDTH, titleWidth - 1, titleWidth, bothWidth, 300]) {
  const layout = resolveSplashLayout(width, { whale: true, font })
  check(
    `${width} 列：纯文字档只在两样都放不下时出现，且必定画点什么`,
    layout.showPlainTitle === (!layout.showWhale && !layout.showBigTitle) &&
      (layout.showWhale || layout.showBigTitle || layout.showPlainTitle),
  )
}
// 宽体字身更宽，阈值必须跟着走（不能写死 97）。两分支：放得下并排 →
// showWhale 看宽度算式；放不下大字（!fitsTitle）→ 鲸鱼仍顶上（阶梯③）。
const widest = [...SPLASH_FONTS].sort((a, b) => paintedWidth(b) - paintedWidth(a))[0]!
check(
  '阶梯阈值随字体字身宽度变',
  resolveSplashLayout(bothWidth, { whale: true, font: widest }).showWhale ===
    (paintedWidth(widest) + COLUMN_GAP + WHALE_BOX_WIDTH <= bothWidth
      || bothWidth < bigTextWidth(widest, widest.tagline.top, widest.tagline.topKerning) + widest.tagline.topKerning),
  `最宽字体 ${widest.id} = ${paintedWidth(widest)} 列（画出来）`,
)
// 卡在阈值的两侧：恰好等于画出来的宽度才放大字，少一列就不放——否则末字会被 `…` 吃掉。
check(
  `恰好 ${fullTitle.width} 列用全尺寸大字、少一列降到紧凑档（仍然是大字）`,
  resolveSplashLayout(fullTitle.width, { whale: false, font }).title.tier === 'full' &&
    resolveSplashLayout(fullTitle.width - 1, { whale: false, font }).showBigTitle,
)

// ── ⑤ 按天轮换 ────────────────────────────────────────────────────────────
const sameDay = [new Date(2026, 3, 1, 0, 1), new Date(2026, 3, 1, 23, 59)]
check(
  '同一天内（跨时刻）恒定',
  pickSplashFont(sameDay[0]).id === pickSplashFont(sameDay[1]).id,
  pickSplashFont(sameDay[0]).id,
)
const days = Array.from({ length: SPLASH_FONTS.length }, (_, i) => new Date(2026, 3, 1 + i))
const rolled = new Set(days.map(day => pickSplashFont(day).id))
check(`连续 ${SPLASH_FONTS.length} 天覆盖全部字体`, rolled.size === SPLASH_FONTS.length, [...rolled].join(','))
check('隔天会换一款', pickSplashFont(new Date(2026, 3, 1)).id !== pickSplashFont(new Date(2026, 3, 2)).id)
check('未知 id 退回基准款', splashFontById('nope').id === SPLASH_FONTS[0]!.id)
check('按 id 取到对应字体', splashFontById('classic').id === 'classic')

if (failed > 0) {
  console.error(`verify-splash-layout: ${failed} check(s) failed`)
  process.exit(1)
}
console.log(`verify-splash-layout OK (${SPLASH_FONTS.length} 款字体)`)
