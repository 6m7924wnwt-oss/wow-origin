// QQ音乐「每日30首」官方对齐 + 每日稳定兜底
// 移植自 2026-11-23 已在线上验证 30/30 与官方一致的方案（11-25 手动 worker 备份）：
// 1) 三级选卡：精确「每日30首」→ 放宽标题（每日/30首/私享/今日）→ 推荐流前 4 张按接近 30 首评分
// 2) 登录态取歌单（不足 30 分页补全）+ 旧版网页接口补全官方 30 首的顺序与数量
// 3) mid 集合校验通过后按官方顺序合并，登录态字段优先；旧接口多域名 + 重试；当日卡片 id 记忆兜底
// 4) 整条流程异常重试，旧接口失败时退回登录态结果，绝不把两张不同歌单拼接
const getPlaylist = require('./playlist_detail')

// 当日官方歌单卡片 id 的模块级缓存（DO 单实例内存，TTL 6h）。
// 不 require core/PlatformCache：该模块顶层会执行 startAutoCleanup -> setInterval，
// 在 Cloudflare Workers 全局作用域被禁止（部署 code 10021），故这里用自带 Map 实现。
const cardIdCache = new Map()
const CARD_ID_TTL = 6 * 3600 * 1000
function getCachedCardId(uin, dayTag) {
  const key = String(uin || 0) + '|' + dayTag
  const hit = cardIdCache.get(key)
  if (!hit) return null
  if (hit.expires <= Date.now()) { cardIdCache.delete(key); return null }
  return hit.id
}
function setCachedCardId(uin, dayTag, id) {
  const key = String(uin || 0) + '|' + dayTag
  cardIdCache.set(key, { id, expires: Date.now() + CARD_ID_TTL })
  if (cardIdCache.size > 64) {
    const now = Date.now()
    for (const [k, v] of cardIdCache) {
      if (v.expires <= now) cardIdCache.delete(k)
    }
    if (cardIdCache.size > 64) cardIdCache.delete(cardIdCache.keys().next().value)
  }
}

const beijingDayTag = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)

function dailyRecord(entry) {
  try {
    const day = beijingDayTag()
    globalThis.__dailyLog = globalThis.__dailyLog || []
    globalThis.__dailyLog.push(Object.assign({ ts: Date.now(), day }, entry))
    globalThis.__dailyLog = globalThis.__dailyLog.slice(-30)
    globalThis.__dailyDebug = globalThis.__dailyLog.slice(-8)
    globalThis.__dailyFailStreak = entry.ok ? 0 : (globalThis.__dailyFailStreak || 0) + 1
  } catch (e) {}
}

function uniqTracks(list) {
  const seen = new Map()
  for (const t of list) {
    const k = String((t && (t.mid || t.id)) || '')
    if (!k) continue
    if (!seen.has(k)) seen.set(k, t)
  }
  return Array.from(seen.values())
}

// 旧版网页歌单接口：Cloudflare 出口可访问，返回官方当日歌单（含登录态被剔除的第 1 首）
async function fetchLegacyOnce(tid) {
  const LEGACY_HOSTS = ['https://i.y.qq.com', 'https://c.y.qq.com', 'https://u6.y.qq.com']
  let j = null
  let lastErr = null
  for (const host of LEGACY_HOSTS) {
    try {
      const url = host + '/v8/fcg-bin/fcg_v8_playlist_cp.fcg?id=' + encodeURIComponent(String(tid)) + '&format=json&utf8=1'
      const resp = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://y.qq.com/' } })
      if (!resp || resp.status !== 200) throw new Error('legacy http ' + (resp && resp.status))
      const parsed = await resp.json()
      const cd0 = parsed && parsed.data && parsed.data.cdlist && parsed.data.cdlist[0]
      if (cd0 && Array.isArray(cd0.songlist) && cd0.songlist.length) { j = parsed; break }
      throw new Error('legacy empty ' + host)
    } catch (error) {
      lastErr = error
    }
  }
  if (!j) throw lastErr || new Error('legacy all hosts failed')
  const cd = j && j.data && j.data.cdlist && j.data.cdlist[0]
  const songlist = (cd && cd.songlist) || []
  return songlist.map((s) => ({
    id: s.songmid,
    mid: s.songmid,
    name: s.songname || '',
    title: s.songname || '',
    ar: (s.singer || []).map((x) => ({ id: x.mid, name: x.name })),
    al: { id: s.albumid || 0, mid: s.albummid || '', name: s.albumname || '' },
    dt: (s.interval || 0) * 1e3,
    mv: (s.mv && s.mv.vid) || 0,
    fee: (s.pay && s.pay.payplay) || 0,
    alia: [''],
    platform: 'qqmusic'
  }))
}

