import { NextResponse } from 'next/server'
import { currentUserId } from '@/lib/auth'

export const runtime = 'nodejs'

/**
 * GET /api/wxacode?page=pages/deck/index&scene=bid%3Dxxx —— 带参小程序码（base64 dataUrl）
 * 走 wxa/getwxacodeunlimit（check_path=false 跳过发布版校验，未发布版本也能出码）。
 *
 * - 缺省 page/scene 时与旧调用兼容：指向主页 + 来源标记（分享海报品牌码）
 * - scene：≤32 可见字符，仅字母数字与 !#$&'()*+,/:;=?@-._~（微信限制，不支持 % 与中文）；
 *   page 不能带查询参数，业务参数一律放 scene，落地页 onLoad 解析 options.scene（需 decodeURIComponent）
 * - 鉴权：yr_session 用户（海报）或 x-import-token（book-cards 技能）不限量；匿名按 IP 限频放行
 *   （30 次/小时，防滥用；出码本身不泄露信息）
 * - env_version：release（默认）/ trial / develop——扫码打开对应版本的小程序。
 *   正式版尚未包含 scene 解析逻辑时，测试期需传 trial（并上传体验版），否则扫码落到默认书单
 * - 结果按 page+scene 维度缓存在内存（同一码永久复用）；未配置 WX_APPID/WX_SECRET 时 503，端上退化为品牌占位
 */
import { rateLimit } from '@/lib/mind-index'

const codeCache = new Map<string, string>()
let tokenCache: { token: string; exp: number } | null = null

async function accessToken(): Promise<string> {
  if (tokenCache && tokenCache.exp > Date.now()) return tokenCache.token
  const appid = process.env.WX_APPID
  const secret = process.env.WX_SECRET
  if (!appid || !secret) throw new Error('wx_not_configured')
  const res = await fetch(
    `https://api.weixin.qq.com/cgi-bin/token?grant_type=client_credential&appid=${appid}&secret=${secret}`,
  )
  const data = (await res.json()) as { access_token?: string; expires_in?: number }
  if (!data.access_token) throw new Error('wx_token_failed')
  // 提前 5 分钟过期，避免临界点请求失败
  tokenCache = { token: data.access_token, exp: Date.now() + ((data.expires_in ?? 7200) - 300) * 1000 }
  return tokenCache.token
}

/** 微信 scene 字符白名单（≤32 可见字符） */
function validScene(scene: string): boolean {
  return scene.length > 0 && scene.length <= 32 && /^[A-Za-z0-9!#$&'()*+,/:;=?@\-._~]+$/.test(scene)
}

export async function GET(req: Request) {
  // 已登录用户 / 持导入 token：不限量；匿名：按 IP 限频放行
  const expected = process.env.BOOK_IMPORT_TOKEN
  const hasIdentity =
    Boolean(await currentUserId()) ||
    Boolean(expected && req.headers.get('x-import-token') === expected)
  if (!hasIdentity && !rateLimit(`wxacode:${(req.headers.get('x-forwarded-for') ?? '').split(',')[0]?.trim() || 'anon'}`, 30, 60 * 60 * 1000)) {
    return NextResponse.json(
      { error: 'rate_limited', hint: '匿名生成小程序码限 30 次/小时/IP' },
      { status: 429 },
    )
  }

  const params = new URL(req.url).searchParams
  // page 不允许带查询参数（微信限制：参数只能放 scene）；去掉误粘的首个斜杠
  const page = (params.get('page') ?? 'pages/index/index').replace(/^\/+/, '')
  const scene = params.get('scene') ?? 'from=card'
  // 扫码打开的小程序版本：release 正式版（默认）/ trial 体验版 / develop 开发版
  const envVersion = params.get('env_version') ?? 'release'
  if (!['release', 'trial', 'develop'].includes(envVersion)) {
    return NextResponse.json({ error: 'bad_env_version' }, { status: 400 })
  }
  if (!/^pages\/[\w-]+\/[\w-]+$/.test(page)) {
    return NextResponse.json({ error: 'bad_page' }, { status: 400 })
  }
  if (!validScene(scene)) {
    return NextResponse.json({ error: 'bad_scene', hint: 'scene 需 ≤32 可见字符（字母数字与 !#$&\'()*+,/:;=?@-._~）' }, { status: 400 })
  }

  const key = `${page}|${scene}|${envVersion}`
  const cached = codeCache.get(key)
  if (cached) return NextResponse.json({ dataUrl: cached })

  try {
    const token = await accessToken()
    const res = await fetch(
      `https://api.weixin.qq.com/wxa/getwxacodeunlimit?access_token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          page,
          scene,
          env_version: envVersion,
          width: 320,
          check_path: false, // 小程序未发布正式版时也能出码
        }),
      },
    )
    // 成功：二进制图片；失败：JSON { errcode, errmsg }
    const ct = res.headers.get('content-type') ?? ''
    if (ct.includes('application/json')) {
      const err = (await res.json()) as { errcode?: number; errmsg?: string }
      return NextResponse.json(
        { error: 'wxacode_failed', detail: err.errmsg ?? '' },
        { status: 502 },
      )
    }
    const buf = Buffer.from(await res.arrayBuffer())
    // 微信实际返回的可能是 image/jpeg（getUnlimited 各版本不一），mime 跟随响应头而非硬编码 png
    const mime = ct.includes('image/') ? ct : 'image/png'
    const dataUrl = `data:${mime};base64,${buf.toString('base64')}`
    codeCache.set(key, dataUrl)
    return NextResponse.json({ dataUrl })
  } catch (e) {
    const notConfigured = e instanceof Error && e.message === 'wx_not_configured'
    return NextResponse.json(
      { error: notConfigured ? 'wx_not_configured' : 'wxacode_failed' },
      { status: notConfigured ? 503 : 502 },
    )
  }
}
