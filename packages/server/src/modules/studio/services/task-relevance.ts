// Split at common request phrases before generating Chinese bigrams. Otherwise
// “帮我检查登录” and “帮我检查支付” match even after dropping individual stop words.
const requestPhrases =
  /请帮我|麻烦你|帮我|给我|请你|我想|我需要|不要|不用|无需|只需|只要|只回复|使用|调用|工具|代码|检查|查看|分析|排查|一下|修改|优化|开发|功能|实现|处理|任务|问题|修复|确认|完成|测试|怎么|如何|什么|哪些|刚才|上次|这个|那个|一个|继续|相关|之前|页面|按钮|接口|文件/g

const words = (text: string) => {
  const parts =
    text
      .slice(0, 600)
      .toLowerCase()
      .replace(/@[^\s，。,:：]+/gu, ' ')
      .replace(requestPhrases, ' ')
      .match(/[\p{Script=Han}]+|[\p{L}\p{N}_.-]+/gu) || []
  return new Set(
    parts
      .flatMap((part) => {
        const chars = Array.from(part)
        if (chars.length < 2) return []
        if (!/\p{Script=Han}/u.test(part)) return [part]
        return chars.slice(1).map((next, i) => chars[i] + next)
      })
      .filter((word) => !noise.has(word)),
  )
}
const noise = new Set(
  '一些 这些 the what that this please with and about again fix change update create test implement add how did was you for from to of in on check review code button file page use tools only reply do not'.split(
    ' ',
  ),
)

export function asksAboutPriorWork(query: string) {
  return /刚才|刚刚|上次|上一个|上一轮|之前|做了什么|干了什么|改了什么|改了哪些|做了哪些|具体做了|完成了哪些|进展如何|进度怎么样|\b(last|previous|just did|what (did|have) you|what changed)\b/i.test(
    query,
  )
}

export function taskMatches<T>(text: string, items: T[], describe: (item: T) => string) {
  const query = words(text)
  if (!query.size) return []
  return items
    .map((item) => {
      const terms = words(describe(item))
      let score = 0
      for (const word of query) if (terms.has(word)) score++
      return { item, score, overlap: score / Math.min(query.size, terms.size || 1) }
    })
    .filter((match) => match.score > 0)
    .sort((a, b) => b.score - a.score)
}
