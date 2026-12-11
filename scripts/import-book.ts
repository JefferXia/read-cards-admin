/**
 * 通用单书导入脚本（CLI 薄封装；核心逻辑在 lib/book-import.ts，
 * 与 POST /api/admin/books/import 接口共用同一实现）
 * 用法：pnpm exec tsx scripts/import-book.ts <book_data.json> [选项]
 *
 * 行为：
 * - 解析单个书的 JSON（支持两种顶层结构：bookTitle/author 或 book:{title,...}）
 * - 按 JSON 中 cards 的出现顺序插入（章内 idx 按出现顺序；全局展示顺序由 sortOrder 自增保证）
 * - 章节绑定：source 可解析出「第N篇/章/品/部/回」→ 绑定该章节；否则为直属卡（chapterId=null、idx=0）
 *   - 纯篇名书（如《庄子》：source 为「逍遥游」等篇名，无「第N」字样）用 --chapters 提供有序篇名表，
 *     按「source 包含篇名」匹配归章；多章名同时命中时取最长匹配（同长取书序靠前）；
 *     「章」结尾章名另有去尾「章」别名，兼容「第X、Y章」「第X至Y章」缩写引用
 *   - 双层编号书（如「第X卷·第Y章」）也走 --chapters：章名直接写成「第一卷·第一章」等全名，
 *     按书序拉平成全局章序（卷章号不进 parseChapterNum，避免「第N卷」被当成章号）
 * - 幂等：书按 slug upsert、章按 bookId+idx upsert、章节卡按 chapterId+idx upsert、
 *   直属卡按 bookId+chapterId:null+title 定位后 update/create
 *
 * 选项：
 *   --slug xxx            书的 slug（非 dry-run 时必填，除非库内已存在同名书）
 *   --tagline "..."       书的宣传语（可选）
 *   --chapters 名1,名2,…  有序章节名表（纯篇名书用；也用于预建含空章的完整章节结构）
 *   --no-chapters         强制全部直属卡（非公版书不透出章节；source 含「第N章」也不建章）
 *   --active              导入后设为 ACTIVE（同时归档其他书；缺省创建为 ARCHIVED）
 *   --draft               导入后设为 DRAFT（缺省创建为 ARCHIVED；已存在的书默认保留原状态）
 *   --reset               导入前清空该书全部卡片（含 CardState）——章节映射变更后重导时必需
 *   --dry-run             只解析并打印导入计划，不写库
 *
 * 注意：
 * - 若两次运行之间章节归组规则变化（如 --chapters 表调整），chapterId+idx 的 upsert
 *   不会移动旧卡，需先 --reset 再导入
 * - 本脚本直连数据库、不经服务进程：导入后线上缓存需等 TTL（≤5min）过期；
 *   要立即生效可改走 POST /api/admin/books/import（写后主动失效缓存）
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { executeImport, ImportError, planImport, type ImportPlan, type ImportRawFile } from '../lib/book-import'

// ---------- CLI 参数解析 ----------

function parseArgs(argv: string[]) {
  const positional: string[] = []
  const opts: Record<string, string | boolean> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry-run') {
      opts.dryRun = true
    } else if (a === '--active' || a === '--draft' || a === '--reset' || a === '--no-chapters') {
      opts[a.slice(2)] = true
    } else if (a === '--slug' || a === '--tagline' || a === '--chapters') {
      opts[a.slice(2)] = argv[++i] ?? ''
    } else if (a.startsWith('--')) {
      throw new Error(`未知选项：${a}`)
    } else {
      positional.push(a)
    }
  }
  return { file: positional[0], opts }
}

function printPlan(plan: ImportPlan, file: string) {
  console.log(`\n=== 导入计划（${file}）===`)
  console.log(`书名：${plan.book.title}`)
  if (plan.book.subtitle) console.log(`副题：${plan.book.subtitle}`)
  console.log(`作者：${plan.book.author}`)
  console.log(`章节数：${plan.chapters.size}（含空章）`)
  for (const [idx, ch] of [...plan.chapters.entries()].sort((a, b) => a[0] - b[0])) {
    console.log(`  第${idx}章 ${ch.title}：${ch.cards.length} 张卡`)
  }
  console.log(`直属卡（chapterId=null）：${plan.directCards.length} 张`)
  for (const n of plan.directCards) console.log(`  · ${n}`)
  console.log(`卡片总数：${plan.cards.length}`)
}

async function main() {
  const { file, opts } = parseArgs(process.argv.slice(2))
  if (!file) throw new Error('用法：pnpm exec tsx scripts/import-book.ts <book_data.json> [选项]')

  const filePath = path.resolve(process.cwd(), file)
  const data = JSON.parse(readFileSync(filePath, 'utf-8')) as ImportRawFile

  const chapterNames = typeof opts.chapters === 'string' && opts.chapters
    ? opts.chapters.split(',').map((s) => s.trim()).filter(Boolean)
    : null

  const plan = planImport(data, { chapterNames, noChapters: opts.noChapters === true })
  printPlan(plan, path.basename(filePath))

  if (opts.dryRun) {
    console.log('\n（--dry-run：未写库）')
    return
  }

  if (typeof opts.slug !== 'string' || !opts.slug) {
    throw new Error('非 dry-run 需要 --slug xxx（书的唯一标识）')
  }

  const result = await executeImport(plan, {
    slug: opts.slug,
    tagline: typeof opts.tagline === 'string' ? opts.tagline : undefined,
    active: opts.active === true,
    draft: opts.draft === true,
    reset: opts.reset === true,
  })
  console.log(
    '✓ %s（%s）：chapters=%d, cards=%d（全 APPROVED，%s）',
    result.book.title,
    result.book.slug,
    result.chapterCount,
    result.cardCount,
    result.book.status,
  )
}

main()
  .catch((e) => {
    if (e instanceof ImportError) {
      // 校验失败：只出结论与问题清单，不刷堆栈
      console.error(e.message)
      for (const s of e.issues) console.error(`  - ${s}`)
    } else {
      console.error(e)
    }
    process.exit(1)
  })
