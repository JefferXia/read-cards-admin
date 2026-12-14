import { NextResponse } from 'next/server'

export const runtime = 'nodejs'

/**
 * GET /api/config/community —— 公开运营配置（无需登录）
 * qrUrl：读书社群群二维码图片地址（需 https，建议图床/CDN 直链）。
 * 换码流程：图床更新图片 → 改环境变量 COMMUNITY_QR_URL → 重启 web 服务；
 * 小程序端无需发版（远程图带时间戳参数拉新，不存在客户端缓存问题）。
 * qrUrl 为空时小程序端回退使用打包内置图。
 */
export async function GET() {
  return NextResponse.json({ qrUrl: process.env.COMMUNITY_QR_URL ?? '' })
}
