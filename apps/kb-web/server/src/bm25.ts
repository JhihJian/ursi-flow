import { extractSvgTextForIndex } from './card-parser.ts'

const CJK_SEQ_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+/g
const ALNUM_SEQ_RE = /[a-z0-9]+(?:[._/:+-][a-z0-9]+)*/g

/**
 * 面向中英文与工程标识符的混合切词器：
 * - 中文/CJK 连续串同时产出单字（unigram）与相邻二元词（bigram，高区分度）
 * - 英文/数字串转小写，同时保留完整复合标识符（如 `198.18.0.0/15`, `kb-web`）与子词（`198`, `kb`, `web`）
 */
export function tokenizeForBm25(raw: string): Array<{ term: string; weight: number }> {
  if (!raw) return []
  const lowered = raw.toLowerCase()
  const out: Array<{ term: string; weight: number }> = []

  let cjkMatch: RegExpExecArray | null
  CJK_SEQ_RE.lastIndex = 0
  while ((cjkMatch = CJK_SEQ_RE.exec(lowered)) !== null) {
    const seq = cjkMatch[0]!
    for (let i = 0; i < seq.length; i += 1) {
      out.push({ term: seq[i]!, weight: 0.55 })
      if (i + 1 < seq.length) {
        out.push({ term: seq.slice(i, i + 2), weight: 1.25 })
      }
    }
  }

  const strippedCjk = lowered.replace(CJK_SEQ_RE, ' ')
  let alnumMatch: RegExpExecArray | null
  ALNUM_SEQ_RE.lastIndex = 0
  while ((alnumMatch = ALNUM_SEQ_RE.exec(strippedCjk)) !== null) {
    const token = alnumMatch[0]!
    out.push({ term: token, weight: 1.2 })
    if (/[._/:+-]/.test(token)) {
      for (const sub of token.split(/[._/:+-]+/)) {
        if (sub && sub !== token) {
          out.push({ term: sub, weight: 0.85 })
        }
      }
    }
  }

  return out
}

export interface Bm25DocumentInput {
  id: string
  title: string
  cues: string[]
  portReasons: string[]
  content: string
  citedByCount: number
}

interface Posting {
  docIdx: number
  tf: number
}

/**
 * 内存预构建倒排索引的多域加权 Okapi BM25 引擎：
 * - 建索引时间复杂度 O(N * L)
 * - 单次查询时间复杂度 O(Q * P)（仅遍历命中词项的倒排链，千卡规模亚毫秒级返回）
 */
export class CardBm25Index {
  private readonly docIds: string[] = []
  private readonly docLengths: Float64Array
  private readonly citationBoosts: Float64Array
  private readonly avgDocLen: number
  private readonly postings = new Map<string, Posting[]>()
  private readonly idf = new Map<string, number>()

  private static readonly K1 = 1.2
  private static readonly B = 0.72
  private static readonly TITLE_BOOST = 4.2
  private static readonly CUES_BOOST = 3.6
  private static readonly REASON_BOOST = 2.4
  private static readonly CONTENT_BOOST = 1.0

  constructor(docs: Bm25DocumentInput[]) {
    const n = docs.length
    this.docLengths = new Float64Array(n)
    this.citationBoosts = new Float64Array(n)

    let totalLen = 0

    for (let docIdx = 0; docIdx < n; docIdx += 1) {
      const doc = docs[docIdx]!
      this.docIds.push(doc.id)
      this.citationBoosts[docIdx] = 1 + 0.05 * Math.log1p(doc.citedByCount)

      const termFreq = new Map<string, number>()
      let weightedDocLen = 0

      const addField = (text: string, fieldBoost: number) => {
        if (!text) return
        const tokens = tokenizeForBm25(text)
        for (const { term, weight } of tokens) {
          const w = weight * fieldBoost
          termFreq.set(term, (termFreq.get(term) ?? 0) + w)
          weightedDocLen += weight
        }
      }

      addField(doc.id, CardBm25Index.TITLE_BOOST)
      addField(doc.title, CardBm25Index.TITLE_BOOST)
      if (doc.cues.length > 0) {
        addField(doc.cues.join(' '), CardBm25Index.CUES_BOOST)
      }
      if (doc.portReasons.length > 0) {
        addField(doc.portReasons.join(' '), CardBm25Index.REASON_BOOST)
      }
      addField(extractSvgTextForIndex(doc.content), CardBm25Index.CONTENT_BOOST)

      const effectiveLen = Math.max(weightedDocLen, 1)
      this.docLengths[docIdx] = effectiveLen
      totalLen += effectiveLen

      for (const [term, tf] of termFreq) {
        let list = this.postings.get(term)
        if (!list) {
          list = []
          this.postings.set(term, list)
        }
        list.push({ docIdx, tf })
      }
    }

    this.avgDocLen = n > 0 ? totalLen / n : 1

    for (const [term, list] of this.postings) {
      const df = list.length
      // 标准 Robertson-Sparck Jones 非负平滑 IDF
      const termIdf = Math.log(1 + (n - df + 0.5) / (df + 0.5))
      this.idf.set(term, termIdf)
    }
  }

  search(query: string, limit = 6): Array<{ id: string; score: number }> {
    const n = this.docIds.length
    if (n === 0) return []

    const cappedLimit = Math.max(1, Math.min(50, Math.floor(limit)))
    const trimmed = query.trim()

    // 空查询时按被引权重返回前 N 张卡片
    if (!trimmed) {
      const fallback = this.docIds.map((id, idx) => ({
        id,
        score: Number((this.citationBoosts[idx]! - 1).toFixed(4)),
      }))
      fallback.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
      return fallback.slice(0, cappedLimit)
    }

    const qTokens = tokenizeForBm25(trimmed)
    if (qTokens.length === 0) return []

    const queryTermWeights = new Map<string, number>()
    for (const { term, weight } of qTokens) {
      queryTermWeights.set(term, Math.max(queryTermWeights.get(term) ?? 0, weight))
    }

    const scores = new Float64Array(n)
    const touchedDocs: number[] = []
    const touchedMask = new Uint8Array(n)

    const k1 = CardBm25Index.K1
    const b = CardBm25Index.B
    const avgdl = this.avgDocLen

    for (const [term, qWeight] of queryTermWeights) {
      const list = this.postings.get(term)
      if (!list) continue
      const termIdf = this.idf.get(term) ?? 0
      if (termIdf <= 0) continue

      for (let i = 0; i < list.length; i += 1) {
        const { docIdx, tf } = list[i]!
        const dl = this.docLengths[docIdx]!
        const denom = tf + k1 * (1 - b + b * (dl / avgdl))
        const bm25Term = termIdf * ((tf * (k1 + 1)) / denom) * qWeight
        if (touchedMask[docIdx] === 0) {
          touchedMask[docIdx] = 1
          touchedDocs.push(docIdx)
        }
        scores[docIdx]! += bm25Term
      }
    }

    if (touchedDocs.length === 0) return []

    const results: Array<{ id: string; score: number }> = []
    for (let i = 0; i < touchedDocs.length; i += 1) {
      const docIdx = touchedDocs[i]!
      const finalScore = scores[docIdx]! * this.citationBoosts[docIdx]!
      results.push({
        id: this.docIds[docIdx]!,
        score: Number(finalScore.toFixed(4)),
      })
    }

    results.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    return results.slice(0, cappedLimit)
  }
}