async function fetchLegacyDailyList(tid) {
  let lastError
  for (let i = 0; i < 3; i += 1) {
    try {
      return await fetchLegacyOnce(tid)
    } catch (error) {
      lastError = error
      await new Promise((resolve) => setTimeout(resolve, 400 * (i + 1)))
    }
  }
  throw lastError || new Error('legacy daily list failed')
}

function formatRecommendSongs(recommendList) {
  return {
    data: {
      dailySongs: recommendList.tracks || []
    }
  }
}

async function dailyOnce(query, request) {
  const data = {
    direction: 0,
    page: 1,
    v_cache: [],
    v_uniq: [],
    s_num: 0
  }
  const response = await request('music.recommend.RecommendFeed', 'get_recommend_feed', data, {
    uin: query.uin || 0,
    qm_keyst: query.qm_keyst || ''
  })

  if (!response.body || response.status !== 200) {
    throw new Error('Get recommend songs request failed')
  }

  const vCard = response.body.v_shelf?.[0]?.v_niche?.[0]?.v_card || []

  const isExactDailyCard = (card) => {
    if (!card || typeof card.title !== 'string') return false
    if (card.title === '每日30首') return true
    return /每日\s*30|30\s*首/.test(card.title)
  }
  const isLooseDailyCard = (card) => {
    if (!card || card.id === undefined || card.id === null || String(card.id).trim() === '') return false
    const t = typeof card.title === 'string' ? card.title : ''
    return /每日|30\s*首|私享|今日/.test(t)
  }

  const cardSeen = new Set()
  const cardCandidates = []
  const pushCandidate = (card) => {
    if (!card || card.id === undefined || card.id === null || String(card.id).trim() === '') return
    const k = String(card.id)
    if (cardSeen.has(k)) return
    cardSeen.add(k)
    cardCandidates.push(card)
  }
  vCard.forEach((card) => { if (isExactDailyCard(card)) pushCandidate(card) })
  vCard.forEach((card) => { if (!isExactDailyCard(card) && isLooseDailyCard(card)) pushCandidate(card) })
  vCard.forEach((card) => { pushCandidate(card) })

  const dayTag = beijingDayTag()
  if (!cardCandidates.length) {
    try {
      const remembered = getCachedCardId(query.uin, dayTag)
      if (remembered) cardCandidates.push({ id: remembered, title: '' })
    } catch (e) {}
  }
  if (!cardCandidates.length) {
    throw new Error('Invalid response structure: unable to extract recommendation id')
  }

  const triedIds = new Set()
  const tryDetail = async (card) => {
    const k = String(card.id)
    if (triedIds.has(k)) return null
    triedIds.add(k)
    try {
      const d = await getPlaylist({ id: card.id, uin: query.uin, qm_keyst: query.qm_keyst, limit: 100, offset: 0 }, request)
      if (!d || !d.playlist) return null
      return { d, n: (d.playlist.tracks || []).length }
    } catch (e) {
      return null
    }
  }

  let tid = null
  let detail = null
  // 第一级：精确「每日30首」卡
  for (const card of cardCandidates) {
    if (!isExactDailyCard(card)) continue
    const hit = await tryDetail(card)
    if (hit && hit.n > 0) { tid = card.id; detail = hit.d; break }
  }
  // 第二级：放宽标题卡
  if (!detail) {
    for (const card of cardCandidates) {
      if (isExactDailyCard(card) || !isLooseDailyCard(card)) continue
      const hit = await tryDetail(card)
      if (hit && hit.n > 0) { tid = card.id; detail = hit.d; break }
    }
  }
  // 第三级：推荐流前 4 张候选，选曲目数最接近 30 的
  if (!detail) {
    let bestScore = Infinity
    for (const card of cardCandidates.slice(0, 4)) {
      const hit = await tryDetail(card)
      if (!hit || hit.n <= 0) continue
      const score = Math.abs(hit.n - 30)
      if (score < bestScore) { bestScore = score; tid = card.id; detail = hit.d }
    }
  }

  if (!detail || !detail.playlist) {
    throw new Error('Invalid response structure: unable to load daily playlist')
  }
  if (tid === null || tid === undefined) tid = cardCandidates[0].id
  try {
    setCachedCardId(query.uin, dayTag, tid)
  } catch (e) {}

  let legacyN = 0
  let overlapN = 0
  let loginN = (detail.playlist.tracks || []).length

  // 登录态歌单不足 30 首时按 offset 翻页补全（去重合并）
  if (loginN > 0 && loginN < 30) {
    try {
      const extraTracks = []
      for (const off of [loginN, loginN * 2, loginN * 3]) {
        if (off <= 0 || off >= 90) continue
        const page = await getPlaylist({ id: tid, uin: query.uin, qm_keyst: query.qm_keyst, limit: 30, offset: off }, request)
        const pageTracks = page && page.playlist && (page.playlist.tracks || [])
        if (!pageTracks || !pageTracks.length) break
        extraTracks.push(...pageTracks)
      }
      if (extraTracks.length) {
        const paged = uniqTracks([...(detail.playlist.tracks || []), ...extraTracks])
        if (paged.length > loginN) {
          detail = { playlist: Object.assign({}, detail.playlist, { tracks: paged }) }
          loginN = paged.length
        }
      }
    } catch (e) {}
  }

  // 旧版网页接口补全官方 30 首顺序与数量
  try {
    const legacy = await fetchLegacyDailyList(tid)
    legacyN = legacy.length
    const current = detail.playlist.tracks || []
    if (legacy.length > current.length) {
      const byMid = new Map(current.map((t) => [t.mid || t.id, t]))
      overlapN = legacy.filter((t) => byMid.has(t.mid)).length
      const needOverlap = Math.max(current.length - 1, Math.ceil(legacy.length * 0.8))
      const subsetMatch = current.length > 0 && overlapN === current.length
      if (overlapN >= needOverlap || subsetMatch) {
        const merged = uniqTracks(legacy.map((t) => {
          const base = byMid.get(t.mid) || t
          const legacyTitle = t && typeof t.title === 'string' ? t.title.trim() : ''
          if (!legacyTitle) return base
          return Object.assign({}, base, { title: legacyTitle, name: legacyTitle })
        }))

        let firstMismatch = null
        let idMatch = merged.length === legacy.length
        let titleMatch = merged.length === legacy.length
        for (let i = 0; i < legacy.length; i += 1) {
          const m = merged[i]
          if (!m) { idMatch = false; titleMatch = false; break }
          if (String(m.mid || m.id) !== String(legacy[i].mid)) {
            idMatch = false
            if (!firstMismatch) firstMismatch = { at: i, got: String(m.mid || m.id), want: String(legacy[i].mid) }
          }
          if (String(m.title || '').trim() !== String(legacy[i].title || '').trim()) titleMatch = false
        }

        dailyRecord({
          matchOfficial: idMatch && titleMatch,
          firstMismatch,
          idMatch,
          titleMatch,
          ok: merged.length >= 30,
          stage: merged.length >= 30 ? 'merged' : 'merged-short',
          uin: query.uin,
          card: String(tid),
          cands: cardCandidates.slice(0, 6).map((c) => ({ id: String(c.id), title: String(c.title || '').slice(0, 18), exact: isExactDailyCard(c), loose: isLooseDailyCard(c) })),
          loginN: current.length,
          legacyN,
          overlapN,
          out: merged.length
        })
        return { data: { dailySongs: merged } }
      }
    }
  } catch (e) {}

  // 旧接口不可用或校验未通过：退回登录态歌单，不拼错歌单
  dailyRecord({
    ok: loginN >= 30,
    stage: legacyN ? (loginN >= 30 ? 'login-only' : 'login-short') : 'no-legacy',
    uin: query.uin,
    card: String(tid),
    cands: cardCandidates.slice(0, 6).map((c) => ({ id: String(c.id), title: String(c.title || '').slice(0, 18), exact: isExactDailyCard(c), loose: isLooseDailyCard(c) })),
    loginN,
    legacyN,
    overlapN,
    out: loginN
  })
  return formatRecommendSongs(detail.playlist)
}

module.exports = async (query, request) => {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      return await dailyOnce(query, request)
    } catch (error) {
      dailyRecord({
        ok: false,
        stage: 'attempt-fail',
        uin: query.uin,
        msg: String((error && error.message) || error),
        attempt
      })
      if (attempt >= 2) throw error
      await new Promise((resolve) => setTimeout(resolve, 700))
    }
  }
}
